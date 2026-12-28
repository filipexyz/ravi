---
id: console/event-plane/readiness
title: "Remote Relay Readiness Checks"
kind: checks
domain: console
capability: event-plane
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Remote Relay Readiness Checks

## Priority

- Managed Ravi P0 is the current delivery.
- Relay is the next connection adapter, not a Managed Ravi prerequisite.
- Agent Inbox, agent-to-agent communication, and centralized NATS are not relay
  preview dependencies.

## Contract

- Relay implements the same Ravi-owned connection contract as
  `private_ravi_sdk` without changing organization, agent, session, event, or
  audit identity.
- Local Ravi connects outbound; no public local listener exists.
- Console owns tickets/grants/policy; relay owns bounded live transport; local
  Ravi owns execution.
- Only `runtime.describe` and `session.list` are accepted in the first profile.
- Every other method fails closed at relay and local boundaries.

## Security And Isolation

- Ticket TTL <= 60 seconds, single-use, audience/nonce/grant/method/version
  bound.
- Exactly one organization per stream.
- Cross-org, replay, forged-scope, confused-deputy, malformed-frame, oversize,
  sequence-gap, and slow-consumer negatives pass without metadata leakage.
- Revocation closes affected access <= 5 seconds p95.
- Public surface is TLS/WSS ingress only.
- Secrets and customer payloads are absent from logs, metrics, Sentry, audit,
  and diagnostics.

## Capacity And Operations

- Admission <= 2 seconds p95 and read request <= 1 second p95 under the
  declared profile.
- 1,000 idle connections, 100 concurrent reads, and reconnect storm pass with
  bounded resources.
- Drain/restart/deploy preserve bounded behavior.
- Deck/runtime-host drain does not affect ordinary linked Ravi connections.
- Canary, alerts, incident, key rotation, kill switch, rollback, and second
  operator drills pass.
