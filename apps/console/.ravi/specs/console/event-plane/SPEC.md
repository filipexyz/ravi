---
id: console/event-plane
title: "Ravi Remote Relay Transport"
kind: capability
domain: console
capability: event-plane
tags:
  - remote-control
  - relay
  - runtime
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Remote Relay Transport

## Intent

The Event Plane is the provider-neutral live transport used by Ravi Control to
reach linked Ravi installations. It is an outbound authenticated application
tunnel, not an organization event bus, reverse proxy, durable product ledger,
or public local listener.

`console/ravi-control` owns product identity, organization tenancy, chat,
access, operations, activity, and readiness. This capability owns only relay
enrollment, connections, streams, protocol, presence, backpressure, reconnect,
and transport security.

## Topology

```text
Console actor
  -> Console authorization and durable Ravi Control operation
  -> short-lived controller/operation ticket
  -> assigned long-lived relay cell
  -> outbound TLS WebSocket from one linked Ravi installation
  -> local typed control dispatcher
  -> local Permission Provider Runtime and execution authority
```

The installation initiates the connection. No inbound firewall rule, public
SDK/daemon/NATS listener, raw SSH, port forwarding, or customer VPN is required.

The first production relay runs outside Vercel Functions as a long-lived,
provider-neutral service on dedicated infrastructure. Vercel remains the
stateless UI/API/PDP and durable product control plane. Provider/shard topology
MUST stay hidden behind Ravi-owned installation, connection, stream, cursor,
and ticket records.

## Authority

The relay MUST NOT:

- mint or broaden an operation grant;
- infer permission from connection or network presence;
- own organization/team policy or local Ravi policy;
- expose a byte-level path to the SDK gateway;
- become canonical chat, operation, audit, task, billing, or content storage;
- retain provider or installation credentials beyond bounded connection needs;
- execute local tools, shell, files, channels, or provider calls itself.

Console and local Ravi authorization are both required according to
`console/ravi-control/access`. The relay verifies tickets and route scope, then
forwards only typed frames allowed by the negotiated method profile.

## Identity

Every stream resolves exactly one organization, installation, controller
actor/client, method profile, and operation or read ticket. One installation
belongs to one organization trust domain. Multi-organization installations and
implicit cross-organization multiplexing are not supported.

CLI login, installation enrollment, installation connection identity,
controller/view ticket, and operation grant are separate capabilities.
Possession of one MUST NOT imply another.

## Protocol

The relay protocol MUST follow `console/event-plane/relay-protocol` and
`console/ravi-control/connections`:

- explicit initialization and version/method negotiation;
- typed request, response, notification, approval, cancel, ack, heartbeat, and
  close frames;
- organization, installation, actor, client, stream, operation, and canonical
  chat/session/turn correlation when applicable;
- monotonic per-stream sequence, dedupe, acknowledgement, and cursor;
- bounded frames, chunks, queues, rates, retries, and idle cleanup;
- reconnect with jitter and bounded replay;
- transport ack distinct from local acceptance and terminal operation result;
- large/binary payloads through separately authorized Ravi Artifact references.

## Durability

The relay is not durable business storage. Ravi Control operations are persisted
before eligible remote delivery and recover according to their TTL,
idempotency, and unknown-outcome rules. Canonical chat remains local Ravi state;
Console MAY retain the encrypted mirror defined by
`console/ravi-control/chat`.

Agent Inbox and Ravi Mail are separate products. They are neither relay
fallbacks nor Ravi Control prerequisites. Local private NATS MAY remain an
installation implementation detail but is not part of relay tenancy or
delivery.

## Capability Map

- `console/event-plane/control-plane`: legacy enrollment/controller records
  being normalized under Ravi Control identity.
- `console/event-plane/dedicated-relay`: long-lived deployment and host
  boundaries.
- `console/event-plane/relay-protocol`: typed wire protocol and flow control.
- `console/event-plane/tenancy-security`: connection credentials, isolation,
  revocation, and containment; Ravi Control wins on product tenancy.
- `console/event-plane/readiness`: relay-specific activation and failure gates.
- `console/event-plane/delivery-bridge`: separate Agent Inbox integration
  research; outside Ravi Control and not inherited as a prerequisite.

## Explicit Exclusions

- organization-wide NATS/JetStream or direct broker credentials;
- Agent Inbox, Mail, and agent-to-agent communication;
- public local SDK, daemon, NATS, shell, or tool listener;
- multi-organization installation identity;
- generic reverse proxy, arbitrary HTTP tunneling, or blanket SDK invocation;
- relay-owned product policy, canonical content, or operation outcome.

## Rollout

Relay delivery begins only after canonical managed chat, installation identity,
dual authorization, operation grants, and safe activity are accepted through
the private adapter. Read-only `runtime.describe` and agent/session discovery
preview first. Chat and mutations follow only when the same Ravi Control
semantics pass. Final readiness is governed by
`console/ravi-control/readiness`.
