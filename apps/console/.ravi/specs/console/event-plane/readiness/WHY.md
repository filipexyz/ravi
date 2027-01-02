---
id: console/event-plane/readiness
title: "Remote Relay Readiness Why"
kind: why
domain: console
capability: event-plane
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Why

The relay remains strategically important because Console must eventually
control Ravi installations that do not share a private network with managed
runtime. It is deferred, not removed.

Managed Ravi goes first because runtime-control can reach its guest privately
through the existing Ravi SDK and therefore delivers useful one-click product
value without a public long-lived transport. This also hardens the product-level
connection, identity, authorization, event, and audit contract before the relay
has to carry it across the internet.

Keeping relay readiness separate prevents Agent Inbox, central NATS, durable
delivery, or agent-to-agent scope from becoming accidental prerequisites for
basic remote control.
