---
id: console/knowledge/retrieval
title: "Knowledge Retrieval Checks"
kind: feature
domain: console
capability: knowledge
feature: retrieval
owners:
  - ravi-console
status: draft
---

# Knowledge Retrieval Checks

- `buildKnowledgeQuery` binds terms as `to_tsquery` parameters; SQL
  metacharacters never reach the query text (`query.test.ts`).
- Search, reload and neighbours share one prefilter (`knowledgePrefilter`).
- Every caller reloads ids before returning text; misses count as
  `withheld.revoked` (`e2e.db.test.ts`, `audience.db.test.ts`).
- `writeKnowledgeRun` stores citations with `excerpt` null and `text_hash` set;
  `query_hash` is null without `RAVI_KNOWLEDGE_QUERY_HMAC_KEY`.
- A denied run has no citations and no query text.
- `runs/:id` re-checks citations live; unavailable ones have no title or url.
- An organization's first search through the project route starts the
  backfill once (`retrieval.db.test.ts`).
- Source and document titles and a gap's question are neutralized on output
  (`org-cli-api.test.ts`, `proposals.test.ts`).

```bash
bun test src/server/console/knowledge/query.test.ts src/server/console/knowledge/retrieval-core.test.ts
rg -n "excerpt:|query_text|queryText" src/server/console/knowledge
```
