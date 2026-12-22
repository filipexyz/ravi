package main

import (
	"context"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
)

const (
	dmChat  = "5511900000002@s.whatsapp.net"
	someMsg = "3EB0AAAA0001"
)

func ptr[T any](v T) *T { return &v }

func TestReactionEditAndDeleteThroughTheSession(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	h.req("r1", "sendReaction", map[string]any{"chat": testGroup, "messageId": someMsg, "sender": "100000000000003@lid", "emoji": "👍"})
	h.req("r2", "sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": ""})
	h.req("e1", "editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": "corrigido"})
	h.req("d1", "deleteMessage", map[string]any{"chat": testGroup, "messageId": someMsg, "sender": "100000000000003@lid", "forEveryone": true})
	for _, id := range []string{"r1", "r2", "e1"} {
		r := h.res(id)
		res, _ := r["result"].(map[string]any)
		if r["ok"] != true || res["messageId"] == "" || res["timestamp"] == nil {
			t.Fatalf("%s: %v", id, r)
		}
	}
	if r := h.res("d1"); r["ok"] != true {
		t.Fatalf("deleteMessage: %v", r)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	// Different chats run in parallel, so the order of the two reactions is not fixed.
	emojiByChat := map[string]string{}
	for _, r := range fake.Reactions {
		emojiByChat[r.Chat] = *r.Emoji
	}
	if len(fake.Reactions) != 2 || emojiByChat[testGroup] != "👍" {
		t.Fatalf("reactions = %+v", fake.Reactions)
	}
	if e, ok := emojiByChat[dmChat]; !ok || e != "" {
		t.Fatalf("an empty emoji removes the reaction and must reach the transport: %+v", fake.Reactions)
	}
	if len(fake.Edits) != 1 || fake.Edits[0].Text != "corrigido" || len(fake.Deletes) != 1 || !*fake.Deletes[0].ForEveryone {
		t.Fatalf("edits = %+v deletes = %+v", fake.Edits, fake.Deletes)
	}
}

func TestChatActionsRefuseBadArgumentsBeforeTheTransport(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	bad := map[string][3]any{
		"r-no-emoji":  {"sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg}, nil},
		"r-long":      {"sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": "123456789012345678901234567890123"}, nil},
		"r-bad-chat":  {"sendReaction", map[string]any{"chat": "x", "messageId": someMsg, "emoji": "👍"}, nil},
		"r-no-msg":    {"sendReaction", map[string]any{"chat": dmChat, "messageId": "", "emoji": "👍"}, nil},
		"r-bad-send":  {"sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": "👍", "sender": "no"}, nil},
		"e-empty":     {"editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": ""}, nil},
		"e-extra":     {"editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": "x", "clientId": "c1"}, nil},
		"d-no-flag":   {"deleteMessage", map[string]any{"chat": dmChat, "messageId": someMsg}, nil},
		"d-bad-chat":  {"deleteMessage", map[string]any{"chat": "x", "messageId": someMsg, "forEveryone": true}, nil},
		"d-bad-sendr": {"deleteMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "forEveryone": true, "sender": "no"}, nil},
	}
	for id, b := range bad {
		h.req(id, b[0].(string), b[1])
	}
	for id := range bad {
		if r := h.res(id); r["ok"] != false || errCode(r) != "invalid_args" {
			t.Errorf("%s: ok=%v code=%q, want invalid_args", id, r["ok"], errCode(r))
		}
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.Reactions)+len(fake.Edits)+len(fake.Deletes) != 0 {
		t.Fatalf("refused requests reached the transport: %+v %+v %+v", fake.Reactions, fake.Edits, fake.Deletes)
	}
}

func TestChatActionsOnADisconnectedSidecarAreRetryableNotConnected(t *testing.T) {
	h := newHarness(t, NewFakeTransport(true), time.Second)
	h.hello()
	h.req("r", "sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": "👍"})
	h.req("e", "editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": "x"})
	h.req("d", "deleteMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "forEveryone": true})
	for _, id := range []string{"r", "e", "d"} {
		r := h.res(id)
		e, _ := r["error"].(map[string]any)
		if r["ok"] != false || errCode(r) != "not_connected" || e["retryable"] != true {
			t.Errorf("%s: %v", id, r)
		}
	}
}

func testClient() *whatsmeow.Client {
	me := types.JID{User: "5511900000001", Server: types.DefaultUserServer, Device: 12}
	return &whatsmeow.Client{Store: &store.Device{ID: &me}}
}

func TestReactionKeyDependsOnWhoWroteTheTargetMessage(t *testing.T) {
	cli := testClient()
	group := types.JID{User: "120363000000000001", Server: types.GroupServer}
	dm := pnJID("5511900000002")
	other := lidJID("100000000000003")

	own := reactionMessage(cli, group, types.EmptyJID, someMsg, "👍").GetReactionMessage()
	if !own.GetKey().GetFromMe() || own.GetKey().GetParticipant() != "" || own.GetText() != "👍" || own.GetKey().GetID() != someMsg {
		t.Fatalf("own message: %v", own)
	}
	inGroup := reactionMessage(cli, group, types.JID{User: "100000000000003", Server: types.HiddenUserServer, Device: 2}, someMsg, "❤️").GetReactionMessage()
	if inGroup.GetKey().GetFromMe() || inGroup.GetKey().GetParticipant() != "100000000000003@lid" || inGroup.GetKey().GetRemoteJID() != group.String() {
		t.Fatalf("someone else's message in a group must name the participant without the device suffix: %v", inGroup)
	}
	inDM := reactionMessage(cli, dm, dm, someMsg, "").GetReactionMessage()
	if inDM.GetKey().GetFromMe() || inDM.GetKey().GetParticipant() != "" || inDM.GetText() != "" {
		t.Fatalf("a DM reaction to the peer's message is not from us and has no participant; empty text removes it: %v", inDM)
	}
	_ = other
}

func TestEditAndRevokeBuildTheProtocolMessagesWhatsAppExpects(t *testing.T) {
	cli := testClient()
	dm := pnJID("5511900000002")
	group := types.JID{User: "120363000000000001", Server: types.GroupServer}

	edit := editMessageContent(cli, dm, someMsg, "corrigido").GetEditedMessage().GetMessage().GetProtocolMessage()
	if edit.GetType() != waE2E.ProtocolMessage_MESSAGE_EDIT || edit.GetKey().GetID() != someMsg || !edit.GetKey().GetFromMe() ||
		edit.GetEditedMessage().GetConversation() != "corrigido" {
		t.Fatalf("edit = %v", edit)
	}
	own := revokeMessage(cli, dm, types.EmptyJID, someMsg).GetProtocolMessage()
	if own.GetType() != waE2E.ProtocolMessage_REVOKE || !own.GetKey().GetFromMe() || own.GetKey().GetID() != someMsg {
		t.Fatalf("own revoke = %v", own)
	}
	admin := revokeMessage(cli, group, lidJID("100000000000003"), someMsg).GetProtocolMessage()
	if admin.GetKey().GetFromMe() || admin.GetKey().GetParticipant() != "100000000000003@lid" {
		t.Fatalf("an admin revoking someone else's message names the author: %v", admin)
	}
}

func TestDeleteOnlyForMeIsUnsupportedWithoutTouchingTheClient(t *testing.T) {
	tr := &WMTransport{} // no client: the answer must not need one
	err := tr.DeleteMessage(context.Background(), DeleteArgs{Chat: dmChat, MessageID: someMsg, ForEveryone: ptr(false)})
	pe, ok := err.(*ProtoError)
	if !ok || pe.Code != CodeUnsupported || pe.Retryable {
		t.Fatalf("err = %#v", err)
	}
}

func TestAnEditPastTheWindowIsRefusedOnlyForMessagesThisProcessSent(t *testing.T) {
	tr := &WMTransport{}
	now := time.Now()
	tr.noteSent("OLD", now.Add(-whatsmeow.EditWindow-time.Minute))
	tr.noteSent("NEW", now.Add(-time.Minute))
	if pe := tr.editWindowError("OLD", now); pe == nil || pe.Code != CodeInvalidArgs || pe.Retryable {
		t.Fatalf("an old message of ours: %v", pe)
	}
	if pe := tr.editWindowError("NEW", now); pe != nil {
		t.Fatalf("a recent message of ours: %v", pe)
	}
	if pe := tr.editWindowError("UNKNOWN", now); pe != nil {
		t.Fatalf("a message we did not send is left to WhatsApp: %v", pe)
	}
}

func TestSentAtForgetsOldEntriesAndStaysBounded(t *testing.T) {
	tr := &WMTransport{}
	tr.noteSent("ANCIENT", time.Now().Add(-2*sentAtWindow))
	tr.mu.Lock()
	tr.sentAt["STALE"] = time.Now().Add(-2 * sentAtWindow)
	tr.mu.Unlock()
	tr.noteSent("FRESH", time.Now())
	tr.mu.Lock()
	if _, ok := tr.sentAt["STALE"]; ok {
		t.Error("entries past the window must be pruned")
	}
	tr.mu.Unlock()
	for i := 0; i < sentAtMax+50; i++ {
		tr.noteSent("M"+string(rune('0'+i%10))+time.Duration(i).String(), time.Now())
	}
	tr.mu.Lock()
	n := len(tr.sentAt)
	tr.mu.Unlock()
	if n > sentAtMax {
		t.Fatalf("sentAt grew to %d, cap is %d", n, sentAtMax)
	}
	tr.noteSent("", time.Now()) // an empty id is ignored
}

func TestRequestsReachWhatsAppWithTheChatAndSenderTheHostGave(t *testing.T) {
	cli := testClient()
	chat, msg, perr := reactionRequest(cli, ReactionArgs{Chat: testGroup, MessageID: someMsg, Sender: "100000000000003:4@lid", Emoji: ptr("🔥")})
	if perr != nil || chat.String() != testGroup || msg.GetReactionMessage().GetKey().GetParticipant() != "100000000000003@lid" || msg.GetReactionMessage().GetText() != "🔥" {
		t.Fatalf("reaction: %v %v %v", chat, msg, perr)
	}
	chat, msg, perr = editRequest(cli, EditArgs{Chat: dmChat, MessageID: someMsg, Text: "novo"})
	if perr != nil || chat.String() != dmChat || msg.GetEditedMessage().GetMessage().GetProtocolMessage().GetEditedMessage().GetConversation() != "novo" {
		t.Fatalf("edit: %v %v %v", chat, msg, perr)
	}
	chat, msg, perr = revokeRequest(cli, DeleteArgs{Chat: testGroup, MessageID: someMsg, Sender: "100000000000003@lid", ForEveryone: ptr(true)})
	if perr != nil || chat.String() != testGroup || msg.GetProtocolMessage().GetKey().GetParticipant() != "100000000000003@lid" {
		t.Fatalf("revoke: %v %v %v", chat, msg, perr)
	}
	for _, c := range []func() *ProtoError{
		func() *ProtoError {
			_, _, e := reactionRequest(cli, ReactionArgs{Chat: "1:a@s.whatsapp.net", MessageID: someMsg, Emoji: ptr("a")})
			return e
		},
		func() *ProtoError {
			_, _, e := reactionRequest(cli, ReactionArgs{Chat: dmChat, MessageID: someMsg, Sender: "1:a@s.whatsapp.net", Emoji: ptr("a")})
			return e
		},
		func() *ProtoError {
			_, _, e := editRequest(cli, EditArgs{Chat: "1:a@s.whatsapp.net", MessageID: someMsg, Text: "a"})
			return e
		},
		func() *ProtoError {
			_, _, e := revokeRequest(cli, DeleteArgs{Chat: dmChat, MessageID: someMsg, Sender: "1:a@s.whatsapp.net", ForEveryone: ptr(true)})
			return e
		},
	} {
		if e := c(); e == nil || e.Code != CodeInvalidArgs || e.Retryable {
			t.Fatalf("a JID whatsmeow cannot parse is invalid_args and not retryable: %v", e)
		}
	}
}

// The schema's maxLength counts characters, not bytes: a multi-codepoint emoji or a long accented text is valid.
func TestLengthLimitsCountCharactersNotBytes(t *testing.T) {
	family := "👨🏽‍👩🏽‍👧🏽‍👦🏽" // 11 characters, 41 bytes
	if len(family) <= 32 {
		t.Fatalf("test emoji must be over 32 bytes, is %d", len(family))
	}
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	h.req("fam", "sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": family})
	h.req("32", "sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": strings.Repeat("é", 32)})
	h.req("33", "sendReaction", map[string]any{"chat": dmChat, "messageId": someMsg, "emoji": strings.Repeat("é", 33)})
	h.req("long", "editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": strings.Repeat("é", 65536)})
	h.req("over", "editMessage", map[string]any{"chat": dmChat, "messageId": someMsg, "text": strings.Repeat("é", 65537)})
	for id, want := range map[string]bool{"fam": true, "32": true, "33": false, "long": true, "over": false} {
		if r := h.res(id); (r["ok"] == true) != want {
			t.Errorf("%s: ok=%v, want %v (%v)", id, r["ok"], want, r)
		}
	}
	if overChars("ééé", 3) || !overChars("éééé", 3) || overChars("", 0) || !overChars("a", 0) {
		t.Error("overChars boundary is wrong")
	}
}
