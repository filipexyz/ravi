---
id: console/bug-reports/runbook
title: "Console Bug Reports / RUNBOOK"
kind: runbook
domain: console
capability: bug-reports
owners:
  - ravi-console
status: draft
normative: false
---

# Console Bug Reports / RUNBOOK

Ops smoke and debug path for global bug reports. Console-only. Do not print
`RAVI_ADMIN_TOKEN`, CLI access tokens, or other bearer values.

## Auth

| Need | Source |
| --- | --- |
| Admin inbox / status / triage / apply / delete (harness/CLI) | `RAVI_ADMIN_TOKEN` in the environment or repo `.ravi.env` |
| Staff UI `/manage/bugs` | WorkOS/console session plus Ravi `platform_operators` row mirrored from WorkOS User Management metadata `ravi_platform_operator=true` (fetched with `WORKOS_API_KEY` during identity sync; AuthKit session user typically omits metadata) |
| Create as a user (`POST /api/cli/bugs`) | `RAVI_CONSOLE_ACCESS_TOKEN` or `~/.ravi/cloud-auth/credentials.json` `accessToken` |
| Target host | `RAVI_CONSOLE_URL` (env or `.ravi.env`). Defaults to `https://console.ravi.bot` |

Never echo those values. If create auth is missing, the harness skips create and
still runs admin steps against an existing `--id`.

## Preview vs prod

```bash
# production
export RAVI_CONSOLE_URL=https://console.ravi.bot

# Vercel preview (or any Console deploy)
export RAVI_CONSOLE_URL=https://<preview-host>
```

Admin and CLI routes are on the same origin. Preview must have the
`bug_reports` admin-triage columns, `bug_triage_jobs`
(`drizzle/0041_bug_triage_jobs.sql` or later), and `bug_report_subscriptions`
(`drizzle/0042_bug_report_subscriptions.sql` or later) or status/triage/apply/worker
and status-follow subscribe will fail.

Status follow (CLI, same reporter installation):

```bash
curl -sS -X POST "$RAVI_CONSOLE_URL/api/cli/bugs/<id>/subscribe" \
  -H "authorization: Bearer $RAVI_CONSOLE_ACCESS_TOKEN"
curl -sS -X DELETE "$RAVI_CONSOLE_URL/api/cli/bugs/<id>/subscribe" \
  -H "authorization: Bearer $RAVI_CONSOLE_ACCESS_TOKEN"
```

Append follow-up evidence (CLI, same reporter). Does not change status/priority/title.
Preview/prod must have `bug_report_comments` (`drizzle/0044_bug_report_comments.sql` or later):

```bash
KEY="sha256:example-follow-up-key"
curl -sS -X POST "$RAVI_CONSOLE_URL/api/cli/bugs/<id>/comments" \
  -H "authorization: Bearer $RAVI_CONSOLE_ACCESS_TOKEN" \
  -H "content-type: application/json" \
  -H "Idempotency-Key: $KEY" \
  -d "{\"schemaVersion\":\"ravi.bug_comment/v1\",\"text\":\"Root cause note\",\"payload\":{\"schemaVersion\":\"ravi.bug_comment/v1\",\"text\":\"Root cause note\",\"source\":\"cli\"},\"idempotencyKey\":\"$KEY\"}"
```

A later admin status change emits `watch.console.bug.status` only to that
installation's Agent Inbox poll. Do not poll GET `/api/cli/bugs/:id` for
status. Never print bearer tokens.

## Harness

Fixtures live in `scripts/fixtures/bug-reports/`:

- `minimal.json` — valid `ravi.bug_report/v1` create body (`surface: "harness"`, payload `tag`/`note`: `e2e`)
- `with-secrets.json` — secret-like strings that create sanitization must redact
- `triage-sample.json` — valid `ravi.bug_triage/v1` object
- `duplicate.json` — second create body for duplicateOf exercises

```bash
bun run bug:harness
bun run bug:harness -- smoke --json
bun run bug:harness -- smoke --fixture with-secrets --json
bun run bug:harness -- create --fixture duplicate --json
bun run bug:harness -- list --surface harness --json
bun run bug:harness -- get --id <uuid>
bun run bug:harness -- status --id <uuid> --status triaging
bun run bug:harness -- triage --id <uuid>
bun run bug:harness -- apply --id <uuid>
bun run bug:harness -- delete --id <uuid>
```

Default `smoke`:

1. `POST /api/cli/bugs` from `minimal.json` when user auth is present
2. `GET /api/internal/admin/bugs/:id`
3. `POST .../status` → `triaging`
4. `POST .../triage` with `triage-sample.json`
5. `POST .../apply-triage` with `{ "applyPriority": true }`
6. Prints ids / console URLs only (no payload secrets, no tokens)

Without user auth:

```bash
bun run bug:harness -- smoke --id <existing-uuid> --json
```

`--json` is machine output. Non-zero exit on failure.

Find harness rows later with `surface=harness` or payload `tag=e2e`.

## Control app

Same admin token helpers as other control mutations.

```bash
bun scripts/console-control-app.ts bugs --surface harness --limit 20
bun scripts/console-control-app.ts bug get <uuid>
bun scripts/console-control-app.ts bug status <uuid> triaging --note "looking"
bun scripts/console-control-app.ts bug triage <uuid>
bun scripts/console-control-app.ts bug apply <uuid> --apply-priority
bun scripts/console-control-app.ts bug delete <uuid>
```

`bugs` and `bug` are aliases. `list` / `get` use `adminGet`; `status` /
`triage` / `apply` use `adminPost`; `delete` uses `adminDelete` against
`/api/internal/admin/bugs...`. Hard delete removes the row and writes
`bug_report.deleted`. A later `get` MUST 404.

Staff UI **Delete** on `/manage/bugs/:id` asks for confirmation, then calls
`DELETE /api/console/manage/bugs/:id` and returns to `/manage/bugs`.

Staff UI at `https://console.ravi.bot/manage/bugs` uses the signed-in Console
session. Mark the WorkOS user as a platform operator (no org membership
required):

1. WorkOS Dashboard → Users → staff user → metadata
2. Key `ravi_platform_operator`, value `true`
3. Sign in / refresh Console so identity sync writes `platform_operators`

`/admin/bugs` redirects to `/manage/bugs`. Do not grant `console.bugs_ops` via
entitlements. Local/dev only: `RAVI_PLATFORM_OPERATOR_DEV_ALLOWLIST`. See
`console/platform-operators/RUNBOOK.md`. The browser MUST NEVER receive
`RAVI_ADMIN_TOKEN`.

Duplicate path (after two creates):

```bash
bun scripts/console-control-app.ts bug status <duplicate-id> duplicate --duplicate <original-id>
```

## Async model triage

Create (CLI or any `createBugReport` caller) inserts a `bug_triage_jobs` row.
The create request does not call a model. A worker claims the job, calls the
configured OpenAI-compatible host, validates `ravi.bug_triage/v1`, and stores
the suggestion. Confirmed `priority` / `status` stay unchanged until apply.

| Env | Required | Notes |
| --- | --- | --- |
| `RAVI_BUG_TRIAGE_API_BASE` | yes | OpenAI-compatible base (`https://host/v1`). No default host. |
| `RAVI_BUG_TRIAGE_API_KEY` | yes | Bearer for that host. Never print it. |
| `RAVI_BUG_TRIAGE_MODEL` | no | Defaults to `qwen3.8-27b` (Qwen3.8-27B). Set this if the host uses another id. |

There is no Flash-Next default in this repo. If the key or base is missing,
empty `POST .../triage` still returns `501 triage_engine_not_configured`.
Every runner checks configuration before claiming: missing configuration leaves
queued jobs and attempt counts untouched. The HTTP runner returns
`503 triage_engine_not_configured`; the CLI worker exits 2.

Vercel schedules authenticated GET `/api/internal/admin/bugs/triage-jobs/run`
every minute through `vercel.json`. `CRON_SECRET` must be set in production;
the platform supplies its bearer header. Admin tokens are accepted only on POST.
HTTP runs at most one job (60-second function, 45-second model timeout including
the response body). POST accepts no body or `{ "limit": 1 }`; larger batches
must use the standalone worker, which defaults to 5 and caps at 25.

```bash
# process due jobs (uses DATABASE_URL + triage env)
bun run bug:triage-worker

# one manual tick via admin token (only after operational approval)
curl -sS -X POST "$RAVI_CONSOLE_URL/api/internal/admin/bugs/triage-jobs/run" \
  -H "authorization: Bearer $RAVI_ADMIN_TOKEN" \
  -H "content-type: application/json" \
  -d '{"limit":1}'
```

Empty enqueue (no LLM in-request) once the engine is configured:

```bash
bun scripts/console-control-app.ts bug triage-enqueue <uuid>
```

`/manage/bugs/:id` shows “triaging…” while the job is queued/running, then the
suggestion vs confirmed split. Use “Run triage again” to enqueue another job.

### Scheduled-worker activation and rollback

Before activation, distinguish repository configuration from deployed state:
an absent schedule in Git proves a missing repository trigger, not the absence
of every externally managed scheduler. Check the production deployment revision,
cron settings and invocation logs through an authorized Vercel account. If that
access is unavailable, report the gap; do not bypass denied runtime permissions.

1. Review the diff and approve deployment plus model processing explicitly.
   Inventory the global queue through read-only `bugs` / `bug get` commands.
   Latest jobs also exist on resolved/duplicate reports; this worker processes
   those too. It does not filter by report status or assign owners. Coordinate
   with the backlog reconciliation owner before activating a historical queue.
2. Verify `CRON_SECRET`, `RAVI_BUG_TRIAGE_API_BASE`, `RAVI_BUG_TRIAGE_API_KEY`
   and the actual model id in production without printing values. Reuse the
   project's established cron secret. Verify the provider with a synthetic
   dossier before sending real reports. Confirm the hosting plan permits the
   existing per-minute cron pattern.
3. Validate a preview with a disposable database and model stub. Verify missing
   and wrong auth cause no claims, missing engine returns 503 without consuming
   attempts, and one authorized tick completes exactly one synthetic job.
4. Record the current production deployment id for rollback. Deploy/promote the
   reviewed revision only after approval. The new cron starts automatically on
   production deployment; do not also start a local scheduler or drain the queue.
5. Observe the first scheduled invocation and subsequent ticks in Vercel logs:
   `bug_triage_tick_completed` includes request id and claimed/completed/failed
   counts only. Read the affected report again through the admin API and verify
   the job transitions, stored suggestion and unchanged confirmed status,
   priority and assignee. Check 401/503 errors separately from model failures.
   Stop on repeated provider/auth failures rather than exhausting the backlog.

Rollback: restore the recorded prior production deployment and verify its cron
definitions are restored, or remove only this cron entry and redeploy. Do not
disable all project crons or rotate the shared `CRON_SECRET` to stop this worker.
An invocation already running may finish; allow its 60-second budget before
confirming no new attempts. Stored suggestions/audit remain; there is no schema
migration or automatic status change to reverse. Do not reset job attempts or
delete history as part of rollback.

Known execution limit: a process terminated after claim can leave a `running`
job even after its lease expires. The current claim query does not reclaim
`running` rows. Inspect that specific job and confirm no live worker before
planning a separate recovery; do not bulk-requeue it during incident diagnosis.

Platform behavior reference: [Vercel cron operations, authentication, concurrency
and rollback](https://vercel.com/docs/cron-jobs/manage-cron-jobs).

Focused local validation:

```bash
bun test src/server/console/bug-triage-engine.test.ts src/server/console/bug-triage-jobs.test.ts src/server/console/bug-triage-tick.test.ts
# Disposable local PostgreSQL only. The test creates and drops its own database.
BUG_TRIAGE_TEST_DATABASE_URL=postgres://<test-user>@127.0.0.1:<test-port>/postgres \
  bun test src/server/console/bug-triage-jobs.db.test.ts
```

## Expected failures

- Missing `RAVI_ADMIN_TOKEN` → harness/control exit with `admin_token_missing`
- `POST .../triage` with no body and missing `RAVI_BUG_TRIAGE_API_BASE` / `RAVI_BUG_TRIAGE_API_KEY` → `501 triage_engine_not_configured` (no LLM)
- `POST .../apply-triage` before a stored document → `409 triage_not_available`
- `status=duplicate` without `duplicateOf` → `400`
- `DELETE /api/internal/admin/bugs/:id` without `RAVI_ADMIN_TOKEN` → `401` (`503` if the token is not configured)
- `DELETE /api/console/manage/bugs/:id` without a platform-operator session → `403` (UI 404)
- Reporter `/api/console/bugs/:id` and CLI `/api/cli/bugs/:id` have no delete
- User CLI `GET /api/cli/bugs` never returns `triage_json`
