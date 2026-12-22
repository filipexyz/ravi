package main

import (
	"regexp"
	"testing"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
)

// A resend of the same request after a restart must carry the same WhatsApp message id, so the recipient keeps one
// message (#1369: the completion of a thread was accepted twice when the reply was lost and the host restarted).
func TestMessageIDForClientIsStableAndShapedLikeWhatsmeow(t *testing.T) {
	first := messageIDForClient("5500000000001", "slack-thread-completion:req:1")
	again := messageIDForClient("5500000000001", "slack-thread-completion:req:1")
	if first != again {
		t.Fatalf("same clientId gave two ids: %s and %s", first, again)
	}
	if !regexp.MustCompile(`^` + whatsmeow.WebMessageIDPrefix + `[0-9A-F]{18}$`).MatchString(string(first)) {
		t.Fatalf("id %q is not in whatsmeow's web shape", first)
	}
	if messageIDForClient("5500000000001", "slack-thread-completion:req:2") == first {
		t.Fatal("two requests share one id")
	}
	if messageIDForClient("5500000000002", "slack-thread-completion:req:1") == first {
		t.Fatal("two senders share one id for the same clientId")
	}
}

func TestSendExtraForGivesTheDerivedIDOnlyWithAClientID(t *testing.T) {
	me := types.NewJID("5500000000001", types.DefaultUserServer)
	tr := &WMTransport{cli: &whatsmeow.Client{Store: &store.Device{ID: &me}}}
	if extra := tr.sendExtraFor(""); len(extra) != 0 {
		t.Fatalf("a send without clientId must keep a random id, got %+v", extra)
	}
	extra := tr.sendExtraFor("k1")
	if len(extra) != 1 || extra[0].ID != messageIDForClient("5500000000001", "k1") {
		t.Fatalf("a send with clientId must carry the derived id, got %+v", extra)
	}
}
