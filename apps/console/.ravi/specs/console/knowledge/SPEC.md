---
id: console/knowledge
title: "Console Knowledge Plane"
kind: capability
domain: console
capability: knowledge
capabilities:
  - governed-rag
  - organizational-knowledge
  - retrieval
  - citations
  - agent-tools
tags:
  - knowledge
  - rag
  - governance
  - retrieval
  - artifacts
  - meetings
owners:
  - ravi-console
status: draft
normative: true
---

# Console Knowledge Plane

## Intent

The Console Knowledge Plane is the governed memory layer for Ravi Cloud
organizations.

It centralizes organization, project, user, artifact, meeting, inbox, provider,
and future connector data so humans and agents can retrieve grounded context
without bypassing membership, project, source, or agent permission boundaries.

The product is not "a vector database". The product is a governed knowledge
control plane. Retrieval-augmented generation is one consumer of that plane.

## Boundary

The Console owns:

- source enrollment and ownership;
- canonical document and chunk records;
- permission snapshots;
- provenance and lineage;
- retrieval strategy configuration;
- retrieval run audit;
- citation contracts;
- agent-facing search/tool contracts;
- billing, quota, retention, redaction, and policy enforcement.

Index engines, embedding models, rerankers, and standalone RAG services are
replaceable implementation details. They MUST NOT become the canonical source of
truth for documents, permissions, or product policy.

Open-source `ravi.bot` MAY provide generic local bridges, artifact producers,
meeting artifact producers, and CLI/tool clients for public Console contracts.
It MUST NOT implement Console knowledge authorization policy, org governance, or
commercial retention/billing rules.

## Core Vocabulary

- `KnowledgeSpace`: governed retrieval boundary, such as organization,
  project, or future user-private memory.
- `KnowledgeSource`: enrolled origin of knowledge, such as a meeting artifact,
  uploaded file, mail thread, GitHub repository, Ravi Page, provider resource,
  or manual note.
- `KnowledgeDocument`: canonical parsed document version derived from a source.
- `KnowledgeChunk`: canonical retrievable unit with stable identity, source
  location, metadata, and permission snapshot.
- `KnowledgeIndex`: disposable materialized view optimized for one retrieval
  strategy or engine.
- `RetrievalStrategy`: configured retrieval pipeline, such as vector, keyword,
  hybrid, graph, temporal, meeting-aware, reranked, or external service-backed.
- `RetrievalRun`: auditable execution record for one retrieval request.
- `Citation`: stable reference from an answer/tool result to source document and
  chunk location.
- `PermissionSnapshot`: authorization context captured for a document/chunk at
  indexing time and checked again at retrieval time.

## Strategy-Agnostic Architecture

Console Knowledge MUST be retrieval-strategy agnostic.

The canonical layer MUST store:

- source identity and enrollment policy;
- document versions;
- chunk text and structured metadata;
- source offsets, page numbers, message ids, or transcript timestamps;
- provenance and lineage;
- permission snapshots;
- retention and sensitivity labels;
- retrieval runs and citations.

The index layer MAY store embeddings, sparse vectors, lexical tokens, graph
edges, reranker features, or external ids. Indexes are rebuildable and
discardable.

Qdrant, Postgres, OpenSearch, Meilisearch, SQLite FTS, `example-rag`, or future RAG
services MAY be used as index/strategy backends. None of them MAY be treated as
the Console Knowledge source of truth.

## Product Hierarchy

Console Knowledge MUST follow the existing Console product hierarchy:

```text
organization
  users
  service actors / agents
  knowledge space: org
    organization-wide sources
    organization retrieval policies
    organization retrieval runs
  projects
    knowledge space: project
      project-owned sources
      enabled organization sources
      project retrieval policies
      project retrieval runs
  future user-private spaces
```

`KnowledgeSpace` is the product boundary users operate. It is not the index
backend. A space decides which sources are available for retrieval and which
policies must be enforced for an actor.

The default spaces are:

- `org`: shared organization memory for policies, playbooks, team/process
  knowledge, organization-level meetings, and sources intended to serve many
  projects;
- `project`: local project/workstream memory plus explicit references to
  organization sources enabled for that project;
- future `user`: private or delegated personal memory for sources backed by a
  user's own credentials, such as Gmail, Calendar, Drive, or local files.

A `KnowledgeSource` MAY be:

- organization-owned;
- project-owned;
- user-owned and delegated to one or more projects/agents;
- service-owned for system artifacts.

User-owned delegated sources are important for future personal Google Calendar,
Gmail, Drive, and local account credentials. Delegation MUST be explicit and
revocable.

Projects MUST NOT copy organization-level source content into project-local
sources just to make retrieval work. A project should reference org-owned
sources through space configuration so revocation, retention, citation, and
audit stay centralized.

Retrieval scope SHOULD be explicit:

- `project`: project-local sources only;
- `project+org`: project-local sources plus enabled org sources;
- `org`: organization sources only;
- future `user+project+org`: user-private delegated sources plus project and
  org sources.

P0 MAY keep physical tables project-scoped while introducing the `KnowledgeSpace`
concept in specs/UI/API contracts, but migration work MUST move toward explicit
space ownership rather than assuming every source belongs directly to a project.

## Permission Model

Retrieval authorization MUST be computed as:

```text
actor permissions
  intersect requested scope
  intersect source policy
  intersect document/chunk permission snapshot
  intersect current revocations and retention policy
```

The retrieval path MUST enforce permissions before returning chunk text or
source metadata to an agent, UI, API client, or generation layer.

Chunk permissions MAY be coarse for P0, but the model MUST preserve enough
metadata to tighten access later without rethinking retrieval APIs.

For org/project combined retrieval, project access alone is not enough. The
actor MUST also be authorized for the organization source, its sensitivity
level, its allowed consumers, and any current revocation/retention policy.

## Retrieval And Generation Boundary

Retrieval and answer generation MUST remain separate product steps.

A Knowledge search tool SHOULD return grounded chunks and citations. It SHOULD
NOT be required to generate an answer itself.

A higher-level agent, workflow, or model MAY synthesize an answer from retrieved
chunks. That answer MUST carry citations when it claims source-backed facts.

Standalone `/query`-style RAG endpoints MAY exist for experiments or simple
integrations, but they MUST be built on top of auditable `RetrievalRun` records
and MUST NOT bypass citation or permission rules.

## Initial Scope

P0 SHOULD prioritize:

- ingesting Ravi meeting raw artifacts as first-class sources;
- ingesting manually uploaded files and existing Ravi artifacts;
- project-scoped, org-scoped, and project+org search;
- organization-level source registry and project-level source enablement;
- agent tool access to retrieval-only search;
- citations with stable source locations;
- retrieval run audit;
- pluggable index strategy interface;
- one vector backend experiment, likely Qdrant or a service shaped like
  `example-rag`;
- no automatic crawl of private org data without explicit enrollment.

P0 MUST NOT require:

- perfect cross-provider sync;
- automatic Gmail/Calendar/Drive crawl;
- graph RAG;
- answer generation inside the Knowledge service;
- provider-specific policy in open-source Ravi.

## example-rag Reference Boundary

The private `example-org/example-rag` repo is a useful reference for:

- document/file ingest;
- text extraction across common office formats;
- chunking;
- embedding/index separation;
- Qdrant as a vector backend;
- retrieval-only `/search` usage where the agent generates answers outside the
  RAG service.

Console MUST NOT copy its app-level security model as-is. The reference service
uses API-key/gateway-style protection and a global collection model; Console
requires WorkOS/Ravi actor identity, organization/project/user scoping,
permission snapshots, and retrieval audit.

## Related Specs

Detailed source enrollment rules live in `console/knowledge/sources`.

Detailed governance rules live in `console/knowledge/governance`.

Detailed ingestion rules live in `console/knowledge/ingestion`.

Detailed retrieval rules live in `console/knowledge/retrieval`.

Detailed security architecture rules live in `console/knowledge/security`.

Detailed meeting ingestion rules live in `console/knowledge/meetings`.

Detailed agent tool rules live in `console/knowledge/agent-tools`.

## Remote CLI API Contract

Console Knowledge exposes a remote CLI API for local runtimes and agents. It
uses Ravi CLI bearer authentication, never WorkOS browser cookies. Every
response, success or failure, carries `cache-control: no-store`. Errors use the
CLI envelope `{error:{code,message,requestId,details?}}`, so a 404 from these
routes is always "not found" or "unknown route", never "Console unavailable".

### Project routes

```text
GET  /api/cli/projects/:projectRef/knowledge/sources
GET  /api/cli/projects/:projectRef/knowledge/sources/:sourceId
POST /api/cli/projects/:projectRef/knowledge/sources
POST /api/cli/projects/:projectRef/knowledge/sources/:sourceId/ingestions
POST /api/cli/projects/:projectRef/knowledge/retrieval-runs
```

- `console.knowledge.read` lists and inspects sources and creates retrieval
  runs; `console.knowledge.write` creates sources and ingests content.
- The `console.knowledge` feature gate runs on every call, by organization and
  role (`getConsoleFeatureAccessForOrganizationRole`). Unavailable or forbidden
  answers 403 `PROJECT_ACCESS_DENIED` with `details.reason`
  (`feature_unavailable` | `feature_forbidden`).
- The CLI `DELETE` is removed; Next answers 405. Sources are deleted from the
  Console UI (soft delete) or by the content-delete path.
- Ingest uses the fixed manual path (idempotency lookup first, lock per source,
  raw vault after commit). A replay of a running idempotency key answers 409
  `CONFLICT` with the knowledge message.
- Retrieval runs record `surface: "cli"`.

Stable error mapping (`knowledgeCliError`):

- invalid JSON, validation failure or unknown route -> `PAYLOAD_INVALID`
  (400, 413 for oversized, 404 for an unknown route);
- missing scope, unavailable feature, inaccessible project or source
  (`project_forbidden`, `project_not_found`, `knowledge_source_not_found`) ->
  `PROJECT_ACCESS_DENIED`;
- `knowledge_ingestion_in_progress`, `knowledge_route_not_captured`,
  `faq_site_unavailable`, `faq_site_not_public`, `faq_route_taken`, `faq_busy`
  -> 409 `CONFLICT` with an English message for that code (never the default
  CONFLICT text, which is about contact linking);
- anything else -> `SERVER_UNAVAILABLE`.

### Organization routes (operator memory)

```text
POST /api/cli/knowledge/search          read
POST /api/cli/knowledge/read            read
GET  /api/cli/knowledge/runs            read
GET  /api/cli/knowledge/runs/:id        read
GET  /api/cli/knowledge/sources         read
POST /api/cli/knowledge/proposals       write   (F2, knowledge/proposals)
GET  /api/cli/knowledge/proposals/:id   read    (F2)
GET  /api/cli/knowledge/digest          read    (F2)
POST /api/cli/knowledge/mirror          write   (F2, knowledge/marks)
GET  /api/cli/knowledge/marks           read    (F2)
```

Every call runs, in order:

1. Scope: missing scope is 403 `ORG_ACCESS_DENIED` with
   `details:{reason:"missing_scope", scope}`. Sessions minted before the scopes
   existed need `ravi login` again.
2. Feature gate by role: not available or not authorized is 403
   `KNOWLEDGE_DISABLED` with `details.reason` `feature_unavailable` |
   `feature_forbidden`. A `billing` role is refused here.
3. Caller resolution (below).
4. `search` and `read` only: 60 calls per minute per local installation
   (`knowledge-cli:<installationId>`), else 429 `RATE_LIMITED`.

An unknown segment answers 404 `PAYLOAD_INVALID` "Unknown Knowledge CLI route."
Bodies are capped at 256 KB, 2.5 MB for `POST proposals`.

#### Caller facts and audiences

OSS sends `X-Ravi-Exec-Context`: base64url JSON of at most 2048 bytes,
`{v:1, agentId?, agentDisplayName?, sessionName?, routine?, speaker:{kind,
contactId?, consoleUserId?}, conversation, turnKey?}`. The parser is strict;
`turnKey` is 64 hex chars. A malformed header is 400 `PAYLOAD_INVALID`; no
header is a legacy terminal. `speaker.consoleUserId` is accepted and dropped,
never read. `agentDisplayName` is a label only.

The decision fails closed and only the operator is answered:

| # | Condition | Result |
|---|---|---|
| 1 | no header, or `speaker.kind=terminal` with `conversation=terminal` | operator |
| 2 | `speaker.kind=owner`, `conversation` dm or terminal, no `contactId` (operator relay) | operator |
| 3 | `speaker.kind=owner`, `conversation=dm`, with `contactId` | operator only with an active, unrevoked binding for this installation, organization and contact whose Console user is the caller; else `KNOWLEDGE_TURN_NOT_OPERATOR` `reason:"binding"` |
| 4 | `speaker.kind=automation`, `routine.kind=cron`, `conversation` automation or dm | operator |
| 5 | anything else (groups, heartbeats, triggers, contacts, other agents) | `KNOWLEDGE_TURN_NOT_OPERATOR` `reason:"audience"` |

A refused caller gets 403 and a `denied` run (caller labels, no query text, no
citations). `callerJson` holds labels and the classification only: never the
contact id or the turn key (the turn key has its own column).

#### Operator scope

Recomputed on every request: the projects the user can read
(`listAccessibleProjectRecords`) plus organization-level chunks
(`project_id IS NULL`). Every ref (`read`, `runs/:id`) goes through the full
retrieval prefilter again; missing and not visible give the same 404
`NOT_FOUND` body.

#### Payloads

- `search` `{query 1-2000, limit 1-20 (8), kinds ⊆ meeting|transcript|page|note|manual, since ISO, who ≤ 80, project}` ->
  `{runId, audience:"operator", query:{normalized, mode}, results[], withheld:{count, reasons}, issues[]}`.
  A `project` the caller cannot read is 404. Each result: `ref` (`kc:<chunk>`),
  `kind`, `trust`, `project`, `source`, `document`, `text` (reloaded and
  neutralized again), `speakers`, `location` (meeting
  `{meetingId, startSeconds, clock, part}`, page `{host, path, anchor, heading}`,
  else `{kind:"note"}`), `url`, `recordedAt`, `score`, `next`.
  - `url`: meetings `<console>/p/<projectId>/meetings/<id>?t=<seconds>`; pages
    `https://<host><path>#<anchor>`; notes and manual sources null.
  - `next`: `ravi bases views query <viewId>` for a page's Bases views (at most
    3), `ravi knowledge read <ref> --around 2` for a meeting window that is only
    part of its meeting, and `ravi knowledge read <note ref>` when an approved
    correction targets the chunk (`metadata.corrects`).
  - `issues`: `backfill_started` on the organization's first search (the
    backfill runs after the response), `query_or_fallback` when a returned
    result came from the OR pass.
  - One `knowledge.searches` usage event per completed search run; none for
    denied runs, reads or the mirror.
- `read` `{ref:"kc:<uuid>", around 0-5}` -> the focus chunk and its neighbours
  in the same document (`chunks[].focus`), with a run whose citations are the
  returned chunks and no query text.
- `runs?turnKey&session&limit 1-50` -> this installation's `operator` runs,
  newest first. `runs/:id` re-checks each citation live under the caller's
  current scope: an unavailable one is `{rank, ref, available:false}` only, with
  no title, url, kind or trust.
- `sources?failing=1&limit&cursor` -> sources in the caller's scope with
  document and chunk counts and the last job; `failing=1` keeps sources whose
  last job failed or was canceled. The cursor is opaque.

## Console Visual Model

The Console Knowledge UI MUST present Knowledge as a governed source registry,
not as a raw vector store.

The primary page object is a `KnowledgeSpace` containing `KnowledgeSource`
records. Documents, chunks, permission snapshots, indexes, and retrieval runs are
supporting drill-downs or operational signals.

Market-aligned visual references:

- Dify-like "Knowledge Base / Documents": use a central source/document
  registry with ingestion state, chunk counts, and test retrieval entry points.
- Dust-like "Spaces / Data Sources": show access scope and consumers as a
  first-class concept. Ravi projects act as the first P0 space boundary.
- Bedrock-like "Data source / Sync history": surface ingestion health, last
  ingest/update, warnings, and stale or failed sources as operational status.
- Glean-like permission trimming: make actor/project/source boundaries visible
  through scope, sensitivity, and citation metadata; do not expose raw policy
  internals on the overview.
- Kapa-like "source groups / assistant targeting": express early targeting as
  allowed consumers (`console`, `agent`, `retrieval`, `ingestion`) and source
  type badges, not a complex policy builder.

The project Knowledge overview SHOULD include:

- an operational health strip: sources, active/retrievable sources, total
  canonical documents/chunks, and sources needing attention;
- a full-width source registry where each row shows title, description,
  source type, status, sensitivity, access/consumer summary, document/chunk
  counts, raw storage state, and last update;
- a selected-source panel with safe metadata, ingestion target, delete action,
  and concise governance notes;
- a retrieval test panel that lets operators validate citations against the
  selected source, project scope, org scope, or project+org scope.

The organization Knowledge overview SHOULD include:

- an org-level health strip for shared sources, sensitive sources, stale/failed
  ingestion, and recent retrieval runs;
- a source registry for organization-owned sources;
- a project enablement view showing which projects can retrieve each org source;
- governance controls for sensitivity, allowed consumers, retention, and
  revocation.

The project Knowledge overview SHOULD make inherited org sources visible without
mixing them into project-owned sources. Users should be able to see whether a
retrieval run searched `project`, `org`, or `project+org`.

The overview MUST NOT show raw chunk text, raw source object refs, token
payloads, WorkOS/provider ids, or vector-index internals. Those belong in
authorized debug or audit drill-downs.

P0 governance UI SHOULD stay simple:

- default project scope: project-private;
- default organization scope: org-private;
- statuses: active, disabled, revoked, deleted;
- sensitivity: standard, confidential, restricted;
- consumers: console, agent, retrieval, ingestion;
- actions: create source, ingest content, test retrieval, delete source.

## Space Migration Plan

The current implementation starts from project-scoped sources. The intended
migration path is:

1. Add canonical `KnowledgeSpace` identity with `scope = org | project`.
2. Backfill one org space per organization and one project space per project.
3. Associate existing project sources with their project space.
4. Allow creation of organization-owned sources in the org space.
5. Add project configuration for enabled org sources.
6. Extend retrieval run input with explicit scope: `project`, `org`, or
   `project+org`.
7. Preserve citation lineage so org-source citations stay org-owned even when
   used from a project retrieval.

Advanced policy builders, per-field ACL editors, DLP workflows, and connector
sync configuration MAY come later, but the overview MUST be designed so those
controls can be added without replacing the source registry.
