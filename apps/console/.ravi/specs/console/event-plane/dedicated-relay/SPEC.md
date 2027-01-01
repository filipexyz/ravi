---
id: console/event-plane/dedicated-relay
title: "Dedicated Ravi Relay"
kind: feature
domain: console
capability: event-plane
feature: dedicated-relay
tags:
  - relay
  - websocket
  - dedicated-host
  - managed-runtime
  - firecracker
  - deck
owners:
  - ravi-console
status: draft
normative: true
---

# Dedicated Ravi Relay

## Intent

The Dedicated Ravi Relay is the first production-shaped deployment of the
provider-neutral outbound remote-control protocol. It gives local and managed
Ravi installations one governed rendezvous point without placing a long-lived
socket server inside Vercel Functions or exposing a Ravi listener publicly.

The first relay MAY share the existing dedicated runtime host with trusted runtime
infrastructure. Sharing one physical host is a P0 placement choice, not a
product contract. The relay protocol, tickets, records, and operator semantics
MUST remain portable to another dedicated host, region, container scheduler, or
customer environment.

## Canonical Topology

```text
Console / Vercel / Neon
  -> identity, organizations, grants, pairing, policy, audit
  -> short-lived signed installation/controller tickets

Internet TLS :443
  -> reverse proxy or direct TLS termination
  -> ravi-relay long-lived process
  -> installation/controller WebSocket rendezvous

Local Ravi
  -> outbound WSS
  -> canonical local RuntimeControl/session dispatcher

Managed runtime lease
  -> ravi-runtime-hostd
  -> Deck loopback SDK
  -> Firecracker + jailer sandbox
  -> bounded runtime-agent
```

Console is the durable control plane. The dedicated relay is the live transport
plane. Local Ravi remains the execution authority. Deck and Firecracker are an
optional managed-execution path and are not dependencies of ordinary local Ravi
remote control.

## Component Boundaries

### Console Control Plane

Console MUST own:

- installation, user, organization, membership, and project authority;
- Ravi Control roles, grants, enrollment, controller clients, revocation, and
  policy;
- issuance of audience-bound, short-lived connection tickets;
- relay desired state, safe presence projection, audit, usage, and incidents;
- durable Ravi Control operations and encrypted chat delivery mirrors.

Console MUST NOT proxy live frames through an ordinary request/response Vercel
Function. Vercel Functions MAY issue tickets, read safe presence, request a
disconnect, or mutate canonical policy.

### Dedicated Relay

`ravi-relay` MUST:

- accept only TLS WebSocket upgrades at the public boundary;
- validate ticket audience, signature, expiry, nonce, installation/client,
  account, installation organization binding, controller/resource grant,
  protocol range, and revocation state;
- route typed Ravi protocol messages without interpreting local tool behavior;
- maintain bounded live connection, stream, sequence, ack, cursor, and
  backpressure state;
- expose safe health, metrics, and authenticated internal control surfaces;
- close affected connections when revocation or policy invalidation arrives;
- continue serving local Ravi remote control when Deck or Firecracker is down.

The relay MUST NOT own organization policy, long-term session/chat identity,
durable operation outcome, arbitrary customer payload storage, local execution,
or Firecracker lifecycle.

### Local Ravi

Local Ravi MUST open the installation connection outbound. Its relay runner
MUST dispatch allowed remote methods through the canonical Ravi runtime/session
control surface with origin `remote_control`. It MUST NOT expose the local
app-server, daemon, NATS, tool, or debug listener publicly.

### Hostd, Deck, And Firecracker

`ravi-runtime-hostd` is the Console-facing host agent. It owns host
registration, capacity, lease admission, execution-driver orchestration,
terminal reconciliation, and cleanup reporting.

Deck is the preferred first host-local Firecracker driver. Hostd SHOULD consume
Deck through its generated loopback SDK instead of shelling out or duplicating
VM lifecycle code. Deck MAY own image/template records, VM intents, launch
plans, Firecracker API calls, and local stop/destroy mechanics.

Deck MUST remain bound to loopback or a private operator network. It MUST NOT
accept browser, organization, pairing, or public relay credentials and MUST NOT
become an internet-facing Console authority.

Firecracker microVMs are bounded execution units. They MUST NOT contain the
relay, Console authorization, channel plane, global NATS, billing policy, or
durable customer authority.

A persistent managed Ravi instance MAY use the same installation relay
protocol after Console issues an explicit managed installation identity. An
ephemeral per-turn or per-tool sandbox MUST use lease-scoped bootstrap and MUST
NOT mint or retain a long-lived installation identity.

## Dedicated Host Layout

The initial host SHOULD use independent systemd services and cgroup v2 slices:

```text
ravi-platform.slice
  -> TLS ingress
  -> ravi-relay
  -> ravi-runtime-hostd
  -> Deck gateway
  -> telemetry

ravi-sandboxes.slice
  -> Firecracker jailer per sandbox
  -> unique uid/gid, cgroup, network namespace, TAP, scratch disk
```

Only the relay TLS ingress MAY be publicly reachable. Deck, hostd admin, VM API
sockets, metrics, and debug endpoints MUST remain loopback/private. SSH SHOULD
be restricted to the operator network.

The relay service MUST NOT declare a process dependency such as
`Requires=deck.service`. Deck draining, restart, image maintenance, or sandbox
failure MUST NOT disconnect ordinary local Ravi installations.

The first 16-thread/64-GiB host SHOULD begin with a declared envelope equivalent
to:

- four logical CPUs and 12 GiB maximum for trusted platform services;
- twelve logical CPUs and 44 GiB maximum for the sandbox pool;
- at least 8 GiB left outside ordinary admission as host recovery headroom;
- explicit disk quotas for images, scratch disks, logs, and relay artifacts.

These values are an initial operating profile, not a public SKU. Admission MUST
use measured host capacity and MUST fail closed before host recovery headroom is
consumed.

## Network And Storage

- Firecracker MUST run through jailer or an equally restrictive boundary with
  a unique uid/gid, cgroup, network namespace, and bounded resources per VM.
- VM TAP traffic MUST pass a host firewall that denies host, metadata, and
  lateral-VM access by default and applies explicit egress policy.
- Relay and sandbox queues MUST be memory bounded and MUST NOT use the host disk
  as an unbounded customer-payload spool.
- Canonical relay records remain in Console Postgres. The relay MUST NOT query
  Postgres for every frame.
- Upgrade tickets SHOULD be verifiable offline from rotated public signing
  material. Revocation MUST also have an authenticated push/control path so a
  long ticket TTL is not required.
- RAID1 is availability against one disk failure, not backup. Durable host
  configuration, image manifests, and required managed-instance state MUST have
  encrypted off-host recovery.

## Dedicated Relay Preview

The relay preview follows Managed Ravi P0. It is important and intentionally
preserved, but it is not on the current P0 critical path. Its first method
profile remains read-only so the future transport can be validated before any
remote mutation.

The user-visible proof is one authorized operator opening a Console
installation detail, seeing bounded online presence, and reading a safe runtime
description and safe session list. Session projection MUST omit prompts,
messages, tool payloads, file content, provider credentials, and channel
credentials.

It MUST include:

- one provider-neutral `ravi-relay` process running as a hardened service on the
  dedicated host behind production-shaped TLS;
- one real linked local Ravi installation opening an outbound WSS connection;
- one authenticated controller paired through Console-owned state;
- exactly one organization context per stream, including a negative
  cross-organization test;
- protocol initialization, safe presence, request/response, ack, heartbeat,
  close, reconnect, bounded replay, and narrow revocation;
- only read-only `runtime.describe` and `session.list` application methods;
- safe metrics, audit correlation, deployment, restart, incident, and rollback
  procedures.

The relay preview MUST NOT include:

- arbitrary shell, tool, file, prompt, provider, approval, or mutating methods;
- Agent Inbox, Ravi Mail, or agent-to-agent delivery integration;
- Deck/Firecracker provisioning of a managed Ravi, which is delivered first
  through `console/managed-runtime/readiness`;
- multi-node relay high availability or a general customer rollout;
- application-layer end-to-end encryption claims.

The preview SHOULD prove that one linked Ravi outside managed infrastructure
implements the same Ravi-owned connection contract already used by Managed
Ravi's `private_ravi_sdk` adapter, without changing organization, agent,
session, event, or audit identity.

## Implementation Ownership

The Console (`apps/console`, MIT) SHOULD own connection-ticket issuance, canonical
relay records, authorization, audit, safe presence projection, the long-lived
relay service, and its deployment/runbooks. The relay service SHOULD be
isolated as an independently deployable package rather than coupled to the
Next.js request lifecycle.

The local runtime (`src/`) SHOULD own only the generic outbound relay runner,
provider-neutral protocol codec, bounded reconnect/checkpoint state, and local
dispatch adapter for approved public methods. Console organization policy,
cross-organization routing, product quotas, and relay deployment policy MUST
stay out of the local runtime; the operator's own relay hosts and credentials are
configuration outside the repository.

The dedicated host owns no product authority. Its systemd, ingress, firewall,
cgroup, telemetry, and recovery configuration materialize the Console-owned
contract and MUST remain replaceable without changing installation/controller
identity.

## Non-Negotiable Invariants

- The relay is not a reverse proxy to a raw local app-server.
- Local Ravi and Console both retain their policy boundaries.
- Relay availability or transport ack is not local acceptance or durable
  operation success.
- Deck and Firecracker are not required for ordinary local Ravi reachability.
- No provider-specific socket, VM, process, or host id becomes Ravi product
  identity.
- No production tenant execution begins until jailer, cgroup, namespace,
  firewall, resource, log, and cleanup checks pass.
