package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

const protocolDir = "../../src/channels/whatsapp/protocol"

var (
	schemaOnce sync.Once
	schemaVal  *jsonschema.Schema
	schemaErr  error
)

// loadSchema compiles the contract once for the whole test run.
func loadSchema(t testing.TB) *jsonschema.Schema {
	t.Helper()
	schemaOnce.Do(func() {
		f, err := os.Open(filepath.Join(protocolDir, "transport.v1.schema.json"))
		if err != nil {
			schemaErr = err
			return
		}
		defer f.Close()
		doc, err := jsonschema.UnmarshalJSON(f)
		if err != nil {
			schemaErr = err
			return
		}
		c := jsonschema.NewCompiler()
		const url = "https://ravi.bot/schemas/whatsapp/transport.v1.schema.json"
		if schemaErr = c.AddResource(url, doc); schemaErr != nil {
			return
		}
		schemaVal, schemaErr = c.Compile(url)
	})
	if schemaErr != nil {
		t.Fatalf("compiling the protocol schema: %v", schemaErr)
	}
	return schemaVal
}

func validateLine(t testing.TB, line []byte) error {
	t.Helper()
	v, err := jsonschema.UnmarshalJSON(bytes.NewReader(line))
	if err != nil {
		return err
	}
	return loadSchema(t).Validate(v)
}

func goldenLines(t testing.TB, name string) [][]byte {
	t.Helper()
	f, err := os.Open(filepath.Join(protocolDir, "golden", name))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var out [][]byte
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 1<<20), 1<<24)
	for sc.Scan() {
		if line := strings.TrimSpace(sc.Text()); line != "" {
			out = append(out, []byte(line))
		}
	}
	if err := sc.Err(); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestGoldenFramesValidateAgainstTheSchema(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(protocolDir, "golden", "*.jsonl"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no golden files: %v", err)
	}
	valid := 0
	for _, file := range files {
		name := filepath.Base(file)
		if name == "invalid.jsonl" {
			continue
		}
		for i, line := range goldenLines(t, name) {
			if err := validateLine(t, line); err != nil {
				t.Errorf("%s line %d does not validate: %v\n%s", name, i+1, err, line)
			}
			valid++
		}
	}
	if valid < 30 {
		t.Fatalf("expected at least 30 golden frames, got %d", valid)
	}
}

func TestInvalidCorpusIsRejectedByTheSchema(t *testing.T) {
	lines := goldenLines(t, "invalid.jsonl")
	if len(lines) < 8 {
		t.Fatalf("negative corpus too small: %d", len(lines))
	}
	for i, line := range lines {
		if err := validateLine(t, line); err == nil {
			t.Errorf("invalid.jsonl line %d unexpectedly validates:\n%s", i+1, line)
		}
	}
}

// The schema's operation and event lists are the contract; the Go side must cover every operation, either
// implemented or answered `unsupported`, and nothing else.
func TestOperationListsMatchTheSchema(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join(protocolDir, "transport.v1.schema.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Meta struct {
			Ops        []string `json:"ops"`
			Events     []string `json:"events"`
			AckEvents  []string `json:"ackEvents"`
			OrderedOps []string `json:"orderedOps"`
			MaxQueued  int      `json:"maxQueuedPerChat"`
		} `json:"x-ravi"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	var have []string
	for op := range implementedOps {
		have = append(have, op)
	}
	for op := range unsupportedOps {
		have = append(have, op)
	}
	sort.Strings(have)
	want := append([]string(nil), doc.Meta.Ops...)
	sort.Strings(want)
	if strings.Join(have, ",") != strings.Join(want, ",") {
		t.Errorf("operations drifted\n go:     %v\n schema: %v", have, want)
	}
	var gotAck []string
	for ev := range ackEvents {
		gotAck = append(gotAck, ev)
	}
	sort.Strings(gotAck)
	wantAck := append([]string(nil), doc.Meta.AckEvents...)
	sort.Strings(wantAck)
	if strings.Join(gotAck, ",") != strings.Join(wantAck, ",") {
		t.Errorf("ack events drifted\n go:     %v\n schema: %v", gotAck, wantAck)
	}
	var gotOrdered []string
	for op := range chatOrderedOps {
		gotOrdered = append(gotOrdered, op)
	}
	sort.Strings(gotOrdered)
	wantOrdered := append([]string(nil), doc.Meta.OrderedOps...)
	sort.Strings(wantOrdered)
	if strings.Join(gotOrdered, ",") != strings.Join(wantOrdered, ",") {
		t.Errorf("ordered operations drifted\n go:     %v\n schema: %v", gotOrdered, wantOrdered)
	}
	if doc.Meta.MaxQueued != maxQueuedPerChat {
		t.Errorf("maxQueuedPerChat drifted: go %d, schema %d", maxQueuedPerChat, doc.Meta.MaxQueued)
	}
}
