---
id: console/event-plane/readiness
title: "Remote Relay Readiness"
kind: feature
domain: console
capability: event-plane
feature: readiness
tags:
  - remote-control
  - relay
  - readiness
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Remote Relay Readiness

## Status

The dedicated remote relay is the linked-installation connection phase of Ravi
Control. It follows canonical managed chat, installation identity, access,
operations, and activity. It is not a prerequisite for managed installations
on the dedicated host.

The canonical current roadmap and final Definition of Done live in
`console/ravi-control/readiness`.

## Activation Conditions

Relay implementation SHOULD start when:

- the Ravi-owned connection abstraction exists in Console;
- the `private_ravi_sdk` adapter proves canonical chat identity, dual
  authorization, operation grants, live streaming, revocation, and activity
  against Managed Ravi;
- the relay protocol and dedicated-host threat model remain compatible with
  that abstraction;
- ownership and capacity exist without delaying Managed Ravi P0 operations.

Agent Inbox, Ravi Mail, agent-to-agent communication, and organization-wide
NATS/JetStream are outside Ravi Control. None is required to activate or
operate the relay.

## First Relay Preview Outcome

One authorized operator can see one linked Ravi outside managed infrastructure
online, read a bounded runtime description, and list safe session summaries
through an outbound WSS connection. The relay implements the same Ravi-owned
connection contract as `private_ravi_sdk`; it does not expose a local listener
or change organization/agent/session identity.

## Required Boundaries

- Local Ravi initiates every installation connection outbound over TLS.
- A dedicated long-lived relay runs outside Vercel Functions.
- Console owns installation organization binding, controller/resource grants,
  ticket, policy, activity/audit, and revocation state.
- Relay owns only bounded live admission, routing, sequencing, backpressure,
  and connection presence.
- Local Ravi remains the execution authority and dispatches only methods
  allowed by both Console and local policy.
- Browser/controller and installation receive separate audience-bound,
  single-use, short-lived tickets.
- Every stream resolves exactly one organization.
- Deck, Firecracker, runtime-control, and managed-instance provisioning remain
  independent from relay availability.

## First Method Profile

The preview permits only:

- `runtime.describe` with bounded non-secret runtime metadata;
- `session.list` with bounded safe session summaries.

Prompts, message bodies, tool payloads, files, shell, provider controls,
approvals, artifacts, channels, and mutating methods fail closed at relay and
local Ravi boundaries.

## Acceptance Criteria

### Identity And Authorization

- Installation organization binding, controller grant/client, connection,
  stream, and request ids are distinct Ravi-owned identities.
- Tickets validate signature, audience, nonce, subject, organization binding,
  controller/resource grant, method profile, protocol range, issued-at,
  expiry, and revocation.
- Ticket TTL is at most 60 seconds and each ticket is single-use.
- One installation is bound to one organization trust domain; presenting it
  under any other organization fails before stream creation.
- Cross-organization requests fail without leaking installation, session,
  user, project, or relay-shard metadata.
- Revocation prevents new requests and closes affected streams within 5 seconds
  at p95 without disconnecting unrelated grants or installations.

### Protocol And Bounds

- Init/ready/error/close, request/response/cancel, sequence, acknowledgement,
  cursor, reconnect, and heartbeat semantics match
  `console/event-plane/relay-protocol`.
- Payload, frame, stream, queue, connection, idle, request, and replay limits
  are explicit and enforced.
- Unknown versions, message types, methods, stale cursors, duplicate ids,
  sequence gaps, oversized payloads, and slow consumers fail with bounded
  behavior.
- Backpressure never creates an unbounded in-memory queue.
- Reconnect uses bounded exponential backoff with jitter and does not create a
  thundering herd.
- Transport acknowledgement is not presented as durable product acceptance or
  action completion.

### Security

- Only relay TLS ingress is publicly reachable.
- Console DB, Deck, hostd, guest gateways, metrics, debug endpoints, local NATS,
  and local Ravi listeners remain private.
- Credentials, tickets, prompts, messages, tool payloads, file contents,
  provider ids/tokens, channel credentials, and customer payloads are absent
  from logs, Sentry, audit metadata, metrics labels, and browser diagnostics.
- Rate limits and abuse controls exist per source, ticket, installation,
  organization, controller, stream, and method where applicable.
- Security tests cover replay, ticket theft after use, clock skew, forged org,
  grant revocation, cross-stream injection, confused deputy, and malformed
  framing.

### Availability And Capacity

- TLS/WSS admission is at most 2 seconds p95 under the declared profile.
- A read request completes within 1 second p95 excluding client internet
  variance and local Ravi work.
- Presence becomes stale within 30 seconds after an unclean disconnect.
- The first host sustains at least 1,000 idle installation connections, 100
  concurrent read requests, and the declared reconnect storm with bounded CPU,
  memory, file descriptors, and queues.
- Relay restart and deployment drain connections without corrupting local Ravi
  state or managed-runtime operations.
- Stopping Deck or draining a runtime host does not affect an ordinary linked
  local Ravi connection.

### Operations And Rollback

- Safe health, metrics, structured logs, traces, Sentry, dashboards, alerts,
  and incident correlation exist.
- Runbooks cover deploy, drain, restart, reconnect storm, revocation, signing
  key rotation, capacity pressure, protocol incompatibility, and compromise.
- A kill switch disables new tickets and controller access without unlinking
  local installations or deleting local state.
- Rollback restores the previous compatible relay/protocol release.
- A 24-hour allowlisted canary and negative cross-org suite pass before broader
  rollout.

## Rejection Conditions

The relay MUST NOT advance when it behaves as a reverse proxy to a local Ravi
listener, exposes arbitrary byte tunnels, uses shared organization credentials,
depends on Deck/Firecracker availability, leaks cross-tenant metadata, has
unbounded queues/replay, conflates transport and durable acceptance, or requires
Agent Inbox/central NATS to prove basic remote control.

## Definition Of Done

The relay preview is ready when all acceptance criteria have versioned evidence
against one real linked Ravi and a production-shaped dedicated relay; the
connection abstraction remains unchanged; the read-only profile passes
security, isolation, load, canary, operations, and rollback gates; and no
critical/high security finding remains open.
