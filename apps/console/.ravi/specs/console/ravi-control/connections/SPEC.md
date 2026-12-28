---
id: console/ravi-control/connections
title: "Ravi Control Connections"
kind: feature
domain: console
capability: ravi-control
feature: connections
tags:
  - ravi-control
  - sdk
  - websocket
  - relay
  - enrollment
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Connections

## Intent

Connections make a governed Ravi installation reachable without making
network reachability an authorization decision. Product code addresses one
connection abstraction with two adapters.

## Private Managed Adapter

`private_ravi_sdk` is the first accepted adapter:

```text
Console durable operation
  -> outbound runtime-control claim from the dedicated host
  -> private host/guest network
  -> narrow @ravi-os/sdk context
  -> local Ravi authority
```

The browser and Vercel MUST NOT connect directly to Deck, hostd, a guest, a
private IP, or the Ravi gateway. Runtime-control owns the private connection and
credential custody. Controller credentials are independently revocable,
installation-scoped, opaque to Console product rows, and never returned to the
browser.

## Linked Relay Adapter

`remote_relay` connects existing local/customer Ravi installations outbound:

```text
Console PDP and operation ledger
  -> short-lived controller or operation ticket
  -> assigned long-lived relay cell
  -> outbound TLS WebSocket from Ravi
  -> local typed control dispatcher
```

No inbound port, public SDK gateway, daemon listener, NATS listener, VPN, or
firewall exception is required. The relay is an authenticated application
tunnel, not a byte-level reverse proxy.

The first relay cell runs as a provider-neutral long-lived service on dedicated
infrastructure. Vercel remains the stateless UI/API/PDP. Relay placement MUST be
hidden behind Ravi-owned installation, connection, stream, cursor, and ticket
models. Cloudflare Durable Objects or another provider MAY be a future adapter
without changing the protocol.

## Enrollment And Identity

1. Console issues a one-time, short-lived enrollment grant for one organization.
2. The installation generates an asymmetric key pair locally.
3. The private key never leaves the installation boundary.
4. Console records the public key, installation identity, organization binding,
   expected protocol, and revocation state.
5. Each connection proves possession through a signed challenge or
   sender-constrained credential.
6. Replay, wrong organization, expired grant, reused grant, and key mismatch
   fail before a connection becomes active.

Re-enrollment after organization transfer or compromise requires revocation
and a new identity ceremony. It cannot reuse ambient CLI login as installation
authority.

## Protocol

The relay protocol MUST be typed and versioned, with distinct request,
response, notification, approval, cancel, ack, heartbeat, and close frames.
Frames include bounded organization, installation, actor, client, stream,
operation, chat/session/turn, sequence, cursor, expiry, and correlation data as
required by the method profile.

Requirements:

- initialization and protocol/method-profile negotiation;
- monotonic per-stream sequencing and dedupe;
- bounded frames, queues, chunking, rate limits, and idle cleanup;
- heartbeat, backpressure, reconnect with jitter, and resumable cursors;
- ticket audience, expiry, nonce, actor/resource scope, and policy version;
- transport ack distinct from local acceptance and operation outcome;
- large/binary data through authorized Ravi Artifact references.

The relay cannot mint operation grants, inspect secret-bearing content by
default, bypass local permission, or retain canonical chat history.

## Presence And Compatibility

Presence is a safe projection with adapter kind, status, protocol, capability
snapshot version, last connected/heartbeat, cursor age, compatibility, and
coarse close/failure code. Presence is not proof that a specific operation is
authorized or completed.

The Connections area MAY show channels/routes associated with the local Ravi
when their safe capability snapshot and current actor authority permit it.

## Tailscale

Tailscale MAY protect operator access to the dedicated host and emergency
diagnostics. It MUST NOT be required by a customer installation, browser, or
product flow and MUST NOT replace actor/resource authorization.
