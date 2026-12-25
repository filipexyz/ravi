---
id: console/agent-inbox
mode: why
---

# Why

## Why A Dedicated Inbox Ledger

`audit_events` is an audit trail, not an agent work queue.

Audit rows are optimized for compliance and debugging. They include many events
that should never wake agents, and they may lack the normalized fields triggers
need. An inbox ledger lets Console curate, redact, dedupe, prioritize, retain,
and authorize events before local agents see them.

## Why Polling First

The local Ravi daemon usually runs on a user machine or private server. Console
cannot assume it has a public callback URL. Polling through the existing linked
CLI identity works with NAT, laptops, local development, and one-off machines.

Long-polling or push transports may be added later, but the product contract is
"durable inbox item plus subscription receipt", not "webhook delivery".

## Why Pulse Before Lease

Leasing is a write path. It creates or updates receipts and requires current
authorization against inbox items. Running that every few seconds for every
local daemon would make "nothing happened" expensive.

The common path must be "nothing changed", answered from a cacheable watermark.
Only changed watermarks should enter the transactional lease path.

## Why Leases

A simple cursor can lose work if the client advances it before NATS publish. A
lease lets the server temporarily assign a batch without considering it
delivered. If local Ravi crashes, the lease expires and the item becomes
available again.

Duplicates are acceptable; lost items are not.

## Why Separate Delivered And Read

NATS publish means the local automation fabric saw the event. It does not mean a
human read it, an agent understood it, or the underlying issue was solved.

Separating delivery, read, and resolution keeps Console UI honest and prevents a
background daemon from hiding important alerts.

## Why One Canonical NATS Subject

Ravi triggers already support payload filters. A single canonical subject keeps
the initial bridge simple and avoids duplicate trigger firings. Category-specific
subjects can be added later only after trigger dedupe semantics are explicit.

## Alternatives Rejected

- Mirroring all `audit_events`: too noisy, unsafe, and not trigger-friendly.
- Webhooks from Console to local Ravi: brittle for local/private machines.
- Running the lease query on every interval: makes the empty inbox path more
  expensive than the new-item path.
- Marking items read on poll: loses events on daemon crash.
- Marking items read on NATS publish: hides items before a user or agent handles
  them.
- Storing full Mail plaintext in inbox payloads: violates the Mail encryption
  boundary and creates unnecessary blast radius.
