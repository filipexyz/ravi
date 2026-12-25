---
id: console/knowledge/meetings
title: "Meeting Knowledge Sources Runbook"
kind: feature
domain: console
capability: knowledge
feature: meetings
owners:
  - ravi-console
status: draft
---

# Meeting Knowledge Sources Runbook

## A call is not searchable

1. Knowledge on for the organization? (`console.knowledge` entitlement.)
2. `knowledge_sources` with `origin_key = 'meeting:<meetingId>'`: `deleted`
   means someone deleted it or it passed retention; it is never captured again.
3. `knowledge_ingestion_jobs` with `idempotency_key` `meeting_ready:<id>` or
   `meeting_repair:<id>`: `result_json.status` `gone` means the media expired
   before capture; `failure_code meeting_not_ready` means the vendor was still
   processing and the job backs off.
4. Opening the call in the Console, or `ravi meetings fetch <id>`, queues a
   repair when none ran yet; the tick queues one within 10 minutes otherwise.

## Change how long transcripts are kept

On the project's Meetings screen ("Keep transcripts for"), as a project admin,
or `POST /api/console/projects/<p>/meetings/settings` with
`{"transcriptRetentionMonths": n}` (1-36). It recomputes `retain_until` for
calls already kept; content past the new date goes at the next tick.

## Delete a call's transcript on request

As a project admin, open the call and choose "Delete transcript". It removes
every version and keeps the call from being captured again. The vendor's media,
while it lasts, is not affected.

## Tests against Postgres

```bash
createdb -h 127.0.0.1 -p 55432 -U postgres kn_check
U=postgres://postgres@127.0.0.1:55432/kn_check
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test src/server/console/knowledge/capture.db.test.ts src/server/admin/pages.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres kn_check
```
