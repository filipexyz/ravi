---
id: console/knowledge/governance
title: "Knowledge Governance"
kind: feature
domain: console
capability: knowledge
feature: governance
tags:
  - knowledge
  - permissions
  - governance
  - audit
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Governance

## Intent

Knowledge retrieval MUST be governed before agents or humans see private
content.

The Console MUST support multi-org, multi-project, multi-agent, and future
per-user credential scenarios without redesigning retrieval APIs.

## Actor Model

Retrieval actors MAY be:

- authenticated users;
- organization members;
- project members;
- service actors;
- Ravi agents;
- local CLI installations linked to a user/org/project;
- automations running under a service or delegated user actor.

Every retrieval request MUST resolve to a Ravi-owned actor identity and an
organization. WorkOS ids and provider ids MUST remain implementation details.

## Permission Snapshot

Each chunk MUST have a permission snapshot captured at indexing time.

The snapshot SHOULD include:

- organization id;
- project id when applicable;
- source owner scope and id;
- source policy version;
- document sensitivity;
- source retention policy;
- source delegation grants;
- inherited artifact/session/project references;
- redaction state.

The snapshot is not the only authorization check. Retrieval MUST also check
current revocations, membership, retention, and source policy.

## Retrieval Authorization

The authorization rule is:

```text
canRetrieve(actor, chunk, scope) =
  actor is authenticated or explicitly allowed
  AND actor belongs to chunk.organization
  AND actor is allowed by requested scope
  AND actor is allowed by source policy
  AND actor is allowed by chunk.permissionSnapshot
  AND chunk is not revoked, expired, or redacted for this actor
```

Agents MUST NOT receive broader retrieval rights than the user, project, or
service actor they are operating under.

## Delegated User Data

User-owned provider data, such as Gmail, Calendar, Drive, or local account data,
MUST require explicit delegation to an organization, project, agent, or
automation before it can be retrieved outside the owner's private scope.

Delegation MUST be revocable. Revocation MUST affect future retrieval
immediately, even if indexes still contain stale embeddings.

## Index And Backend Boundary

Governance MUST be enforced by the Console canonical authorization layer, not by
the index backend.

Vector indexes, keyword indexes, AI Search instances, Qdrant collections, or
external RAG services MAY be used to produce candidates. They MUST NOT be the
only authorization layer.

Index metadata filters are useful for prefiltering, but every returned candidate
MUST be checked against canonical source policy, current membership, retention,
redaction, and permission snapshots before text is returned.

Restricted sources SHOULD use isolated indexes or no vector index until their
risk tier has an approved retrieval strategy.

## Audit

Every authorized retrieval that returns chunks SHOULD create or update a
`RetrievalRun`.

Audit records MUST include:

- actor;
- organization;
- project/scope;
- query;
- strategy;
- filters;
- candidate counts when available;
- returned chunk ids;
- citations;
- denied/revoked counts when available;
- latency and cost metadata when available.

## Operator Loop (F2)

Knowledge reaches people outside the project only through decisions made in a
web session by a project admin (org owner, org admin or `project_admin`; org
owner or admin for org-level items). The CLI and agents may propose; they never
decide.

- **Route marks** (`console/knowledge/marks`): a page route is heard by
  `page_viewers` or by the `contacts` of one local installation and OSS
  instance only while an active mark pins one document version. Marks are
  written only from the `/k/routes/[routeId]` card and by the Console's own
  `/faq` writer.
- **Proposals** (`console/knowledge/proposals`): notes, corrections and local
  transcripts become sources when approved on the `/k/[id]` card; a gap a
  contact asked is answered on the project's public `/faq` page.
- **Mirror**: an installation receives the pinned text of routes marked for its
  contacts through `POST /api/cli/knowledge/mirror`, reloaded under the full
  retrieval prefilter on every call.
- **Inbox items** (`knowledge.gap.answered`, `knowledge.marks.changed`) carry
  ids only; the daemon reads anything else through the CLI API, which checks
  access again.
- **Cards never confirm an id**: a missing id, another organization and a
  member without project read all see the same not-found view. A GET never
  changes state.
