package main

import (
	"context"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/types"
	"google.golang.org/protobuf/proto"
)

const (
	// sentAtWindow is how long a sent message stays in sentAt. It is longer than WhatsApp's edit window on purpose.
	sentAtWindow = time.Hour
	sentAtMax    = 4096
)

// noteSent remembers when this process sent message id. Entries past the window are dropped, and the map is capped.
func (t *WMTransport) noteSent(id string, at time.Time) {
	if id == "" {
		return
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.sentAt == nil {
		t.sentAt = map[string]time.Time{}
	}
	now := time.Now()
	for k, v := range t.sentAt {
		if now.Sub(v) > sentAtWindow {
			delete(t.sentAt, k)
		}
	}
	if len(t.sentAt) < sentAtMax {
		t.sentAt[id] = at
	}
}

// editWindowError refuses an edit that WhatsApp would drop: a message this process sent more than EditWindow ago. A
// message it does not know (sent by another device, or before this process started) is left to WhatsApp to judge.
func (t *WMTransport) editWindowError(id string, now time.Time) *ProtoError {
	t.mu.Lock()
	at, ok := t.sentAt[id]
	t.mu.Unlock()
	if ok && now.Sub(at) > whatsmeow.EditWindow {
		return newErr(CodeInvalidArgs, false, "the edit window of %s for this message has passed", whatsmeow.EditWindow)
	}
	return nil
}

func parseSender(s string) (types.JID, *ProtoError) {
	if s == "" {
		return types.EmptyJID, nil
	}
	j, err := types.ParseJID(s)
	if err != nil {
		return types.EmptyJID, newErr(CodeInvalidArgs, false, "invalid sender: %v", err)
	}
	return j, nil
}

// reactionMessage builds the WhatsApp message for sendReaction. A target that is not ours needs `sender`: without it
// the key says the message is from this account.
func reactionMessage(cli *whatsmeow.Client, chat, sender types.JID, id, emoji string) *waE2E.Message {
	return cli.BuildReaction(chat, sender, types.MessageID(id), emoji)
}

// editMessageContent builds the replacement content for editMessage: plain text, as the schema defines.
func editMessageContent(cli *whatsmeow.Client, chat types.JID, id, text string) *waE2E.Message {
	return cli.BuildEdit(chat, types.MessageID(id), &waE2E.Message{Conversation: proto.String(text)})
}

// revokeMessage builds the delete-for-everyone message. `sender` is empty for our own messages and the author's JID
// when an admin deletes someone else's message in a group.
func revokeMessage(cli *whatsmeow.Client, chat, sender types.JID, id string) *waE2E.Message {
	return cli.BuildRevoke(chat, sender, types.MessageID(id))
}

// reactionRequest turns the protocol arguments into the chat to send to and the message to send.
func reactionRequest(cli *whatsmeow.Client, a ReactionArgs) (types.JID, *waE2E.Message, *ProtoError) {
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return types.EmptyJID, nil, newErr(CodeInvalidArgs, false, "invalid chat: %v", err)
	}
	sender, perr := parseSender(a.Sender)
	if perr != nil {
		return types.EmptyJID, nil, perr
	}
	return chat, reactionMessage(cli, chat, sender, a.MessageID, *a.Emoji), nil
}

func editRequest(cli *whatsmeow.Client, a EditArgs) (types.JID, *waE2E.Message, *ProtoError) {
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return types.EmptyJID, nil, newErr(CodeInvalidArgs, false, "invalid chat: %v", err)
	}
	return chat, editMessageContent(cli, chat, a.MessageID, a.Text), nil
}

func revokeRequest(cli *whatsmeow.Client, a DeleteArgs) (types.JID, *waE2E.Message, *ProtoError) {
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return types.EmptyJID, nil, newErr(CodeInvalidArgs, false, "invalid chat: %v", err)
	}
	sender, perr := parseSender(a.Sender)
	if perr != nil {
		return types.EmptyJID, nil, perr
	}
	return chat, revokeMessage(cli, chat, sender, a.MessageID), nil
}

func (t *WMTransport) SendReaction(ctx context.Context, a ReactionArgs) (Sent, error) {
	if err := t.ready(); err != nil {
		return Sent{}, err
	}
	chat, msg, perr := reactionRequest(t.cli, a)
	if perr != nil {
		return Sent{}, perr
	}
	resp, err := t.cli.SendMessage(ctx, chat, msg)
	if err != nil {
		return Sent{}, mapSendError(err)
	}
	return Sent{MessageID: resp.ID, Timestamp: resp.Timestamp.UnixMilli()}, nil
}

func (t *WMTransport) EditMessage(ctx context.Context, a EditArgs) (Sent, error) {
	if err := t.ready(); err != nil {
		return Sent{}, err
	}
	if perr := t.editWindowError(a.MessageID, time.Now()); perr != nil {
		return Sent{}, perr
	}
	chat, msg, perr := editRequest(t.cli, a)
	if perr != nil {
		return Sent{}, perr
	}
	resp, err := t.cli.SendMessage(ctx, chat, msg)
	if err != nil {
		return Sent{}, mapSendError(err)
	}
	return Sent{MessageID: resp.ID, Timestamp: resp.Timestamp.UnixMilli()}, nil
}

// DeleteMessage revokes a message for everyone. whatsmeow at the pinned version has no builder for "delete for me"
// (only for a whole chat), so forEveryone=false answers `unsupported` instead of pretending.
func (t *WMTransport) DeleteMessage(ctx context.Context, a DeleteArgs) error {
	if !*a.ForEveryone {
		return newErr(CodeUnsupported, false, "deleting a message only for this account is not implemented; use forEveryone=true")
	}
	if err := t.ready(); err != nil {
		return err
	}
	chat, msg, perr := revokeRequest(t.cli, a)
	if perr != nil {
		return perr
	}
	if _, err := t.cli.SendMessage(ctx, chat, msg); err != nil {
		return mapSendError(err)
	}
	return nil
}
