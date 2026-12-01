package main

import (
	"fmt"
	"os"
	"strings"
	"sync"
	"time"
)

// maskJID hides the user part of a JID for logs: 5511987654321:12@s.whatsapp.net -> 55…21:12@s.whatsapp.net.
// Group ids and anything without a user part come back with the same shape and only the tail visible.
func maskJID(jid string) string {
	at := strings.LastIndexByte(jid, '@')
	if at <= 0 {
		return maskTail(jid)
	}
	user, server := jid[:at], jid[at:]
	device := ""
	if colon := strings.IndexByte(user, ':'); colon >= 0 {
		user, device = user[:colon], user[colon:]
	}
	return maskTail(user) + device + server
}

func maskTail(s string) string {
	r := []rune(s)
	if len(r) <= 4 {
		return strings.Repeat("*", len(r))
	}
	return string(r[:2]) + "…" + string(r[len(r)-2:])
}

// Logger writes plain lines to stderr. Callers never pass message text, QR payloads or pairing codes.
type Logger struct {
	mu  sync.Mutex
	out *os.File
	now func() time.Time
}

func NewLogger() *Logger { return &Logger{out: os.Stderr, now: time.Now} }

func (l *Logger) Logf(level, format string, args ...any) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintf(l.out, "%s %s %s\n", l.now().UTC().Format("2006-01-02T15:04:05.000Z"), level, fmt.Sprintf(format, args...))
}
