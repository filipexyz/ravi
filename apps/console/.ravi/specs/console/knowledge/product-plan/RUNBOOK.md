---
id: console/knowledge/product-plan
title: "Knowledge Product Implementation Runbook"
kind: feature
domain: console
capability: knowledge
feature: product-plan
owners:
  - ravi-console
status: draft
---

# Knowledge Product Implementation Runbook

## Execution Order

Execute phases in this order:

1. inventory current Console patterns;
2. add canonical model;
3. add source enrollment;
4. add raw source storage boundary;
5. add ingestion;
6. add candidate index adapter;
7. add retrieval API;
8. add UI;
9. add security tests;
10. add E2E;
11. add meeting ingestion.

Do not start provider crawling, OSS bridge work, or generated answers before the
P0 E2E passes.

The P0 E2E now exists and passes (see "P0 E2E" below). Decision D1 (2026-10)
lifts this gate for the operator-only OSS bridge (`/api/cli/knowledge/*`, read
by `ravi knowledge` for the operator's own turns). Provider crawling and
generated answers stay gated.

## P0 E2E

The P0 scenario runs against a local Postgres with the current schema:

```bash
DB=kn_e2e_$$
createdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
U=postgres://postgres@127.0.0.1:55432/$DB
DATABASE_URL=$U bunx drizzle-kit push --force --strict=false
KNOWLEDGE_TEST_DATABASE_URL=$U DATABASE_URL=$U bun test \
  src/server/console/knowledge/e2e.db.test.ts src/server/console/knowledge/marks.db.test.ts
dropdb -h 127.0.0.1 -p 55432 -U postgres "$DB"
```

Without `KNOWLEDGE_TEST_DATABASE_URL` both files skip. Never point them at a
shared or production database: they create and delete their own organization.

## Phase Gate

Before moving from one phase to the next, record:

- changed surfaces;
- validation run;
- remaining blockers;
- follow-up tasks;
- whether the E2E scenario still passes or is not yet available.

## Implementation Notes

Prefer existing Console patterns over new architecture:

- use current DB/migration conventions;
- use current auth/org/project authorization helpers;
- use current audit event helpers;
- use current server validation style;
- use existing project navigation conventions;
- use TanStack only where it fits existing UI patterns.

If a pattern is missing, document the gap in this spec before introducing a new
abstraction.

## Cloudflare Placement

Cloudflare primitives MAY be used as follows:

- R2 or equivalent for raw source vault;
- Queues/Workflows for async ingestion;
- Workers AI for embeddings/rerank experiments;
- Vectorize as a disposable candidate index;
- AI Gateway for provider/model observability and policy.

Cloudflare AI Search MAY be used for experiments or public/low-risk knowledge
surfaces, but it MUST NOT replace Console canonical governance for P0.

## Stop Conditions

Pause implementation and ask Luis before:

- adding OSS bridge behavior beyond the operator-only bridge that D1 approved
  (any other audience, such as contacts, page viewers or groups, goes through
  marked routes only);
- enabling provider auto-crawling;
- indexing user-owned Gmail/Calendar/Drive data;
- sending private chunks to a new model provider;
- changing core authorization semantics;
- storing restricted content in a broad shared index.
