---
id: console/knowledge/ingestion
title: "Knowledge Ingestion"
kind: feature
domain: console
capability: knowledge
feature: ingestion
tags:
  - knowledge
  - ingestion
  - parsing
  - indexing
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Ingestion

## Intent

Ingestion turns enrolled sources into canonical documents, chunks, and
rebuildable indexes.

It MUST preserve provenance and permission context before text enters retrieval
systems.

## Pipeline

The ingestion pipeline MUST follow this order:

1. enroll or resolve `KnowledgeSource`;
2. authorize ingestion actor;
3. materialize `KnowledgeDocument` version;
4. parse and normalize content;
5. classify sensitivity and retention defaults;
6. create stable `KnowledgeChunk` records;
7. attach source locations and permission snapshots;
8. build or enqueue configured `KnowledgeIndex` updates;
9. record ingestion job status and audit.

Parsing, chunking, embedding, and indexing MAY be asynchronous.

## Raw Source Handling

Raw source bytes SHOULD be written to a private object store before parsing when
the source is file-like, artifact-like, or provider-exported.

Raw source storage MUST NOT expose public URLs or provider credentials. Signed
or presigned URLs MUST be short-lived and MUST NOT be written to durable product
JSON, audit metadata, or logs.

The object reference, content hash, source id, and version id SHOULD be recorded
in the canonical document metadata.

## Parser Isolation

Ingestion workers MUST treat source content as untrusted.

File parsers SHOULD enforce allowlisted MIME/types, file size limits, extraction
timeouts, decompression limits, and safe failure behavior. Risky formats SHOULD
run in isolated worker processes or containers when available.

Parser output MUST pass through sensitivity classification and permission
snapshot creation before it can be indexed or retrieved.

## Chunk Contract

Each chunk MUST include:

- chunk id;
- document id and document version;
- source id;
- organization id;
- project id when applicable;
- normalized text;
- source location;
- metadata;
- permission snapshot id or inline snapshot;
- content hash;
- parser/chunker version.

Source location MAY be:

- character offsets;
- page numbers;
- headings;
- HTML selectors;
- email message ids;
- Git commit/path/line references;
- meeting timestamps and speaker/segment ids;
- artifact file paths.

## File And Document Parsing

P0 MAY use parser libraries or external services inspired by `example-rag`, such as
Apache Tika/POI for PDF, Office, Markdown, CSV, HTML, and plain text.

Parser choice MUST be hidden behind a Console ingestion adapter. Raw parser
output MUST NOT become the public contract.

## Index Updates

Indexing MUST be driven from canonical chunks.

If a vector store, keyword index, graph index, or external RAG service loses
state, Console MUST be able to rebuild it from canonical records and source
versions.

Index records SHOULD store external ids that map back to chunk ids. Returning
results by external id only is not sufficient.

Index records SHOULD contain minimal metadata required for candidate generation
and prefiltering. They SHOULD NOT contain raw provider payloads, secrets,
credential metadata, or unrestricted copies of highly sensitive text.

## Idempotency

Ingestion SHOULD be idempotent by source id, source version, document hash, and
chunker version.

Repeated ingestion of the same source version SHOULD not duplicate canonical
chunks.

## Manual Ingest Contract (2026-10)

`POST /api/cli/projects/:projectRef/knowledge/sources/:id/ingestions` and the
Console UI ingest (`ingestKnowledgeSource`) MUST:

1. **Look up the idempotency key first.** Before any write, select the job by
   `(organization_id, idempotency_key)`. A `completed` job answers the first
   call's `{job, document, chunkCount, raw}`, rebuilt from the job row and the
   document it points to. A `queued` or `running` job answers
   `ConsoleApiError(409, {error: "knowledge_ingestion_in_progress"})`. A unique
   violation (23505) on that index inside the transaction becomes the same 409,
   never a 500.
2. **Lock the source.** Take
   `pg_advisory_xact_lock(hashtext('knowledge_source:' || source_id))` at the
   start of the transaction, before choosing the version number.
3. **Write the raw vault after commit.** The R2 PUT runs after the chunks
   commit, then a second statement updates `raw_ref_json` (source, document
   `source_location_json.rawRef` and the job's `result_json.raw`). With R2 unset
   the ref stays `pending`; a failed PUT stores `{status: "failed"}`. Neither
   fails the ingest.
4. **Archive versions.** A new document version archives the previous current
   document of the same source in the same transaction (`status='archived'`;
   its chunks keep their status and every reader joins on document status).
   When the new `content_hash` equals the current document's, no version is
   written: the job completes and answers the current document and its chunk
   count.
5. **Write the new chunk columns.** `stable_key` (`o<ordinal>` for manual text),
   `trust_tier` (the source's), `search_vector` and `search_vector_stem`, and
   `chunk_key = <stable_key>:<ordinal>:<text_hash[0..16]>`, unique per document
   (`knowledge_chunks_document_key_unique`). The ordinal is required: a page can
   repeat a heading path and a split meeting segment keeps its stable key.
6. **Store a v2 snapshot** (audit only, see security/SPEC.md).
7. **Audit with ids only.** `knowledge_source.ingested` metadata carries ids,
   counts, `contentHash`, `parserVersion` and `versionNumber`, never text,
   titles or MIME details.

Chunk text is neutralized (`neutralizeKnowledgeText`) before it is stored, and
again on output.

## Producer Path (2026-10)

Every capture (meetings, pages, approved proposals, `/faq`) calls
`ingestForProducer` (`src/server/console/knowledge/producer.ts`). It MUST:

- key the source by `(organization_id, origin_key)`
  (`knowledge_sources_org_origin_key_unique`, partial on `origin_key IS NOT
  NULL`); `origin_key` prefixes are `meeting:`, `transcript:`, `page:` and
  `note:`;
- run one transaction under
  `pg_advisory_xact_lock(hashtext('knowledge_origin:' || org || ':' || origin))`:
  upsert the source, insert the document, write the v2 snapshot, insert the
  chunks, archive the previous document, write the job row (only without
  `jobId`), the audit row and the `knowledge.chunks_stored` usage event;
- never revive a `deleted` source (`skipped: source_deleted`); revive a
  `revoked` one unless `allowRevive` is false;
- cap the total chunk text at 2 MB (`skipped: too_large`); no chunks is
  `skipped: empty`;
- answer `unchanged` for the same `content_hash` as the current document;
- leave job rows to `drainKnowledgeJobs` when called with `jobId`, so each
  capture leaves exactly one job row.

`revokeKnowledgeSourceByOrigin` sets `status='revoked'` and `revoked_at`;
chunks stay and readers drop them by source status.
`deleteKnowledgeSourceContent` hard-deletes documents, snapshots and chunks
(citations keep their rows with null document and chunk ids), marks the source
`deleted` (reasons `user_deleted`, `retention`) or `revoked` (reason
`site_moved`, so a later capture revives it) and audits
`knowledge_source.content_deleted` with counts. For a `transcript:<proposalId>`
source it also purges that proposal's body (see `../proposals/SPEC.md`).

## Job Queue (2026-10)

Capture work runs on `knowledge_ingestion_jobs`
(`src/server/console/knowledge/jobs.ts`), on the agent-inbox outbox pattern:
60 s lease, backoff `5s·2^(n-1)` capped at 5 minutes, `max_attempts`
5. A job is claimable when it is `queued`/`failed`, due and unlocked, or
`running` with an expired lease, and has attempts left. The drain claims one
job at a time, right before it runs (so no lease runs out while a job waits
behind others), and stops claiming when its budget is spent. The outcome
(completed, failed, dead letter) is written only while the row is still
`running` under this worker's `locked_by` and attempt; a job another worker
reclaimed keeps that worker's lease. A completed job's `document_id` is the
document its handler wrote, when that document still exists. A `running` job with an
expired lease at the cap becomes `canceled` with `failure_code='dead_letter'`.
A handler that throws records `failure_code` (the error's code or
`handler_failed`) and `failure_message` (the error class only, never text).
