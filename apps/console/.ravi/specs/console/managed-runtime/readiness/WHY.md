---
id: console/managed-runtime/readiness
title: "Managed Ravi Roadmap Why"
kind: why
domain: console
capability: managed-runtime
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Why

The first valuable managed-runtime outcome is not a generic event bus or an
empty remote-control link. It is a Ravi that an organization can create and use
without operating a machine.

Ravi Deck and Ravi OS already expose typed SDKs for the two hard boundaries:

- Deck owns host-local image/template/VM mechanics;
- Ravi owns agent, session, history, streaming, and runtime controls.

Reusing those SDKs narrows new product work to authority, orchestration,
bootstrap, isolation, reconciliation, and Console UX. Building another VM
client or another agent protocol would create avoidable drift.

Codex-only is deliberate. One provider lets the first delivery prove the
managed Ravi product and security boundary before introducing a provider
matrix, multiple credential lifecycles, or divergent readiness semantics.

The relay is still important for installations outside the managed host. It follows P0
because managed instances already have a private host-to-guest control path.
Defining the connection abstraction now preserves that future without making
the first useful customer outcome depend on a public long-lived transport.
