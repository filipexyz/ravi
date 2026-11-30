package main

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
	"time"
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

func TestKeyedLocksSerialiseOneKeyAndFreeEntries(t *testing.T) {
	var k keyedLocks
	var mu sync.Mutex
	order := []int{}
	var wg sync.WaitGroup
	unlock := k.Lock("chat")
	for i := 1; i <= 3; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			defer k.Lock("chat")()
			mu.Lock()
			order = append(order, i)
			mu.Unlock()
		}(i)
	}
	time.Sleep(20 * time.Millisecond)
	mu.Lock()
	if len(order) != 0 {
		t.Fatal("work ran while the key was held")
	}
	mu.Unlock()
	unlock()
	wg.Wait()
	if len(order) != 3 {
		t.Fatalf("order = %v", order)
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	if len(k.m) != 0 {
		t.Fatalf("entries leaked: %d", len(k.m))
	}
}
