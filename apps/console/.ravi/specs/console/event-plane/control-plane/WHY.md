---
id: console/event-plane/control-plane
mode: why
---

# Why

## Why Separate Installation, Enrollment, Client, And Grant

They answer different questions:

- installation: which local runtime is this;
- enrollment: may it connect to the relay;
- organization binding: which single organization trust domain owns it;
- controller client: which remote device/app may reach it;
- stream authorization: may this client perform this interaction now.

Collapsing them into one token makes narrow revocation, multi-org use, policy
changes, and audit ambiguous.

## Why Provider-Neutral Records

Relay topology will evolve. Ravi-owned records let the product change edge,
broker, region, or shard without relinking installations or leaking provider
identifiers into clients.

## Why Presence Is Not Delivery

A connected socket can disappear immediately after a status read. Durable work
must exist in the Ravi Control operation ledger, and canonical chat acceptance
must come from local Ravi rather than being inferred from presence.

## Why Reconciliation

Connections and credentials change outside ordinary request transactions.
Reconciliation detects stale sessions, missed revocations, expired versions,
and provider drift without making the provider authoritative.
