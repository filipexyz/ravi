---
id: console/knowledge/security
title: "Knowledge Security Checks"
kind: feature
domain: console
capability: knowledge
feature: security
owners:
  - ravi-console
status: draft
---

# Knowledge Security Checks

- `src/server/console/knowledge/security.test.ts`: the v2 snapshot has no
  authorization fields; neutralized text has no fences, hidden characters,
  links or tags and is idempotent; query terms are `[a-z0-9]` only.
- `src/server/console/knowledge/text.test.ts`: the shared text vectors (also
  asserted by the OSS `src/knowledge/text.test.ts`).
- `src/server/console/knowledge/retrieval-core.test.ts`: the prefilter checks
  organization, project scope, chunk, source and document status.
- `src/server/console/knowledge/e2e.db.test.ts`: a revoked source drops at
  reload; another project's or organization's chunk is never returned; citations
  have `excerpt` null and `text_hash` set; `query_hash` is null without the key.

Static search: `rg -n "candidateAllowedByPermissionSnapshot|excerpt:" src/server/console/knowledge`
must show no snapshot-based authorization and no citation excerpt writer.
