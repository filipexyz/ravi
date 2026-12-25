---
id: console/runtime-traces
title: "Runtime Traces Checks"
kind: checks
domain: console
capability: runtime-traces
owners:
  - ravi-console
status: draft
normative: true
---

# Checks

- Runtime event ingest accepts canonical Ravi event names.
- Remote-control client/stream/message/cursor ids are provenance only and do not
  become trace-session, turn, event, organization, or authorization identity.
- Live relay deltas and transport acknowledgements do not replace durable trace
  ingest or action outcomes.
- Remote requests, approvals, denials, cancellation, and tool outcomes can be
  correlated by stable safe action/request ids without storing raw relay frames.
- OSS routed inbound channel rows appear in Console as canonical
  `message.user` events, while generic/rejected mirror rows do not.
- Event writes are idempotent by trace session id + source event id, never by
  sequence alone.
- Distinct runtime trace events with the same trace session id and sequence are
  both persisted when their source event ids differ.
- Runtime detail reads order events by occurred time with sequence/source-event
  tie-breakers so replayed or restarted producers do not hide chat messages.
- CLI runtime trace writes require an active CLI session, the
  `console.runtime-traces.write` scope, and an organization role of `owner`,
  `admin`, or `developer`; `viewer` and `billing` are rejected even with stale
  broad scopes.
- CLI ingest rejects trace sessions missing `session.runtimeProvider`.
- CLI ingest rejects batches with no turns, events, tool calls, or remote blob
  refs so empty trace sessions are never created.
- CLI ingest rejects raw runtime trace request bodies over the configured byte
  limit before JSON parsing.
- CLI ingest normalizes placeholder display names such as `sessionName=generic`
  to `null`.
- CLI ingest uses a stable local-session trace id fallback and never creates a
  new trace session only because the HTTP request id changed.
- CLI ingest scopes trace-session identity by organization + local installation
  + external trace id, preventing one installation from overwriting another
  installation's trace session in the same organization.
- CLI ingest persists `session.source` and `events[].source` channel/chat
  identifiers into first-class `runtime_trace_sessions` source columns and
  keeps safe-metadata fallback for legacy compatibility.
- CLI ingest rejects turns missing a positive `sequence`.
- CLI ingest rejects `blobs[]` entries that do not include `r2Key` or
  `blobRef`.
- CLI ingest preserves turn-level `userPromptSha256`, `systemPromptSha256`,
  and `requestBlobSha256` as hash-only metadata without requiring `blobs[]`.
- OSS-generated trace payloads with local `session_trace_blobs` MUST still pass
  Console normalization by omitting `blobs[]` until a remote blob upload
  contract exists.
- OSS trace export does not backfill an unbounded historical `session_events`
  backlog by default; when the cursor is absent or severely stale, it baselines
  to a bounded recent window unless replay/backfill is explicitly requested.
- OSS sync runner can enqueue and upload multiple small runtime-trace batches
  per tick so current interleaved sessions are not hidden behind old local
  history.
- CLI ingest rejects zero/negative ordering sequences, negative token counts,
  negative durations, unsafe integers, and trace timestamps outside the
  accepted recent/skew window.
- CLI ingest performs server-side redaction on safe previews, safe metadata,
  safe payload JSON, tool previews, and approval JSON before persistence.
- CLI ingest rejects known secret-bearing JSON keys and scrubs risky raw-output,
  full-prompt, environment, and private-path values from accepted safe JSON.
- CLI ingest rejects safe JSON payloads over configured size or nesting-depth
  limits.
- Full payloads over the configured preview limit become R2 blobs.
- Tool call rows can be reconstructed from `tool.started` and
  `tool.completed`.
- OSS trace export merges start/end tool rows by stable tool id and includes
  bounded safe input/output previews when the local trace has them.
- Terminal turn rows include token usage and status.
- Console has organization and project read models for Runs before exposing a
  runtime-trace UI.
- Runs list queries return summaries only; they do not return raw prompts,
  provider payloads, unrestricted tool inputs, or unrestricted tool outputs.
- Runs list queries suppress old duplicate rows by local installation plus
  normalized source channel/account/chat/session identity, never by display
  names.
- Runs list UI groups rows by canonical source identity ids and uses names only
  as secondary labels.
- Runs detail UI is chat-first: user/source and assistant messages render as
  chat bubbles, not raw timeline rows.
- Runs detail UI groups consecutive function/tool calls into compact
  expandable blocks collapsed by default.
- Runs detail UI keeps technical metadata, hashes, blob refs, event payload
  fields, and tool input/output previews behind discreet expandable affordances.
- UI blob reads enforce organization/project/session authorization.
- Secret patterns are redacted before Postgres, R2, logs, and Sentry.
