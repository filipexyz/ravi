package main

import (
	"context"
	"time"

	"go.mau.fi/whatsmeow"
)

// pairingDriver is the part of *whatsmeow.Client that pairing by code touches, so the order of calls can be tested.
type pairingDriver interface {
	IsConnected() bool
	Disconnect()
	GetQRChannel(ctx context.Context) (<-chan whatsmeow.QRChannelItem, error)
	Connect() error
	PairPhone(ctx context.Context, phone string, showPushNotification bool, clientType whatsmeow.PairClientType, clientDisplayName string) (string, error)
}

// pairByCode follows whatsmeow's documented order: open the QR channel, connect, wait for the first QR item (which
// proves the websocket is ready; the QR itself is ignored), and only then ask for the pairing code. It returns the code
// and the rest of the QR channel, which the caller must keep draining.
func pairByCode(ctx context.Context, d pairingDriver, phone string, firstItemWait time.Duration) (string, <-chan whatsmeow.QRChannelItem, error) {
	if d.IsConnected() {
		d.Disconnect()
	}
	qr, err := d.GetQRChannel(context.Background()) // outlives this request
	if err != nil {
		return "", nil, newErr(CodeInternal, true, "qr channel: %v", err)
	}
	if err := d.Connect(); err != nil {
		return "", nil, newErr(CodeNotConnected, true, "connect for pairing failed: %v", err)
	}
	timer := time.NewTimer(firstItemWait)
	defer timer.Stop()
	select {
	case item, ok := <-qr:
		if !ok || item.Event != whatsmeow.QRChannelEventCode {
			d.Disconnect()
			return "", nil, newErr(CodeNotConnected, true, "the connection was not ready for pairing")
		}
	case <-ctx.Done():
		d.Disconnect()
		return "", nil, newErr(CodeTimeout, true, "pairing request cancelled before the connection was ready")
	case <-timer.C:
		d.Disconnect()
		return "", nil, newErr(CodeTimeout, true, "the connection was not ready for pairing in %s", firstItemWait)
	}
	code, err := d.PairPhone(ctx, phone, true, whatsmeow.PairClientChrome, "Chrome (Linux)")
	if err != nil {
		return "", nil, newErr(CodeInternal, true, "pairing code: %v", err)
	}
	return code, qr, nil
}
