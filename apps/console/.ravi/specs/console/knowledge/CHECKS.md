---
id: console/knowledge
title: "Console Knowledge Plane Checks"
kind: capability
domain: console
capability: knowledge
owners:
  - ravi-console
status: draft
---

# Console Knowledge Plane Checks

## Static Contract Checks

- No Console Knowledge code should treat a vector index as the canonical
  document store.
- Retrieval APIs should require actor identity and scope.
- Retrieval APIs that combine project and organization memory should preserve
  the explicit scope requested: `project`, `org`, or `project+org`.
- Retrieval results should include stable chunk ids and citations.
- Generated answers that use Knowledge context should be traceable to a
  `RetrievalRun`.
- Meeting ingestion should preserve speaker and timestamp metadata.
- OSS bridge code should not implement Console authorization policy.
- Agents should not call vector/search/RAG backends directly for Console
  Knowledge.
- Retrieval code should map index ids back to canonical chunk ids before
  returning text.
- Revocation should be enforced by canonical authorization, not only by index
  deletion.
- Organization-owned sources should be referenced by project spaces, not copied
  into project-owned sources.
- Raw prompts containing private chunks should not appear in general logs.
- `/api/cli/projects/:projectRef/knowledge/**` should be the supported
  non-browser Knowledge API for local agents and CLI callers.
- Knowledge CLI source and ingestion mutations should require
  `console.knowledge.write`.
- The project Knowledge CLI route exports no `DELETE` (405); deletes happen in
  the Console UI and keep audit lineage.
- Both Knowledge CLI route files set `cache-control: no-store` on every
  response, errors and 5xx included (`respondKnowledgeProjectCli`,
  `respondKnowledgeOrgCli`), and export only HTTP methods, `runtime`,
  `maxDuration` and `dynamic`.
- Every Knowledge CLI call runs the role-based `console.knowledge` gate
  (`getConsoleFeatureAccessForOrganizationRole`), never
  `assertConsoleFeatureAccess`.
- Knowledge CLI source reads and retrieval runs should require
  `console.knowledge.read`.
- Knowledge CLI endpoints should map validation/access failures to stable CLI
  error codes without exposing raw policy state; the knowledge 409 codes map to
  `CONFLICT` with their own English message, never to 503 and never to the
  contact-linking default text.

## Org Knowledge CLI Checks

- Caller resolution (`knowledge/caller.ts`) follows the five-row table in
  `SPEC.md` in order and fails closed. `speaker.consoleUserId` is parsed and
  dropped; nothing reads it. The binding check filters installation,
  organization, contact, `status='active'` and `revoked_at IS NULL`, then
  compares the Console user with the caller.
- A refused caller writes a `denied` run (no query text, no citations) and gets
  403 `KNOWLEDGE_TURN_NOT_OPERATOR`.
- Scope is recomputed per request from live project access plus org-level
  chunks. Search ids are reloaded under the full prefilter before any text is
  returned (canonical reload); misses count as `withheld.revoked`.
- A hidden ref and a missing ref answer byte-identical 404 `NOT_FOUND` bodies
  (except `requestId`).
- Runs and citations hold no chunk text: citations keep ids, rank, score,
  `text_hash`, version, offsets and tier; `excerpt` is null. `runs/:id`
  re-checks citations live and an unavailable one carries no title or url.
- `callerJson` never holds the contact id or the turn key.
- One `knowledge.searches` usage event per completed search run, none for
  denied runs.
- Search and read are rate limited at 60 per minute per installation.

DB E2E: `src/server/console/knowledge/audience.db.test.ts` (see `RUNBOOK.md`).
- The Console Knowledge overview should be organized around a governed source
  registry, not raw vector indexes.
- Source rows should include description, type, status, sensitivity,
  access/consumer summary, docs/chunks, raw storage state, and last update.
- The overview should expose create, ingest, retrieval test, and soft delete
  actions without showing raw source refs, raw chunk text, token payloads, or
  vector-index internals.

Useful searches:

```bash
rg -n "qdrant|vector|embedding|retrieval|knowledge|rag" app lib workers .ravi/specs
rg -n "console\\.knowledge\\.(read|write)|/api/cli/(projects/.*/)?knowledge|knowledgeCliError|knowledgeOrgCliError|resolveKnowledgeOperator" src .ravi/specs
rg -n "meeting.raw|meeting.transcript.raw|ravi.meetings" /Users/luis/dev/filipelabs/ravi.bot/src /Users/luis/dev/filipelabs/ravi.bot/.ravi/specs
rg -n "Vectorize|Qdrant|AI Search|AutoRAG|example-rag|R2|raw.*prompt|prompt.*log" app lib workers .ravi/specs
```

## Spec Validation

```bash
ravi specs sync --json
git diff --check
```

If `ravi specs sync --json` fails because of unrelated pre-existing specs,
record the exact blocker in the task validation notes instead of mutating an
unrelated spec silently.
