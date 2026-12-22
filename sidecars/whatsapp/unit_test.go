package main

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
)

func TestMaskJID(t *testing.T) {
	cases := map[string]string{
		"5511987654321@s.whatsapp.net":    "55…21@s.whatsapp.net",
		"5511987654321:12@s.whatsapp.net": "55…21:12@s.whatsapp.net",
		"120363000000000001@g.us":         "12…01@g.us",
		"1234@lid":                        "****@lid",
		"nojid":                           "no…id",
	}
	for in, want := range cases {
		if got := maskJID(in); got != want {
			t.Errorf("maskJID(%q) = %q, want %q", in, got, want)
		}
		if strings.Contains(maskJID(in), "5511987654321") {
			t.Errorf("maskJID leaked the number for %q", in)
		}
	}
}

func TestWindowCounterSlidesAndKeepsTotal(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	c := newWindowCounter(func() time.Time { return now })
	c.Add()
	c.Add()
	now = now.Add(59 * time.Minute)
	c.Add()
	if s := c.Snapshot(); s.LastHour != 3 || s.Total != 3 {
		t.Fatalf("snapshot = %+v", s)
	}
	now = now.Add(2 * time.Minute) // the first two fall out of the window
	if s := c.Snapshot(); s.LastHour != 1 || s.Total != 3 {
		t.Fatalf("snapshot after sliding = %+v", s)
	}
}

func TestLineReaderHandlesLimitsAndLineEndings(t *testing.T) {
	long := strings.Repeat("a", 40)
	in := "one\r\n\n  \n" + long + "\ntwo\nlast-without-newline"
	r := NewLineReader(strings.NewReader(in), 24)
	var got []string
	tooLong := 0
	for {
		line, err := r.Next()
		if errors.Is(err, ErrLineTooLong) {
			tooLong++
			continue
		}
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, string(line))
	}
	if strings.Join(got, "|") != "one|two|last-without-newline" || tooLong != 1 {
		t.Fatalf("lines = %v tooLong = %d", got, tooLong)
	}
}

func TestLineWriterEmitsOneFramePerLineWithoutHTMLEscaping(t *testing.T) {
	var buf bytes.Buffer
	w := NewLineWriter(&buf)
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = w.Write(map[string]any{"t": "x", "text": "a <b> & c\nnext line"})
		}()
	}
	wg.Wait()
	lines := strings.Split(strings.TrimSuffix(buf.String(), "\n"), "\n")
	if len(lines) != 50 {
		t.Fatalf("expected 50 lines, got %d", len(lines))
	}
	for _, l := range lines {
		if !strings.Contains(l, `a <b> & c\nnext line`) {
			t.Fatalf("frame mangled: %q", l)
		}
	}
}

func TestChatQueuesRunOneKeyInSubmissionOrderAndKeysInParallel(t *testing.T) {
	var q chatQueues
	var mu sync.Mutex
	var order []int
	release := make(chan struct{})
	started := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(5)
	// The first task of "a" blocks; the next ones were submitted after it and must wait their turn.
	q.Submit("a", func() {
		defer wg.Done()
		close(started)
		<-release
		mu.Lock()
		order = append(order, 1)
		mu.Unlock()
	})
	<-started
	for i := 2; i <= 4; i++ {
		i := i
		q.Submit("a", func() { defer wg.Done(); mu.Lock(); order = append(order, i); mu.Unlock() })
	}
	// Another key is not held up by "a".
	other := make(chan struct{})
	q.Submit("b", func() { defer wg.Done(); close(other) })
	select {
	case <-other:
	case <-time.After(time.Second):
		t.Fatal("a blocked chat held up another chat")
	}
	close(release)
	wg.Wait()
	mu.Lock()
	got := append([]int(nil), order...)
	mu.Unlock()
	if len(got) != 4 || got[0] != 1 || got[1] != 2 || got[2] != 3 || got[3] != 4 {
		t.Fatalf("order = %v, want 1 2 3 4", got)
	}
	deadline := time.Now().Add(time.Second)
	for {
		q.mu.Lock()
		n := len(q.m)
		q.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("queue entries leaked: %d", n)
		}
		time.Sleep(2 * time.Millisecond)
	}
}

func TestChatOrderKey(t *testing.T) {
	cases := []struct {
		op, args, want string
	}{
		{"sendText", `{"to":"5511900000002@s.whatsapp.net","text":"x"}`, "5511900000002@s.whatsapp.net"},
		{"sendReaction", `{"chat":"120363000000000001@g.us","messageId":"M","emoji":"x"}`, "120363000000000001@g.us"},
		{"editMessage", `{"chat":"c@s.whatsapp.net"}`, "c@s.whatsapp.net"},
		{"setTyping", `{"chat":"c@s.whatsapp.net","state":"composing"}`, ""},
		{"markRead", `{"chat":"c@s.whatsapp.net"}`, ""},
		{"status", `{}`, ""},
		{"sendText", `not json`, ""},
		{"sendText", `{}`, ""},
		// The device suffix does not split one chat into two queues.
		{"sendText", `{"to":"5511900000002:12@s.whatsapp.net","text":"x"}`, "5511900000002@s.whatsapp.net"},
		{"sendReaction", `{"chat":"100000000000002:3@lid","messageId":"M","emoji":"x"}`, "100000000000002@lid"},
		{"sendText", `{"to":"120363000000000001@g.us","text":"x"}`, "120363000000000001@g.us"},
	}
	for _, c := range cases {
		if got := chatOrderKey(c.op, []byte(c.args)); got != c.want {
			t.Errorf("chatOrderKey(%s, %s) = %q, want %q", c.op, c.args, got, c.want)
		}
	}
}

func TestChatQueuesRefuseBeyondTheLimitWithoutQueueing(t *testing.T) {
	q := chatQueues{max: 2}
	release := make(chan struct{})
	started := make(chan struct{})
	var ran sync.WaitGroup
	ran.Add(3)
	task := func() { defer ran.Done(); <-release }
	if !q.Submit("a", func() { close(started); task() }) {
		t.Fatal("first submit refused")
	}
	<-started // running, so it no longer counts as waiting
	if !q.Submit("a", task) || !q.Submit("a", task) {
		t.Fatal("two waiting tasks fit the limit of 2")
	}
	if q.Submit("a", func() { t.Error("a refused task must never run") }) {
		t.Fatal("third waiting task should have been refused")
	}
	if !q.Submit("b", func() {}) {
		t.Fatal("another chat has its own limit")
	}
	close(release)
	ran.Wait()
	if q.limit() != 2 || (&chatQueues{}).limit() != maxQueuedPerChat {
		t.Fatalf("limits: %d and %d", q.limit(), (&chatQueues{}).limit())
	}
}

func TestFailPairingOnlyResetsAPairingState(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StatePairing, sink: sink}
	tr.failPairing("pairing failed")
	if tr.state() != StateDisconnected {
		t.Fatalf("state = %s", tr.state())
	}
	if len(sink.events) != 1 || sink.events[0].Name != "connection" {
		t.Fatalf("events = %+v", sink.events)
	}
	tr = &WMTransport{st: StateConnected, sink: sink}
	tr.failPairing("pairing failed")
	if tr.state() != StateConnected || len(sink.events) != 1 {
		t.Fatalf("a connected session must not be touched: %s, %d events", tr.state(), len(sink.events))
	}
}

type recordingSink struct {
	mu     sync.Mutex
	events []Event
}

func (r *recordingSink) Emit(ev Event) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, ev)
	return true
}

func TestQRWindowExpiringReturnsAnUnpairedInstanceToDisconnected(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StatePairing, sink: sink}
	ch := make(chan whatsmeow.QRChannelItem, 3)
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "QR-1", Timeout: time.Minute}
	ch <- whatsmeow.QRChannelTimeout
	close(ch)
	tr.pumpQR(ch, true)
	if tr.state() != StateDisconnected {
		t.Fatalf("state after the QR window expired = %s, want disconnected", tr.state())
	}
	var names []string
	for _, e := range sink.events {
		names = append(names, e.Name)
	}
	if strings.Join(names, ",") != "pairing.qr,pairing.failed,connection" {
		t.Fatalf("events = %v", names)
	}
}

func TestPairingFailureFromTheQRChannelKeepsAPairedInstanceAlone(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StateConnected, sink: sink}
	ch := make(chan whatsmeow.QRChannelItem, 1)
	ch <- whatsmeow.QRChannelTimeout
	close(ch)
	tr.pumpQR(ch, false)
	if tr.state() != StateConnected {
		t.Fatalf("a connected instance must not change state, got %s", tr.state())
	}
}

func TestDisconnectedEventDependsOnWhetherTheInstanceIsPaired(t *testing.T) {
	jid := types.JID{User: "5511900000001", Server: types.DefaultUserServer, Device: 12}
	cases := []struct {
		name string
		cli  *whatsmeow.Client
		want ConnState
	}{
		{"unpaired", &whatsmeow.Client{Store: &store.Device{}}, StateDisconnected},
		{"paired", &whatsmeow.Client{Store: &store.Device{ID: &jid}}, StateReconnecting},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			tr := &WMTransport{cli: c.cli, st: StateConnected, sink: &recordingSink{}}
			if !tr.handle(&events.Disconnected{}) {
				t.Fatal("handler must report success")
			}
			if tr.state() != c.want {
				t.Fatalf("state = %s, want %s", tr.state(), c.want)
			}
		})
	}
}

func TestAfterARefusalTheChatStaysRefusedUntilItsQueueDrains(t *testing.T) {
	q := chatQueues{max: 2}
	gate1, gate2 := make(chan struct{}), make(chan struct{})
	started1, started2 := make(chan struct{}), make(chan struct{})
	var done sync.WaitGroup
	done.Add(3)
	q.Submit("a", func() { defer done.Done(); close(started1); <-gate1 })
	<-started1
	q.Submit("a", func() { defer done.Done(); close(started2); <-gate2 })
	q.Submit("a", func() { defer done.Done() })
	if q.Submit("a", func() { t.Error("refused task ran") }) {
		t.Fatal("the overflow request should be refused")
	}
	close(gate1)
	<-started2 // one slot is free now: one task waits, one runs
	if q.Submit("a", func() { t.Error("a request written behind the refused one ran ahead of it") }) {
		t.Fatal("a request behind a refused one must be refused while the queue is draining")
	}
	close(gate2)
	done.Wait()
	deadline := time.Now().Add(time.Second)
	for {
		q.mu.Lock()
		n := len(q.m)
		q.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("queue entry leaked")
		}
		time.Sleep(2 * time.Millisecond)
	}
	ran := make(chan struct{})
	if !q.Submit("a", func() { close(ran) }) {
		t.Fatal("the chat must accept requests again once its queue drained")
	}
	<-ran
}
