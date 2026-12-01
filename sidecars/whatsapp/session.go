package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"regexp"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// knownOps are the operations in the schema. Only the first group is implemented by the minimum slice.
var implementedOps = map[string]bool{
	"connect": true, "pair": true, "logout": true, "status": true,
	"sendText": true, "setTyping": true, "markRead": true, "groupInfo": true,
	"sendReaction": true, "editMessage": true, "deleteMessage": true,
	"sendMedia": true, "downloadMedia": true, "groupAdmin": true,
}

// unsupportedOps are the schema's operations this sidecar does not implement. It is empty now: every operation of
// protocol v1 is implemented. The schema test keeps it honest if the protocol grows.
var unsupportedOps = map[string]bool{}

// ErrHandshake means the host and the sidecar do not speak a common protocol version. main exits with EX_CONFIG.
var ErrHandshake = errors.New("protocol handshake failed")

type ackStatus string

// Session runs the protocol over one reader/writer pair, in front of one Transport.
type Session struct {
	tr         Transport
	w          *LineWriter
	log        *Logger
	build      BuildInfo
	features   []string
	ackTimeout time.Duration
	now        func() time.Time

	seq     atomic.Uint64
	mu      sync.Mutex
	pending map[string]chan ackStatus
	closed  chan struct{}
	closeMu sync.Once
	queues  chatQueues
	wg      sync.WaitGroup
}

type SessionConfig struct {
	Transport  Transport
	Out        io.Writer
	Log        *Logger
	Build      BuildInfo
	AckTimeout time.Duration
	Now        func() time.Time
}

func NewSession(c SessionConfig) *Session {
	if c.AckTimeout <= 0 {
		c.AckTimeout = 15 * time.Second
	}
	if c.Now == nil {
		c.Now = time.Now
	}
	s := &Session{
		tr:         c.Transport,
		w:          NewLineWriter(c.Out),
		log:        c.Log,
		build:      c.Build,
		features:   []string{"ack_events", "undecryptable_counter", "idempotent_send"},
		ackTimeout: c.AckTimeout,
		now:        c.Now,
		pending:    map[string]chan ackStatus{},
		closed:     make(chan struct{}),
	}
	s.tr.Bind(s)
	return s
}

func (s *Session) logf(level, format string, args ...any) { s.log.Logf(level, format, args...) }

// Run performs the handshake, then serves requests until the input ends or ctx is cancelled.
// It returns nil on a clean shutdown and ErrHandshake when the versions do not match.
func (s *Session) Run(ctx context.Context, in io.Reader) error {
	defer s.markClosed()
	lines := NewLineReader(in, MaxLineBytes)
	if err := s.w.Write(helloOut{V: ProtocolVersion, T: "hello", From: "sidecar", Protocol: ProtocolName,
		Versions: []int{ProtocolVersion}, Build: s.build, Features: s.features}); err != nil {
		return err
	}
	if err := s.handshake(lines); err != nil {
		return err
	}

	type read struct {
		line []byte
		err  error
	}
	reads := make(chan read)
	go func() {
		for {
			line, err := lines.Next()
			select {
			case reads <- read{line, err}:
			case <-ctx.Done():
				return
			}
			if err != nil && !errors.Is(err, ErrLineTooLong) {
				return
			}
		}
	}()

	var runErr error
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case r := <-reads:
			if r.err != nil {
				if errors.Is(r.err, ErrLineTooLong) {
					s.logf("WARN", "dropped a line over %d bytes", MaxLineBytes)
					continue
				}
				if !errors.Is(r.err, io.EOF) {
					runErr = r.err
				}
				break loop
			}
			s.handleLine(ctx, r.line)
		}
	}
	s.shutdown()
	return runErr
}

func (s *Session) handshake(lines *LineReader) error {
	line, err := lines.Next()
	if err != nil {
		return fmt.Errorf("%w: reading host hello: %v", ErrHandshake, err)
	}
	var f inFrame
	if err := json.Unmarshal(line, &f); err != nil || f.T != "hello" || f.From != "host" || f.Protocol != ProtocolName {
		_ = s.w.Write(fatalOut{V: ProtocolVersion, T: "fatal", Error: newErr(CodeProtocolVersion, false, "expected a host hello for %s", ProtocolName)})
		return fmt.Errorf("%w: first frame is not a host hello", ErrHandshake)
	}
	if f.Version != ProtocolVersion {
		_ = s.w.Write(fatalOut{V: ProtocolVersion, T: "fatal", Error: newErr(CodeProtocolVersion, false, "host selected version %d, sidecar supports [%d]", f.Version, ProtocolVersion)})
		return fmt.Errorf("%w: host selected version %d", ErrHandshake, f.Version)
	}
	return nil
}

func (s *Session) handleLine(ctx context.Context, line []byte) {
	var f inFrame
	if err := json.Unmarshal(line, &f); err != nil || f.V != ProtocolVersion {
		s.logf("WARN", "dropped a malformed or foreign-version frame (%d bytes)", len(line))
		return
	}
	switch f.T {
	case "req":
		if f.ID == "" || f.Op == "" {
			s.logf("WARN", "dropped a request without id or op")
			return
		}
		s.wg.Add(1)
		// Requests that change a chat run one at a time per chat, in the order they were read. Everything else runs
		// on its own goroutine. For a queued request the queue runs the work first and writes the `res` only after
		// it has counted the queue as drained, so the host never sees the last `res` of a chat that still refuses.
		if key := chatOrderKey(f.Op, f.Args); key != "" {
			work := func() func() {
				write := s.execute(ctx, f)
				return func() {
					defer s.wg.Done()
					write()
				}
			}
			var perr *ProtoError
			switch s.queues.SubmitTask(key, work) {
			case submitRefusedFull:
				perr = newErr(CodeRateLimited, true, "this chat already has %d requests waiting; retry later", s.queues.limit())
			case submitRefusedDraining:
				perr = newErr(CodeRateLimited, true, "this chat is refusing until its queue drains; wait for the res of what is outstanding, then resend in order")
			}
			if perr != nil {
				s.wg.Done()
				if err := s.w.Write(resErr{V: ProtocolVersion, T: "res", ID: f.ID, Op: f.Op, OK: false, Error: perr}); err != nil {
					s.logf("ERROR", "writing response for %s failed: %v", f.Op, err)
				}
			}
		} else {
			go func() {
				defer s.wg.Done()
				s.handleRequest(ctx, f)
			}()
		}
	case "ack":
		s.deliverAck(f)
	default:
		s.logf("WARN", "ignored frame of type %q", f.T)
	}
}

func (s *Session) deliverAck(f inFrame) {
	s.mu.Lock()
	ch, ok := s.pending[f.EventID]
	s.mu.Unlock()
	if !ok {
		s.logf("WARN", "ack for unknown or expired event %s", f.EventID)
		return
	}
	select {
	case ch <- ackStatus(f.Status):
	default:
	}
}

// markClosed releases everyone blocked in Emit. It is idempotent.
func (s *Session) markClosed() { s.closeMu.Do(func() { close(s.closed) }) }

func (s *Session) shutdown() {
	// Release the ack waiters first: they answer false, so no stanza is acknowledged to WhatsApp for an event the host
	// never accepted, and nothing holds the transport's handlers while it closes.
	s.markClosed()
	done := make(chan struct{})
	go func() { s.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		s.logf("WARN", "shutdown with requests still in flight")
	}
	s.tr.Close()
}

// Emit implements EventSink.
func (s *Session) Emit(ev Event) bool {
	id := "e" + strconv.FormatUint(s.seq.Add(1), 10)
	needsAck := ackEvents[ev.Name]
	frame := evtOut{V: ProtocolVersion, T: "evt", EventID: id, Key: ev.Key, Ev: ev.Name, At: s.now().UnixMilli(), Ack: needsAck, Data: ev.Data}
	if !needsAck {
		if err := s.w.Write(frame); err != nil {
			s.logf("ERROR", "writing event %s failed: %v", ev.Name, err)
		}
		return true
	}
	ch := make(chan ackStatus, 1)
	s.mu.Lock()
	s.pending[id] = ch
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.pending, id)
		s.mu.Unlock()
	}()
	if err := s.w.Write(frame); err != nil {
		s.logf("ERROR", "writing event %s failed: %v", ev.Name, err)
		return false
	}
	timer := time.NewTimer(s.ackTimeout)
	defer timer.Stop()
	select {
	case st := <-ch:
		switch st {
		case "accepted":
			return true
		case "rejected":
			// The host saw the event and refuses it for good. Acknowledge the stanza so WhatsApp stops redelivering it
			// and the decrypted plaintext leaves the device database; the reason stays out of the log on purpose.
			s.logf("WARN", "host rejected event %s (%s); acknowledging the stanza without delivering it", id, ev.Name)
			return true
		default:
			s.logf("WARN", "host answered %q for event %s (%s); the stanza stays unacknowledged", st, id, ev.Name)
			return false
		}
	case <-timer.C:
		s.logf("WARN", "no host ack for event %s (%s) in %s; the stanza stays unacknowledged", id, ev.Name, s.ackTimeout)
		return false
	case <-s.closed:
		return false
	}
}

func (s *Session) handleRequest(ctx context.Context, f inFrame) {
	s.execute(ctx, f)()
}

// execute runs the request and returns the function that writes its `res`. A queued request hands that function back
// to its chat queue, which calls it after the queue accounting (see chatQueues.SubmitTask).
func (s *Session) execute(ctx context.Context, f inFrame) func() {
	res, perr := s.dispatch(ctx, f.Op, f.Args)
	return func() {
		var err error
		if perr != nil {
			err = s.w.Write(resErr{V: ProtocolVersion, T: "res", ID: f.ID, Op: f.Op, OK: false, Error: perr})
		} else {
			err = s.w.Write(resOK{V: ProtocolVersion, T: "res", ID: f.ID, Op: f.Op, OK: true, Result: res})
		}
		if err != nil {
			s.logf("ERROR", "writing response for %s failed: %v", f.Op, err)
		}
	}
}

func strictDecode(raw json.RawMessage, into any) *ProtoError {
	if len(bytes.TrimSpace(raw)) == 0 {
		raw = []byte("{}")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(into); err != nil {
		return newErr(CodeInvalidArgs, false, "invalid args: %v", err)
	}
	if dec.More() {
		return newErr(CodeInvalidArgs, false, "invalid args: trailing data")
	}
	return nil
}

func (s *Session) dispatch(ctx context.Context, op string, raw json.RawMessage) (any, *ProtoError) {
	if unsupportedOps[op] {
		return nil, newErr(CodeUnsupported, false, "%s is not implemented in sidecar %s", op, s.build.Sidecar)
	}
	if !implementedOps[op] {
		return nil, newErr(CodeInvalidArgs, false, "unknown operation %q", op)
	}
	switch op {
	case "connect":
		var a struct{}
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		st, err := s.tr.Connect(ctx)
		if err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{"state": st}, nil
	case "pair":
		var a PairArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if a.Mode != "qr" && a.Mode != "code" {
			return nil, newErr(CodeInvalidArgs, false, "mode must be qr or code")
		}
		if a.Mode == "code" && !phonePattern.MatchString(a.Phone) {
			return nil, newErr(CodeInvalidArgs, false, "phone must be 6 to 20 digits for mode code")
		}
		if err := s.tr.Pair(ctx, a); err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{"started": true}, nil
	case "logout":
		var a struct{}
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if err := s.tr.Logout(ctx); err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{}, nil
	case "status":
		var a struct{}
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		st := s.tr.Status()
		st.SidecarVersion = s.build.Sidecar
		return st, nil
	case "sendText":
		var a SendTextArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.To) || a.Text == "" || len(a.Text) > 65536 {
			return nil, newErr(CodeInvalidArgs, false, "sendText needs a valid `to` and a text of 1 to 65536 bytes")
		}
		for _, m := range a.Mentions {
			if !validJID(m) {
				return nil, newErr(CodeInvalidArgs, false, "mentions must be JIDs")
			}
		}
		out, err := s.tr.SendText(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "setTyping":
		var a TypingArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.Chat) || (a.State != "composing" && a.State != "recording" && a.State != "paused") {
			return nil, newErr(CodeInvalidArgs, false, "setTyping needs a valid chat and a state of composing, recording or paused")
		}
		if err := s.tr.SetTyping(ctx, a); err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{}, nil
	case "groupInfo":
		var a GroupInfoArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validGroupJID(a.Group) {
			return nil, newErr(CodeInvalidArgs, false, "groupInfo needs a group JID (…@g.us)")
		}
		out, err := s.tr.GroupInfo(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "sendReaction":
		var a ReactionArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.Chat) || !validMessageID(a.MessageID) || a.Emoji == nil || overChars(*a.Emoji, 32) || (a.Sender != "" && !validJID(a.Sender)) {
			return nil, newErr(CodeInvalidArgs, false, "sendReaction needs a valid chat, a message id, an emoji of at most 32 characters (empty removes it) and an optional valid sender")
		}
		out, err := s.tr.SendReaction(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "editMessage":
		var a EditArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.Chat) || !validMessageID(a.MessageID) || a.Text == "" || overChars(a.Text, 65536) {
			return nil, newErr(CodeInvalidArgs, false, "editMessage needs a valid chat, a message id and a text of 1 to 65536 characters")
		}
		out, err := s.tr.EditMessage(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "deleteMessage":
		var a DeleteArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.Chat) || !validMessageID(a.MessageID) || a.ForEveryone == nil || (a.Sender != "" && !validJID(a.Sender)) {
			return nil, newErr(CodeInvalidArgs, false, "deleteMessage needs a valid chat, a message id, forEveryone and an optional valid sender")
		}
		if err := s.tr.DeleteMessage(ctx, a); err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{}, nil
	case "sendMedia":
		var a SendMediaArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if e := validateSendMedia(a); e != nil {
			return nil, e
		}
		out, err := s.tr.SendMedia(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "downloadMedia":
		var a DownloadMediaArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if a.MediaRef == "" || len(a.MediaRef) > 8192 || !filepath.IsAbs(a.DestPath) || filepath.Clean(a.DestPath) != a.DestPath {
			return nil, newErr(CodeInvalidArgs, false, "downloadMedia needs a mediaRef of 1 to 8192 characters and an absolute destPath")
		}
		out, err := s.tr.DownloadMedia(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "groupAdmin":
		var a GroupAdminArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if e := validateGroupAdmin(&a); e != nil {
			return nil, e
		}
		out, err := s.tr.GroupAdmin(ctx, a)
		if err != nil {
			return nil, asProtoError(err)
		}
		return out, nil
	case "markRead":
		var a MarkReadArgs
		if e := strictDecode(raw, &a); e != nil {
			return nil, e
		}
		if !validJID(a.Chat) || len(a.MessageIDs) == 0 || len(a.MessageIDs) > 256 || (a.Sender != "" && !validJID(a.Sender)) {
			return nil, newErr(CodeInvalidArgs, false, "markRead needs a valid chat, 1 to 256 message ids and an optional valid sender")
		}
		if err := s.tr.MarkRead(ctx, a); err != nil {
			return nil, asProtoError(err)
		}
		return map[string]any{}, nil
	}
	return nil, newErr(CodeInternal, false, "unhandled operation %q", op)
}

// chatOrderedOps are the requests that change a chat. For one chat they execute in the order the sidecar read them;
// responses of different chats may interleave. setTyping and markRead are deliberately outside this order.
var chatOrderedOps = map[string]bool{
	"sendText": true, "sendMedia": true, "sendReaction": true, "editMessage": true, "deleteMessage": true,
}

// maxQueuedPerChat bounds how many requests may wait behind the running one for a single chat. Beyond it the sidecar
// answers `rate_limited` at once instead of growing memory without pressure on the host.
const maxQueuedPerChat = 256

// deviceSuffix matches the ":<device>" part WhatsApp adds before the "@" of a device-specific JID.
var deviceSuffix = regexp.MustCompile(`:[0-9]+@`)

// chatOrderKey returns the chat a request acts on, or "" when the request is not ordered or names no chat. The device
// suffix is dropped so one chat is one queue however the host spelled it; the host should still send the normalized
// chat id (the contract says so), because LID and phone-number forms of one user are different JIDs.
func chatOrderKey(op string, raw json.RawMessage) string {
	if !chatOrderedOps[op] {
		return ""
	}
	var a struct {
		To   string `json:"to"`
		Chat string `json:"chat"`
	}
	if json.Unmarshal(raw, &a) != nil {
		return ""
	}
	key := a.To
	if a.Chat != "" {
		key = a.Chat
	}
	return deviceSuffix.ReplaceAllString(key, "@")
}

// chatQueues runs tasks of one key one after another, in submission order, and different keys in parallel.
// A key's worker exists only while it has work.
type chatQueues struct {
	mu  sync.Mutex
	m   map[string]*chatQueue
	max int // pending tasks allowed behind the running one; 0 means maxQueuedPerChat
}

type chatQueue struct {
	tasks   []func() func()
	running bool
	// refusing is set when a request was refused for lack of room. Until the queue drains completely every further
	// request for the chat is refused too, so nothing the host had already written behind the refused request can run
	// ahead of it.
	refusing bool
}

func (q *chatQueues) limit() int {
	if q.max > 0 {
		return q.max
	}
	return maxQueuedPerChat
}

// submitResult says whether a task was queued and, when it was not, why.
type submitResult int

const (
	submitted submitResult = iota
	// submitRefusedFull: the chat already has the maximum number of waiting tasks; this request is the one that broke
	// the window.
	submitRefusedFull
	// submitRefusedDraining: an earlier request was refused and the queue has not drained yet.
	submitRefusedDraining
)

// Submit queues fn behind the earlier tasks of key. It returns false, without queueing, when the key already has the
// maximum number of waiting tasks, and keeps returning false for that key until its queue has drained.
func (q *chatQueues) Submit(key string, fn func()) bool {
	return q.SubmitTask(key, func() func() { fn(); return nil }) == submitted
}

// SubmitTask queues work behind the earlier tasks of key. The queue runs work, then counts itself as drained when
// nothing waits behind it (which also ends the refusal), and only then calls the function work returned. That
// function writes the `res`: the host can read the last `res` of a chat only after the chat accepts requests again,
// so a resend that follows the contract is never refused a second time and two resends in a row keep their order.
// A refused task is not queued and never runs; the result says why.
func (q *chatQueues) SubmitTask(key string, work func() func()) submitResult {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.m == nil {
		q.m = map[string]*chatQueue{}
	}
	cq := q.m[key]
	if cq == nil {
		cq = &chatQueue{}
		q.m[key] = cq
	}
	limit := q.max
	if limit <= 0 {
		limit = maxQueuedPerChat
	}
	if cq.refusing {
		return submitRefusedDraining
	}
	if len(cq.tasks) >= limit {
		cq.refusing = true
		return submitRefusedFull
	}
	cq.tasks = append(cq.tasks, work)
	if !cq.running {
		cq.running = true
		go q.drain(key, cq)
	}
	return submitted
}

func (q *chatQueues) drain(key string, cq *chatQueue) {
	for {
		q.mu.Lock()
		if len(cq.tasks) == 0 {
			cq.running = false
			delete(q.m, key)
			q.mu.Unlock()
			return
		}
		work := cq.tasks[0]
		cq.tasks = cq.tasks[1:]
		q.mu.Unlock()
		finish := work()
		// Account before the `res` goes out: when nothing waits, the entry (and its refusal) goes away first.
		q.mu.Lock()
		drained := len(cq.tasks) == 0
		if drained {
			cq.running = false
			delete(q.m, key)
		}
		q.mu.Unlock()
		if finish != nil {
			finish()
		}
		if drained {
			return
		}
	}
}
