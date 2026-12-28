---
id: console/knowledge/security
title: "Knowledge Security Runbook"
kind: feature
domain: console
capability: knowledge
feature: security
owners:
  - ravi-console
status: draft
---

# Knowledge Security Runbook

## Suspected leak

1. Find the runs: `select id, audience, actor_type, actor_id, local_installation_id,
   status, created_at from knowledge_retrieval_runs where organization_id = '<org>'
   order by created_at desc`.
2. Find what was cited: `select rank, source_id, document_id, chunk_id, text_hash,
   document_version, trust_tier from knowledge_citations where retrieval_run_id = '<run>'`.
3. Stop further reads of a source: set it `revoked` (capture may revive it on
   the next publish or meeting) or delete its content with
   `deleteKnowledgeSourceContent` (never revived).

## Query hash key

Set `RAVI_KNOWLEDGE_QUERY_HMAC_KEY` (at least 32 characters) in the Console
environment. Rotating it makes old and new hashes incomparable; that is
acceptable because hashes only group repeated queries.
