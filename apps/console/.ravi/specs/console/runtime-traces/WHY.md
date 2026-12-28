---
id: console/runtime-traces
title: "Why Runtime Traces"
kind: why
domain: console
capability: runtime-traces
owners:
  - ravi-console
status: draft
normative: true
---

# Why

Runtime traces are the product evidence layer for managed agents. Without them,
Ravi Cloud cannot answer what happened, why an agent billed a customer, which
tool changed external state, or why a failure occurred.

The OSS runtime already records local traces in SQLite (`session_events`,
`session_turns`, `session_trace_blobs`). Console should mirror the same concept
with cloud-grade persistence, authorization, retention, and UI.

Storing everything in Postgres would make timeline queries heavy and retention
expensive. Storing everything only in R2 would make filtering, billing, and UI
queries awkward. The efficient split is Postgres metadata + R2 large blobs.

Durable Objects are needed for live viewing because users should see remote
agent execution in near real time. They should not become the trace database.
