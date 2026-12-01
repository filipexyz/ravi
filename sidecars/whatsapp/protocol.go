package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"sync"
)

// Protocol identity. The contract is src/channels/whatsapp/protocol/transport.v1.schema.json.
const (
	ProtocolName    = "ravi.whatsapp.transport"
	ProtocolVersion = 1
	MaxLineBytes    = 8 << 20
)

// ErrorCode is one of the schema's error codes.
type ErrorCode string

const (
	CodeUnsupported     ErrorCode = "unsupported"
	CodeInvalidArgs     ErrorCode = "invalid_args"
	CodeNotConnected    ErrorCode = "not_connected"
	CodeNotPaired       ErrorCode = "not_paired"
	CodeAlreadyPaired   ErrorCode = "already_paired"
	CodeRateLimited     ErrorCode = "rate_limited"
	CodeTimeout         ErrorCode = "timeout"
	CodeProtocolVersion ErrorCode = "protocol_version"
	CodeInternal        ErrorCode = "internal"
)

// ProtoError is the typed error carried by `res` and `fatal` frames.
type ProtoError struct {
	Code      ErrorCode `json:"code"`
	Message   string    `json:"message"`
	Retryable bool      `json:"retryable"`
}

func (e *ProtoError) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Message) }

func newErr(code ErrorCode, retryable bool, format string, args ...any) *ProtoError {
	return &ProtoError{Code: code, Message: fmt.Sprintf(format, args...), Retryable: retryable}
}

// asProtoError maps any error to a typed one. Unknown errors are `internal`, retryable.
func asProtoError(err error) *ProtoError {
	var pe *ProtoError
	if errors.As(err, &pe) {
		return pe
	}
	return newErr(CodeInternal, true, "%v", err)
}

// BuildInfo is announced in the sidecar hello.
type BuildInfo struct {
	Sidecar   string `json:"sidecar"`
	Whatsmeow string `json:"whatsmeow"`
	Go        string `json:"go,omitempty"`
}

// inFrame is any frame sent by the host. Fields not used by a frame type stay zero.
type inFrame struct {
	V        int             `json:"v"`
	T        string          `json:"t"`
	ID       string          `json:"id,omitempty"`
	Op       string          `json:"op,omitempty"`
	Args     json.RawMessage `json:"args,omitempty"`
	EventID  string          `json:"eventId,omitempty"`
	Status   string          `json:"status,omitempty"`
	Reason   string          `json:"reason,omitempty"`
	From     string          `json:"from,omitempty"`
	Protocol string          `json:"protocol,omitempty"`
	Version  int             `json:"version,omitempty"`
}

type helloOut struct {
	V        int       `json:"v"`
	T        string    `json:"t"`
	From     string    `json:"from"`
	Protocol string    `json:"protocol"`
	Versions []int     `json:"versions"`
	Build    BuildInfo `json:"build"`
	Features []string  `json:"features"`
}

type resOK struct {
	V      int    `json:"v"`
	T      string `json:"t"`
	ID     string `json:"id"`
	Op     string `json:"op"`
	OK     bool   `json:"ok"`
	Result any    `json:"result"`
}

type resErr struct {
	V     int         `json:"v"`
	T     string      `json:"t"`
	ID    string      `json:"id"`
	Op    string      `json:"op"`
	OK    bool        `json:"ok"`
	Error *ProtoError `json:"error"`
}

type evtOut struct {
	V       int    `json:"v"`
	T       string `json:"t"`
	EventID string `json:"eventId"`
	Key     string `json:"key,omitempty"`
	Ev      string `json:"ev"`
	At      int64  `json:"at"`
	Ack     bool   `json:"ack"`
	Data    any    `json:"data"`
}

type fatalOut struct {
	V     int         `json:"v"`
	T     string      `json:"t"`
	Error *ProtoError `json:"error"`
}

// ErrLineTooLong is returned by LineReader.Next for a line over MaxLineBytes. The rest of the line is discarded.
var ErrLineTooLong = errors.New("line exceeds the protocol limit")

// LineReader reads newline-delimited frames with a hard size cap.
type LineReader struct {
	r   *bufio.Reader
	max int
}

func NewLineReader(r io.Reader, max int) *LineReader {
	return &LineReader{r: bufio.NewReaderSize(r, 64*1024), max: max}
}

// Next returns the next non-empty line without its terminator. It returns io.EOF when the stream ends cleanly.
func (l *LineReader) Next() ([]byte, error) {
	for {
		var line []byte
		tooLong := false
		for {
			chunk, err := l.r.ReadSlice('\n')
			if !tooLong {
				if len(line)+len(chunk) > l.max+1 {
					tooLong = true
					line = nil
				} else {
					line = append(line, chunk...)
				}
			}
			if err == nil {
				break
			}
			if errors.Is(err, bufio.ErrBufferFull) {
				continue
			}
			if errors.Is(err, io.EOF) && len(line) > 0 && !tooLong {
				break // last line without a trailing newline
			}
			return nil, err
		}
		if tooLong {
			return nil, ErrLineTooLong
		}
		line = bytes.TrimRight(line, "\r\n")
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		return line, nil
	}
}

// LineWriter serialises frames, one per line, safe for concurrent use.
type LineWriter struct {
	mu  sync.Mutex
	w   io.Writer
	buf bytes.Buffer
	enc *json.Encoder
}

func NewLineWriter(w io.Writer) *LineWriter {
	lw := &LineWriter{w: w}
	lw.enc = json.NewEncoder(&lw.buf)
	lw.enc.SetEscapeHTML(false)
	return lw
}

func (l *LineWriter) Write(v any) error {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.buf.Reset()
	if err := l.enc.Encode(v); err != nil {
		return err
	}
	if l.buf.Len() > MaxLineBytes+1 {
		return fmt.Errorf("frame of %d bytes exceeds the protocol limit", l.buf.Len())
	}
	_, err := l.w.Write(l.buf.Bytes())
	return err
}
