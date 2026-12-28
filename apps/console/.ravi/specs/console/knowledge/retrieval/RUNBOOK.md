---
id: console/knowledge/retrieval
title: "Knowledge Retrieval Runbook"
kind: feature
domain: console
capability: knowledge
feature: retrieval
owners:
  - ravi-console
status: draft
---

# Knowledge Retrieval Runbook

## A Search Misses A Known Chunk

1. Find the run: `ravi knowledge why --last`, or
   `GET /api/cli/knowledge/runs?turnKey=<hex>`.
2. Check `prefilter_json` (`mode`, `kinds`, `since`, `who`, `projectCount`) and
   `denied_json` (`withheld.revoked`).
3. Confirm the chunk is `active`, its source `active`, its document `chunked`
   or `indexed`, and its project readable by the caller.
4. Confirm `search_vector` is not null; the tick backfills missing vectors.
5. Try the counterpart's name with `--since`, then `read <ref> --around 2`:
   stems such as `promessa` and `prometi` do not unify.

## Rebuild Vectors

The tick recomputes up to 500 chunks with `search_vector IS NULL` per run.
Run it by hand with the admin `POST` in `../RUNBOOK.md` ("Tick").
