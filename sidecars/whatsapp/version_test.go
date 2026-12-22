package main

import (
	"strings"
	"testing"
)

func TestVersionLineNamesTheSourceCommit(t *testing.T) {
	got := versionLine(BuildInfo{Sidecar: "3.261201.1", Whatsmeow: "v0.0.0-x", Go: "go1.26.0"}, "0123456789abcdef0123456789abcdef01234567")
	want := "ravi-whatsapp-sidecar 3.261201.1 (commit 0123456789abcdef0123456789abcdef01234567, whatsmeow v0.0.0-x, go1.26.0)"
	if got != want {
		t.Fatalf("versionLine = %q, want %q", got, want)
	}
}

// A build that was not stamped must say so instead of pretending to know the source: the commit is what the GPL-3.0
// corresponding source points at.
func TestUnstampedBuildReportsAnUnknownCommit(t *testing.T) {
	if sidecarCommit != "unknown" {
		t.Skipf("this test binary was stamped with commit %q", sidecarCommit)
	}
	if got := versionLine(BuildInfo{Sidecar: sidecarVersion}, sidecarCommit); !strings.Contains(got, "commit unknown") {
		t.Fatalf("unstamped version line = %q, want it to say commit unknown", got)
	}
}
