---
id: console/watches/runtime
title: "Console Watch Runtime"
kind: feature
domain: console
capability: watches
feature: runtime
tags:
  - watches
  - providers
  - runtime
  - polling
  - webhooks
  - core
owners:
  - ravi-console
status: draft
normative: true
---

# Console Watch Runtime

## Intent

The watch runtime is the provider-neutral execution layer that turns external
provider changes into safe Agent Inbox items.

It MUST support multiple source modes without making GitHub webhook behavior
the core model:

- `webhook`;
- `provider_push`;
- `poll`;
- `scheduled_report`;
- `manual_sync`.

## Boundary

The watch runtime owns:

- adapter registration;
- watch eligibility checks;
- provider resource resolution;
- provider event normalization;
- cursor/watermark persistence;
- run records;
- dedupe and replay identity;
- matching events to active watches;
- inbox item creation;
- audit and safe diagnostics.

Provider adapters own:

- provider-specific webhook signature validation;
- provider-specific API calls;
- provider-specific pagination and cursor interpretation;
- provider-specific payload parsing;
- transformation into registry event ids and safe payload fields.

Adapters MUST NOT create inbox items directly. They MUST return normalized watch
events to the runtime dispatcher.

## Adapter Contract

Each implemented watch provider SHOULD register a watch adapter with:

```ts
interface WatchProviderAdapter {
  provider: string;
  sourceModes: WatchSourceMode[];
  listConnections(input): Promise<ProviderConnection[]>;
  resolveConnection(input): Promise<ProviderConnection>;
  resolveResource(input): Promise<ProviderResourceResolution>;
  normalizeProviderEvent(input): Promise<NormalizedWatchEvent[]>;
  poll?(input): Promise<WatchPollResult>;
  verifyWebhook?(input): Promise<VerifiedWebhookEnvelope>;
}
```

The runtime MUST reject providers that are present in the provider registry but
do not have an implemented watch adapter.

## Normalized Watch Event

Adapters MUST return normalized events with:

- `eventId`: stable event id when provider supplies one, otherwise Ravi-derived;
- `eventType`: registry watch event type;
- `provider`;
- `sourceMode`;
- `providerConnectionId` nullable;
- `providerInstallationId` nullable;
- `providerResourceId` nullable;
- `resourceRef`;
- `occurredAt`;
- `dedupeKey`;
- `sequenceKey` nullable;
- `source`: safe provenance;
- `target`: safe target metadata;
- `actor`: safe actor metadata;
- `payload`: safe provider-specific fields;
- `links`: top-level safe links array.

Normalized events MUST NOT include raw webhook bodies, raw provider headers,
provider tokens, provider secrets, raw email/message bodies, patches, diffs, or
large unbounded API responses.

## Runtime Tables

The runtime SHOULD materialize:

```text
watch_cursors
  id
  organization_id
  project_id nullable
  watch_id nullable
  provider
  source_mode
  provider_connection_id nullable
  provider_resource_id nullable
  event_type nullable
  cursor_key
  cursor_json
  high_watermark_json
  status
  last_run_id nullable
  last_seen_event_at nullable
  last_success_at nullable
  last_error_code nullable
  created_at
  updated_at

watch_runs
  id
  organization_id
  project_id nullable
  watch_id nullable
  provider
  source_mode
  trigger_type
  status
  started_at
  finished_at nullable
  cursor_before_json
  cursor_after_json
  events_seen
  events_matched
  inbox_items_created
  duplicate_events
  error_code nullable
  safe_message nullable
  metadata_json
```

`cursor_key` MUST be deterministic for a provider/source/resource/event cursor
boundary. It MUST NOT include secrets.

## Source Mode Rules

### Webhook

Webhook adapters MUST verify signatures before normalization.

Webhook dedupe SHOULD use provider delivery id plus normalized event type and
target resource.

Webhook handling SHOULD create a `watch_run` for observability, even when no
watch matches.

### Provider Push

Provider push adapters MUST verify the push substrate and provider payload. For
Google-style Pub/Sub/WebSub flows, the runtime MUST treat subscription lifecycle
as provider adapter state, not as watch core semantics.

Provider push MUST still produce normalized watch events and pass through the
same dispatcher as webhook and poll events.

### Poll

Polling providers MUST have cursor storage before their events are marked
implemented.

Poll runs MUST:

- load the previous cursor;
- fetch provider changes with bounded pagination;
- normalize provider facts to watch events;
- dedupe before inbox creation;
- update cursor only after safe persistence of matched event delivery state;
- record failures without advancing cursor past unknown work.

Initial poll creation SHOULD establish a baseline without backfilling historical
events unless the watch explicitly requests replay/backfill.

### Scheduled Report

Scheduled report providers compute events from periodic reads. They MUST store
the last report window and comparison state in `watch_cursors`.

Report/anomaly payloads MUST contain bounded summary fields and links to
provider UI or Ravi artifacts, not raw report dumps.

### Manual Sync

Manual sync runs are explicit user/agent-triggered runs. They SHOULD create
`watch_runs` but MUST NOT imply recurring scheduling.

Manual sync MAY update provider resources and cursors if the adapter declares
that behavior.

## Dispatcher

The dispatcher takes normalized watch events and:

1. validates `eventType` against the provider registry;
2. resolves provider resource and safe resource ref;
3. finds active watches by organization, provider, event type, resource, and
   filters;
4. creates at most one inbox item per watch/event dedupe key;
5. updates watch last-event/delivery fields;
6. advances Agent Inbox watermark through the inbox layer;
7. records audit/run counters.

The dispatcher MUST be provider-neutral. Adding Tiny, YouTube, GA4, Ads, Search
Console, Merchant Center, GBP, Telegram, WhatsApp, or Mercado Livre MUST NOT
require changing the dispatcher matching algorithm except for explicit new
filter operators approved in specs.

## Errors

Runtime public errors SHOULD use stable coarse codes:

- `WATCH_CAPABILITY_UNAVAILABLE`;
- `PROVIDER_CONNECTION_UNAVAILABLE`;
- `PROVIDER_RESOURCE_UNAVAILABLE`;
- `PROVIDER_PERMISSION_MISSING`;
- `WATCH_UNSUPPORTED_EVENT`;
- `WATCH_CURSOR_UNAVAILABLE`;
- `WATCH_RUN_FAILED`;
- `WEBHOOK_UNHEALTHY`;
- `RATE_LIMITED`.

Provider-specific failure details MUST stay in operator logs, secure diagnostics,
or audit metadata.

## Acceptance Criteria

- GitHub webhooks can continue to create inbox items through the dispatcher.
- A polling provider cannot be marked implemented without a cursor model.
- A provider push adapter can reuse the same normalized event dispatcher.
- Runs are auditable even when no active watch matches.
- Cursor advancement is safe against crash/retry and does not skip unknown work.
- New provider adapters can be added without changing Agent Inbox delivery
  semantics or local Ravi trigger subjects.
