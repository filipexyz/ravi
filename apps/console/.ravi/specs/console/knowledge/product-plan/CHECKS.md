---
id: console/knowledge/product-plan
title: "Knowledge Product Implementation Checks"
kind: feature
domain: console
capability: knowledge
feature: product-plan
owners:
  - ravi-console
status: draft
---

# Knowledge Product Implementation Checks

## Required P0 E2E Scenario

The P0 E2E scenario MUST prove:

1. create or select an organization and project;
2. create a project Knowledge source with known text content;
3. run ingestion;
4. observe source/document/chunk status in Console;
5. search for a semantic query that should match the source;
6. receive a cited result;
7. inspect or assert a `RetrievalRun`;
8. repeat search as an unauthorized actor and receive no private chunks;
9. revoke the source or actor access;
10. repeat search as the previously authorized actor and receive no private
    chunks;
11. verify the stale index path cannot bypass canonical authorization.

This scenario is automated in `src/server/console/knowledge/e2e.db.test.ts`
(producer ingest, `searchKnowledgeCandidates` AND pass then OR fallback,
canonical `reloadKnowledgeChunks`, revoke, zero chunks; manual ingest replay and
409; runs and citations without text; the job queue). Route marks are covered by
`src/server/console/knowledge/marks.db.test.ts`. Run both with the command in
RUNBOOK.md "P0 E2E". Steps 4 (Console UI) and 8 (an unauthorized actor through
the HTTP routes) are covered by the route tests of the org CLI API
(`audience.db.test.ts`).

## Focused Validation

Use the changed surfaces' tests plus:

```bash
git diff --check
ravi specs get console/knowledge/product-plan --mode full --json
ravi specs get console/knowledge/security --mode rules --json
```

When code exists, add:

```bash
bun run typecheck
bun run lint
bun run build
```

## Static Searches

Use these searches during implementation:

```bash
rg -n "knowledge_|Knowledge" app lib db
rg -n "RetrievalRun|permissionSnapshot|knowledge_retrieval" app lib db
rg -n "Vectorize|Qdrant|AI Search|AutoRAG|example-rag" app lib workers
rg -n "console.log|logger|audit" app lib | rg "chunk|prompt|source|knowledge"
```

## Acceptance Review

Before marking P0 complete, confirm:

- source ownership is explicit;
- org/project scope is explicit;
- source text does not live only in an index;
- retrieval postfilters canonical permissions;
- revocation blocks retrieval before index cleanup;
- citations point to stable chunk/source locations;
- audit/retrieval run records omit raw private content unless explicitly allowed.
