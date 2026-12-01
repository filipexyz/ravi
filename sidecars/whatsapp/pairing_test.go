package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mau.fi/whatsmeow"
)

type fakePairingDriver struct {
	calls          []string
	connected      bool
	firstItemAfter time.Duration // zero: never delivers the first QR item
	itemEvent      string
	qr             chan whatsmeow.QRChannelItem
	itemDelivered  bool
	pairErr        error
	pairedBefore   bool // value of itemDelivered when PairPhone ran
}

func (f *fakePairingDriver) IsConnected() bool {
	f.calls = append(f.calls, "IsConnected")
	return f.connected
}
func (f *fakePairingDriver) Disconnect() {
	f.calls = append(f.calls, "Disconnect")
	f.connected = false
}
func (f *fakePairingDriver) GetQRChannel(ctx context.Context) (<-chan whatsmeow.QRChannelItem, error) {
	f.calls = append(f.calls, "GetQRChannel")
	f.qr = make(chan whatsmeow.QRChannelItem, 4)
	return f.qr, nil
}
func (f *fakePairingDriver) Connect() error {
	f.calls = append(f.calls, "Connect")
	f.connected = true
	if f.firstItemAfter > 0 {
		go func() {
			time.Sleep(f.firstItemAfter)
			f.itemDelivered = true
			ev := f.itemEvent
			if ev == "" {
				ev = whatsmeow.QRChannelEventCode
			}
			f.qr <- whatsmeow.QRChannelItem{Event: ev, Code: "IGNORED-QR"}
		}()
	}
	return nil
}
func (f *fakePairingDriver) PairPhone(ctx context.Context, phone string, push bool, ct whatsmeow.PairClientType, name string) (string, error) {
	f.calls = append(f.calls, "PairPhone")
	f.pairedBefore = f.itemDelivered
	if f.pairErr != nil {
		return "", f.pairErr
	}
	return "ABCD-EFGH", nil
}

func TestPairByCodeAsksForTheCodeOnlyAfterTheFirstQRItem(t *testing.T) {
	d := &fakePairingDriver{firstItemAfter: 30 * time.Millisecond}
	code, rest, err := pairByCode(context.Background(), d, "5511900000001", time.Second)
	if err != nil || code != "ABCD-EFGH" || rest == nil {
		t.Fatalf("code=%q rest=%v err=%v", code, rest, err)
	}
	if got := strings.Join(d.calls, ","); got != "IsConnected,GetQRChannel,Connect,PairPhone" {
		t.Fatalf("call order = %s", got)
	}
	if !d.pairedBefore {
		t.Fatal("PairPhone ran before the first QR item arrived")
	}
}

func TestPairByCodeDisconnectsAConnectedClientFirst(t *testing.T) {
	d := &fakePairingDriver{connected: true, firstItemAfter: time.Millisecond}
	if _, _, err := pairByCode(context.Background(), d, "5511900000001", time.Second); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(d.calls, ","); got != "IsConnected,Disconnect,GetQRChannel,Connect,PairPhone" {
		t.Fatalf("call order = %s", got)
	}
}

func TestPairByCodeGivesUpWhenTheConnectionNeverGetsReady(t *testing.T) {
	d := &fakePairingDriver{}
	_, _, err := pairByCode(context.Background(), d, "5511900000001", 40*time.Millisecond)
	var pe *ProtoError
	if !errors.As(err, &pe) || pe.Code != CodeTimeout || !pe.Retryable {
		t.Fatalf("err = %v", err)
	}
	for _, c := range d.calls {
		if c == "PairPhone" {
			t.Fatal("PairPhone ran without a ready connection")
		}
	}
	if d.calls[len(d.calls)-1] != "Disconnect" {
		t.Fatalf("a half-open connection was left behind: %v", d.calls)
	}
}

func TestPairByCodeRefusesAFirstItemThatIsNotACode(t *testing.T) {
	d := &fakePairingDriver{firstItemAfter: time.Millisecond, itemEvent: "timeout"}
	_, _, err := pairByCode(context.Background(), d, "5511900000001", time.Second)
	var pe *ProtoError
	if !errors.As(err, &pe) || pe.Code != CodeNotConnected {
		t.Fatalf("err = %v", err)
	}
}

func TestPairByCodeStopsWhenTheRequestIsCancelled(t *testing.T) {
	d := &fakePairingDriver{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, _, err := pairByCode(ctx, d, "5511900000001", time.Second)
	var pe *ProtoError
	if !errors.As(err, &pe) || pe.Code != CodeTimeout {
		t.Fatalf("err = %v", err)
	}
}
