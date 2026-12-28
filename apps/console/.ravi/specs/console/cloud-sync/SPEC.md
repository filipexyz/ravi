---
id: console/cloud-sync
title: "Console Cloud Sync"
kind: capability
domain: console
capability: cloud-sync
tags:
  - sync
  - local-first
  - sqlite
  - postgres
  - crm
  - data-plane
owners:
  - ravi-console
status: draft
normative: true
---

# Console Cloud Sync

## Intent

Cloud Sync is the Ravi Cloud capability that lets local-first Ravi data become
available across Console, managed runtimes, and multiple installations without
making the open-source runtime depend on remote Postgres.

Local Ravi remains useful offline. Console stores authorized synced data in
Postgres and R2 so product views, CRM, audit, billing, and managed runtime
continuity survive disposable sandboxes.

Managed runtime instances are treated as governed local-first installations.
They MAY keep local cache and workspace/session state, but accepted product
state MUST converge through the same Console Data Plane instead of writing
directly to product databases.

## Boundary

The Console owns cloud authorization, organization membership, project scope,
remote projections, conflict policy, and retention.

The OSS repo owns local storage, local event generation, local outbox/inbox
processing, and offline behavior.

Cloud Sync MUST NOT require a local installation to use cloud sync. It is an
opt-in linked installation behavior.

A managed runtime instance MAY use Cloud Sync as an always-on installation path,
but it MUST still be scoped by installation identity, organization membership,
project access, domain, and explicit capabilities. Managed runtime leases and
instance tokens MUST NOT be treated as generic sync authorization.

## Data Classes

Console MUST classify domains before syncing:

- `local_only`: runtime scratch, debounce state, active provider handles,
  local file paths, transient queue state.
- `syncable`: contacts, platform identities, contact policies, CRM events,
  CRM projections, selected chats/messages, tasks, threads, tags, artifacts
  metadata, selected runtime traces, selected session metadata, selected
  provider session continuity metadata, and managed instance health summaries.
- `cloud_owned`: organizations, billing, entitlements, provider secrets,
  connector credentials, managed runtime instances, managed runtime leases,
  channel host credentials, runtime placement policy, and secret custody.
- `ephemeral_runtime`: sandbox-local cache and temporary execution files.

Only `syncable` data participates in bidirectional sync.

Managed runtime instances MAY maintain a local mirror of cloud-owned identifiers
for correlation, but they MUST NOT sync cloud-owned secrets, billing settings,
entitlements, placement policy, lease token plaintext, or channel credentials as
bidirectional data.

## Event Model

Cloud Sync SHOULD use append-only domain events as the exchange primitive.

Each uploaded event MUST include:

```json
{
  "eventId": "uuid-or-deterministic-id",
  "originInstallationId": "uuid",
  "organizationId": "uuid",
  "projectId": "uuid|null",
  "domain": "crm",
  "eventType": "crm.activity.logged",
  "entityType": "activity",
  "entityId": "crm_activity_...",
  "entityRevision": 12,
  "idempotencyKey": "string",
  "occurredAt": "iso8601",
  "payload": {},
  "evidenceRefs": [],
  "schemaVersion": 1
}
```

The Console Data Plane validates the event, writes a cloud sync ledger row, and
updates Postgres projections.

Managed runtime instances SHOULD emit sync events with their installation id as
`originInstallationId`. Execution sandboxes SHOULD normally emit runtime events
and trace events, not generic Cloud Sync events, unless the lease explicitly
authorizes a syncable domain write.

## Conflict Policy

Conflict handling MUST be domain-specific:

- append-only ledgers do not conflict; they dedupe by event id or idempotency
  key.
- CRM facts use `proposed`, `confirmed`, `rejected`, `superseded`.
- tasks use revisioned status transitions.
- contact profile fields may resolve field-by-field with provenance.
- destructive deletes SHOULD be tombstones, not physical deletes, until all
  linked installations have observed them.

Generic last-write-wins MUST NOT be the default conflict policy for CRM or
identity data.

## Cursors

Cloud Sync MUST use monotonic cursors per organization, installation, project,
and domain.

Download and ack requests that do not include a project id MUST explicitly set
`scope=organization`. Omitting the project id MUST NOT silently fall back to an
organization-wide dataset.

The Console SHOULD materialize:

```text
cloud_sync_events
  id
  organization_id
  project_id nullable
  origin_installation_id nullable
  sequence
  domain
  event_type
  entity_type
  entity_id
  entity_revision nullable
  idempotency_key
  payload_json
  evidence_json
  occurred_at
  created_at

cloud_sync_cursors
  organization_id
  installation_id
  project_id nullable
  domain
  last_delivered_sequence
  last_acked_sequence
  updated_at
```

## Projection Efficiency

Cloud Sync events are an exchange and audit primitive, not the primary query
surface for product screens.

The Console MUST maintain domain projections for hot UI reads such as CRM
contacts, accounts, opportunities, tasks, timelines, and relationship state.
Product views SHOULD query projections first and load ledger events only for
audit, replay, and conflict explanation.

Upload and download endpoints SHOULD be page-based and batch-based. A sync
client MUST be able to send and receive many ordered events per request, bounded
by byte size and event count.

Large or sensitive event evidence SHOULD be stored as blob references instead
of repeated JSON payloads in `cloud_sync_events`.

Long-lived ledgers MAY compact domain state into snapshots, but compaction MUST
preserve enough event identity, provenance, and tombstones for linked
installations to dedupe and converge.

## Security

Sync access MUST be scoped by linked local installation, organization,
membership, project access, and requested domain.

A local installation MUST NOT be able to sync cloud-owned secrets, provider
tokens, billing settings, or managed runtime lease credentials.

A managed runtime instance MUST NOT be able to use its instance identity to
download all organization data. It receives only the domains and project scopes
authorized for that instance, session, agent, or lease.

Execution sandboxes MUST NOT receive Cloud Sync credentials by default. When a
sandbox needs to write syncable data, it SHOULD call a managed instance or
Console Data Plane broker using a scoped action grant rather than holding a
long-lived sync token.

Sync payloads MUST follow the same redaction, encryption, and blob-reference
rules as `console/data-plane`.

## Acceptance Criteria

- A local Ravi can create CRM data offline and upload it when linked.
- Console can show synced CRM data in Postgres-backed UI.
- A managed runtime can read/write through the same Data Plane without
  becoming the owner of durable storage.
- A managed runtime instance can preserve local-first session/workspace state
  while Console remains the owner of cloud policy, secrets, projections, and
  retention.
- Deleting a sandbox never deletes accepted sync data.
- Conflict handling is explicit per domain and does not silently overwrite
  enterprise CRM state.
