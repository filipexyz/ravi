---
id: console/event-plane/dedicated-relay
mode: checks
---

# Dedicated Ravi Relay Checks

## Architecture

- Vercel/Neon remain the durable control plane; live frames do not traverse an
  ordinary Vercel Function.
- The relay application protocol has no hosting-provider, Durable Object, Redis, NATS,
  Kubernetes, process, or socket id in its public identity model.
- Local and managed Ravi installations use the same relay protocol.
- Relay availability is independent from Deck, hostd, and Firecracker.
- Ravi Control operations remain the durable action ledger and are not
  reimplemented by the relay.

## Host

- Public listeners are limited to approved TLS ingress; Deck and hostd stay
  loopback/private.
- Relay, hostd, Deck, telemetry, and sandboxes use separate service identities,
  credentials, directories, and cgroup boundaries.
- Trusted-service and sandbox capacity envelopes preserve declared host
  recovery headroom.
- Disk quotas bound images, scratch, logs, and transient relay state.
- Legacy NATS microVMs are excluded from capacity/readiness runs.
- RAID1 is not represented as off-host backup.

## Firecracker

- Tenant execution uses jailer or an equal/harder boundary.
- Every microVM has unique uid/gid, cgroup, network namespace, TAP policy, disk
  quota, log limit, and cleanup evidence.
- A VM cannot reach host management, metadata, another VM, or unrestricted
  egress.
- Deck is consumed through its loopback SDK and never accepts product/browser
  credentials.
- Ephemeral sandboxes cannot retain a long-lived relay installation identity.

## Dedicated Relay Preview

- One real linked Ravi opens an outbound WSS connection without any public
  local listener.
- One authorized controller pairs and initializes a stream.
- `runtime.describe` and `session.list` return typed correlated responses.
- Every stream binds exactly one organization, including a negative cross-org
  test.
- Presence, heartbeat, ack, bounded replay, close, reconnect, and narrow client
  revocation pass.
- No shell, tool, file, prompt, provider, approval, or mutation method is
  accepted.
- Restart and rollback leave local Ravi usable and Ravi Control durable
  operations recoverable.
- Safe metrics and audit correlate installation, controller, organization,
  session, stream, protocol, close reason, and request id without raw payloads.

## P0 Measured Targets

- Initial TLS WebSocket connection succeeds within 2 seconds p95 from the
  declared test region.
- Connected read-only request/response latency is at most 300 ms p95 and 750 ms
  p99 from Brazil under the declared baseline profile.
- Relay process restart or network interruption restores installation presence
  within 10 seconds p95 after network availability returns.
- Revoking a controller/resource grant or installation organization binding
  closes affected active access and rejects reconnect within 5 seconds p95.
- A 1,000-idle-installation synthetic profile runs for 30 minutes with no
  unbounded memory/file-descriptor growth and no host recovery-headroom breach.
- A 1,000-installation reconnect profile completes without process crash,
  cross-installation routing, unbounded queues, or retry amplification.

Targets MUST be declared before the run and stored with source revision,
configuration, environment, and actual results. Missing evidence is failure,
not a waiver.

## Not Relay Preview

- Agent Inbox, Ravi Mail, or agent-to-agent delivery;
- mutating or sensitive execution;
- Deck/Firecracker-managed Ravi boot;
- multi-node HA;
- customer rollout;
- application-layer E2E encryption.
