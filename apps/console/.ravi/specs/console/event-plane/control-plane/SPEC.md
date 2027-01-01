---
id: console/event-plane/control-plane
title: "Remote Control Relay Control Plane"
kind: feature
domain: console
capability: event-plane
feature: control-plane
tags:
  - installations
  - enrollment
  - pairing
  - clients
  - sessions
  - audit
owners:
  - ravi-console
status: draft
normative: true
---

# Remote Control Relay Control Plane

## Intent

The relay control plane turns Ravi Control installation identity and
authorization into connection enrollment, controller tickets, relay sessions,
protocol policy, and an auditable desired/observed connection state.

It MUST remain independent from the relay transport provider and MUST NOT store
raw local credentials or customer payloads.

## Ravi-Owned Records

The Console SHOULD materialize records equivalent to:

```text
ravi_installations                 -- canonical in Ravi Control
ravi_connection_enrollments
relay_clients
relay_client_grants
relay_sessions
relay_stream_checkpoints
relay_policy_versions
relay_usage_samples
relay_incidents
```

Existing Ravi Control installation, membership, project, operation, activity,
chat, and runtime records remain canonical in their owning domains. Relay
records reference them; they do not duplicate their authority.

Provider ids, socket ids, edge/shard ids, and connection ids are provenance
fields only.

## Installation

An installation represents one Ravi runtime boundary on one device or managed
host. It MUST have:

- stable Ravi id and installation public identity;
- exactly one organization trust-domain binding and lifecycle status;
- safe name, platform, architecture, Ravi version, and last-seen metadata;
- independent revocation state;
- one active connection enrollment at a time per protocol profile.

Device metadata is descriptive, not authorization. Reinstall/restore behavior
must not silently clone an installation identity.

## Organization Binding

The installation organization binding is canonical in Ravi Control. Moving an
installation requires revoke and re-enrollment; the relay cannot add another
organization binding. Membership and project changes affect controller/action
authorization without mutating installation identity.

## Enrollment

Enrollment binds an installation proof to the authenticated Ravi account and
returns a relay-scoped credential. It MUST:

1. authenticate through a supported Ravi/Console account flow;
2. verify installation challenge/proof and supported protocol range;
3. resolve the Ravi-owned installation and current account;
4. create or rotate a scoped relay credential;
5. return only safe installation/environment metadata;
6. persist hashes or approved vault references, never raw long-lived secrets;
7. audit issuance without credential material.

API key authentication alone MUST NOT grant remote control. CLI access tokens,
refresh tokens, browser cookies, and relay credentials MUST NOT be
interchangeable.

Relay credentials SHOULD be short-lived, refreshable, installation-bound, and
limited to relay connection operations. Account or installation change MUST
invalidate incompatible enrollment state.

## Connection Tickets

The dedicated relay SHOULD admit physical connections through signed,
audience-bound upgrade tickets issued by Console after canonical authorization.
Installation and controller tickets are separate credential classes.

The P0 ticket MUST bind at least:

```text
issuer
audience = relay_installation | relay_controller
ticket_id / nonce
installation_id
client_id nullable
account_id
organization_id
protocol range
issued_at
expires_at
policy_version
```

P0 upgrade tickets MUST be single-use and expire within 60 seconds. A reconnect
requires a fresh ticket. The relay SHOULD verify tickets offline through rotated
public verification material so ordinary frames do not query Console or
Postgres.

Immediate revocation MUST use a separate authenticated Console-to-relay control
path that can close matching sessions before ticket expiry. Internal relay
control credentials MUST NOT be accepted as user, CLI, installation, or
controller credentials.

## Pairing And Controller Clients

Pairing authorizes a controller device/app to target an installation. Pairing
MUST be explicit, short-lived, single-use, bound to the authenticated account
and installation, and subject to workspace/organization policy.

The user MUST be able to list and revoke controller clients. Client metadata
MAY include safe display name, type, platform, app version, created time, and
last-seen time. It MUST NOT expose controller secrets.

Pairing grants controller reachability, not organization or action permission.
Every stream/action is authorized separately.

## Relay Session And Presence

A relay session is one physical installation connection. It SHOULD track:

```text
session_id
installation_id
enrollment_id
protocol_version
connected_at
last_seen_at
disconnect_at
disconnect_reason
relay_shard_ref
safe_network_region
status
```

Presence is advisory. A connected status MUST NOT be used as durable delivery
proof or organization authorization.

## Stream Checkpoint

The control plane MAY persist bounded safe checkpoint metadata needed for
reconnect and diagnostics: client, stream, organization, sequence, ack, cursor,
protocol, timestamps, and close reason. It MUST NOT turn arbitrary live payloads
into a permanent database.

Durable remote work belongs in the Ravi Control operation ledger. Canonical
chat remains local Ravi state with the authorized encrypted Console mirror.

## Policy

Relay policy MUST cover:

- allowed installation and client versions;
- organization binding plus client/installation/resource grants from Ravi
  Control;
- method/action classes and required scopes;
- payload, stream, connection, and rate limits;
- session, idle, replay, token, and pairing lifetimes;
- local approval requirements and remote approval eligibility;
- retention, residency, audit, and incident controls.

Policy evaluation results MUST be versioned and auditable. The client-supplied
organization, method, or scope is never authoritative.

## Operator Actions

At minimum:

```text
installation.enroll
installation.revoke
installation.transfer_revoke
client.pair
client.list
client.revoke
session.list
session.disconnect
policy.publish
diagnostics.read
```

Mutations MUST be idempotent where retries are expected and MUST produce audit
events with actor, target, reason, policy version, result, and request id.

## Reconciliation

A reconciler MUST compare desired Console policy with observed enrollments,
grants, clients, sessions, and protocol versions. It MUST detect:

- active sessions for revoked installations or clients;
- controller grants without current membership/resource permission;
- expired or stale credentials;
- unsupported versions;
- sessions absent past heartbeat timeout;
- orphaned provider/shard connections;
- repeated authorization or reconnect failures.

Repair MUST be bounded, idempotent, and audited.

## API Boundary

Public APIs expose Ravi-owned resources and safe status. Internal relay APIs MAY
use provider/shard ids but MUST authenticate the relay boundary independently
from user/CLI credentials.

No browser response or CLI JSON may contain relay bearer tokens, pairing
secrets after initial display, installation private keys, or raw stream payloads.

The browser MAY receive a one-time controller upgrade ticket only at the moment
it is opening the relay connection. That ticket MUST use the controller relay
audience, short expiry, no refresh capability, and no authority outside the
target organization, installation, actor, and method profile.
