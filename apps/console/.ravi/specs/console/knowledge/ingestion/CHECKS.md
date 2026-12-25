---
id: console/knowledge/ingestion
title: "Knowledge Ingestion Checks"
kind: feature
domain: console
capability: knowledge
feature: ingestion
owners:
  - ravi-console
status: draft
---

# Knowledge Ingestion Checks

`src/server/console/knowledge/e2e.db.test.ts` MUST keep passing and covers:

- replaying a manual ingest with the same idempotency key answers the same
  `{job, document, chunkCount, raw}`; a running job with the key answers 409
  `knowledge_ingestion_in_progress`; concurrent duplicates settle as the result
  or 409, never 500;
- a new version archives the previous document; the same `content_hash` is
  `unchanged`;
- two identical sections under one heading both insert;
- a producer call with `jobId` writes no job row; without it, exactly one;
- `deleteKnowledgeSourceContent` leaves citations with null document and chunk
  ids and the source `deleted`; a later capture is `skipped: source_deleted`;
- the job queue: backoff, dead letter at the 5th failure, live leases not
  claimed twice, expired leases reclaimed, missing handlers untouched; jobs
  claimed one at a time (the next one still `queued` while one runs), an
  outcome never written over another worker's lease, `document_id` set from
  the handler's result, and a spent budget claims nothing;
- `knowledge.chunks_stored` is recorded once per document;
- `knowledge_source.ingested` audit metadata holds ids, counts and hashes only.

Unit tests: `producer.test.ts`, `jobs.test.ts`, `ingestion.test.ts`,
`text.test.ts`, `search-vector.test.ts`.
