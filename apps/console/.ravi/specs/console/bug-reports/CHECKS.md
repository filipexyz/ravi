---
id: console/bug-reports/checks
title: "Console Bug Reports Checks"
kind: check
domain: console
capability: bug-reports
owners:
  - ravi-console
status: draft
normative: true
---

# Console Bug Reports Checks

- `bug_reports` is a dedicated table. Create MUST NOT insert `audit_events.action = "feedback.submitted"`.
- Create requires `title`, `summary`, `severity`, and an object `payload`.
- Bodies over 512 KiB (`512 * 1024` bytes) MUST be rejected. Organization feedback remains at 16 KiB.
- `schemaVersion`, when present, MUST be `ravi.bug_report/v1`.
- `reporter_user_id` is the authenticated user, never a body field.
- `GET` list/detail for CLI and Console return only the caller's reports.
- Another user's id MUST 404, not leak existence details beyond a not-found envelope.
- Status defaults to `submitted`. Allowed values are `submitted`, `triaging`, `in_progress`, `resolved`, `wontfix`, `duplicate`.
- Reporter list/detail MAY include read-only `priority` and `statusNote`. They MUST NOT include `triage_json`.
- Admin `GET/POST/DELETE /api/internal/admin/bugs*` require `RAVI_ADMIN_TOKEN`.
- Staff inbox `/manage/bugs*` and `/api/console/manage/bugs*` require a Ravi `platform_operators` row. Organization owner/admin and leftover `console.bugs_ops` entitlements MUST NOT unlock them. Missing operator status MUST 404 the UI and 403 the BFF, and MUST NOT leak other reporters' bugs.
- Hard delete is available only on `DELETE /api/internal/admin/bugs/:id` and `DELETE /api/console/manage/bugs/:id` (admin alias allowed). Reporter `/api/console/bugs/:id` and CLI `/api/cli/bugs/:id` MUST NOT accept DELETE for arbitrary reports.
- Hard delete removes the `bug_reports` row (triage jobs, `bug_report_subscriptions`, and `bug_report_comments` cascade), writes `audit_events.action = "bug_report.deleted"` with safe metadata (`id`, `surface`, truncated `title`; no payload/secrets), and subsequent GET MUST 404.
- `/manage/bugs/:id` MUST offer a confirmed destructive Delete and then navigate to `/manage/bugs`. Reporter `/bugs` MUST NOT.
- `POST /api/internal/admin/entitlements/grant` MUST NOT grant `console.bugs_ops`. Platform bug-ops is not an organization entitlement.
- The browser staff UI MUST NOT receive `RAVI_ADMIN_TOKEN`.
- User APIs MUST NOT accept status, priority, assignee, or duplicate writes.
- `organization_id` / `project_id` are optional context. Unknown ids store as null.
- Existing `/org/feedback` and `/api/cli/feedback` behavior is unchanged.
- `/bugs` lists the current user's reports. `/bugs/[id]` and `/manage/bugs/:id` show status, summary, and a shared structured dossier renderer for known `ravi.bug_report/v1` sections. Empty `{}` / `[]` MUST be omitted. Known fields MUST NOT render as primary JSON trees.
- Secret-like strings in the dossier are redacted before persistence.
- `ravi.bug_triage/v1` documents require `schemaVersion`, `model`, `summary`, `suggestedPriority`, `similarBugIds`, `missingEvidence`, `clarifyingQuestions`, and `confidence` in `0–1`.
- Status `duplicate` requires `duplicateOf` that exists and is not the same report id.
- Create MUST insert a `bug_triage_jobs` row (`trigger=create`, `status=queued`) and MUST NOT call an LLM in the request.
- The worker/runner calls the configured OpenAI-compatible model, validates `ravi.bug_triage/v1`, and stores via the same persist path as a manual triage body. Persist MAY set `priority_score`. Persist MUST NOT write confirmed `priority` or `status`.
- `POST .../triage` without a `triage` body MUST NOT call an LLM. When `RAVI_BUG_TRIAGE_API_BASE` and `RAVI_BUG_TRIAGE_API_KEY` are set, it enqueues or reuses an active job and returns the report with `triageJob`. When either is missing, return 501 `triage_engine_not_configured`.
- `POST .../triage` with a valid `triage` body stores `triage_json` and MUST NOT auto-apply `priority` or `status`.
- `/manage/bugs/:id` MUST show a pending/triaging state when `triage_json` is null and a job is queued/running. It MUST NOT use “worker not configured” as that empty state.
- Admin list/detail MAY include latest `triageJob` so the inbox can show pending vs ready to confirm.
- Scheduled GET requires the cron bearer (not an admin/user token); manual POST requires the admin bearer (not the cron token). Unauthorized requests MUST NOT call the runner.
- HTTP processes at most one job, regardless of GET query parameters; invalid POST JSON/limits MUST fail before execution. The Vercel schedule MUST reference the GET handler every minute.
- Missing engine configuration MUST return 503 before any claim, leaving queued jobs and their attempts unchanged.
- Concurrent PostgreSQL claims MUST return a job to only one worker. A stale candidate MUST NOT reclaim a failed job after another worker increments its attempts. Exhausted, completed and running jobs MUST NOT be claimed.
- Model timeout MUST cover both waiting for headers and consuming the body, with only `triage_model_timeout` persisted.
- `POST .../apply-triage` applies only selected fields from stored `triage_json` unless overrides are passed, and writes `bug_report.triage_applied`.
- `bug_report_subscriptions` is unique on `(bug_report_id, local_installation_id)` and cascades when the report is hard-deleted.
- `POST /api/cli/bugs/:id/comments` requires the same CLI bearer as other `/api/cli/bugs` routes. Missing auth MUST return `AUTH_REQUIRED` (JSON, not an HTML 404).
- Comment bodies match `commentBodySchema`: optional `schemaVersion` (`ravi.bug_comment/v1` when present), optional `text`, required object `payload`, required `source` (top-level or `payload.source`), and `idempotencyKey` (body and/or `Idempotency-Key` header).
- Comment append is append-only. It MUST NOT change `title`, `severity`, `priority`, or `status`.
- Same reporter + bug id + idempotency key MUST return the original comment with `reused: true` and MUST NOT insert a duplicate or write a second audit row.
- Unknown bug ids and non-reporter ids MUST 404. Missing/invalid bodies MUST use the CLI `PAYLOAD_INVALID` envelope.
- Comment payloads are sanitized on write. Console MUST NOT re-expand secrets the CLI already redacted.
- Reporter and admin detail GET MUST include `comments` (oldest first).
- `POST /api/cli/bugs/:id/subscribe` is idempotent for the reporter's CLI installation. A non-reporter MUST 404.
- `DELETE /api/cli/bugs/:id/subscribe` is idempotent for a reporter who can see the report.
- Status follow is per `bugId`. A subscriber of bug A MUST NOT receive a `watch.console.bug.status` item when bug B changes.
- `updateBugReportStatus` and apply-triage MUST emit one inbox item per subscription of that bug when `status` actually changes, using Agent Inbox outbox. Same-status writes MUST NOT emit. Triage-store MUST NOT emit.
- Follow payloads include only `{ bugId, status, previousStatus, title, consoleUrl, reporterUserId, priority? }`. They MUST NOT include `triage_json`, dossier `payload`, or secrets.
- Inbox items for follow use `targetType=local_installation`. Poll MUST NOT deliver that item to a different installation in the same organization.
- Fixtures under `scripts/fixtures/bug-reports/` validate as `ravi.bug_report/v1` create bodies or `ravi.bug_triage/v1`.
- `scripts/bug-harness.ts` and control `bugs` / `bug` ops require `RAVI_ADMIN_TOKEN` for admin routes and MUST NOT print bearer tokens. `bugs delete <id>` / harness `delete --id` MUST call the admin DELETE and MUST NOT print payload secrets.
