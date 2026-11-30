// Command ravi-whatsapp-sidecar bridges the Ravi channel runner to WhatsApp (whatsmeow) over JSON Lines.
// Protocol: src/channels/whatsapp/protocol/transport.v1.schema.json (ravi.whatsapp.transport v1).
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"runtime"
	"runtime/debug"
	"syscall"
	"time"
)

// sidecarVersion is stamped by the build script (-ldflags "-X main.sidecarVersion=...").
var sidecarVersion = "0.1.0-dev"

const exitConfig = 78 // EX_CONFIG: the host and the sidecar do not agree on a protocol version

func main() { os.Exit(run()) }

func run() int {
	var (
		deviceDB   = flag.String("device-db", "", "path of the whatsmeow device database (credential; created with mode 0600)")
		selftest   = flag.Bool("selftest", false, "run a scripted conversation against the fake transport and exit")
		showVer    = flag.Bool("version", false, "print the version and exit")
		ackTimeout = flag.Duration("ack-timeout", 15*time.Second, "how long to wait for the host ack before leaving a stanza unacknowledged")
	)
	flag.Parse()
	build := BuildInfo{Sidecar: sidecarVersion, Whatsmeow: whatsmeowVersion(), Go: runtime.Version()}
	if *showVer {
		fmt.Printf("ravi-whatsapp-sidecar %s (whatsmeow %s, %s)\n", build.Sidecar, build.Whatsmeow, build.Go)
		return 0
	}
	log := NewLogger()
	if *selftest {
		if err := runSelftest(os.Stdout); err != nil {
			log.Logf("ERROR", "selftest failed: %v", err)
			return 1
		}
		return 0
	}
	if *deviceDB == "" {
		log.Logf("ERROR", "--device-db is required")
		return 2
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	tr, err := NewWMTransport(ctx, WMConfig{DeviceDB: *deviceDB, Version: build.Sidecar, Log: log})
	if err != nil {
		log.Logf("ERROR", "starting whatsmeow failed: %v", err)
		return 1
	}
	sess := NewSession(SessionConfig{Transport: tr, Out: os.Stdout, Log: log, Build: build, AckTimeout: *ackTimeout})
	err = sess.Run(ctx, os.Stdin)
	switch {
	case errors.Is(err, ErrHandshake):
		log.Logf("ERROR", "%v", err)
		return exitConfig
	case err != nil:
		log.Logf("ERROR", "session ended: %v", err)
		return 1
	}
	return 0
}

func whatsmeowVersion() string {
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, dep := range info.Deps {
			if dep.Path == "go.mau.fi/whatsmeow" {
				return dep.Version
			}
		}
	}
	return "unknown"
}
