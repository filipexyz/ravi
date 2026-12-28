---
id: console/agent-inbox/event-contract
mode: why
---

# Why

The local trigger system works best when events have stable top-level fields.
Provider payloads, audit metadata, and source-specific tables do not have that
shape. A normalized contract prevents every trigger from becoming a custom
parser.

Keeping one canonical NATS subject avoids accidental duplicate firings. Payload
filters already support the needed routing.

Sensitivity is part of the contract because Console events can cross from
private product state into local automation. A payload that is safe for a UI
badge may not be safe for a prompt sent to an arbitrary agent session.
