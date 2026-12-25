---
id: console/knowledge
title: "Console Knowledge Plane Rationale"
kind: capability
domain: console
capability: knowledge
owners:
  - ravi-console
status: draft
---

# Console Knowledge Plane Rationale

## Why This Is Not Just RAG

RAG is an implementation pattern. The Console needs a durable product layer that
answers harder questions:

- who owns this source?
- which members and agents can retrieve it?
- where did this chunk come from?
- what changed since it was indexed?
- can this answer be audited later?
- can we swap vector/search providers without losing governance?

If the vector store becomes the product model, every future requirement becomes
a migration problem. The canonical layer must be Ravi-owned.

## Why Retrieval And Generation Stay Separate

The `example-rag` reference has a useful internal distinction: use search for
context and let the higher-capability agent generate the answer. That maps well
to Ravi.

The Console should expose governed retrieval. Agents then compose retrieved
context with their task, profile, user, and model. This avoids duplicate LLM
layers and keeps answer generation in the agent/workflow that already owns
intent and interaction policy.

## Why Meetings Are P0

Meetings already produce raw artifacts with transcript segments, speakers,
timestamps, and lineage. They are high-value org memory and have clear citation
semantics.

A meeting answer can cite a timestamped segment. A project search can retrieve
decisions from past calls. A member can audit exactly which meeting content an
agent used.

That makes meetings the best first source for validating the Knowledge Plane.

## Why Only The Operator's Own Turns

Organization memory holds meeting speech and unpublished notes. The local
runtime that asks for it may be answering a WhatsApp group, a heartbeat or a
contact, and the Console cannot verify which. So the org routes fail closed:
they answer the terminal, the owner's own DM (proved by an active binding to
the same Console user on that installation and organization, never by the
header's `consoleUserId`), the operator relay and the operator's cron, and
record every refusal as a denied run. Clients hear only routes marked in the
browser, through the mirror and Page Chat, never through search.

## Why Citations Keep No Text

A run outlives the access that produced it. Storing only ids and hashes, and
re-checking them live when a run is shown, means a revoked source, a deleted
transcript or a member who lost project access never sees the old text again
through the audit trail.

## Rejected Alternatives

### Qdrant as source of truth

Rejected. Qdrant is useful as a vector index, but it should not own retention,
permissions, provenance, document versions, or product semantics.

### One global collection per brand/org

Rejected as the public model. It is convenient for a standalone service, but it
does not express user-owned delegated data, project access, service actors, or
future revocation.

### RAG service generates all answers

Rejected as the default. Answer generation belongs to the agent/workflow unless
a product surface explicitly requests a simple generated answer.

### Provider-specific crawlers own policy

Rejected. Connectors may fetch and normalize data, but Console Knowledge owns
source enrollment, retention, redaction, and retrieval authorization.
