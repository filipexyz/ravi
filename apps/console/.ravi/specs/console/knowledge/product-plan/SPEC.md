---
id: console/knowledge/product-plan
title: "Knowledge Product Implementation Plan"
kind: feature
domain: console
capability: knowledge
feature: product-plan
tags:
  - knowledge
  - implementation-plan
  - e2e
  - product
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Product Implementation Plan

## Intent

This plan defines the end-to-end implementation sequence for the Console
Knowledge product.

It exists so runtime implementation can proceed in coherent, testable phases
instead of as one cross-domain big bang.

The plan is Console-only. It MUST NOT require changes in the OSS `ravi.bot`
repo for P0.

## P0 Product Slice

P0 MUST let an authenticated Console user:

1. open a project Knowledge area;
2. create or register a Knowledge source;
3. ingest a small text/Markdown source;
4. see ingestion status;
5. search project Knowledge;
6. receive cited results;
7. inspect retrieval run/audit metadata;
8. verify that unauthorized or revoked access does not return private chunks.

P0 SHOULD support `manual_note` and text/Markdown `file_upload` first. Meeting
artifacts SHOULD be the next source type after the base pipeline is proven.

P0 MUST NOT require:

- OSS CLI or local bridge work;
- Gmail, Calendar, Drive, or provider crawling;
- answer generation as a required product step;
- Graph RAG;
- multiple production index backends;
- full billing enforcement.

## Implementation Phases

### Phase 1: Inventory And Fit

Inspect current Console patterns for:

- database migrations/schema;
- server-side validation;
- audit event writing;
- organization/project authorization;
- background jobs or existing async patterns;
- storage abstractions;
- project navigation and settings UI;
- tests and e2e harness.

No product behavior should be implemented before this inventory confirms the
right local patterns.

### Phase 2: Canonical Data Model

Add the canonical Knowledge tables/entities:

- `knowledge_sources`;
- `knowledge_documents`;
- `knowledge_chunks`;
- `knowledge_permission_snapshots`;
- `knowledge_ingestion_jobs`;
- `knowledge_indexes`;
- `knowledge_retrieval_strategies`;
- `knowledge_retrieval_runs`;
- `knowledge_citations`.

The model MUST use Ravi-owned ids and explicit `organization_id` /
`project_id` boundaries where applicable.

### Phase 3: Source Enrollment API

Implement Console APIs/actions to create and list project-scoped Knowledge
sources.

P0 source creation SHOULD support:

- `manual_note`;
- `file_upload` metadata stub when raw upload support exists;
- `title`;
- `description`;
- `sensitivity`;
- `retention`;
- project scope.

### Phase 4: Raw Source Vault

Implement or adapt a private raw source storage boundary.

If the production object store is not ready, the code MUST still use a
`KnowledgeBlobStore` or equivalent interface so R2 can be plugged in without
changing domain logic.

### Phase 5: Ingestion Pipeline

Implement ingestion jobs that:

- authorize the source;
- parse text/Markdown;
- create canonical documents;
- chunk content;
- create permission snapshots;
- enqueue or run indexing;
- record job status;
- emit audit events.

P0 MAY run ingestion synchronously behind a server action if the contract still
uses a job record and can move to Queue/Workflow later.

### Phase 6: Index Adapter

Implement a narrow index adapter interface:

- `upsertChunks`;
- `deleteChunks`;
- `searchCandidates`.

P0 MAY use the existing Console database as a simple candidate generator if
Vectorize bindings are not ready. The product contract MUST still treat the
index as disposable and candidate-only.

### Phase 7: Retrieval API

Implement governed retrieval:

- resolve actor;
- authorize project scope;
- query candidates;
- map candidate ids to canonical chunk ids;
- apply canonical postfilter;
- create `RetrievalRun`;
- return excerpts and citations.

Returning text directly from an index backend is prohibited.

### Phase 8: Console UI

Add a project Knowledge surface.

P0 UI SHOULD include:

- source list;
- source creation for manual note/text;
- ingestion status;
- source detail;
- search input;
- cited search results;
- retrieval run detail or compact audit view.

### Phase 9: Security Regression

Add focused tests for:

- cross-org denial;
- project non-member denial;
- revoked source denial;
- stale index candidate denial by canonical postfilter;
- no raw private content in logs/audit metadata.

### Phase 10: End-To-End Test

Add an E2E scenario that proves the product works from source creation to
retrieval and revocation.

The required scenario lives in `console/knowledge/product-plan/CHECKS.md`.

### Phase 11: Meeting Source Integration

After P0 is working, add ingestion for meeting raw artifacts:

- source type `meeting`;
- transcript segment chunking;
- speaker/timestamp citations;
- lineage to source artifact and meeting id.

## Task Breakdown

Implementation SHOULD be split into these tasks:

1. `Knowledge implementation inventory`
2. `Knowledge canonical model`
3. `Knowledge source enrollment API`
4. `Knowledge raw source storage boundary`
5. `Knowledge ingestion pipeline`
6. `Knowledge index adapter`
7. `Knowledge retrieval API`
8. `Knowledge project UI`
9. `Knowledge security regression tests`
10. `Knowledge E2E scenario`
11. `Knowledge meeting source integration`

Each task MUST use the highest-specificity Console dev profile available at the
time it starts.

## Definition Of Done

P0 is done only when:

- a project member can create and ingest a text source;
- the source appears in the project Knowledge UI;
- search returns cited chunks;
- a retrieval run is recorded;
- a user without access cannot retrieve the chunks;
- revocation blocks future retrieval even if the index still has candidates;
- focused unit/integration tests pass;
- the E2E scenario passes;
- specs and runbook are updated with any discovered implementation constraints.
