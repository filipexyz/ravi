---
id: console/knowledge/retrieval
title: "Knowledge Retrieval Rationale"
kind: feature
domain: console
capability: knowledge
feature: retrieval
owners:
  - ravi-console
status: draft
---

# Knowledge Retrieval Rationale

## Why Postgres Full Text First

Knowledge must answer "what did I promise Marcos" over Portuguese meeting speech
and pages with no embedding infrastructure. Two `tsvector` columns (`simple` for
exact prefixes, `portuguese` for stems), an AND pass with an OR fallback and a
small recency boost cover that inside the canonical database, so authorization
and the prefilter run in the same query as the match. Vector strategies can be
added later as candidate generators behind the same reload.

## Why Search Returns Ids, Then Reloads

The index is never an authorization authority. Search returns ids and scores;
the rows are reloaded under the full prefilter with live scope, so a source
revoked or a project access lost between the two calls drops out, and the count
shows up as `withheld.revoked` instead of silently.

## Why Runs Keep No Text

Runs are audit and eval data that outlive access. Query text is kept raw for 30
days for debugging, then only its HMAC remains; citations keep ids and hashes,
never excerpts.
