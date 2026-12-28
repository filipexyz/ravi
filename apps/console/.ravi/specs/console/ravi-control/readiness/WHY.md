---
id: console/ravi-control/readiness
mode: why
---

# Why This Delivery Order

Chat semantics, identity, and authorization are more foundational than UI or
transport. The private managed adapter already reaches a real Ravi, so it is
the shortest path to prove those contracts. Building the relay first would
make a new transport carry the current fake chat and incomplete permission
model.

The organization workspace follows canonical chat so its primary interaction
is real. Capability discovery follows because discovery itself is sensitive.
Mutations and approvals follow a stable action taxonomy. The relay then applies
the accepted contract to linked installations. Capacity and canary come last
because they validate the complete behavior rather than prototypes.

The Definition of Done includes remote evidence because the highest risks are
at boundaries that mocks cannot prove: Vercel-to-dedicated control, private
guest SDK, Firecracker lifecycle, local authorization, WebSocket reconnect,
revocation, backup/restore, and cross-organization isolation.
