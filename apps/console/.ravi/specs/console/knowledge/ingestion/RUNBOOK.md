---
id: console/knowledge/ingestion
title: "Knowledge Ingestion Runbook"
kind: feature
domain: console
capability: knowledge
feature: ingestion
owners:
  - ravi-console
status: draft
---

# Knowledge Ingestion Runbook

## Run the database checks

```bash
DB=kn_ingest_$$
createdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
U=postgres://postgres@127.0.0.1:55432/$DB
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test src/server/console/knowledge/e2e.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
```

## Inspect a stuck or failed capture

```sql
select id, trigger_type, status, attempts, max_attempts, failure_code,
       next_attempt_at, locked_by, locked_until
from knowledge_ingestion_jobs
where organization_id = '<org id>' and status in ('queued','running','failed','canceled')
order by created_at desc limit 50;
```

- `failure_code='dead_letter'`: every attempt failed. Fix the cause, then set
  `status='queued', attempts=0, next_attempt_at=null` to retry it.
- `running` with `locked_until` in the past: the function was killed; the next
  drain reclaims it.

## Raw vault

`RAVI_KNOWLEDGE_R2_BUCKET`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_REGION`
and `_ENDPOINT` (or `_ACCOUNT_ID`). Unset: raw refs stay `pending`.
`{status: "failed"}` on a source means the PUT after commit failed; the chunks
are intact.
