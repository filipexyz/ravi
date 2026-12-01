package main

import (
	"context"
	"os"
	"sync"
	"time"
)

// FakeTransport is an in-memory Transport. Tests and `--selftest` drive the protocol with it; no network is involved.
type FakeTransport struct {
	mu      sync.Mutex
	sink    EventSink
	state   ConnState
	paired  bool
	jid     string
	und     *windowCounter
	clients map[string]Sent
	seq     int

	Sent   []SendTextArgs
	Typing []TypingArgs
	Reads  []MarkReadArgs
	Closed bool
	// Groups answers groupInfo; GroupErr, when set, is returned instead.
	Groups     map[string]GroupInfoResult
	GroupErr   error
	GroupAsked []string

	Reactions []ReactionArgs
	Edits     []EditArgs
	Deletes   []DeleteArgs
	Media     []SendMediaArgs
	Admin     []GroupAdminArgs
	Downloads []DownloadMediaArgs
	// ActionErr, when set, is returned by reaction, edit and delete.
	ActionErr   error
	ConnectErr  error
	SendErr     error
	PairStarted []PairArgs
	// OnClose runs at the start of Close, before the transport is marked closed (tests use it to check ordering).
	OnClose func()
	// SendGate runs inside SendText before it records the message (tests use it to hold a send back).
	SendGate func(SendTextArgs)
}

func NewFakeTransport(paired bool) *FakeTransport {
	f := &FakeTransport{state: StateDisconnected, paired: paired, und: newWindowCounter(nil), clients: map[string]Sent{}}
	if paired {
		f.jid = "5511900000001:12@s.whatsapp.net"
	}
	return f
}

func (f *FakeTransport) Bind(sink EventSink) { f.mu.Lock(); f.sink = sink; f.mu.Unlock() }

// Inject emits an event as if WhatsApp had delivered it, and reports whether the host accepted it.
func (f *FakeTransport) Inject(ev Event) bool {
	f.mu.Lock()
	sink := f.sink
	f.mu.Unlock()
	if ev.Name == "undecryptable" {
		f.und.Add()
	}
	return sink.Emit(ev)
}

func (f *FakeTransport) Counters() Counters { return f.und.Snapshot() }

func (f *FakeTransport) Connect(ctx context.Context) (ConnState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ConnectErr != nil {
		return f.state, f.ConnectErr
	}
	if !f.paired {
		return f.state, newErr(CodeNotPaired, false, "pair this instance before connecting")
	}
	f.state = StateConnected
	return f.state, nil
}

func (f *FakeTransport) Pair(ctx context.Context, a PairArgs) error {
	f.mu.Lock()
	if f.paired {
		f.mu.Unlock()
		return newErr(CodeAlreadyPaired, false, "this instance is already paired")
	}
	f.PairStarted = append(f.PairStarted, a)
	f.state = StatePairing
	sink := f.sink
	f.mu.Unlock()
	if a.Mode == "qr" {
		go sink.Emit(Event{Name: "pairing.qr", Data: map[string]any{"code": "FAKE-QR-PAYLOAD", "expiresAt": time.Now().Add(20 * time.Second).UnixMilli()}})
	} else {
		go sink.Emit(Event{Name: "pairing.code", Data: map[string]any{"code": "ABCD-EFGH", "phone": a.Phone, "expiresAt": time.Now().Add(pairingCodeWindow).UnixMilli()}})
	}
	return nil
}

// CompletePairing simulates the phone confirming the link.
func (f *FakeTransport) CompletePairing() {
	f.mu.Lock()
	f.paired, f.state, f.jid = true, StateConnected, "5511900000001:12@s.whatsapp.net"
	sink := f.sink
	f.mu.Unlock()
	sink.Emit(Event{Name: "pairing.success", Data: map[string]any{"jid": "5511900000001:12@s.whatsapp.net"}})
	sink.Emit(Event{Name: "connection", Data: map[string]any{"state": "connected", "jid": "5511900000001:12@s.whatsapp.net"}})
}

func (f *FakeTransport) Logout(ctx context.Context) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.paired, f.state, f.jid = false, StateLoggedOut, ""
	return nil
}

func (f *FakeTransport) Status() StatusResult {
	f.mu.Lock()
	defer f.mu.Unlock()
	return StatusResult{State: f.state, JID: f.jid, Paired: f.paired, Undecryptable: f.und.Snapshot()}
}

func (f *FakeTransport) SendText(ctx context.Context, a SendTextArgs) (Sent, error) {
	f.mu.Lock()
	gate := f.SendGate
	f.mu.Unlock()
	if gate != nil {
		gate(a)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.SendErr != nil {
		return Sent{}, f.SendErr
	}
	if f.state != StateConnected {
		return Sent{}, newErr(CodeNotConnected, true, "client is not connected")
	}
	if a.ClientID != "" {
		if prev, ok := f.clients[a.ClientID]; ok {
			return prev, nil
		}
	}
	f.seq++
	out := Sent{MessageID: "FAKE" + string(rune('A'+f.seq)), Timestamp: 1796070101000 + int64(f.seq)}
	f.Sent = append(f.Sent, a)
	if a.ClientID != "" {
		f.clients[a.ClientID] = out
	}
	return out, nil
}

func (f *FakeTransport) SetTyping(ctx context.Context, a TypingArgs) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Typing = append(f.Typing, a)
	return nil
}

func (f *FakeTransport) MarkRead(ctx context.Context, a MarkReadArgs) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Reads = append(f.Reads, a)
	return nil
}

func (f *FakeTransport) GroupInfo(ctx context.Context, a GroupInfoArgs) (GroupInfoResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.GroupAsked = append(f.GroupAsked, a.Group)
	if f.GroupErr != nil {
		return GroupInfoResult{}, f.GroupErr
	}
	if f.state != StateConnected {
		return GroupInfoResult{}, newErr(CodeNotConnected, true, "client is not connected")
	}
	g, ok := f.Groups[a.Group]
	if !ok {
		return GroupInfoResult{}, newErr(CodeInvalidArgs, false, "group not found or this account is not a member")
	}
	return g, nil
}

func (f *FakeTransport) action(record func()) (Sent, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ActionErr != nil {
		return Sent{}, f.ActionErr
	}
	if f.state != StateConnected {
		return Sent{}, newErr(CodeNotConnected, true, "client is not connected")
	}
	record()
	f.seq++
	return Sent{MessageID: "FAKE" + string(rune('A'+f.seq)), Timestamp: 1796070101000 + int64(f.seq)}, nil
}

func (f *FakeTransport) SendReaction(ctx context.Context, a ReactionArgs) (Sent, error) {
	return f.action(func() { f.Reactions = append(f.Reactions, a) })
}

func (f *FakeTransport) EditMessage(ctx context.Context, a EditArgs) (Sent, error) {
	return f.action(func() { f.Edits = append(f.Edits, a) })
}

func (f *FakeTransport) DeleteMessage(ctx context.Context, a DeleteArgs) error {
	_, err := f.action(func() { f.Deletes = append(f.Deletes, a) })
	return err
}

func (f *FakeTransport) SendMedia(ctx context.Context, a SendMediaArgs) (Sent, error) {
	f.mu.Lock()
	if a.ClientID != "" {
		if prev, ok := f.clients[a.ClientID]; ok {
			f.mu.Unlock()
			return prev, nil
		}
	}
	f.mu.Unlock()
	out, err := f.action(func() { f.Media = append(f.Media, a) })
	if err == nil && a.ClientID != "" {
		f.mu.Lock()
		f.clients[a.ClientID] = out
		f.mu.Unlock()
	}
	return out, err
}

// DownloadMedia writes a small file at the destination, as the real transport does.
func (f *FakeTransport) DownloadMedia(ctx context.Context, a DownloadMediaArgs) (DownloadResult, error) {
	_, err := f.action(func() { f.Downloads = append(f.Downloads, a) })
	if err != nil {
		return DownloadResult{}, err
	}
	body := []byte("FAKE-MEDIA")
	if err := os.WriteFile(a.DestPath, body, 0o600); err != nil {
		return DownloadResult{}, newErr(CodeInvalidArgs, false, "destPath cannot be written")
	}
	return DownloadResult{Path: a.DestPath, Bytes: int64(len(body)), MimeType: "image/jpeg"}, nil
}

func (f *FakeTransport) GroupAdmin(ctx context.Context, a GroupAdminArgs) (GroupAdminResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.ActionErr != nil {
		return GroupAdminResult{}, f.ActionErr
	}
	if f.state != StateConnected {
		return GroupAdminResult{}, newErr(CodeNotConnected, true, "client is not connected")
	}
	f.Admin = append(f.Admin, a)
	out := GroupAdminResult{Group: a.Group}
	if a.Action == "create" {
		out.Group = "120363000000000777@g.us"
	}
	if a.Action == "invite" {
		out.InviteLink = "https://chat.whatsapp.com/FAKEINVITECODE1"
	}
	return out, nil
}

func (f *FakeTransport) Close() {
	f.mu.Lock()
	hook := f.OnClose
	f.mu.Unlock()
	if hook != nil {
		hook()
	}
	f.mu.Lock()
	f.Closed = true
	f.mu.Unlock()
}
