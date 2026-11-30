package main

import (
	"strings"
	"sync"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
)

// The host follows the contract after a `rate_limited`: it waits for the `res` of the last outstanding request and then
// resends. The `res` is written by the function the task returns, so "the host sees the last res" is that moment.

func TestAResendAtTheLastResIsAccepted(t *testing.T) {
	for i := 0; i < 200; i++ {
		q := chatQueues{max: 1}
		gate := make(chan struct{})
		started := make(chan struct{})
		var resendResult submitResult
		var wg sync.WaitGroup
		wg.Add(1)
		q.SubmitTask("a", func() func() { close(started); <-gate; return nil })
		<-started
		q.SubmitTask("a", func() func() {
			return func() { // the last outstanding res: the host reads it and resends R1 at once
				resendResult = q.SubmitTask("a", func() func() { return nil })
				wg.Done()
			}
		})
		if got := q.SubmitTask("a", func() func() { return nil }); got != submitRefusedFull { // R1 overflows
			t.Fatalf("overflow result = %d, want refused-full", got)
		}
		close(gate)
		wg.Wait()
		if resendResult != submitted {
			t.Fatalf("run %d: a resend made at the last res was refused again (%d)", i, resendResult)
		}
	}
}

func TestResendsPipelinedAtTheLastResKeepTheirOrder(t *testing.T) {
	for i := 0; i < 200; i++ {
		q := chatQueues{max: 2}
		gate := make(chan struct{})
		started := make(chan struct{})
		var mu sync.Mutex
		var order []string
		var done sync.WaitGroup
		done.Add(2)
		record := func(name string) {
			mu.Lock()
			order = append(order, name)
			mu.Unlock()
		}
		var results [2]submitResult
		var resent sync.WaitGroup
		resent.Add(1)
		q.SubmitTask("a", func() func() { close(started); <-gate; return nil })
		<-started
		q.SubmitTask("a", func() func() { return nil }) // waits
		q.SubmitTask("a", func() func() {
			return func() {
				for n, name := range []string{"R1", "R2"} { // pipelined: no wait between the two
					results[n] = q.SubmitTask("a", func() func() { record(name); done.Done(); return nil })
				}
				resent.Done()
			}
		})
		if got := q.SubmitTask("a", func() func() { return nil }); got != submitRefusedFull { // breaks the window
			t.Fatalf("overflow result = %d, want refused-full", got)
		}
		close(gate)
		resent.Wait()
		if results[0] != submitted || results[1] != submitted {
			t.Fatalf("run %d: resends = %v, want both accepted", i, results)
		}
		done.Wait()
		if got := strings.Join(order, ","); got != "R1,R2" {
			t.Fatalf("run %d: ran as %s, want R1,R2", i, got)
		}
	}
}

func TestTheLastResOfAChatGoesOutAfterItsQueueDrained(t *testing.T) {
	q := chatQueues{max: 1}
	gate := make(chan struct{})
	started := make(chan struct{})
	entries := func() int { q.mu.Lock(); defer q.mu.Unlock(); return len(q.m) }
	var seen []int
	var done sync.WaitGroup
	done.Add(2)
	q.SubmitTask("a", func() func() {
		close(started)
		<-gate
		return func() { seen = append(seen, entries()); done.Done() } // a task still waits: the entry must still be there
	})
	<-started
	q.SubmitTask("a", func() func() {
		return func() { seen = append(seen, entries()); done.Done() } // nothing waits: entry (and refusal) gone
	})
	if got := q.SubmitTask("a", func() func() { return nil }); got != submitRefusedFull {
		t.Fatalf("overflow = %d", got)
	}
	close(gate)
	done.Wait()
	if len(seen) != 2 || seen[0] != 1 || seen[1] != 0 {
		t.Fatalf("queue entries seen when each res went out = %v, want [1 0]", seen)
	}
}

func TestSubmitTaskSaysWhyItRefused(t *testing.T) {
	q := chatQueues{max: 1}
	gate := make(chan struct{})
	started := make(chan struct{})
	var ran sync.WaitGroup
	ran.Add(2)
	q.SubmitTask("a", func() func() { defer ran.Done(); close(started); <-gate; return nil })
	<-started
	q.SubmitTask("a", func() func() { defer ran.Done(); return nil })
	if got := q.SubmitTask("a", func() func() { t.Error("refused task ran"); return nil }); got != submitRefusedFull {
		t.Fatalf("first refusal = %d, want refused-full", got)
	}
	if got := q.SubmitTask("a", func() func() { t.Error("refused task ran"); return nil }); got != submitRefusedDraining {
		t.Fatalf("second refusal = %d, want refused-draining", got)
	}
	close(gate)
	ran.Wait()
}

// End to end: the answer to the request that broke the window names the limit, the next one says the chat is refusing
// until it drains, and a request written right after the last res is accepted and runs.
func TestRefusalReasonsAndResendAfterTheLastRes(t *testing.T) {
	fake := NewFakeTransport(true)
	gate := make(chan struct{})
	started := make(chan struct{}, 1)
	fake.SendGate = func(a SendTextArgs) {
		if a.Text == "hold" {
			started <- struct{}{}
			<-gate
		}
	}
	h := newHarnessWith(t, fake, time.Second, func(s *Session) { s.queues.max = 2 })
	h.hello()
	h.req("c", "connect", map[string]any{})
	h.res("c")
	const chat = "5511900000003@s.whatsapp.net"
	h.req("r0", "sendText", map[string]any{"to": chat, "text": "hold"})
	<-started
	h.req("r1", "sendText", map[string]any{"to": chat, "text": "1"})
	h.req("r2", "sendText", map[string]any{"to": chat, "text": "2"})
	h.req("r3", "sendText", map[string]any{"to": chat, "text": "3"})
	h.req("r4", "sendText", map[string]any{"to": chat, "text": "4"})
	full := errMessage(h.res("r3"))
	if !strings.Contains(full, "already has 2 requests waiting") {
		t.Fatalf("queue-full message = %q", full)
	}
	draining := errMessage(h.res("r4"))
	if !strings.Contains(draining, "refusing until its queue drains") {
		t.Fatalf("draining message = %q", draining)
	}
	close(gate)
	for _, id := range []string{"r0", "r1", "r2"} {
		if r := h.res(id); r["ok"] != true {
			t.Fatalf("%s: %v", id, r)
		}
	}
	// The host has read the last res; it resends r3 and r4 at once, in order.
	h.req("r3b", "sendText", map[string]any{"to": chat, "text": "3"})
	h.req("r4b", "sendText", map[string]any{"to": chat, "text": "4"})
	for _, id := range []string{"r3b", "r4b"} {
		if r := h.res(id); r["ok"] != true {
			t.Fatalf("resend %s was refused: %v", id, r)
		}
	}
	fake.mu.Lock()
	defer fake.mu.Unlock()
	var got []string
	for _, s := range fake.Sent {
		if s.To == chat {
			got = append(got, s.Text)
		}
	}
	if strings.Join(got, ",") != "hold,1,2,3,4" {
		t.Fatalf("sends ran as %v, want hold,1,2,3,4", got)
	}
}

func errMessage(r map[string]any) string {
	e, _ := r["error"].(map[string]any)
	m, _ := e["message"].(string)
	return m
}

// An item that ends nothing (passkey step, then a fresh code) must not move the state; only the channel closing does.

func TestPasskeyItemsDoNotEndThePairingUntilTheChannelCloses(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StatePairing, sink: sink}
	ch := make(chan whatsmeow.QRChannelItem)
	finished := make(chan struct{})
	go func() { tr.pumpQR(ch, true); close(finished) }()

	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventPasskeyRequest}
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "QR-2", Timeout: time.Minute}
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventError, Error: errTest("passkey step failed")}
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "QR-3", Timeout: time.Minute}
	// The pump handled all four (the channel is unbuffered), so the state it left is the state while codes continue.
	if got := tr.state(); got != StatePairing {
		t.Fatalf("state while the channel is still open = %s, want pairing", got)
	}
	ch <- whatsmeow.QRChannelTimeout
	close(ch)
	<-finished
	if got := tr.state(); got != StateDisconnected {
		t.Fatalf("state after the timeout = %s, want disconnected", got)
	}
	var names []string
	for _, e := range sink.events {
		names = append(names, e.Name)
	}
	want := "pairing.failed,pairing.qr,pairing.failed,pairing.qr,pairing.failed,connection"
	if strings.Join(names, ",") != want {
		t.Fatalf("events = %v, want %s", names, want)
	}
}

func TestAChannelThatClosesWithoutSuccessReturnsToDisconnected(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StatePairing, sink: sink}
	ch := make(chan whatsmeow.QRChannelItem, 1)
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "QR-1", Timeout: time.Minute}
	close(ch)
	tr.pumpQR(ch, true)
	if got := tr.state(); got != StateDisconnected {
		t.Fatalf("state = %s, want disconnected", got)
	}
}

func TestASuccessfulPairingIsNotResetWhenTheChannelCloses(t *testing.T) {
	sink := &recordingSink{}
	tr := &WMTransport{st: StatePairing, sink: sink}
	ch := make(chan whatsmeow.QRChannelItem, 2)
	ch <- whatsmeow.QRChannelItem{Event: whatsmeow.QRChannelEventCode, Code: "QR-1", Timeout: time.Minute}
	ch <- whatsmeow.QRChannelSuccess
	close(ch)
	tr.pumpQR(ch, true)
	if got := tr.state(); got != StatePairing {
		t.Fatalf("a paired instance is moved on by the PairSuccess event, not reset by the pump: state = %s", got)
	}
}

type errTest string

func (e errTest) Error() string { return string(e) }
