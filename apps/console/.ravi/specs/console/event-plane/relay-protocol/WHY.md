---
id: console/event-plane/relay-protocol
mode: why
---

# Why

## Why Reuse The Local Dispatcher

Remote control should be another client of the same typed Ravi runtime, not a
second execution engine. Reusing the dispatcher preserves tool semantics,
sandboxing, approvals, streaming, cancellation, and local state.

The connection origin remains explicit so methods that are safe only for a
trusted local UI can reject remote callers.

## Why Multiplex Streams

One physical installation connection must support multiple controllers,
sessions, projects, and organizations without opening one socket per task.
Explicit stream keys isolate lifecycle, ordering, policy, and failures.

## Why Sequence Plus Cursor

Sequence numbers deduplicate retries inside a logical stream. A relay cursor
recovers frames after a physical reconnect. Neither mechanism is a durable
business ledger, so Ravi Control operations and canonical local chat remain
separate authorities.

## Why Typed Messages

A raw TCP, shell, or HTTP tunnel would expose too much local authority and make
authorization impossible to reason about. Typed methods let Console and local
Ravi independently classify and allow actions.

## Why No E2E Claim Yet

TLS protects transport to the relay, but the relay must currently route and
authorize normalized messages. Application-layer end-to-end encryption would
change diagnostics, policy inspection, key recovery, and multi-client behavior.
It needs a separate threat model and cannot be implied by TLS.
