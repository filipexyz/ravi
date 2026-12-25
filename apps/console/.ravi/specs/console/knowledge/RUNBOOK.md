---
id: console/knowledge
title: "Console Knowledge Plane Runbook"
kind: capability
domain: console
capability: knowledge
owners:
  - ravi-console
status: draft
---

# Console Knowledge Plane Runbook

## Remote CLI Smoke Test

Use the remote Console CLI API for non-browser validation. Do not use a local
dev server or browser-only WorkOS cookies when validating agent/CLI behavior.

The expected flow is:

```text
1. Ensure the local CLI is logged in to the target Console organization.
2. Create a Knowledge source through:
   POST /api/cli/projects/:projectRef/knowledge/sources
3. Ingest text/file content through:
   POST /api/cli/projects/:projectRef/knowledge/sources/:sourceId/ingestions
4. Search the content through:
   POST /api/cli/projects/:projectRef/knowledge/retrieval-runs
5. Confirm the retrieval response returns at least one citation containing the
   inserted marker.
6. Search the organization memory through:
   POST /api/cli/knowledge/search   (ravi knowledge search "<marker>")
7. Delete the test source from the Console UI (the CLI DELETE was removed and
   answers 405).
```

Required scopes:

- `console.knowledge.read`
- `console.knowledge.write`

If `ravi whoami --json` does not show those scopes, the local credential was
created before Knowledge CLI support and the user must relink the CLI after the
Console deploy.

The Console API must return stable CLI errors:

- Project routes: `PROJECT_ACCESS_DENIED` for missing scope, inaccessible
  project or source, or the feature gate (`details.reason`).
- Org routes: `ORG_ACCESS_DENIED` (`missing_scope`), `KNOWLEDGE_DISABLED`
  (entitlement off or role), `KNOWLEDGE_TURN_NOT_OPERATOR` (not the operator's
  own turn), `RATE_LIMITED`, `NOT_FOUND` (missing or hidden ref).
- `PAYLOAD_INVALID` for malformed payloads, oversized content, a malformed
  `X-Ravi-Exec-Context`, or unknown Knowledge CLI routes (404).
- `CONFLICT` (409) for the knowledge conflict codes, such as an ingestion with
  the same idempotency key still running.

Every response carries `cache-control: no-store`.

## Turn Knowledge On For An Organization

`console.knowledge` is entitlement-required. Grant it only after `ravi doctor`
is clean on the organization's installations (no exec-capable agent serves an
open DM or a group):

```bash
curl -sS -X POST https://console.ravi.bot/api/internal/admin/entitlements/grant \
  -H "Authorization: Bearer $RAVI_ADMIN_TOKEN" -H "content-type: application/json" \
  -d '{"featureKey":"console.knowledge","organizationRef":"<org slug>","reason":"ravi doctor clean on <date>"}'
```

Revoke with the same call plus `"enabled": false`. The first search after the
grant answers `issues:["backfill_started"]` and enqueues the meetings of the
last 7 days and every page of the active releases.

## Environment

| Variable | Use |
|---|---|
| `RAVI_KNOWLEDGE_QUERY_HMAC_KEY` | `knowledge_retrieval_runs.query_hash` (HMAC-SHA256 of the normalized query). At least 32 chars; unset means `query_hash` null and one warning per process |
| `CRON_SECRET` | Bearer that Vercel cron sends to `GET /api/internal/admin/knowledge/tick`; unset makes the GET answer 503 |
| `RAVI_ADMIN_TOKEN` | manual `POST` of the tick and the entitlement grant |
| `RAVI_KNOWLEDGE_R2_*` | raw vault; unset keeps raw refs `pending`, documents and chunks remain the store |

## Tick

`/api/internal/admin/knowledge/tick` runs every 10 minutes (`vercel.json`):
drain jobs, repair recent meetings, backfill missing search vectors, apply
retention, drain again. Run it by hand with:

```bash
curl -sS -X POST https://console.ravi.bot/api/internal/admin/knowledge/tick \
  -H "Authorization: Bearer $RAVI_ADMIN_TOKEN"
```

## DB E2E

Against a throwaway local database with the current schema:

```bash
createdb -h 127.0.0.1 -p 55432 -U postgres kn_audience
U=postgres://postgres@127.0.0.1:55432/kn_audience
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test \
  src/server/console/knowledge/e2e.db.test.ts \
  src/server/console/knowledge/audience.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres kn_audience
```

## Debug A Refused Knowledge Call

1. `ravi knowledge why --last` (or `GET /api/cli/knowledge/runs`) shows the
   installation's runs, denied ones included.
2. A `denied` run's `denied_reason` is `turn_not_operator:binding` (owner DM
   without an active binding to the same Console user on this installation and
   organization) or `turn_not_operator:audience` (group, heartbeat, trigger,
   contact, other agent).
3. `KNOWLEDGE_DISABLED` means the entitlement is off or the role is `billing`.

## Debug A Missing Search Result

1. Identify the actor, organization, project, query, and requested scope.
2. Confirm the source is enrolled and active.
3. Confirm the document version exists for the source.
4. Confirm chunks were produced and are not retained/redacted away.
5. Confirm the chunk permission snapshot allows the actor.
6. Confirm the current membership/source policy has not revoked access.
7. Confirm the selected retrieval strategy has an index entry for the chunk.
8. Inspect the latest `RetrievalRun` for filters, score thresholds, strategy,
   and candidate counts.

If the chunk exists in the canonical layer but not the index, rebuild the
affected `KnowledgeIndex`. Do not patch the vector store as the canonical fix.

## Debug A Suspected Data Leak

1. Freeze the relevant `RetrievalRun` and citations.
2. Inspect actor identity, org/project scope, agent identity, and source policy.
3. Compare returned chunks against their permission snapshots.
4. Check current revocations and retention rules.
5. Check whether the generation layer inserted uncited content.
6. If the index backend returned unauthorized ids, invalidate that strategy
   index and rebuild after fixing its ACL filter.

The canonical incident artifact SHOULD include retrieval run id, actor, source
ids, chunk ids, strategy id, index backend, and answer/citation ids.

## Evaluate A New Retrieval Backend

1. Add or configure a `RetrievalStrategy` without changing canonical data.
2. Build a dedicated disposable index.
3. Run a fixed query set and record `RetrievalRun` outputs.
4. Compare recall, precision, latency, cost, and citation quality.
5. Promote the strategy only after authorization filters match the canonical
   permission model.

`example-rag` MAY be used this way: as a backend/index service behind a strategy,
not as the policy or document source of truth.

## Ingest Meeting Artifacts

1. Listen for or import `meeting.raw` / `meeting.transcript.raw` artifacts.
2. Create a project or org scoped `KnowledgeSource` for the meeting.
3. Materialize a `KnowledgeDocument` for the raw artifact version.
4. Chunk transcript segments by timestamp/speaker boundaries.
5. Preserve meeting id, speaker, timestamp, segment id, and source artifact id.
6. Capture permission snapshots from artifact/session/project ownership.
7. Build configured indexes.
