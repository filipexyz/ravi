package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
)

// harness runs a Session over pipes in front of the fake transport and validates every frame it writes.
type harness struct {
	t     *testing.T
	fake  *FakeTransport
	sess  *Session
	in    *io.PipeWriter
	out   *syncBuffer
	done  chan error
	build BuildInfo
}

func newHarness(t *testing.T, fake *FakeTransport, ackTimeout time.Duration) *harness {
	t.Helper()
	pr, pw := io.Pipe()
	h := &harness{t: t, fake: fake, in: pw, out: &syncBuffer{}, done: make(chan error, 1), build: BuildInfo{Sidecar: "0.0.0-test", Whatsmeow: "test"}}
	h.sess = NewSession(SessionConfig{Transport: fake, Out: h.out, Log: nil, Build: h.build, AckTimeout: ackTimeout})
	go func() { h.done <- h.sess.Run(context.Background(), pr) }()
	t.Cleanup(func() {
		_ = pw.Close()
		select {
		case <-h.done:
		case <-time.After(3 * time.Second):
			t.Error("session did not stop after its input closed")
		}
		for _, line := range h.lines() {
			if err := validateLine(t, line); err != nil {
				t.Errorf("sidecar wrote a frame that violates the schema: %v\n%s", err, line)
			}
		}
	})
	return h
}

func (h *harness) send(v any) {
	h.t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		h.t.Fatal(err)
	}
	if _, err := h.in.Write(append(b, '\n')); err != nil {
		h.t.Fatal(err)
	}
}

func (h *harness) hello() {
	h.send(map[string]any{"v": 1, "t": "hello", "from": "host", "protocol": ProtocolName, "version": 1})
}

func (h *harness) req(id, op string, args any) {
	h.send(map[string]any{"v": 1, "t": "req", "id": id, "op": op, "args": args})
}

func (h *harness) lines() [][]byte {
	var out [][]byte
	for _, l := range bytes.Split(h.out.Bytes(), []byte("\n")) {
		if len(bytes.TrimSpace(l)) > 0 {
			out = append(out, l)
		}
	}
	return out
}

// wait polls until a written frame satisfies pred.
func (h *harness) wait(pred func(map[string]any) bool) map[string]any {
	h.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		for _, l := range h.lines() {
			var m map[string]any
			if json.Unmarshal(l, &m) == nil && pred(m) {
				return m
			}
		}
		time.Sleep(3 * time.Millisecond)
	}
	h.t.Fatalf("timed out waiting for a frame; wrote:\n%s", h.out.String())
	return nil
}

func (h *harness) res(id string) map[string]any {
	return h.wait(func(m map[string]any) bool { return m["t"] == "res" && m["id"] == id })
}

func errCode(m map[string]any) string {
	e, _ := m["error"].(map[string]any)
	c, _ := e["code"].(string)
	return c
}

func TestHandshakeAnnouncesVersionsAndAcceptsTheHost(t *testing.T) {
	h := newHarness(t, NewFakeTransport(true), time.Second)
	hello := h.wait(func(m map[string]any) bool { return m["t"] == "hello" })
	if hello["from"] != "sidecar" || hello["protocol"] != ProtocolName {
		t.Fatalf("bad sidecar hello: %v", hello)
	}
	h.hello()
	h.req("r1", "status", map[string]any{})
	if r := h.res("r1"); r["ok"] != true {
		t.Fatalf("status failed: %v", r)
	}
}

func TestHandshakeRefusesAnIncompatibleVersionWithAFatalFrame(t *testing.T) {
	pr, pw := io.Pipe()
	out := &syncBuffer{}
	sess := NewSession(SessionConfig{Transport: NewFakeTransport(true), Out: out, Build: BuildInfo{Sidecar: "t", Whatsmeow: "t"}})
	done := make(chan error, 1)
	go func() { done <- sess.Run(context.Background(), pr) }()
	_, _ = pw.Write([]byte(`{"v":1,"t":"hello","from":"host","protocol":"ravi.whatsapp.transport","version":2}` + "\n"))
	if err := <-done; !errors.Is(err, ErrHandshake) {
		t.Fatalf("expected ErrHandshake, got %v", err)
	}
	var sawFatal bool
	for _, l := range strings.Split(out.String(), "\n") {
		if l == "" {
			continue
		}
		if err := validateLine(t, []byte(l)); err != nil {
			t.Errorf("frame violates the schema: %v\n%s", err, l)
		}
		if strings.Contains(l, `"t":"fatal"`) && strings.Contains(l, "protocol_version") {
			sawFatal = true
		}
	}
	if !sawFatal {
		t.Fatalf("no fatal frame:\n%s", out.String())
	}
}

func TestRequestsAreValidatedAndTypedErrorsComeBack(t *testing.T) {
	h := newHarness(t, NewFakeTransport(true), time.Second)
	h.hello()
	h.req("a", "connect", map[string]any{})
	h.req("b", "sendText", map[string]any{"to": "not-a-jid", "text": "x"})
	h.req("c", "sendText", map[string]any{"to": "5511900000002@s.whatsapp.net", "text": ""})
	h.req("d", "sendText", map[string]any{"to": "5511900000002@s.whatsapp.net", "text": "x", "surprise": 1})
	h.req("e", "teleport", map[string]any{})
	h.req("f", "sendMedia", map[string]any{"to": "5511900000002@s.whatsapp.net", "kind": "image", "path": "/x", "mimeType": "image/jpeg"})
	h.req("g", "pair", map[string]any{"mode": "code", "phone": "12"})
	h.req("h", "markRead", map[string]any{"chat": "5511900000002@s.whatsapp.net", "messageIds": []string{}})
	for id, want := range map[string]string{"b": "invalid_args", "c": "invalid_args", "d": "invalid_args", "e": "invalid_args", "f": "unsupported", "g": "invalid_args", "h": "invalid_args"} {
		r := h.res(id)
		if r["ok"] != false || errCode(r) != want {
			t.Errorf("request %s: ok=%v code=%q, want %q", id, r["ok"], errCode(r), want)
		}
	}
	if r := h.res("a"); r["ok"] != true {
		t.Errorf("connect failed: %v", r)
	}
}

func TestDMConversationEndToEnd(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, 2*time.Second)
	h.hello()
	h.req("r1", "connect", map[string]any{})
	h.res("r1")

	accepted := make(chan bool, 1)
	go func() {
		accepted <- fake.Inject(Event{Name: "message", Key: "message:5511900000002@s.whatsapp.net:M1", Data: map[string]any{
			"chat": "5511900000002@s.whatsapp.net", "messageId": "M1", "timestamp": 1796070099000,
			"sender":  Participant{JID: "5511900000002@s.whatsapp.net", PN: "5511900000002@s.whatsapp.net"},
			"isGroup": false, "isFromMe": false, "addressingMode": "pn", "ingestMode": "realtime",
			"body": map[string]any{"type": "text", "text": "oi"},
		}})
	}()
	evt := h.wait(func(m map[string]any) bool { return m["t"] == "evt" && m["ev"] == "message" })
	if evt["ack"] != true || evt["key"] != "message:5511900000002@s.whatsapp.net:M1" {
		t.Fatalf("event = %v", evt)
	}
	select {
	case <-accepted:
		t.Fatal("Emit returned before the host acked: the stanza would have been acknowledged too early")
	case <-time.After(50 * time.Millisecond):
	}
	h.send(map[string]any{"v": 1, "t": "ack", "eventId": evt["eventId"], "status": "accepted"})
	if ok := <-accepted; !ok {
		t.Fatal("Emit returned false after an accepted ack")
	}

	h.req("r2", "setTyping", map[string]any{"chat": "5511900000002@s.whatsapp.net", "state": "composing"})
	h.req("r3", "sendText", map[string]any{"to": "5511900000002@s.whatsapp.net", "text": "olá", "clientId": "c-1"})
	h.req("r4", "sendText", map[string]any{"to": "5511900000002@s.whatsapp.net", "text": "olá", "clientId": "c-1"})
	h.req("r5", "markRead", map[string]any{"chat": "5511900000002@s.whatsapp.net", "messageIds": []string{"M1"}})
	first, again := h.res("r3"), h.res("r4")
	if first["ok"] != true || again["ok"] != true {
		t.Fatalf("sendText failed: %v %v", first, again)
	}
	a, _ := json.Marshal(first["result"])
	b, _ := json.Marshal(again["result"])
	if string(a) != string(b) {
		t.Errorf("same clientId must return the same message, got %s and %s", a, b)
	}
	h.res("r2")
	h.res("r5")
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.Sent) != 1 || len(fake.Typing) != 1 || len(fake.Reads) != 1 {
		t.Errorf("transport saw sent=%d typing=%d reads=%d, want 1 each (clientId dedupe)", len(fake.Sent), len(fake.Typing), len(fake.Reads))
	}
}

func TestEventsThatAreNotAckedLeaveTheStanzaUnacknowledged(t *testing.T) {
	for _, status := range []string{"rejected", "retry"} {
		t.Run(status, func(t *testing.T) {
			fake := NewFakeTransport(true)
			h := newHarness(t, fake, 2*time.Second)
			h.hello()
			result := make(chan bool, 1)
			go func() {
				result <- fake.Inject(Event{Name: "undecryptable", Key: "undecryptable:c:1", Data: map[string]any{
					"chat": "5511900000002@s.whatsapp.net", "messageId": "U1", "isGroup": false, "isUnavailable": false, "counters": Counters{LastHour: 1, Total: 1},
				}})
			}()
			evt := h.wait(func(m map[string]any) bool { return m["ev"] == "undecryptable" })
			h.send(map[string]any{"v": 1, "t": "ack", "eventId": evt["eventId"], "status": status, "reason": "backend unavailable"})
			if <-result {
				t.Fatalf("a %q ack must make Emit return false", status)
			}
			if c := fake.Counters(); c.Total != 1 {
				t.Errorf("counter = %+v", c)
			}
		})
	}
}

func TestMissingAckTimesOutAndReleasesTheStanza(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, 60*time.Millisecond)
	h.hello()
	start := time.Now()
	ok := fake.Inject(Event{Name: "revoke", Key: "revoke:c:1", Data: map[string]any{
		"chat": "5511900000002@s.whatsapp.net", "messageId": "M1", "timestamp": 1, "from": Participant{JID: "5511900000002@s.whatsapp.net"},
	}})
	if ok {
		t.Fatal("Emit returned true without a host ack")
	}
	if d := time.Since(start); d < 50*time.Millisecond || d > time.Second {
		t.Fatalf("timeout took %s", d)
	}
}

func TestShutdownReleasesWaitersWithoutAcknowledging(t *testing.T) {
	fake := NewFakeTransport(true)
	pr, pw := io.Pipe()
	out := &syncBuffer{}
	sess := NewSession(SessionConfig{Transport: fake, Out: out, Build: BuildInfo{Sidecar: "t", Whatsmeow: "t"}, AckTimeout: 30 * time.Second})
	done := make(chan error, 1)
	go func() { done <- sess.Run(context.Background(), pr) }()
	_, _ = pw.Write([]byte(`{"v":1,"t":"hello","from":"host","protocol":"ravi.whatsapp.transport","version":1}` + "\n"))
	result := make(chan bool, 1)
	go func() {
		result <- fake.Inject(Event{Name: "edit", Key: "edit:c:1", Data: map[string]any{
			"chat": "5511900000002@s.whatsapp.net", "messageId": "M1", "timestamp": 1, "from": Participant{JID: "5511900000002@s.whatsapp.net"}, "text": "x",
		}})
	}()
	for !strings.Contains(out.String(), `"ev":"edit"`) {
		time.Sleep(3 * time.Millisecond)
	}
	_ = pw.Close() // the host went away: a restart
	if ok := <-result; ok {
		t.Fatal("a waiter released by shutdown must not report acceptance")
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if !fake.Closed {
		t.Error("transport was not closed on shutdown")
	}
}

func TestMalformedAndForeignFramesDoNotKillTheSession(t *testing.T) {
	h := newHarness(t, NewFakeTransport(true), time.Second)
	h.hello()
	_, _ = h.in.Write([]byte("this is not json\n"))
	_, _ = h.in.Write([]byte(`{"v":9,"t":"req","id":"x","op":"status","args":{}}` + "\n"))
	_, _ = h.in.Write([]byte(`{"v":1,"t":"req","op":"status","args":{}}` + "\n"))
	_, _ = h.in.Write([]byte(`{"v":1,"t":"ack","eventId":"nope","status":"accepted"}` + "\n"))
	h.req("still-alive", "status", map[string]any{})
	if r := h.res("still-alive"); r["ok"] != true {
		t.Fatalf("session did not survive bad frames: %v", r)
	}
}

func TestPairingSurfacesCredentialsOnlyAsProtocolEvents(t *testing.T) {
	fake := NewFakeTransport(false)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("p1", "connect", map[string]any{})
	if r := h.res("p1"); errCode(r) != "not_paired" {
		t.Fatalf("connect before pairing: %v", r)
	}
	h.req("p2", "pair", map[string]any{"mode": "qr"})
	if r := h.res("p2"); r["ok"] != true {
		t.Fatalf("pair: %v", r)
	}
	h.wait(func(m map[string]any) bool { return m["ev"] == "pairing.qr" })
	fake.CompletePairing()
	h.wait(func(m map[string]any) bool { return m["ev"] == "pairing.success" })
	h.req("p3", "pair", map[string]any{"mode": "qr"})
	if r := h.res("p3"); errCode(r) != "already_paired" {
		t.Fatalf("pair when paired: %v", r)
	}
	h.req("p4", "status", map[string]any{})
	r := h.res("p4")
	res, _ := r["result"].(map[string]any)
	if res["paired"] != true || res["state"] != "connected" {
		t.Fatalf("status after pairing: %v", r)
	}
}

func TestSendsToOneChatKeepTheirOrder(t *testing.T) {
	fake := NewFakeTransport(true)
	h := newHarness(t, fake, time.Second)
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	var wg sync.WaitGroup
	for i := 0; i < 5; i++ {
		id := string(rune('a' + i))
		wg.Add(1)
		go func() {
			defer wg.Done()
			h.req("s-"+id, "sendText", map[string]any{"to": "5511900000002@s.whatsapp.net", "text": id})
		}()
	}
	wg.Wait()
	for i := 0; i < 5; i++ {
		h.res("s-" + string(rune('a'+i)))
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	if len(fake.Sent) != 5 {
		t.Fatalf("sent %d, want 5", len(fake.Sent))
	}
}
