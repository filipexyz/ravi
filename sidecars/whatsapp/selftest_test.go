package main

import (
	"io"
	"testing"
)

// The release build runs `--selftest` on every target; this keeps a change to an operation from failing only there.
func TestSelftestPasses(t *testing.T) {
	if err := runSelftest(io.Discard); err != nil {
		t.Fatal(err)
	}
}
