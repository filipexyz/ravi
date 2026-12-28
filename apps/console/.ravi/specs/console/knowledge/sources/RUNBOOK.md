---
id: console/knowledge/sources
title: "Knowledge Sources Runbook"
kind: feature
domain: console
capability: knowledge
feature: sources
owners:
  - ravi-console
status: draft
---

# Knowledge Sources Runbook

## The tick

Vercel runs `GET /api/internal/admin/knowledge/tick` every 10 minutes
(`vercel.json`) with `Authorization: Bearer $CRON_SECRET`. Set `CRON_SECRET` in
the Vercel project; until then the cron gets 503 and nothing is captured late,
repaired or purged. Run it by hand with the admin token:

```bash
curl -sS -X POST https://console.ravi.bot/api/internal/admin/knowledge/tick \
  -H "Authorization: Bearer $RAVI_ADMIN_TOKEN"
```

The answer is `{status:"ok", requestId, result}` with job, repair, vector and
purge counts (no text). `budgetExhausted: true` means a step was left for the
next tick.

## A page is not searchable

1. Knowledge on for the organization?
2. Is the route `exact` or `spa` with an HTML entrypoint? `prefix` routes are
   not captured, nor an `spa` route sharing its path with an `exact` one.
3. `knowledge_ingestion_jobs` with `idempotency_key` `page_release:<releaseId>:<routeId>:<activatedAt ms>`:
   `result_json.status no_source` means the release was no longer active when
   it ran, or the storage had no entry file.
4. Publishing again, or activating the release again, queues it again.

## After moving a site

Its page knowledge in the old owner is gone by design (sources `revoked`, no
documents). Publish the site once in its new home to capture it there. Making
a site its project's default does not touch its knowledge.
