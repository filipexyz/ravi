---
id: console/knowledge/security
title: "Knowledge Security Architecture"
kind: feature
domain: console
capability: knowledge
feature: security
tags:
  - knowledge
  - security
  - permissions
  - audit
  - retrieval
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Security Architecture

## Intent

The Knowledge Plane MUST make private organizational memory searchable without
turning search indexes, model prompts, or agent tools into bypass paths.

The security model is:

```text
raw source storage
  -> governed ingestion
  -> canonical chunks + permission snapshots
  -> disposable indexes
  -> prefiltered candidates
  -> canonical postfilter
  -> audited cited results
```

## Trust Boundaries

Console Knowledge MUST recognize these trust boundaries:

- source providers and uploads are untrusted input;
- parsers and extractors are isolated ingestion workers;
- raw bytes live in private storage;
- canonical metadata and chunks live in Console-controlled storage;
- indexes are untrusted candidate stores;
- external RAG services are untrusted candidate generators;
- agents and browsers are consumers, not policy enforcers;
- model providers are context processors, not data stores or authorities.

Crossing a boundary MUST either reduce privilege, validate input, enforce
policy, or record audit metadata.

## Raw Source Vault

Raw source bytes SHOULD be stored in a private object store such as R2.

Raw source storage MUST:

- avoid public object URLs;
- use private bucket access;
- keep object keys non-guessable;
- preserve version or content hash;
- store only safe metadata in object metadata;
- avoid writing bearer tokens, provider credentials, cookies, or signed URLs to
  object metadata, logs, or audit events.

Highly sensitive sources SHOULD use application-level encryption or envelope
encryption before writing raw bytes when infrastructure-managed encryption is
not sufficient for the risk tier.

## Canonical Store

The canonical store MUST contain the authorization and audit facts required to
decide retrieval.

The canonical store MUST NOT rely on a vector index, AI Search instance,
external RAG service, or provider metadata as the only place where permissions
or source ownership are recorded.

Canonical chunk text MAY be encrypted at rest at the application layer for
restricted sources. If so, retrieval workers MUST decrypt only after current
authorization passes.

## Index Safety

Indexes MUST be treated as disposable and potentially stale.

Index records SHOULD contain only:

- index id;
- chunk id;
- organization id;
- project id when applicable;
- source id;
- sensitivity tier;
- minimal retrieval metadata;
- vector/sparse features.

Indexes SHOULD NOT contain raw provider payloads, secrets, credential metadata,
or high-sensitivity fields that are not required for candidate generation.

If an index backend supports metadata filters, Console SHOULD use them as a
prefilter, but the canonical postfilter remains mandatory.

## Index Isolation Tiers

Console SHOULD support isolation tiers:

- `standard`: shared backend with strict org/project metadata filters and
  canonical postfilter;
- `org-isolated`: one logical index namespace or collection per organization;
- `restricted`: separate index namespace, separate strategy, or no vector index
  until a stronger policy is available.

Restricted sources MUST NOT be silently added to a broad shared index just
because the backend makes it easy.

## Secure Retrieval Path

Every retrieval path MUST execute:

1. resolve Ravi actor;
2. resolve organization and requested project/source scope;
3. authorize the actor for search in that scope;
4. query configured strategy with the narrowest safe prefilter;
5. map index/external ids back to canonical chunk ids;
6. load canonical chunk records and permission snapshots;
7. enforce current membership, source policy, revocations, retention, and
   redaction;
8. return only authorized excerpts and citations;
9. write a `RetrievalRun` with safe audit metadata.

Skipping steps 5-8 is a security bug.

## Revocation

Revocation MUST take effect before index rebuild completes.

When access is removed, future retrieval MUST fail at canonical authorization
even if stale embeddings or external index records still exist.

Index rebuild or deletion is cleanup, not the primary revocation mechanism.

## Model And Prompt Boundary

Model calls MUST receive only authorized chunks or derived excerpts.

Prompt, completion, and provider telemetry storage MUST be governed by the same
sensitivity class as the retrieved chunks. Raw prompts containing private
chunks MUST NOT be written to general logs.

AI Gateway or equivalent provider routing MAY be used for observability, rate
limits, caching, and fallback, but it MUST be configured so private knowledge is
not retained beyond the approved policy.

## Agent Boundary

Agents MUST access Knowledge through Console tools or APIs that resolve actor
identity and policy.

Agents MUST NOT call Vectorize, Qdrant, AI Search, `example-rag`, or other index
backends directly for Console Knowledge unless that call is wrapped by a
Console-authorized retrieval tool.

Agent responses that use retrieved Knowledge SHOULD carry citations.

## Parser And Ingestion Safety

Ingestion workers MUST treat uploaded/source files as hostile.

Workers SHOULD enforce:

- allowlisted file types;
- size limits;
- extraction timeouts;
- decompression limits;
- parser sandboxing or process isolation for risky formats;
- malware/unsafe-content hooks when available;
- structured failure records without raw private content in logs.

Parser failure MUST NOT leave partially authorized chunks visible to retrieval.

## Audit And Incident Response

Security-relevant Knowledge events SHOULD emit audit events or retrieval run
records:

- source enrollment/delegation/revocation;
- document ingest;
- restricted source indexing;
- retrieval with returned chunks;
- retrieval denied by policy;
- index rebuild;
- external backend strategy execution;
- generated answer with citations when the answer is stored.

Incidents involving suspected leakage MUST preserve retrieval run id, actor,
source ids, document ids, chunk ids, strategy id, backend id, and citations.

## Live Checks Replace Snapshot Authorization (2026-10)

Permission snapshots are written with `policy_json` v2:

```json
{ "policyVersion": 2, "trustTier": "said", "sensitivity": "standard",
  "retention": { "retainUntil": null }, "capturedAt": "<ISO>" }
```

They are audit only. No reader authorizes from a snapshot again
(`candidateAllowedByPermissionSnapshot` was removed). Every reader (search,
canonical reload, neighbours) applies the same prefilter in SQL against live
rows:

- `chunk.organization_id` = the caller's organization;
- `chunk.project_id` in the projects the caller can read now (recomputed per
  request), or `project_id IS NULL` when org-level chunks are in scope;
- `chunk.status = 'active'` and `source.status = 'active'`;
- `document.status IN ('chunked','indexed')`, or, for a route mark pinned to a
  document, `document.id` in the pinned ids with `'archived'` allowed.

Search returns ids and scores only; the caller reloads full rows under the same
prefilter, so a chunk revoked or moved out of scope between the two calls drops
out (counted as `withheld.revoked`).

## Text Neutralization (2026-10)

Stored and returned knowledge text passes `neutralizeKnowledgeText`
(`src/server/console/knowledge/text.ts`), which extends `neutralizePageText`:

- removes `\p{Cf}`, U+061C, U+00AD and the tag block U+E0000–U+E007F;
- splits fence tokens: `<<<` → `‹‹‹`, `>>>` → `›››`, `RAVI_KNOWLEDGE`,
  `RAVI_CONTACT_MEMORY`, `RAVI_PAGE_CONTENT` → the same words with spaces;
- turns Markdown images into `[image: alt]` and links into their label;
- escapes `<` and `>`;
- collapses runs of more than two blank lines.

It is idempotent: text neutralized on ingest is unchanged by the output pass.
The output pass also covers text that is not chunk text but that anyone can
write: source and document titles in search, read and run results and the
sources listing, and a gap's question in the proposal view and the digest.
Meeting speaker names (chosen by participants) pass `sanitizeSpeakerName`:
neutralized, `«` and `»` removed (they quote the speaker in transcript lines,
so a name could otherwise forge another speaker's line), whitespace collapsed,
at most 80 characters, `Unknown speaker` when empty.

## Runs And Citations Hold No Text (2026-10)

- `knowledge_retrieval_runs.query_text` and `normalized_query` (which still
  reads as the query) are kept only until the 30-day purge, which nulls both; `query_hash` is `HMAC-SHA256(RAVI_KNOWLEDGE_QUERY_HMAC_KEY,
  normalized_query)` or null without the key (a warning is logged once).
- `knowledge_citations.excerpt` is always null; a citation keeps ids, rank,
  score, `text_hash`, `document_version`, `char_start`, `char_end` and
  `trust_tier`. `citation_json` holds `{kind, sourceTitle, documentTitle,
  location}`.
- Citation foreign keys are `ON DELETE SET NULL`, so deleting content keeps the
  audit trail of what was cited.
- Audit rows for ingest, revoke, delete and route marks carry ids, counts and
  hashes only.
