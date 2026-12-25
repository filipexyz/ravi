---
id: console/runtime-traces
title: "Console Runtime Traces"
kind: capability
domain: console
capability: runtime-traces
tags:
  - runtime
  - traces
  - tools
  - observability
  - r2
  - postgres
owners:
  - ravi-console
status: draft
normative: true
---

# Console Runtime Traces

## Intent

Runtime traces are the durable, queryable record of what a Ravi agent did in a
local or managed runtime execution.

For Ravi Agents Cloud, traces are also the evidence layer for long-lived
governed sessions. A single Ravi session may span many turns, leases, sandboxes,
provider process restarts, and managed runtime instance restarts while remaining
one product session from the user's point of view.

The Console MUST eventually let an authorized user inspect:

- what the user/source asked;
- what prompt was sent to the provider;
- what the agent answered;
- which tools/functions were called;
- tool inputs and outputs;
- approvals and denials;
- token usage and cost;
- errors, interrupts, and terminal state.

## Boundary

Runtime traces are product observability and billing infrastructure. They belong
to Console/Ravi Cloud.

The open-source Ravi runtime owns local session traces and MAY export a public,
redacted trace stream to Console. It MUST NOT need Console to record local
traces.

Managed runtime sandboxes MUST emit trace events to Console through the Data
Plane. They MUST NOT write directly to Postgres or R2.

## Relationship To Remote Control Relay

Remote control is a transport origin, not trace-session identity. Relay
`clientId`, `streamId`, `messageId`, sequence, cursor, and session/shard refs MAY
be attached as bounded execution provenance, but MUST NOT replace Ravi session,
turn, event, installation, organization, or project identity.

Interactive deltas MAY travel live through the relay. The durable trace still
follows this capability's ingest, redaction, idempotency, sensitivity, and
retention rules. A relay transport acknowledgement MUST NOT mean that a trace
event or action outcome was durably persisted.

Remote requests, approvals, denials, cancellations, and tool outcomes SHOULD
carry stable action/request ids so an authorized operator can correlate relay
activity with canonical runtime trace events without storing raw relay frames.

## Canonical Model

Console SHOULD materialize:

```text
runtime_trace_sessions
  id
  organization_id
  project_id nullable
  agent_ref nullable
  local_installation_id nullable
  external_trace_id
  session_key
  session_name nullable       -- display-only label; never identity
  source_channel nullable     -- queryable source id, normalized where possible
  source_account_id nullable
  source_chat_id nullable
  source_thread_id nullable
  canonical_chat_id nullable
  managed_runtime_session_id nullable
  managed_runtime_instance_id nullable
  placement                  -- local | cloud
  runtime_provider
  runtime_model nullable
  status                     -- starting | active | idle | completed | failed | interrupted | expired
  started_at
  ended_at nullable
  safe_metadata_json
  created_at
  updated_at

runtime_trace_turns
  id
  trace_session_id
  organization_id
  project_id nullable
  source_turn_id nullable
  sequence
  runtime_lease_id nullable
  sandbox_id nullable
  status                     -- running | complete | failed | interrupted | aborted
  prompt_sha256 nullable
  system_prompt_sha256 nullable
  request_blob_ref nullable
  response_blob_ref nullable
  input_tokens
  output_tokens
  cache_read_tokens
  cache_creation_tokens
  cost_usd
  started_at
  completed_at nullable

runtime_trace_events
  id
  trace_session_id
  turn_id nullable
  organization_id
  source_event_id
  sequence
  runtime_lease_id nullable
  sandbox_id nullable
  event_type
  event_group
  severity                   -- debug | info | warning | error
  status nullable
  safe_preview nullable
  safe_payload_json
  blob_ref nullable
  occurred_at
  created_at

runtime_trace_tool_calls
  id
  trace_session_id
  turn_id nullable
  organization_id
  tool_call_id nullable
  tool_name
  runtime_lease_id nullable
  sandbox_id nullable
  status                     -- started | completed | failed | denied | interrupted
  input_preview nullable
  output_preview nullable
  input_blob_ref nullable
  output_blob_ref nullable
  approval_json
  duration_ms nullable
  started_at
  completed_at nullable

runtime_trace_blobs
  id
  organization_id
  trace_session_id
  turn_id nullable
  kind                       -- prompt | system_prompt | tool_input | tool_output | provider_raw | stdout | stderr | artifact
  r2_key
  sha256
  size_bytes
  sensitivity                -- metadata | content | restricted | secret
  encryption_json
  retention_class
  created_at
```

## Event Contract

Trace event names MUST be derived from canonical Ravi runtime events whenever
possible:

- `adapter.request`
- `message.user`
- `message.assistant`
- `assistant.delta`
- `assistant.message`
- `tool.started`
- `tool.completed`
- `tool.result_delivered`
- `approval.requested`
- `approval.completed`
- `turn.complete`
- `turn.failed`
- `turn.interrupted`
- `provider.raw`

Provider-specific native events MAY be captured as `provider.raw` only after
redaction and payload bounding. Product UI MUST prefer canonical events.

OSS channel ledgers may record inbound user messages as
`channel.message.received` before the runtime prompt is built. The OSS exporter
SHOULD map the resolved-session row to canonical `message.user` for Console UI.
It MUST NOT export generic/rejected routing mirror rows as chat messages.

## Long-Lived Managed Sessions

Runtime trace identity MUST follow Ravi session identity, not execution
container identity.

For managed runtime, Console SHOULD model:

- `runtime_trace_sessions` as the durable Ravi session/run envelope visible in
  Console Runs;
- `runtime_trace_turns` as ordered user/provider turns inside that session;
- `runtime_lease_id` and `sandbox_id` as execution provenance on turns, events,
  and tool calls when available;
- `managed_runtime_instance_id` as the persistent customer runtime boundary when
  the session runs inside a managed instance.

A new sandbox, host, process, provider app-server, or lease MUST NOT create a
new trace session by itself. It creates new execution provenance within the same
trace session unless Ravi session identity, project scope, organization, or
local installation identity actually changes.

Provider session ids, thread ids, display names, host ids, sandbox ids, and
lease ids are provenance. They MUST NOT be used as trace-session identity,
authorization, or dedupe keys.

When a long-lived managed session migrates between local, managed instance, and
execution sandbox placement, the UI SHOULD show that movement as placement and
execution metadata attached to the run, not as unrelated runs.

## CLI Ingest Contract

`POST /api/cli/runtime-traces/events` accepts one bounded trace batch. The batch
MUST be explicit enough for Console to validate it without guessing producer
intent.

Top-level shape:

```json
{
  "session": {},
  "turns": [],
  "events": [],
  "toolCalls": [],
  "blobs": []
}
```

Required producer rules:

- `session.sessionKey` MUST be present.
- `session.externalTraceId` SHOULD be stable for the same local runtime
  session across multiple export batches. Local OSS exporters SHOULD derive it
  from the local `sessionKey`, not from an upload request id. Console MUST use a
  stable `sessionKey`-derived fallback when the producer omits it.
- `session.externalTraceId` identity is scoped by organization and local
  installation. Console MUST NOT let a different local installation in the same
  organization claim or overwrite another installation's trace session by
  reusing an `externalTraceId`.
- `session.runtimeProvider` MUST be present and non-empty. Producers MAY also
  send `session.provider` as a compatibility alias, but Console treats
  `runtimeProvider` as the canonical field.
- `session.sessionName` is optional display metadata. Producers MUST omit it
  when they only have a placeholder such as `generic`; Console MUST normalize
  placeholder names to `null` before persistence.
- `session.projectRef` MAY scope the trace to a project. If omitted, the trace
  is organization-scoped.
- A trace batch MUST contain at least one turn, event, tool call, or remote blob
  reference. Producers MUST NOT upload heartbeat/status-only batches that would
  create empty trace sessions in Console.
- Console MUST enforce an explicit raw request-body size limit before parsing
  runtime trace JSON.
- Each `turns[]` item MUST include a positive `sequence`.
- Each local turn SHOULD include `sourceTurnId`. Events, tool calls, and blobs
  that belong to that turn SHOULD refer to the same `sourceTurnId`.
- `turns[].userPromptSha256`, `turns[].systemPromptSha256`, and
  `turns[].requestBlobSha256` MAY carry local hash-only references. Console
  MUST persist these hashes as metadata only; they do not imply that blob
  content is remotely available. `turns[].promptSha256` is a compatibility
  alias for `userPromptSha256`.
- Each `events[]` item MUST include `eventId`, `eventType`, positive
  `sequence`, and `occurredAt`.
- `events[].eventId` is the durable idempotency key inside one
  `trace_session_id`. Console MUST dedupe event writes by
  `(trace_session_id, source_event_id)`.
- `events[].sequence` is an ordering hint, not identity. Producers MAY reuse
  local event sequences after daemon restarts, catch-up windows, or local
  cursor resets. Console MUST NOT reject or drop a distinct `eventId` only
  because another event in the same trace session has the same `sequence`.
- Runtime event detail reads MUST order by `occurredAt`, then `sequence`, then
  `eventId`/`source_event_id` for deterministic display.
- `session.source` and `events[].source`, when present, MAY include `channel`,
  `accountId`, `chatId`, `threadId`, and `canonicalChatId`. Console MUST
  persist these values into first-class queryable session columns
  (`source_channel`, `source_account_id`, `source_chat_id`,
  `source_thread_id`, `canonical_chat_id`) and MAY mirror them in safe metadata
  for legacy compatibility. Source identifiers are routing metadata; they MUST
  NOT be treated as authorization.
- Managed runtime producers MAY include `session.managedRuntimeInstanceId`,
  `turns[].runtimeLeaseId`, `turns[].sandboxId`,
  `events[].runtimeLeaseId`, `events[].sandboxId`,
  `toolCalls[].runtimeLeaseId`, `toolCalls[].sandboxId`,
  `blobs[].runtimeLeaseId`, and `blobs[].sandboxId`. Console MUST treat these
  as execution provenance only. They MUST NOT replace Ravi session identity,
  source channel identity, or canonical RuntimeEvent ordering.
- `sessionName`, agent display names, provider names, and channel labels are
  display metadata only. They MUST NOT be used as identity, grouping keys, or
  dedupe keys.
- `safePayload` MUST contain only redacted JSON. Full prompts, raw tool inputs,
  raw provider payloads, and secrets MUST NOT be sent inline.
- Tool-call producers SHOULD send a stable `toolId`/`toolCallId` and bounded
  `inputPreview`/`outputPreview` fields. Console MUST keep those previews in
  tool-call rows and MUST NOT require raw tool input/output blobs to render
  useful operator diagnostics.

### Ingest Authorization

Runtime trace ingest is a write surface for operational evidence. Console MUST
authorize it with all of the following:

- valid CLI bearer token for an active CLI session;
- active user, organization, membership, and local installation;
- `console.runtime-traces.write` scope;
- organization role allowed to write runtime traces.

Allowed writer roles are `owner`, `admin`, and `developer`. `viewer` and
`billing` MUST NOT write runtime traces, even if an old CLI session token still
contains a broad runtime-traces write scope.

When `session.projectRef` is provided, Console MUST also enforce project write
access for that project. Source channel/chat identifiers are routing metadata
only and MUST NOT satisfy authorization.

### Blob References

`blobs[]` is not a generic local blob manifest. It is a list of blobs already
addressable by Console storage.

Each `blobs[]` item MUST include:

- `r2Key` or `blobRef`;
- `sha256`;
- `kind`;
- `sizeBytes`;
- `sensitivity`;
- `retentionClass`;
- `encryption` metadata when content is encrypted.

Producers MUST NOT send `blobs[]` entries that only contain local SQLite blob
metadata such as `sha256`, `kind`, `sizeBytes`, or `redacted`. Hash-only local
metadata belongs in safe turn/event payload fields such as
`requestBlobSha256`, `userPromptSha256`, or `systemPromptSha256`.

The OSS local runtime currently has no Console blob upload contract. Until such
a contract exists, OSS trace export MUST omit `blobs[]` or send an empty array.
Adding a remote blob upload path is a Console/OSS public contract change and
requires explicit approval.

## OSS Export Cursor Policy

Local-first Ravi installations may already have a large historical
`session_events` table before Console trace sync is enabled. The OSS exporter
MUST NOT replay an unbounded historical backlog into Console by default, because
that makes current runs invisible behind old local history and pollutes the
operator UI with stale sessions.

Unless the user explicitly requests replay/backfill, the local exporter SHOULD
establish a recent baseline when the trace cursor is absent or severely stale:

- keep local SQLite as the complete source for old traces;
- advance the remote export cursor past events older than a bounded recent
  window;
- export current and future events from that baseline onward;
- record cursor metadata explaining any skipped historical range.

The sync runner SHOULD enqueue and upload more than one small trace batch per
tick when catching up, bounded by count and payload size, so interleaved local
sessions do not starve recent operator-visible runs.

## Persistence Strategy

Postgres stores timeline metadata, queryable fields, safe previews, sequence,
status, and blob references.

R2 stores large or sensitive payloads. A trace event with a blob MUST also store
the blob hash and a safe preview in Postgres.

Durable Objects MAY fan out live events to the UI while persistence happens
asynchronously through Queues. Durable Objects MUST NOT be the only durable
store of runtime traces.

## Security and Redaction

Runtime trace ingest MUST classify payload sensitivity before persistence.

Rules:

- Tool inputs/outputs are content by default and MAY be restricted by tool
  policy.
- Credentials, bearer tokens, auth headers, QR codes, provider refresh tokens,
  private keys, API keys, and password-like values MUST be redacted and MUST NOT
  be stored in trace previews, safe metadata, tool previews, safe payload JSON,
  Postgres, R2, logs, or Sentry.
- Console MUST perform server-side scrubbing on safe fields before persistence.
  Producer-side redaction is defense in depth, not the security boundary.
- Safe JSON fields MUST reject known secret-bearing keys and scrub risky
  display-only values such as raw provider output, raw tool output, full prompt
  aliases, environment blocks, and private local paths.
- Safe JSON fields MUST enforce size and nesting-depth limits before
  persistence.
- Runtime trace timestamps MUST be bounded to a recent accepted window plus a
  small future clock-skew allowance. Producers MUST NOT use arbitrary old or
  future timestamps to reorder/pollute operator timelines.
- Count and duration fields MUST be safe integers and MUST NOT be negative.
  Ordering sequences MUST be positive integers.
- Full prompts MAY be stored only when the organization/project retention
  policy permits it.
- Raw provider events MUST be bounded and scrubbed before storage.
- Console UI MUST enforce organization/project/session authorization before
  reading trace timelines or blobs.

## Console Read Model And UI

The product-facing Console surface for runtime traces SHOULD be named `Runs`.
`Runtime traces` remains the internal capability and storage name.

The first Console UI MUST be an operational observability surface, not a raw
debug dump. It SHOULD answer:

- which Ravi runs happened;
- which runs are active, failed, interrupted, or completed;
- which project, installation, session, agent, provider, and model produced the
  run when those fields are available;
- how many turns, events, tool calls, warnings, and errors were recorded;
- which tool calls happened, their status, duration, and safe previews;
- enough ordered timeline context to understand what happened without exposing
  raw prompt, raw provider, secret, or full tool payload content.

Console SHOULD expose two read scopes:

- organization runs at `/org/runs`;
- project runs at `/p/:projectId/runs`.

The read API SHOULD expose:

```text
GET /api/console/runs
GET /api/console/runs/:traceSessionId
GET /api/console/projects/:projectRef/runs
```

The list response SHOULD be backed by Postgres aggregate queries over
`runtime_trace_sessions`, `runtime_trace_turns`, `runtime_trace_events`, and
`runtime_trace_tool_calls`. It SHOULD return summaries only:

- trace session id and external trace id;
- organization/project ids where authorized;
- session key/name, agent ref, placement, runtime provider/model;
- managed runtime session id and managed runtime instance id when available;
- source channel/account/chat/thread/canonical chat identifiers from first-class
  session columns, with safe-metadata fallback only for legacy rows;
- status, started/ended/updated timestamps;
- counts for turns, events, tool calls, warning/error events;
- last safe preview and last error preview when available.

The list read model MUST suppress legacy duplicate rows produced by
request-id-based trace ids. Preferred identity is organization/project + local
installation + normalized source channel/account + `canonical_chat_id`, falling
back to normalized `source_chat_id`, then structured local `sessionKey`, then
external trace id. Labels such as `generic`, `khal`, `main`, or provider names
MUST NOT participate in identity.

The detail response SHOULD return:

- the trace session summary;
- ordered turns;
- ordered canonical events;
- tool calls grouped by turn where possible;
- runtime lease, sandbox, and managed runtime instance provenance where
  authorized and safe to show;
- blob references and hashes only as metadata unless a separate authorized blob
  read contract is used.

The UI MUST prefer canonical event names and safe previews. It MUST NOT render
raw JSON as the primary experience. A raw JSON/debug pane MAY exist only behind
an explicit operator/admin affordance and MUST still use redacted fields.

The initial detail view MUST be chat-first. A run is primarily a conversation,
not a raw timeline. Console SHOULD render:

- the runs list grouped by normalized source identity ids, not by display
  names;
- each run row with a compact primary id derived from `canonical_chat_id`,
  normalized `source_chat_id`, or structured local `sessionKey`;
- user/source messages as inbound chat bubbles;
- assistant messages and coalesced assistant deltas as outbound chat bubbles;
- consecutive function/tool calls as one compact expandable block between the
  surrounding messages;
- warnings, errors, approvals, hashes, blob refs, token/cost facts, and event
  payload metadata as discreet expandable metadata attached to the closest
  chat item or to a run-level metadata block.

Tool/function metadata MUST be collapsed by default. The collapsed state SHOULD
show only count, status, duration when available, and the most useful tool names.
Expanding the block MAY show input/output previews, blob refs, approval state,
duration, and status per call. The UI MUST avoid making raw JSON, event names,
or database rows the primary reading path.

The UI MUST NOT request or display full prompt content, raw provider payloads,
secret-like fields, QR codes, auth headers, bearer tokens, provider refresh
tokens, or unrestricted tool input/output until a retention and blob-read
authorization policy is implemented.

## Emission Efficiency

Runtime trace ingest MUST be optimized for high-frequency provider streams.

The Data Plane SHOULD support ordered event batches per trace session and turn.
Producers SHOULD send batches at bounded intervals or terminal boundaries
instead of making one network request for each provider delta.

`assistant.delta` events are live-streaming hints. The durable default SHOULD
coalesce deltas into bounded preview rows and final assistant message blobs
rather than persisting every token-sized fragment as an independent Postgres
row. Full raw deltas MAY be retained only when an explicit retention policy
requires it.

Tool lifecycle, approvals, errors, terminal events, and usage facts MUST remain
individually reconstructable even when stream deltas are coalesced.

Postgres trace tables SHOULD be indexed for the main UI reads:

- trace sessions by organization, project, status, and started time;
- events by trace session and occurred time, with sequence/source-event
  tie-breakers;
- turns by trace session and sequence;
- tool calls by trace session, turn, status, and tool name.

High-volume trace tables SHOULD have a retention or partitioning strategy
before managed runtime is enabled for broad usage.

## Security and Redaction

Runtime trace ingest MUST classify payload sensitivity before persistence.

Rules:

- Tool inputs/outputs are content by default and MAY be restricted by tool
  policy.
- Credentials, bearer tokens, auth headers, QR codes, and provider refresh
  tokens MUST be redacted and MUST NOT be stored in trace blobs.
- Full prompts MAY be stored only when the organization/project retention
  policy permits it.
- Raw provider events MUST be bounded and scrubbed before storage.
- Console UI MUST enforce organization/project/session authorization before
  reading trace timelines or blobs.

## Retention

Trace retention MUST be policy-driven:

- metadata-only;
- short retention full trace;
- extended retention full trace;
- enterprise retention/legal hold.

Blob retention MAY be shorter than timeline metadata retention.

## Billing and Usage

Every terminal turn SHOULD emit billing-ready facts:

- runtime provider;
- model;
- placement;
- managed runtime instance, lease, and sandbox ids when applicable;
- runtime duration;
- input/output/cache tokens;
- tool calls by tool name and safety class;
- blob bytes stored;
- status.

Billing aggregation lives under `console/billing`, but runtime traces MUST
provide enough evidence to reconstruct usage.

## Acceptance Criteria

- An authorized Console user can replay a remote execution timeline.
- Tool calls are visible with status, duration, safe previews, and blob-backed
  full details when permitted.
- Live UI can update before the durable Postgres commit for each event, without
  losing accepted events.
- A failed runtime still records enough trace to debug the failure.
- Trace storage does not expose secrets in logs, Sentry, Analytics Engine,
  Postgres previews, or UI by default.
