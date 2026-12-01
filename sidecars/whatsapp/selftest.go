package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"
)

// runSelftest drives a scripted conversation (pair, connect, DM in, ack, reply out, undecryptable) through a real
// Session in front of the fake transport and prints every frame it wrote. It needs no network and no number.
func runSelftest(out io.Writer) error {
	fake := NewFakeTransport(true)
	pr, pw := io.Pipe()
	var buf syncBuffer
	sess := NewSession(SessionConfig{Transport: fake, Out: &buf, Log: nil, Build: BuildInfo{Sidecar: sidecarVersion, Whatsmeow: whatsmeowVersion()}, AckTimeout: 2 * time.Second})

	done := make(chan error, 1)
	go func() { done <- sess.Run(context.Background(), pr) }()

	send := func(v any) {
		b, _ := json.Marshal(v)
		_, _ = pw.Write(append(b, '\n'))
	}
	waitFor := func(substr string) error {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if strings.Contains(buf.String(), substr) {
				return nil
			}
			time.Sleep(5 * time.Millisecond)
		}
		return fmt.Errorf("selftest: timed out waiting for %q", substr)
	}

	send(map[string]any{"v": 1, "t": "hello", "from": "host", "protocol": ProtocolName, "version": 1})
	send(map[string]any{"v": 1, "t": "req", "id": "r1", "op": "connect", "args": map[string]any{}})
	if err := waitFor(`"id":"r1"`); err != nil {
		return err
	}
	accepted := make(chan bool, 1)
	go func() {
		accepted <- fake.Inject(Event{Name: "message", Key: "message:5511900000002@s.whatsapp.net:SELFTEST1", Data: map[string]any{
			"chat": "5511900000002@s.whatsapp.net", "messageId": "SELFTEST1", "timestamp": time.Now().UnixMilli(),
			"sender":  Participant{JID: "5511900000002@s.whatsapp.net", PN: "5511900000002@s.whatsapp.net"},
			"isGroup": false, "isFromMe": false, "addressingMode": "pn", "ingestMode": "realtime",
			"body": map[string]any{"type": "text", "text": "selftest"},
		}})
	}()
	if err := waitFor(`"ev":"message"`); err != nil {
		return err
	}
	send(map[string]any{"v": 1, "t": "ack", "eventId": firstEventID(buf.String()), "status": "accepted"})
	if ok := <-accepted; !ok {
		return fmt.Errorf("selftest: the event was not accepted after the host ack")
	}
	send(map[string]any{"v": 1, "t": "req", "id": "r2", "op": "sendText", "args": map[string]any{"to": "5511900000002@s.whatsapp.net", "text": "ok", "clientId": "c1"}})
	send(map[string]any{"v": 1, "t": "req", "id": "r3", "op": "sendMedia", "args": map[string]any{"to": "5511900000002@s.whatsapp.net", "kind": "image", "path": "/x", "mimeType": "image/jpeg"}})
	if err := waitFor(`"id":"r3"`); err != nil {
		return err
	}
	if err := waitFor(`"id":"r2"`); err != nil {
		return err
	}
	_ = pw.Close()
	if err := <-done; err != nil {
		return err
	}
	if _, err := out.Write(buf.Bytes()); err != nil {
		return err
	}
	// sendMedia is implemented: it must reach the transport and answer ok, never `unsupported`.
	if strings.Contains(buf.String(), `"code":"unsupported"`) {
		return fmt.Errorf("selftest: sendMedia answered unsupported")
	}
	fake.mu.Lock()
	media := len(fake.Media)
	fake.mu.Unlock()
	if media != 1 {
		return fmt.Errorf("selftest: sendMedia reached the transport %d times, want 1", media)
	}
	return nil
}

func firstEventID(s string) string {
	for _, line := range strings.Split(s, "\n") {
		if strings.Contains(line, `"t":"evt"`) && strings.Contains(line, `"ack":true`) {
			var f struct {
				EventID string `json:"eventId"`
			}
			if json.Unmarshal([]byte(line), &f) == nil {
				return f.EventID
			}
		}
	}
	return ""
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }
func (s *syncBuffer) Bytes() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]byte(nil), s.b.Bytes()...)
}
