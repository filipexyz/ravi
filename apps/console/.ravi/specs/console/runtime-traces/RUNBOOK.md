---
id: console/runtime-traces
title: "Runtime Traces Runbook"
kind: runbook
domain: console
capability: runtime-traces
owners:
  - ravi-console
status: draft
normative: true
---

# Runbook

## Debug Missing Trace Events

1. Check runtime lease/session id.
2. Check Data Plane ingest response for the event id.
3. Check Durable Object live stream for the session.
4. Check Queue backlog and dead-letter queue.
5. Check Postgres `runtime_trace_events` by trace session id and sequence.
6. Check R2 blob ref only if the event claims a blob exists.

## Debug Bad UI Replay

1. Verify event sequence has no gaps.
2. Verify turn ids and tool call ids match event payloads.
3. Verify blob authorization before fetching full payload.
4. Verify redaction did not remove required safe preview fields.

## Safe Operator Fields

Use request id, trace session id, turn id, event id, sequence, status, and
hashes. Do not paste raw prompts, customer messages, tool outputs, or provider
raw payloads into incident channels.
