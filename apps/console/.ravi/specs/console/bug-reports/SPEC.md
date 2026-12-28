---
id: console/bug-reports
title: "Console Bug Reports"
kind: capability
domain: console
capability: bug-reports
tags:
  - console
  - bugs
  - cli
  - status
  - triage
owners:
  - ravi-console
status: draft
normative: true
---

# Console Bug Reports

## Intent

Ravi Console MUST provide a dedicated, user-global bug-report ledger so authenticated Console and CLI users can register defects and track fix progress by status.

Bug reports are not organization feedback and MUST NOT reuse the feedback audit-ledger path.

Ops triage is an internal admin workflow. The model MAY suggest priority, status, and duplicates; a human MUST confirm before those suggestions become product fields. Reporter `/bugs` stays user-scoped.

## Scope

This spec owns:

- the `bug_reports` table;
- the `ravi.bug_report/v1` create payload;
- the `ravi.bug_triage/v1` stored suggestion document;
- CLI create/list/get under `/api/cli/bugs`;
- append-only CLI comments/evidence under `POST /api/cli/bugs/:id/comments` and `bug_report_comments`;
- per-`bugId` status-follow subscriptions (`bug_report_subscriptions`) and CLI subscribe/unsubscribe;
- push `watch.console.bug.status` Agent Inbox items on real status changes;
- Console reporter list/detail under `/bugs` and `/api/console/bugs`;
- platform-operator staff inbox under `/manage/bugs` and `/api/console/manage/bugs`;
- token-gated harness/CLI admin inbox under `/api/internal/admin/bugs`;
- durable `bug_triage_jobs` rows and the async triage worker that writes `triage_json`.

Out of scope:

- GitHub issues;
- threaded discussion, comment edits, or standalone comment delete;
- org-wide visibility of other users' reports;
- invoking an LLM inside `POST .../triage` or create HTTP requests;
- embeddings / duplicate-detection quality (`similarBugIds` MAY be `[]`);
- auto-applying suggested `priority`, `status`, or duplicate links;
- polling bug status from CLI or Console;
- OSS CLI subscribe/poll runner changes.

## Boundary With Feedback

Organization feedback remains at `/org/feedback` and `/api/cli/feedback`. That surface is org-scoped product-signal storage on the audit ledger.

Bug reports are a separate product:

- dedicated `bug_reports` table;
- reporter is the authenticated Console/CLI user;
- `organizationId` and `projectId` are optional context only;
- users track progress through an explicit status field.

The two surfaces MUST stay independently writable. Submitting a bug report MUST NOT create a feedback audit row, and submitting feedback MUST NOT create a `bug_reports` row.

## Tenancy

Bug reports are global to the reporter, not an organization tenant.

- `reporter_user_id` is required and is the authorization boundary for user reads.
- List and detail for CLI/Console MUST return only reports where `reporter_user_id` equals the authenticated user.
- `organization_id` and `project_id` MAY be stored when the caller supplies valid ids, or defaulted from the current CLI session organization. Missing or unknown ids MUST be stored as null rather than failing the report.
- Admin APIs MAY read and mutate any report. User APIs MUST NOT.

## Status Model

Status is the user-visible fix-progress field.

Allowed values:

- `submitted` — default on create
- `triaging`
- `in_progress`
- `resolved`
- `wontfix`
- `duplicate`

Status transitions are unrestricted among those values. Status changes MUST update `status`, optional `status_note`, `status_updated_at`, and `updated_at`.

If status is set to `duplicate`, `duplicateOf` MUST be provided, MUST exist, and MUST NOT equal the report id.

Users track progress by reading status (and read-only `priority` / `statusNote` when present) on list/detail. Users MUST NOT change status, priority, assignee, or duplicate links from the product UI.

Linked local installations follow a single report by `bugId`. Status progress for those followers MUST be pushed as Agent Inbox items when status actually changes. Followers MUST NOT poll `/api/cli/bugs/:id` to learn status.

## Priority Model

Ops priority is nullable until a human sets it.

Allowed values: `p0`, `p1`, `p2`, `p3`.

`priority_score` is a nullable integer 0–100 used to rank the admin inbox. Default mapping when a priority is confirmed without an explicit score:

- `p0` → 95
- `p1` → 80
- `p2` → 55
- `p3` → 30

Storing a `ravi.bug_triage/v1` document MAY set `priority_score` from an explicit `priorityScore` on that document, otherwise from the suggested-priority defaults. Storing triage MUST NOT write `priority` or `status`; those change only via status update or apply-triage.

## Storage

Table `bug_reports`:

| Column | Type | Rules |
| --- | --- | --- |
| `id` | uuid pk | default random |
| `schema_version` | text | default `ravi.bug_report/v1` |
| `reporter_user_id` | uuid | required FK `users` |
| `title` | text | required |
| `summary` | text | required |
| `severity` | enum | `low`, `medium`, `high`, `critical` |
| `surface` | text | nullable, e.g. `cli`, `daemon`, `channels`, `pages` |
| `status` | enum | default `submitted` |
| `status_note` | text | nullable |
| `status_updated_at` | timestamptz | set on create and each status change |
| `organization_id` | uuid | nullable FK, `on delete set null` |
| `project_id` | uuid | nullable FK, `on delete set null` |
| `payload_json` | jsonb | full sanitized dossier matching `ravi.bug_report/v1` |
| `priority` | enum | nullable `p0`–`p3` |
| `priority_score` | integer | nullable 0–100 |
| `duplicate_of_id` | uuid | nullable FK `bug_reports.id`, `on delete set null` |
| `assignee_user_id` | uuid | nullable FK `users.id` |
| `triage_json` | jsonb | nullable `ravi.bug_triage/v1` |
| `triaged_at` | timestamptz | nullable; first successful triage store |
| `last_triage_at` | timestamptz | nullable; most recent triage store |
| `created_at` | timestamptz | required |
| `updated_at` | timestamptz | required |

Required indexes:

- `reporter_user_id`
- `status`
- `created_at` descending
- `priority`
- `assignee_user_id`
- `duplicate_of_id`
- `(status, priority_score)`

Create, status-update, comment-append, triage-store, triage-enqueue, apply-triage, and hard-delete mutations MUST also write an audit event. Audit is the immutable trail; `bug_reports` is the product record. Hard delete removes the `bug_reports` row. Related `bug_triage_jobs`, `bug_report_subscriptions`, and `bug_report_comments` rows MUST cascade via FK. Soft-delete is out of scope.

## Comments

Follow-up diagnosis MUST append to the existing report. It MUST NOT create a second `bug_reports` row and MUST NOT write `title`, `severity`, `priority`, `status`, `status_note`, `assignee_user_id`, or `duplicate_of_id`.

Table `bug_report_comments`:

| Column | Type | Rules |
| --- | --- | --- |
| `id` | uuid pk | default random |
| `bug_report_id` | uuid | required FK `bug_reports.id` on delete cascade |
| `schema_version` | text | default `ravi.bug_comment/v1` |
| `author_user_id` | uuid | required FK `users.id`; the authenticated CLI/Console user |
| `source` | text | `cli`, `agent`, `console`, or `user` |
| `text` | text | nullable; optional human note |
| `payload_json` | jsonb | sanitized comment dossier (`ravi.bug_comment/v1` shape allowed) |
| `idempotency_key` | text | required; unique with `bug_report_id` |
| `created_at` | timestamptz | required |

Unique key: `(bug_report_id, idempotency_key)`. Replay of the same key for the same report MUST return the original comment with `reused: true` and MUST NOT insert a duplicate.

Authorization matches other reporter CLI reads: the caller MUST be the reporter. Unknown ids and non-reporter ids MUST 404.

`payload_json` MAY include a sanitized dossier (`text`, `evidence`, `sanitization`, `source`). Console MUST sanitize on write the same way as create. It MUST NOT re-expand secrets that the CLI already redacted.

Reporter and admin detail GET MUST include the append-only `comments` array (oldest first) so the dossier / admin get can show follow-ups. List endpoints MAY omit comments.

## Status follow

Filing installations opt in per report. There is no “all my bugs” subscription.

Table `bug_report_subscriptions`:

| Column | Type | Rules |
| --- | --- | --- |
| `id` | uuid pk | default random |
| `bug_report_id` | uuid | required FK `bug_reports.id` on delete cascade |
| `local_installation_id` | uuid | required FK `local_installations.id` on delete cascade |
| `user_id` | uuid | required FK `users.id`; the cloud user who subscribed |
| `organization_id` | uuid | nullable FK, `on delete set null`; CLI session org or report context |
| `project_id` | uuid | nullable FK, `on delete set null` |
| `created_at` | timestamptz | required |

Unique key: `(bug_report_id, local_installation_id)`. Subscribe MUST be idempotent on that key.

Authorization: the CLI session MUST prove interest. v1 means the authenticated cloud user is the reporter (`reporter_user_id`). Unknown or non-reporter ids MUST 404.

When `status` actually changes via `updateBugReportStatus` or apply-triage (`applyStatus` writes a different status), Console MUST look up subscriptions for that `bugId` only and enqueue one Agent Inbox item per matching subscription/installation. Other installations, including subscribers of a different bug, MUST NOT receive the item.

Emit MUST be skipped when status is unchanged (note/priority/assignee/duplicate-only writes, triage-store, or apply-triage without a status change). Triage-store MUST NOT emit.

The inbox item MUST reuse Agent Inbox / delivery-bridge outbox (`recordAgentInboxItem` + transactional outbox). Do not add a second inbox. Prefer the same transaction as the status mutation.

Item contract:

- `eventType`: `watch.console.bug.status`
- `category`: `system`
- `sensitivity`: `metadata`
- `sourceType`: `bug_report`, `sourceId`: the report id
- `targetType`: `local_installation`, `targetId`: the subscriber installation id
- payload MUST be `{ bugId, status, previousStatus, title, consoleUrl, reporterUserId, priority? }`
- payload MUST NOT include `triage_json`, `payload` / dossier, `statusNote`, assignee, or secrets

Inbox poll MUST hide installation-targeted items from other installations in the same organization. See `console/agent-inbox`.

## Async triage jobs

Create MUST enqueue a `bug_triage_jobs` row in the same transaction as the report. The HTTP create path MUST NOT call an LLM.

Table `bug_triage_jobs`:

| Column | Type | Rules |
| --- | --- | --- |
| `id` | uuid pk | default random |
| `bug_report_id` | uuid | required FK `bug_reports.id` on delete cascade |
| `status` | enum | `queued`, `running`, `completed`, `failed` |
| `trigger` | enum | `create`, `manual` |
| `request_id` | text | nullable |
| `attempts` | integer | default 0 |
| `locked_until` | timestamptz | nullable claim lease |
| `last_error` | text | nullable, no secrets |
| `created_at` / `updated_at` | timestamptz | required |
| `started_at` / `finished_at` | timestamptz | nullable |

At most one `queued` or `running` job MAY exist per report. Re-triage reuses that active job or inserts a new `manual` job after the previous one finished.

A worker/runner claims due jobs, calls the configured model, validates `ravi.bug_triage/v1`, and stores the document through the same persist path as a manual triage body. That persist MAY set `priority_score` from the suggestion defaults. It MUST NOT write confirmed `priority` or `status`.

Create and enqueue HTTP requests MUST NOT call the model. The runner at
`/api/internal/admin/bugs/triage-jobs/run` executes the queued work:

- Vercel MUST schedule a GET every minute, authenticated only with `CRON_SECRET`.
  Missing cron configuration MUST return 503; missing/invalid credentials MUST
  return 401 before touching the queue. POST continues to require `RAVI_ADMIN_TOKEN`.
- Both HTTP methods MUST process at most one job per invocation within a
  60-second function duration. POST accepts an optional `limit: 1`; larger manual
  batches use `bun run bug:triage-worker` (default 5, maximum 25).
- Every runner MUST check engine configuration before claiming any job. Missing
  configuration MUST leave status, attempts and locks untouched; HTTP returns
  503 `triage_engine_not_configured`.
- Claims MUST compare the observed attempt count as well as eligible status and
  lease, so a stale concurrent reader cannot repeat an attempt or reset its count.
- Model requests, including response-body consumption, MUST time out after 45
  seconds with sanitized error `triage_model_timeout`.

This schedule produces suggestions only. It does not resolve reports, assign
owners or apply suggested status/priority. Activation requires verification of
production secrets, model access and the existing backlog before deployment.

### Model config

The engine is configured only when both secret and base URL are present. Fail closed; do not guess a provider host.

| Env | Required | Meaning |
| --- | --- | --- |
| `RAVI_BUG_TRIAGE_API_BASE` | yes | OpenAI-compatible base, e.g. `https://host/v1` |
| `RAVI_BUG_TRIAGE_API_KEY` | yes | Bearer token for that host |
| `RAVI_BUG_TRIAGE_MODEL` | no | Default `qwen3.8-27b` (Qwen3.8-27B). Override if the host uses another id. |

No hosted Flash-Next default is wired in this repo. Escalate-to-another-model is out of scope.

## Payload Contract

Create bodies MUST be shaped for `ravi.bug_report/v1`.

Required fields:

- `title`
- `summary`
- `severity`
- `payload` — JSON object dossier stored (sanitized) in `payload_json`

Optional fields:

- `schemaVersion` — if present MUST be `ravi.bug_report/v1`
- `surface`
- `organizationId`
- `projectId`

`payload_json` MUST persist a sanitized dossier that includes at least:

```ts
{
  schemaVersion: "ravi.bug_report/v1";
  title: string;
  summary: string;
  severity: "low" | "medium" | "high" | "critical";
  surface: string | null;
  organizationId: string | null;
  projectId: string | null;
  payload: Record<string, unknown>;
}
```

Size MUST be rejected at 512 KiB (`512 * 1024` bytes), large enough for dossier payloads of roughly 100–130k tokens of text. This bound is independent of the 16 KiB organization-feedback limit. Obvious secret-like strings MUST be redacted before persistence. The payload MUST be a JSON object, not an array or scalar.

## Triage Contract

Stored suggestions MUST be shaped for `ravi.bug_triage/v1`:

```ts
{
  schemaVersion: "ravi.bug_triage/v1";
  model: string;
  summary: string;
  suggestedPriority: "p0" | "p1" | "p2" | "p3";
  suggestedStatus?: "submitted" | "triaging" | "in_progress" | "resolved" | "wontfix" | "duplicate";
  similarBugIds: string[];
  missingEvidence: string[];
  clarifyingQuestions: string[];
  surfaceNormalized?: string;
  confidence: number; // 0–1
  priorityScore?: number; // 0–100
  rawNotes?: string;
}
```

`similarBugIds` MUST be uuids. The document is a suggestion only until apply-triage or an explicit status write confirms fields.

## APIs

### CLI

Authenticated with the same CLI bearer used by other `/api/cli/*` routes.

- `POST /api/cli/bugs` — create, attribute to the auth user, return `id` and `consoleUrl`
- `GET /api/cli/bugs` — list the caller's reports, newest first
- `GET /api/cli/bugs/:id` — return one report if the caller is the reporter, including `comments`
- `POST /api/cli/bugs/:id/comments` — append a sanitized follow-up. Body is `commentBodySchema`: `schemaVersion` (`ravi.bug_comment/v1` when present), optional `text`, required object `payload`, required `source` (top-level or `payload.source`), and `idempotencyKey`. Header `Idempotency-Key` MUST be honored when the body omits the key and MUST match when both are present. Same reporter + bug id + key returns the original comment with `reused: true`. Missing auth MUST be `AUTH_REQUIRED`. Unknown bug id MUST 404. Validation errors use the CLI envelope (`PAYLOAD_INVALID`).
- `POST /api/cli/bugs/:id/subscribe` — idempotent follow for the CLI session's `local_installation` when the caller is the reporter
- `DELETE /api/cli/bugs/:id/subscribe` — idempotent unfollow for that installation when the caller can see the report

Create does not auto-subscribe. The filing CLI MUST call subscribe when it wants status push. Subscribe/unsubscribe MUST NOT return `triage_json` or dossier payload.

Create MUST default optional organization context from the CLI session when the body omits `organizationId`.

Reporter list/detail MAY include read-only `priority` and `statusNote`. They MUST NOT include `triage_json`, assignee, or other operators' inbox fields.

### Console

The existing `/api/console/*` catch-all MUST expose:

- `GET /api/console/bugs` — list the current user's reports
- `GET /api/console/bugs/:id` — detail if the current user is the reporter, including `comments`

The browser surface is user-global:

- `/bugs` — title, severity, status, optional priority, updated time
- `/bugs/[id]` — status, optional priority, summary, a structured dossier, and append-only follow-up `comments`. Known `ravi.bug_report/v1` nested sections (`reproduction`, `environment`, `evidence`, `context`, `sanitization`) MUST render as visual blocks (prose, chips, numbered steps, expected/actual callouts, evidence lists, sanitization checklist). Empty objects/arrays MUST be omitted. Unknown keys MAY use a collapsed raw fallback only after known sections. `/manage/bugs/:id` MUST share the same dossier renderer and MUST show `comments`. JSON trees MUST NOT be the primary view for known fields.

A nav entry MUST make the surface discoverable. Feature key `console.bugs` is default-available to the same roles as `console.feedback`.

### Staff inbox

Platform bug-ops is a separate Console surface from reporter `/bugs`. It is a
module of the global `/manage` area, not organization or project navigation.

- Pages: `/manage/bugs` (inbox) and `/manage/bugs/:id` (detail). `/admin/bugs*` MUST redirect to `/manage/bugs*`.
- Session BFF: `/api/console/manage/bugs` list/get/status/apply-triage/delete, and optional store of a `ravi.bug_triage/v1` document on `POST .../triage`. `/api/console/admin/bugs*` MAY remain as an alias gated the same way.
- Access: Ravi `platform_operators` mirror, written only by a platform module (`core/platform-operators` in `console/modules`). This tree ships none, so nobody reaches this surface.
- Organization entitlements, including any leftover `console.bugs_ops` row, MUST NOT unlock this surface. Selected organization and org role MUST NOT affect access.
- Grant path: set WorkOS user metadata. Do not grant via `entitlements` + `organizationRef`. The browser MUST NEVER receive `RAVI_ADMIN_TOKEN`. The staff UI uses the WorkOS/console session, then the same server functions as `/api/internal/admin/bugs*`.
- Navigation: `/manage` is visible only to platform operators. Users without the Ravi mirror MUST receive a 404 on `/manage*` and `/admin/bugs*`. The BFF MUST 403 and MUST NOT return other reporters' bugs.
- Inbox UX MUST order by `priority_score` desc nulls last, then `created_at` desc, and MUST show stored triage suggestions separately from confirmed `status` / `priority` / `assignee` / `duplicateOf`. Apply-triage flags and manual status writes are the confirmation path. Inbox rows MUST surface pending vs ready-to-confirm. While a job is `queued`/`running` and `triage_json` is null, detail MUST show a triaging/pending state — not “worker not configured”. When a document exists, keep suggestion vs confirmed separation and apply CTAs. Detail MAY offer “Run triage again”, which is an empty `POST .../triage`. Detail MUST offer a destructive **Delete** that asks for confirmation, then hard-deletes the report and navigates to `/manage/bugs`. Reporter `/bugs` MUST NOT offer delete.

### Admin token harness

The harness/CLI routes under `/api/internal/admin/bugs*` MUST require
`RAVI_ADMIN_TOKEN` using the existing admin bearer pattern. The sole cron
exception is GET `/api/internal/admin/bugs/triage-jobs/run`, which requires
`CRON_SECRET` instead. Neither credential grants access to the other surface.

- `GET /api/internal/admin/bugs` — global inbox. Query: `status`, `priority`, `surface`, `q` (title/summary `ilike`), `assigneeUserId`, `limit` (1–200, default 50), `offset`. Items include triage summary fields (`model`, `summary`, `suggestedPriority`, `suggestedStatus`, `confidence`, `similarBugIds`) plus `priority`, `priorityScore`, `assigneeUserId`, `duplicateOfId`, `triagedAt`, `lastTriageAt`, and latest `triageJob` (`id`, `status`, `trigger`, `attempts`, `lastError`, timestamps). Ordered by `priority_score` desc nulls last, then `created_at` desc.
- `GET /api/internal/admin/bugs/:id` — full detail including `payload`, `comments`, `triageJson`, and latest `triageJob`.
- `DELETE /api/internal/admin/bugs/:id` — hard-delete the report. Same admin token. Missing id MUST 404. After success, subsequent GET MUST 404. Session BFF: `DELETE /api/console/manage/bugs/:id` (and `/api/console/admin/bugs/:id` alias) with `assertPlatformOperator`. Reporter `/api/console/bugs/:id` and CLI `/api/cli/bugs/:id` MUST NOT expose delete.
- `POST /api/internal/admin/bugs/:id/status` — `{ status, statusNote?, priority?, duplicateOf?, assigneeUserId? }`. `status` remains required. If `status` is `duplicate`, `duplicateOf` is required. `duplicateOf` MUST exist and MUST NOT be the same id. Unknown `assigneeUserId` MUST fail validation.
- `POST /api/internal/admin/bugs/:id/triage` — optional `{ triage?: ravi.bug_triage/v1 }`. When `triage` is provided, validate and store it in `triage_json`, set `last_triage_at`, set `triaged_at` if null, and set `priority_score` from `triage.priorityScore` or the suggested-priority defaults. When `triage` is omitted or null, enqueue or reuse an active job and return the report with `triageJob` when the engine is configured. Return **501** `triage_engine_not_configured` only when `RAVI_BUG_TRIAGE_API_BASE` or `RAVI_BUG_TRIAGE_API_KEY` is missing. Do not call an LLM in this request.
- `POST /api/internal/admin/bugs/:id/apply-triage` — `{ applyPriority?, applyStatus?, applyDuplicate?, priority?, status?, duplicateOf? }`. At least one `apply*` flag MUST be true. Apply from stored `triage_json` suggestions unless overrides are passed. Missing stored triage MUST return **409** `triage_not_available`. Duplicate rules are the same as status writes.
- `GET /api/internal/admin/bugs/triage-jobs/run` — scheduled runner, `CRON_SECRET` bearer only, at most one due job. Missing secret or engine returns 503 before claim.
- `POST /api/internal/admin/bugs/triage-jobs/run` — manual runner, same admin token. Optional `{ "limit": 1 }`; larger HTTP batches are rejected. MUST NOT be a second product surface.

## Ops harness

Console-only smoke tooling lives at `scripts/bug-harness.ts` (`bun run bug:harness`)
and `scripts/console-control-app.ts` (`bugs` / `bug` list, get, status, triage,
apply, delete). Fixtures are under `scripts/fixtures/bug-reports/`. Harness creates MUST
use `surface: "harness"` and payload `tag` / `note` `e2e`. The harness and
control ops MUST NOT print `RAVI_ADMIN_TOKEN` or other bearer tokens. See
`RUNBOOK.md`. This tooling MUST NOT invoke an LLM.

Audit actions:

- `bug_report.submitted`
- `bug_report.comment_appended` — metadata MAY include `commentId`, `source`, and `hasText`. It MUST NOT include `payload`, raw evidence, or secrets. Replay MUST NOT write a second audit row.
- `bug_report.status_updated`
- `bug_report.triage_enqueued`
- `bug_report.triage_stored`
- `bug_report.triage_applied`
- `bug_report.deleted` — metadata MAY include `id`, `surface`, `status`, and a truncated `title`. It MUST NOT include `payload`, raw dossier fields, or secrets.

## Authorization

- Create: any authenticated Console/CLI user. Reporter is always the auth user, never a client-supplied user id.
- User read: reporter only.
- Status, triage store, apply-triage, hard-delete, and global list/detail: either `RAVI_ADMIN_TOKEN` on `/api/internal/admin/bugs*`, or a Console session whose Ravi user has a `platform_operators` row on `/api/console/manage/bugs*` (and the `/api/console/admin/bugs*` alias). Org roles MUST NOT unlock delete.
- Organization owner/admin/developer/viewer roles MUST NOT unlock staff inbox access by themselves. Selected organization MUST NOT affect access.
- Feature access `console.bugs` gates the reporter Console nav/API surface. It MUST NOT replace the reporter-id check and MUST NOT expose `triage_json`.
- Platform-operator status gates `/manage/bugs` and `/api/console/manage/bugs*`. `console.bugs_ops` MUST NOT be the gate.
