---
id: console/event-plane/delivery-bridge
mode: why
---

# Why

## Why Wake-Up Before Connected Delivery

A metadata-only wake-up gives most of the latency benefit while keeping one
existing delivery implementation. It is the smallest safe first integration
between relay presence and Agent Inbox durability.

## Why Polling Remains

Installations sleep, roam, lose connectivity, run old versions, or intentionally
disable remote control. Pulse/poll provides universal recovery and avoids making
an always-on socket a prerequisite for accepted work.

## Why Local Persistence Before NATS

Local Core NATS is a fast trigger fabric, not a durable handoff ledger. SQLite
allows the runner to resume after a crash and deduplicate Console retries.

## Why Separate Acks

Transport, persistence, local event emit, handler outcome, read, and resolution
have different owners and recovery behavior. Collapsing them hides lost work or
prematurely clears user-visible items.

## Why NATS Stays Local

Existing Ravi triggers already use local NATS effectively. Keeping it private
preserves that investment without exposing provider credentials or cloud
tenancy topology to every installation.
