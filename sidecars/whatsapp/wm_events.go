package main

import (
	"google.golang.org/protobuf/proto"

	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

// participant builds the sender view: raw JID plus LID and phone number when WhatsApp or the LID store knows them.
// WhatsApp puts the alternate address in SenderAlt (participant_pn / participant_lid on groups, sender_pn /
// sender_lid on DMs); when it is missing we ask the device's LID store.
func (t *WMTransport) participant(src types.MessageSource) Participant {
	p := Participant{JID: src.Sender.String()}
	set := func(j types.JID) {
		j = j.ToNonAD()
		switch j.Server {
		case types.HiddenUserServer:
			p.LID = j.String()
		case types.DefaultUserServer:
			p.PN = j.String()
		}
	}
	set(src.Sender)
	if !src.SenderAlt.IsEmpty() {
		set(src.SenderAlt)
	}
	ctx := t.lookupContext()
	switch {
	case p.LID != "" && p.PN == "":
		if lid, err := types.ParseJID(p.LID); err == nil {
			if pn, err := t.cli.Store.LIDs.GetPNForLID(ctx, lid); err == nil && !pn.IsEmpty() {
				set(pn)
			}
		}
	case p.PN != "" && p.LID == "":
		if pn, err := types.ParseJID(p.PN); err == nil {
			if lid, err := t.cli.Store.LIDs.GetLIDForPN(ctx, pn); err == nil && !lid.IsEmpty() {
				set(lid)
			}
		}
	}
	return p
}

func addressing(m types.AddressingMode) string {
	switch m {
	case types.AddressingModeLID:
		return "lid"
	case types.AddressingModePN:
		return "pn"
	}
	return "unknown"
}

func skipChat(chat types.JID) bool {
	return chat.Server == types.BroadcastServer || chat.Server == types.NewsletterServer
}

// onMessage maps a decrypted message to a protocol event. It returns false only when the host did not accept an event
// that needs an ack, so WhatsApp redelivers it. Housekeeping messages are acknowledged without an event.
func (t *WMTransport) onMessage(evt *events.Message) bool {
	info := evt.Info
	if skipChat(info.Chat) || evt.Message == nil {
		return true
	}
	chat := info.Chat.String()
	ts := info.Timestamp.UnixMilli()
	sender := t.participant(info.MessageSource)

	if pm := evt.Message.GetProtocolMessage(); pm != nil {
		target := pm.GetKey().GetID()
		switch pm.GetType() {
		case waE2E.ProtocolMessage_REVOKE:
			return t.emit("revoke", "revoke:"+chat+":"+info.ID, map[string]any{"chat": chat, "messageId": target, "timestamp": ts, "from": sender})
		case waE2E.ProtocolMessage_MESSAGE_EDIT:
			text, _ := textOf(pm.GetEditedMessage())
			return t.emit("edit", "edit:"+chat+":"+info.ID, map[string]any{"chat": chat, "messageId": target, "timestamp": ts, "from": sender, "text": text})
		}
		return true // other protocol traffic (key shares, history notifications) is not a chat message
	}
	if r := evt.Message.GetReactionMessage(); r != nil {
		return t.emit("reaction", "reaction:"+chat+":"+info.ID, map[string]any{
			"chat": chat, "messageId": r.GetKey().GetID(), "timestamp": ts, "from": sender, "emoji": r.GetText(),
		})
	}

	body, quotedID, quotedSender, mentions, ok := classify(evt.Message)
	if !ok {
		return true
	}
	data := map[string]any{
		"chat": chat, "messageId": info.ID, "timestamp": ts, "sender": sender,
		"isGroup": info.IsGroup, "isFromMe": info.IsFromMe, "addressingMode": addressing(info.AddressingMode),
		"ingestMode": "realtime", "body": body,
	}
	if info.PushName != "" {
		data["pushName"] = info.PushName
	}
	if quotedID != "" {
		data["quotedId"] = quotedID
	}
	if quotedSender != "" {
		data["quotedSender"] = quotedSender
	}
	if len(mentions) > 0 {
		data["mentions"] = mentions
	}
	return t.emit("message", "message:"+chat+":"+info.ID, data)
}

func textOf(m *waE2E.Message) (string, bool) {
	if m == nil {
		return "", false
	}
	if c := m.GetConversation(); c != "" {
		return c, true
	}
	if x := m.GetExtendedTextMessage(); x != nil {
		return x.GetText(), true
	}
	return "", false
}

// classify turns a decrypted message into the schema's body. ok=false means there is nothing to deliver.
func classify(m *waE2E.Message) (body map[string]any, quotedID, quotedSender string, mentions []string, ok bool) {
	ci := m.GetExtendedTextMessage().GetContextInfo()
	if text, isText := textOf(m); isText {
		if text == "" {
			return nil, "", "", nil, false
		}
		body = map[string]any{"type": "text", "text": text}
	} else if mb, mci := mediaBody(m); mb != nil {
		body, ci = mb, mci
	} else if kind := otherKind(m); kind != "" {
		body = map[string]any{"type": "other", "kind": kind}
	} else {
		return nil, "", "", nil, false
	}
	if ci != nil {
		quotedID, quotedSender, mentions = ci.GetStanzaID(), ci.GetParticipant(), ci.GetMentionedJID()
	}
	return body, quotedID, quotedSender, mentions, true
}

// mediaBody describes a media message. mediaRef is the serialized message, opaque to the host; downloadMedia
// (a later slice) turns it back into a download.
func mediaBody(m *waE2E.Message) (map[string]any, *waE2E.ContextInfo) {
	build := func(kind, mime string, length uint64, caption, fileName string, seconds uint32, ci *waE2E.ContextInfo, only *waE2E.Message) (map[string]any, *waE2E.ContextInfo) {
		raw, err := proto.Marshal(only)
		if err != nil {
			return nil, nil
		}
		b := map[string]any{"type": "media", "kind": kind, "mimeType": mime, "mediaRef": b64(raw)}
		if length > 0 {
			b["fileLength"] = length
		}
		if caption != "" {
			b["caption"] = caption
		}
		if fileName != "" {
			b["fileName"] = fileName
		}
		if seconds > 0 {
			b["durationSec"] = seconds
		}
		return b, ci
	}
	switch {
	case m.GetImageMessage() != nil:
		x := m.GetImageMessage()
		return build("image", x.GetMimetype(), x.GetFileLength(), x.GetCaption(), "", 0, x.GetContextInfo(), &waE2E.Message{ImageMessage: x})
	case m.GetVideoMessage() != nil:
		x := m.GetVideoMessage()
		return build("video", x.GetMimetype(), x.GetFileLength(), x.GetCaption(), "", x.GetSeconds(), x.GetContextInfo(), &waE2E.Message{VideoMessage: x})
	case m.GetAudioMessage() != nil:
		x := m.GetAudioMessage()
		kind := "audio"
		if x.GetPTT() {
			kind = "voice"
		}
		return build(kind, x.GetMimetype(), x.GetFileLength(), "", "", x.GetSeconds(), x.GetContextInfo(), &waE2E.Message{AudioMessage: x})
	case m.GetDocumentMessage() != nil:
		x := m.GetDocumentMessage()
		return build("document", x.GetMimetype(), x.GetFileLength(), x.GetCaption(), x.GetFileName(), 0, x.GetContextInfo(), &waE2E.Message{DocumentMessage: x})
	case m.GetStickerMessage() != nil:
		x := m.GetStickerMessage()
		return build("sticker", x.GetMimetype(), x.GetFileLength(), "", "", 0, x.GetContextInfo(), &waE2E.Message{StickerMessage: x})
	}
	return nil, nil
}

func otherKind(m *waE2E.Message) string {
	switch {
	case m.GetLocationMessage() != nil || m.GetLiveLocationMessage() != nil:
		return "location"
	case m.GetContactMessage() != nil || m.GetContactsArrayMessage() != nil:
		return "contact"
	case m.GetPollCreationMessage() != nil || m.GetPollCreationMessageV2() != nil || m.GetPollCreationMessageV3() != nil:
		return "poll"
	case m.GetPollUpdateMessage() != nil:
		return "poll_update"
	}
	return ""
}

func (t *WMTransport) onUndecryptable(evt *events.UndecryptableMessage) bool {
	t.und.Add()
	info := evt.Info
	if skipChat(info.Chat) {
		return true
	}
	chat := info.Chat.String()
	data := map[string]any{
		"chat": chat, "messageId": info.ID, "isGroup": info.IsGroup, "isUnavailable": evt.IsUnavailable,
		"counters": t.und.Snapshot(),
	}
	if !info.Sender.IsEmpty() {
		data["sender"] = t.participant(info.MessageSource)
	}
	if evt.DecryptFailMode != "" {
		data["failureMode"] = string(evt.DecryptFailMode)
	}
	return t.emit("undecryptable", "undecryptable:"+chat+":"+info.ID, data)
}

func (t *WMTransport) onReceipt(evt *events.Receipt) {
	kind := "delivered"
	switch evt.Type {
	case types.ReceiptTypeRead, types.ReceiptTypeReadSelf:
		kind = "read"
	case types.ReceiptTypePlayed, types.ReceiptTypePlayedSelf:
		kind = "played"
	case types.ReceiptTypeSender:
		kind = "sender"
	case types.ReceiptTypeDelivered:
	default:
		return // retry, inactive, server-error and friends are not delivery state
	}
	ids := make([]string, len(evt.MessageIDs))
	for i, id := range evt.MessageIDs {
		ids[i] = string(id)
	}
	if len(ids) == 0 || skipChat(evt.Chat) {
		return
	}
	t.emit("receipt", "", map[string]any{
		"chat": evt.Chat.String(), "messageIds": ids, "from": evt.Sender.String(), "receiptType": kind, "timestamp": evt.Timestamp.UnixMilli(),
	})
}

func (t *WMTransport) onChatPresence(evt *events.ChatPresence) {
	state := "composing"
	switch {
	case evt.State == types.ChatPresencePaused:
		state = "paused"
	case evt.Media == types.ChatPresenceMediaAudio:
		state = "recording"
	}
	t.emit("presence", "", map[string]any{"chat": evt.Chat.String(), "from": evt.Sender.String(), "state": state})
}
