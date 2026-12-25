---
id: console/agent-inbox/local-polling
mode: why
---

# Why

The local Ravi daemon already owns NATS, trigger subscriptions, and cloud CLI
credentials. Putting the poller there makes the Console inbox immediately useful
without requiring a public webhook endpoint.

The local durable mirror exists because NATS publish alone is not enough for
replay or crash recovery. Console leases protect the remote side; the local
mirror protects the handoff into NATS/triggers.

Singleton polling prevents duplicate wakeups when multiple daemons share one
local state directory. Duplicate delivery remains possible by design, but it
should be a recovery path rather than the normal state.
