---
id: console/data-plane
title: "Console Data Plane"
kind: capability
domain: console
capability: data-plane
tags:
  - data-plane
  - postgres
  - hyperdrive
  - cloudflare
  - security
  - sync
owners:
  - ravi-console
status: draft
normative: true
---

# Console Data Plane

## Intent

The Console Data Plane is the server-side API layer that lets local Ravi
installations, managed runtime sandboxes, connector Workers, and future product
surfaces read and write durable Ravi Cloud data without direct database access.

It MUST preserve local-first Ravi semantics: the open-source runtime can keep
using local SQLite as its primary local store. The Data Plane is a remote peer
and product source of truth for cloud-owned or synced data, not a replacement
for the local database.

## Storage Decision

The durable Console product database MUST remain Postgres.

Cloudflare Hyperdrive SHOULD be used for Cloudflare Worker access to Postgres.
Hyperdrive is a connection and pooling layer, not a database and not a domain
source of truth.

The default storage roles are:

- Postgres: relational product records, projections, ledgers, runtime trace
  metadata, billing facts, audit rows, authorization records.
- R2: large encrypted blobs such as full prompts, raw tool input/output,
  provider raw events, stdout/stderr, attachments, snapshots, and artifacts.
- Cloudflare Queues: asynchronous ingest, retry, and backpressure.
- Durable Objects: per-session realtime coordination, short-lived buffers,
  fanout to Console UI, and live cursors.
- Workers Analytics Engine: operational metrics and aggregate observability.
- D1: optional future edge cache/read model for small bounded data. D1 MUST NOT
  be the P0 source of truth for CRM, runtime traces, billing, or audit.

## Boundary

Managed runtimes, hostd processes, local installations, and browsers MUST NOT
connect directly to Postgres, Hyperdrive, or R2 credentials.

They MUST call Ravi-owned APIs that enforce:

- organization and project authorization;
- actor identity;
- lease or installation scope;
- idempotency;
- payload size limits;
- redaction and encryption policy;
- audit and usage metering;
- rate limits and quotas.

## Architecture

The target write path is:

```text
local Ravi / runtime sandbox / connector
  -> Console Data Plane API
  -> validation + authorization + idempotency
  -> Queue for durable async ingest when needed
  -> Worker consumer
  -> Hyperdrive
  -> Postgres projection/ledger rows
  -> R2 encrypted blobs for large payloads
```

The Data Plane SHOULD prefer batch ingest endpoints for hot paths. A runtime or
connector SHOULD be able to submit multiple ordered events in one request with a
single lease token and a bounded body size.

The target realtime runtime path is:

```text
runtime sandbox
  -> Data Plane event ingest
  -> Queue
  -> Durable Object session stream
  -> Console UI live viewer
  -> Postgres/R2 durable persistence
```

For realtime views, an event is considered accepted only after the Data Plane
has either committed it to Postgres or durably enqueued it for persistence.
Durable Objects MAY receive the event before the Postgres commit, but they MUST
NOT be the only accepted copy.

## Authentication

Data Plane requests MUST use one of these Ravi-owned credentials:

- local installation token from `console/auth/local-ravi-link`;
- managed runtime lease token from `console/managed-runtime` (not in this tree yet; arrives with the cloud modules port);
- connector Worker service identity from `console/connectors`;
- internal service HMAC or mTLS credential for trusted server-to-server calls.

Tokens MUST be scoped to one organization and SHOULD be scoped to one project,
session, lease, installation, or bridge whenever possible.

The Data Plane MUST store only token hashes or references. Plain tokens are
available only at issuance time.

## API Classes

The Data Plane SHOULD expose separate API classes:

- `sync`: local-first domain event upload/download.
- `runtime-traces`: runtime session, turn, event, tool, and blob ingest.
- `managed-runtime-events`: host, lease, sandbox, and runtime-agent lifecycle
  event ingest for managed runtime P0.
- `crm`: durable CRM projections and event ledgers.
- `contacts`: contact identity graph and policy data.
- `usage`: billing-ready usage facts.
- `audit`: security and product audit events.
- `blob`: presigned or proxied encrypted blob write/read.

Each class MUST define its own scopes and payload limits.

## Idempotency

Every write endpoint MUST accept an idempotency key or deterministic event id.

The idempotency key MUST include enough scope to prevent cross-organization
collisions:

```text
organization_id + source_kind + source_id + event_id
```

Retries MUST return the previously accepted result when the request hash
matches. Conflicting retries with the same key and different request hash MUST
return a safe conflict error.

## Payload Policy

Postgres rows SHOULD contain queryable fields and safe previews only.

Large or sensitive payloads MUST be stored as encrypted R2 blobs with:

- organization id;
- project id when available;
- resource type;
- resource id;
- content hash;
- size;
- schema version;
- retention class;
- encryption key version;
- sensitivity class.

The Data Plane MUST NOT store raw credentials, bearer tokens, provider refresh
tokens, lease tokens, QR payloads, or authorization headers in Postgres, R2,
logs, Sentry, or Analytics Engine.

## Efficiency Rules

- Worker-to-Postgres access SHOULD use Hyperdrive to avoid cold-isolate
  connection storms.
- Hot event producers SHOULD batch writes and use monotonic sequence ranges
  instead of issuing one remote request per runtime delta.
- Hot write paths SHOULD enqueue and batch where user experience does not
  require synchronous confirmation.
- Runtime event ingest MUST allow realtime delivery to the UI without waiting
  for Postgres commits for every single event.
- Durable Objects MAY buffer live events briefly, but durable persistence MUST
  be Queue + Postgres/R2.
- Large payload uploads SHOULD be deduplicated by content hash before creating
  new R2 objects.
- Full-text/search-heavy views SHOULD use purpose-built indexes or derived read
  models instead of overloading append-only event tables.
- Local installations SHOULD sync in pages/cursors and MUST NOT download whole
  organization datasets by default.

## Acceptance Criteria

- A managed runtime can record a full execution without direct database access.
- A local Ravi installation can upload sync events and download remote events
  through a scoped API.
- The Console UI can show durable records from Postgres and fetch large blobs
  only after authorization.
- Hyperdrive is used only inside Cloudflare Workers; it is never exposed as a
  public runtime dependency.
- Losing a runtime sandbox does not lose CRM, contact, or runtime trace data
  that was accepted by the Data Plane.
