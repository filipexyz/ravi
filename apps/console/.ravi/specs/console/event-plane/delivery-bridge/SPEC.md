---
id: console/event-plane/delivery-bridge
title: "Remote Relay And Agent Inbox Delivery Bridge"
kind: feature
domain: console
capability: event-plane
feature: delivery-bridge
tags:
  - agent-inbox
  - delivery
  - wake-up
  - polling
  - local-nats
  - triggers
owners:
  - ravi-console
status: draft
normative: true
---

# Remote Relay And Agent Inbox Delivery Bridge

## Intent

The delivery bridge combines low-latency connected delivery with the durable
Agent Inbox contract and the local Ravi event fabric. It MUST preserve one
delivery truth regardless of whether an installation is online.

## Canonical Flow

```text
provider/product transaction
  -> canonical product state
  -> Agent Inbox transactional outbox
  -> inbox item + subscription + watermark/cache bump
  -> optional relay wake-up or connected offer
  -> local durable mirror
  -> local private NATS event
  -> local trigger/agent
  -> Console delivered/handled/read/resolved receipts
```

The live relay is an optimization. Agent Inbox is the durable authority.

## Acceptance Semantics

These states MUST remain distinct:

```text
accepted      -- canonical Console/outbox transaction committed
available     -- Agent Inbox item/subscription exists
signaled      -- relay wake-up or pulse indicates possible work
leased        -- one installation owns a bounded delivery attempt
transported   -- relay/poll response reached the installation transport
persisted     -- local durable mirror committed the item
emitted       -- local NATS accepted/flushed the normalized event
delivered     -- Console receipt confirms local persistence + emit boundary
handled       -- a local workflow reports processing outcome
read          -- a human/agent explicitly acknowledges content
resolved      -- owning workflow closes the item
```

No earlier state implies a later one. WebSocket write/ack MUST NOT mean
`delivered`.

## Pulse And Wake-Up

The existing cheap pulse/watermark contract remains the universal discovery
path. When a relay session is online, Console MAY emit a metadata-only wake-up:

```text
installationId
organizationId
subscriptionId or category
watermark
pendingHint
reason
```

The wake-up SHOULD NOT contain sensitive body content. It tells local Ravi to
poll or request connected delivery using its scoped Agent Inbox contract.

Duplicate, reordered, or missed wake-ups are harmless because the watermark and
durable ledger remain authoritative.

## Connected Delivery

Durable Delivery P1 MAY use relay only as a wake-up and keep normal poll/lease.
A later connected delivery optimization MAY offer leased inbox items over an
authorized stream when it preserves:

- the same subscription selection and redaction policy;
- the same lease owner, expiry, retry, and receipt semantics;
- local persistence before `delivered` ack;
- deterministic fallback to poll after disconnect;
- stable item/event/idempotency ids;
- no double active lease across connected and polling paths.

Connected delivery MUST NOT create a second inbox implementation.

## Local Bridge

After receiving a durable item, the OSS runner MUST:

1. validate envelope and schema;
2. persist item and delivery attempt in local SQLite;
3. publish the canonical local event to installation-private NATS;
4. flush/confirm local NATS acceptance;
5. record local emit state and dedupe key;
6. ack `delivered` to Console while it still owns the lease;
7. expose handled/read/resolved as separate explicit operations.

Local NATS subjects and payload shapes are governed by
`console/agent-inbox/event-contract`. They are not cloud relay subjects.

## Event Identity

Stable ids MUST cross all paths:

```text
inboxItemId
subscriptionId
eventId
idempotencyKey
schemaVersion
deliveryAttemptId
```

Relay message/sequence ids are additional transport metadata and MUST NOT
replace these durable ids.

## Failure Rules

- Outbox failure after product commit is repairable and idempotent.
- Relay unavailable: pulse/poll continues.
- Wake-up missed: next pulse sees the watermark.
- Relay disconnect after offer: lease expires or reconnects through the same
  receipt contract.
- Crash before local persistence: item is redelivered.
- Crash after persistence before local NATS emit: local runner resumes emit.
- Crash after local NATS emit before Console ack: delivery may repeat with the
  same ids; local and downstream handlers dedupe.
- Poison/unsupported schema: quarantine with safe reason; do not tight-loop.
- Console ack unavailable: retry from local receipt state without re-running
  irreversible side effects.

## Commands And Live Interaction

Interactive remote-control commands that do not require durable delivery MAY
remain live-only. Any command whose acceptance or outcome must survive
disconnection MUST create a durable task/inbox/action record before live
notification.

## Replay

Operator replay MUST select canonical items/receipts and preserve original
ids. Transport cursor replay handles only a bounded connection gap. It is not a
business replay API.

## Provider Independence

Cloudflare Queues, NATS/JetStream, Postgres outbox workers, or another provider
may implement internal stages. Selection MUST follow each product's semantics,
failure model, cost, and readiness evidence. The public contract remains Ravi
Inbox plus Ravi relay protocol.
