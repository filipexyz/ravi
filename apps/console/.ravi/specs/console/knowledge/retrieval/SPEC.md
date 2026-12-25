---
id: console/knowledge/retrieval
title: "Knowledge Retrieval"
kind: feature
domain: console
capability: knowledge
feature: retrieval
tags:
  - knowledge
  - retrieval
  - rag
  - citations
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Retrieval

## Intent

Retrieval returns governed context with citations. It does not have to generate
answers.

The Console MUST let Ravi test different RAG approaches while preserving one
authorization, audit, and citation contract.

## Retrieval Request

A retrieval request MUST include:

- actor identity;
- organization;
- requested scope: org, project, user, source list, or explicit collection;
- query text or structured query;
- retrieval strategy id or default policy;
- limit and filters;
- caller surface: UI, agent tool, CLI, automation, or internal job.

The server MUST compute allowed scope. Clients MUST NOT be trusted to filter
unauthorized data.

## Secure Retrieval Flow

Retrieval MUST use the index as a candidate generator, not as an authorization
authority.

The secure flow is:

1. resolve Ravi actor and organization;
2. authorize search in requested scope;
3. query strategy backend with safe org/project/source prefilters;
4. map backend ids to canonical chunk ids;
5. load canonical chunk records and permission snapshots;
6. enforce current source policy, membership, revocation, retention, and
   redaction;
7. return only authorized excerpts and citations;
8. record a `RetrievalRun`.

Returning text directly from an index or external RAG backend without canonical
postfiltering is prohibited.

## Strategy Interface

A `RetrievalStrategy` SHOULD define:

- id and version;
- backend type;
- index requirements;
- query pre-processing;
- candidate generation;
- permission filter behavior;
- reranking behavior;
- citation projection;
- cost and latency metadata.

Initial strategies MAY include:

- lexical/BM25;
- vector;
- hybrid lexical + vector;
- meeting-aware temporal search;
- reranked hybrid;
- external service-backed search using a service shaped like `example-rag`.

## Retrieval Run

Every non-trivial retrieval SHOULD create a `RetrievalRun`.

`RetrievalRun` MUST record:

- run id;
- actor;
- organization and project/scope;
- raw query;
- normalized query when available;
- strategy id/version;
- filters;
- candidate counts when available;
- returned chunk ids;
- citations;
- denied/revoked result counts when available;
- latency;
- cost metadata;
- caller surface;
- created timestamp.

Runs MUST be available for observability, debugging, billing, and evals.

## Result Contract

Results returned to agents or UI SHOULD include:

- chunk id;
- document id;
- source id;
- title or human label;
- text excerpt;
- score(s);
- citation;
- sensitivity label safe for the actor;
- metadata allowed for the actor.

Results MUST NOT expose raw provider payloads, secrets, unredacted private
content, or unauthorized metadata.

## Citation Contract

Citations MUST be stable enough to inspect later.

A citation SHOULD include:

- source id;
- document id/version;
- chunk id;
- source type;
- human label;
- location, such as page, path, line, timestamp, speaker, or message id;
- Console URL when available.

Stored citations never carry chunk text (see Lexical v1); the text is reloaded
under live authorization whenever it is shown again.

Answers generated from retrieved context SHOULD keep citations attached to the
claims they support.

## Lexical v1: Postgres Full Text

The default strategy is the organization's `lexical-v1` row over the `fts-v1`
index (`backend 'postgres_fts'`), both created lazily on the first search
(`ensureKnowledgeStrategy`). Its `createdNow` starts the first-search backfill
after the response, on every search path: the org route (`/api/cli/knowledge/search`)
and the project routes (`retrieveKnowledge`, CLI and Console UI) alike.

**Query builder** (`knowledge/query.ts`). Fold the text (NFD, strip marks,
lowercase, non-alphanumerics to spaces), split, dedupe, drop terms under 3
chars, stopwords and anything outside `[a-z0-9]`; if nothing is left keep the
non-stopword terms of 2 chars or more; none at all is 400 `PAYLOAD_INVALID`
"query has no searchable terms". At most 12 terms, each `term:*`. Values are
bound parameters of `to_tsquery`; raw input never reaches SQL.

**Vectors.** Each chunk stores `search_vector` (`simple`) and
`search_vector_stem` (`portuguese`): title weight A, heading B, text plus
speakers C, every part folded and coalesced so a null part never nulls the
vector.

**Two passes.** AND (`simple` AND or `portuguese` AND); the OR pass runs only
when AND returned fewer than `limit`, and its hits are appended. `mode` is the
pass that produced the first result.

**Prefilter**, identical in search, reload and neighbours: organization;
`project_id` in the caller's projects, or null when org-level is allowed;
chunk and source `active`; document `chunked`/`indexed` (or the pinned
document ids of a mark, archived allowed). Filters: `kinds` by `origin_key`
prefix, `since` on the chunk's recorded time, `who` on folded speakers.

**Rank.** `ts_rank_cd(simple) + 0.5 * ts_rank_cd(stem) + 0.15 * exp(-age_days/90) + 0.05 if approved`,
ties by newest document then ordinal; candidate pool `min(limit*4, 80)`.

**Canonical reload.** Search returns ids and scores only. Callers reload the
rows under the full prefilter with live scope; rows missing at reload count as
`withheld.revoked`. Text is neutralized again on output.

**Run fields.** `audience`, `caller_json` (labels only), `local_installation_id`,
`turn_key`, `normalized_query` and `query_text` (raw; both nulled after 30 days),
`query_hash` (HMAC-SHA256 with `RAVI_KNOWLEDGE_QUERY_HMAC_KEY`, null without
it), `denied_json {count, reasons}`, `prefilter_json {adapter:"pg_fts_v1", mode,
kinds, since, who:boolean, projectCount}`, `strategy_id`, surface
(`cli`, `page_chat`, `console_ui`, `mirror`). A refused caller gets a `denied`
run with no citations.

**Citations hold no text.** A citation stores ids, rank, score, `text_hash`,
`document_version`, `char_start`, `char_end` and `trust_tier`; `excerpt` is
null and `citation_json` is `{kind, sourceTitle, documentTitle, location}`.
When content is deleted, chunk and document ids become null and the source id
stays. Showing a run later re-checks each citation against live scope.

## External RAG Backends

External RAG backends MAY provide candidate generation or embedding search.

They MUST NOT:

- authorize requests independently of Console policy;
- return user-visible results without chunk id mapping;
- own canonical document retention;
- generate final answers without producing a Console `RetrievalRun`.

The `example-rag` search-only mode is the preferred shape for external backend
experiments: Console asks for candidates, maps them to governed chunks, filters,
audits, and then gives context to the agent.

## Model Boundary

Answer-generation models MUST receive only authorized retrieval results.

If a retrieval pipeline calls a model for query expansion, reranking, or answer
generation, it MUST preserve the same actor, scope, sensitivity, and retention
context as the retrieval run.

Raw prompts containing private chunks MUST NOT be written to general logs or
unapproved provider telemetry.
