package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"go.mau.fi/whatsmeow"
	"go.mau.fi/whatsmeow/proto/waE2E"
	"go.mau.fi/whatsmeow/store"
	"go.mau.fi/whatsmeow/store/sqlstore"
	"go.mau.fi/whatsmeow/types"
	"go.mau.fi/whatsmeow/types/events"
	waLog "go.mau.fi/whatsmeow/util/log"
	"google.golang.org/protobuf/proto"
	_ "modernc.org/sqlite" // pure Go driver: no cgo, so the sidecar cross-compiles to every release target
)

// pairingCodeWindow is how long a pairing code can be typed on the phone. whatsmeow emits QR codes for 60 s plus
// 5 x 20 s and then closes the pairing websocket (qrchan.go), so the code is good for about 160 s.
const pairingCodeWindow = 160 * time.Second

// WMConfig configures the whatsmeow-backed transport.
type WMConfig struct {
	DeviceDB string // credential: the Signal keys live here
	// MediaDir, when set, is the only place sendMedia reads from and downloadMedia writes to (the host passes the
	// instance's media directory, mode 0700). Empty means no restriction, which only tests and the selftest use.
	MediaDir string
	Version  string
	Log      *Logger
}

// WMTransport implements Transport on top of whatsmeow.
//
// Ack semantics (verified by reading whatsmeow at the pinned version, see README): SynchronousAck holds the stanza
// ack until every event handler returned, and a handler that returns false leaves the stanza unacknowledged so
// WhatsApp redelivers it. EnableDecryptedEventBuffer keeps the plaintext until a handler succeeds, so a redelivery
// re-dispatches instead of failing on a ratchet that already moved.
type WMTransport struct {
	cfg  WMConfig
	db   *sql.DB
	cli  *whatsmeow.Client
	log  *Logger
	und  *windowCounter
	mu   sync.Mutex
	sink EventSink
	st   ConnState

	clientSent map[string]sentEntry
	// sentAt remembers when this process sent a message, so an edit past WhatsApp's window is refused up front.
	sentAt map[string]time.Time
}

type sentEntry struct {
	Sent
	at time.Time
}

func NewWMTransport(ctx context.Context, cfg WMConfig) (*WMTransport, error) {
	dir := filepath.Dir(cfg.DeviceDB)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating state directory: %w", err)
	}
	// Create the file with 0600 before SQLite does, so the keys are never world-readable, even briefly.
	if f, err := os.OpenFile(cfg.DeviceDB, os.O_RDWR|os.O_CREATE, 0o600); err == nil {
		_ = f.Close()
	} else {
		return nil, fmt.Errorf("creating device database: %w", err)
	}
	_ = os.Chmod(cfg.DeviceDB, 0o600)

	q := url.Values{}
	q.Add("_pragma", "foreign_keys(1)")
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "busy_timeout(10000)")
	db, err := sql.Open("sqlite", "file:"+cfg.DeviceDB+"?"+q.Encode())
	if err != nil {
		return nil, fmt.Errorf("opening device database: %w", err)
	}
	db.SetMaxOpenConns(1) // whatsmeow's sqlstore expects serialised access on SQLite
	wl := &waLogger{log: cfg.Log, module: "wm"}
	container := sqlstore.NewWithDB(db, "sqlite3", wl)
	if err := container.Upgrade(ctx); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("upgrading device database: %w", err)
	}
	for _, suffix := range []string{"-wal", "-shm"} {
		_ = os.Chmod(cfg.DeviceDB+suffix, 0o600)
	}
	device, err := container.GetFirstDevice(ctx)
	if err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("loading device: %w", err)
	}
	store.DeviceProps.Os = proto.String("Ravi")

	cli := whatsmeow.NewClient(device, wl)
	cli.SynchronousAck = true
	cli.EnableDecryptedEventBuffer = true
	cli.EnableAutoReconnect = true
	cli.ManualHistorySyncDownload = true // history sync stays off in this slice

	t := &WMTransport{cfg: cfg, db: db, cli: cli, log: cfg.Log, und: newWindowCounter(nil), st: StateDisconnected, clientSent: map[string]sentEntry{}}
	cli.AddEventHandlerWithSuccessStatus(t.handle)
	return t, nil
}

func (t *WMTransport) Bind(sink EventSink) { t.mu.Lock(); t.sink = sink; t.mu.Unlock() }

func (t *WMTransport) emit(name, key string, data any) bool {
	t.mu.Lock()
	sink := t.sink
	t.mu.Unlock()
	if sink == nil {
		return false
	}
	return sink.Emit(Event{Name: name, Key: key, Data: data})
}

func (t *WMTransport) setState(st ConnState, reason string) {
	t.mu.Lock()
	t.st = st
	t.mu.Unlock()
	data := map[string]any{"state": st}
	if reason != "" {
		data["reason"] = reason
	}
	if id := t.pairedJID(); id != "" {
		data["jid"] = id
	}
	t.emit("connection", "", data)
}

// pairedJID is the paired account's JID, or "" when this instance has no pairing (or no client yet, in tests).
func (t *WMTransport) pairedJID() string {
	if t.cli == nil || t.cli.Store == nil || t.cli.Store.ID == nil {
		return ""
	}
	return t.cli.Store.ID.String()
}

// failPairing returns a failed pairing attempt to `disconnected`, so status does not keep saying `pairing`.
func (t *WMTransport) failPairing(reason string) {
	if t.state() == StatePairing {
		t.setState(StateDisconnected, reason)
	}
}

func (t *WMTransport) state() ConnState { t.mu.Lock(); defer t.mu.Unlock(); return t.st }

func (t *WMTransport) Connect(ctx context.Context) (ConnState, error) {
	if t.cli.Store.ID == nil {
		return t.state(), newErr(CodeNotPaired, false, "pair this instance before connecting")
	}
	if t.cli.IsConnected() {
		return t.state(), nil
	}
	t.mu.Lock()
	t.st = StateConnecting
	t.mu.Unlock()
	if err := t.cli.Connect(); err != nil {
		t.mu.Lock()
		t.st = StateFailed
		t.mu.Unlock()
		return StateFailed, newErr(CodeNotConnected, true, "connect failed: %v", err)
	}
	return t.state(), nil
}

func (t *WMTransport) Pair(ctx context.Context, a PairArgs) error {
	if t.cli.Store.ID != nil {
		return newErr(CodeAlreadyPaired, false, "this instance is already paired")
	}
	t.mu.Lock()
	t.st = StatePairing
	t.mu.Unlock()
	switch a.Mode {
	case "qr":
		if t.cli.IsConnected() {
			t.cli.Disconnect()
		}
		qr, err := t.cli.GetQRChannel(context.Background()) // outlives this request
		if err != nil {
			t.failPairing("pairing failed")
			return newErr(CodeInternal, true, "qr channel: %v", err)
		}
		if err := t.cli.Connect(); err != nil {
			t.failPairing("pairing failed")
			return newErr(CodeNotConnected, true, "connect for pairing failed: %v", err)
		}
		go t.pumpQR(qr, true)
	case "code":
		code, rest, err := pairByCode(ctx, t.cli, a.Phone, 30*time.Second)
		if err != nil {
			t.failPairing("pairing failed")
			return err
		}
		go t.pumpQR(rest, false) // keep draining; only failures are forwarded
		t.emit("pairing.code", "", map[string]any{
			"code": code, "phone": a.Phone, "expiresAt": time.Now().Add(pairingCodeWindow).UnixMilli(),
		})
	default:
		return newErr(CodeInvalidArgs, false, "mode must be qr or code")
	}
	return nil
}

// pumpQR forwards QR codes to the host. A QR is a credential while it is valid: it goes only to the protocol stream.
//
// Only the closing of the channel ends the pairing. whatsmeow closes it after its terminal items (success, timeout,
// err-*), but the same channel also carries items that end nothing (`passkey-request`, `passkey-confirmation` and the
// `error` of a failed passkey step): the socket stays open and codes may still follow. Those are reported as
// `pairing.failed` and leave the state alone; the state returns to `disconnected` when the channel closes without a
// success.
func (t *WMTransport) pumpQR(ch <-chan whatsmeow.QRChannelItem, forwardCodes bool) {
	last := ""
	succeeded := false
	for item := range ch {
		last = item.Event
		switch item.Event {
		case whatsmeow.QRChannelEventCode:
			if !forwardCodes {
				continue
			}
			t.emit("pairing.qr", "", map[string]any{"code": item.Code, "expiresAt": time.Now().Add(item.Timeout).UnixMilli()})
		case "success":
			// events.PairSuccess carries the details.
			succeeded = true
		default:
			reason := item.Event
			if item.Error != nil {
				reason = item.Event + ": " + item.Error.Error()
			}
			t.emit("pairing.failed", "", map[string]any{"reason": reason})
		}
	}
	if succeeded {
		return
	}
	// The window ran out or the channel ended early (whatsmeow also closed the websocket): the instance is not
	// pairing any more.
	reason := "pairing " + last
	if last == "" || last == whatsmeow.QRChannelEventCode {
		reason = "pairing channel closed"
	}
	t.failPairing(reason)
}

func (t *WMTransport) Logout(ctx context.Context) error {
	if t.cli.Store.ID == nil {
		return newErr(CodeNotPaired, false, "this instance is not paired")
	}
	if err := t.cli.Logout(ctx); err != nil {
		return newErr(CodeInternal, true, "logout: %v", err)
	}
	t.mu.Lock()
	t.st = StateLoggedOut
	t.mu.Unlock()
	return nil
}

func (t *WMTransport) Status() StatusResult {
	st := StatusResult{State: t.state(), Paired: t.cli.Store.ID != nil, Undecryptable: t.und.Snapshot()}
	if id := t.cli.Store.ID; id != nil {
		st.JID = id.String()
	}
	if lid := t.cli.Store.GetLID(); !lid.IsEmpty() {
		st.LID = lid.String()
	}
	return st
}

func (t *WMTransport) ready() error {
	if t.cli.Store.ID == nil {
		return newErr(CodeNotPaired, false, "this instance is not paired")
	}
	if !t.cli.IsConnected() {
		return newErr(CodeNotConnected, true, "client is not connected")
	}
	return nil
}

func mapSendError(err error) *ProtoError {
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return newErr(CodeTimeout, true, "send timed out")
	case errors.Is(err, whatsmeow.ErrNotConnected):
		return newErr(CodeNotConnected, true, "client is not connected")
	default:
		return newErr(CodeInternal, true, "send failed: %v", err)
	}
}

func (t *WMTransport) SendText(ctx context.Context, a SendTextArgs) (Sent, error) {
	if err := t.ready(); err != nil {
		return Sent{}, err
	}
	if prev, ok := t.lookupClient(a.ClientID); ok {
		return prev, nil
	}
	to, err := types.ParseJID(a.To)
	if err != nil {
		return Sent{}, newErr(CodeInvalidArgs, false, "invalid `to`: %v", err)
	}
	msg := &waE2E.Message{}
	if a.QuotedID == "" && len(a.Mentions) == 0 {
		msg.Conversation = proto.String(a.Text)
	} else {
		ci := &waE2E.ContextInfo{MentionedJID: a.Mentions}
		if a.QuotedID != "" {
			// Only the reference travels: WhatsApp clients render the quote from their own copy when they have it.
			ci.StanzaID = proto.String(a.QuotedID)
			if a.QuotedSender != "" {
				ci.Participant = proto.String(a.QuotedSender)
			}
		}
		msg.ExtendedTextMessage = &waE2E.ExtendedTextMessage{Text: proto.String(a.Text), ContextInfo: ci}
	}
	resp, err := t.cli.SendMessage(ctx, to, msg, t.sendExtraFor(a.ClientID)...)
	if err != nil {
		return Sent{}, mapSendError(err)
	}
	out := Sent{MessageID: resp.ID, Timestamp: resp.Timestamp.UnixMilli()}
	t.noteSent(resp.ID, resp.Timestamp)
	t.rememberClient(a.ClientID, out)
	return out, nil
}

// sendExtraFor gives a send with a `clientId` the message id derived from it, so a resend of the same request after
// the in-memory dedupe is gone (a restart of this process, or of the host between the send and its receipt) carries
// the same WhatsApp message id and the recipient keeps one message. A send without one keeps a random id.
func (t *WMTransport) sendExtraFor(clientID string) []whatsmeow.SendRequestExtra {
	if clientID == "" {
		return nil
	}
	own := ""
	if t.cli.Store.ID != nil {
		own = t.cli.Store.ID.User
	}
	return []whatsmeow.SendRequestExtra{{ID: messageIDForClient(own, clientID)}}
}

// messageIDForClient derives a WhatsApp message id from the sender and the host's `clientId`, in the shape of the ids
// whatsmeow generates (the web prefix and 18 upper-case hex characters).
func messageIDForClient(ownUser, clientID string) types.MessageID {
	hash := sha256.Sum256([]byte("ravi.whatsapp.client-id/v1\x00" + ownUser + "\x00" + clientID))
	return whatsmeow.WebMessageIDPrefix + strings.ToUpper(hex.EncodeToString(hash[:9]))
}

func (t *WMTransport) SetTyping(ctx context.Context, a TypingArgs) error {
	if err := t.ready(); err != nil {
		return err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return newErr(CodeInvalidArgs, false, "invalid chat: %v", err)
	}
	state, media := types.ChatPresenceComposing, types.ChatPresenceMediaText
	switch a.State {
	case "recording":
		media = types.ChatPresenceMediaAudio
	case "paused":
		state = types.ChatPresencePaused
	}
	if err := t.cli.SendChatPresence(ctx, chat, state, media); err != nil {
		return mapSendError(err)
	}
	return nil
}

func (t *WMTransport) MarkRead(ctx context.Context, a MarkReadArgs) error {
	if err := t.ready(); err != nil {
		return err
	}
	chat, err := types.ParseJID(a.Chat)
	if err != nil {
		return newErr(CodeInvalidArgs, false, "invalid chat: %v", err)
	}
	sender := chat
	if a.Sender != "" {
		if sender, err = types.ParseJID(a.Sender); err != nil {
			return newErr(CodeInvalidArgs, false, "invalid sender: %v", err)
		}
	} else if chat.Server == types.GroupServer {
		return newErr(CodeInvalidArgs, false, "markRead in a group needs the sender of the messages")
	}
	ids := make([]types.MessageID, len(a.MessageIDs))
	for i, id := range a.MessageIDs {
		ids[i] = types.MessageID(id)
	}
	if err := t.cli.MarkRead(ctx, ids, time.Now(), chat, sender); err != nil {
		return mapSendError(err)
	}
	return nil
}

func (t *WMTransport) Close() {
	t.cli.Disconnect()
	_ = t.db.Close()
}

// handle is the whatsmeow event handler. Returning false leaves the stanza unacknowledged (see WMTransport).
func (t *WMTransport) handle(raw any) bool {
	switch evt := raw.(type) {
	case *events.Connected:
		t.setState(StateConnected, "")
	case *events.Disconnected:
		if t.pairedJID() == "" {
			// Nothing to reconnect to: an unpaired instance that lost its socket is simply disconnected.
			t.setState(StateDisconnected, "disconnected")
		} else {
			t.setState(StateReconnecting, "disconnected")
		}
	case *events.LoggedOut:
		t.setState(StateLoggedOut, fmt.Sprintf("logged out (on connect: %t)", evt.OnConnect))
	case *events.StreamReplaced:
		t.setState(StateFailed, "stream_replaced")
	case *events.ConnectFailure:
		t.setState(StateFailed, fmt.Sprintf("connect failure %d", int(evt.Reason)))
	case *events.PairSuccess:
		data := map[string]any{"jid": evt.ID.String()}
		if !evt.LID.IsEmpty() {
			data["lid"] = evt.LID.String()
		}
		if evt.Platform != "" {
			data["platform"] = evt.Platform
		}
		t.emit("pairing.success", "", data)
	case *events.GroupInfo:
		t.onGroupInfo(evt)
	case *events.JoinedGroup:
		t.onJoinedGroup(evt)
	case *events.Message:
		return t.onMessage(evt)
	case *events.UndecryptableMessage:
		return t.onUndecryptable(evt)
	case *events.Receipt:
		t.onReceipt(evt)
	case *events.ChatPresence:
		t.onChatPresence(evt)
	}
	return true
}

var jidInText = regexp.MustCompile(`[0-9A-Za-z._-]+(:[0-9]+)?@(s\.whatsapp\.net|lid|g\.us|broadcast|newsletter)`)

// waLogger adapts whatsmeow's logger to our stderr logger: warnings and errors only, JIDs masked.
type waLogger struct {
	log    *Logger
	module string
}

func (l *waLogger) emit(level, msg string, args ...any) {
	line := fmt.Sprintf(msg, args...)
	line = jidInText.ReplaceAllStringFunc(line, maskJID)
	l.log.Logf(level, "%s: %s", l.module, strings.ReplaceAll(line, "\n", " | "))
}
func (l *waLogger) Warnf(msg string, args ...any)  { l.emit("WARN", msg, args...) }
func (l *waLogger) Errorf(msg string, args ...any) { l.emit("ERROR", msg, args...) }
func (l *waLogger) Infof(string, ...any)           {}
func (l *waLogger) Debugf(string, ...any)          {}
func (l *waLogger) Sub(module string) waLog.Logger { return &waLogger{log: l.log, module: module} }

func b64(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func (t *WMTransport) lookupContext() context.Context { return context.Background() }
