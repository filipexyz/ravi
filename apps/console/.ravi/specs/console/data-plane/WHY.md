---
id: console/data-plane
title: "Why Console Data Plane"
kind: why
domain: console
capability: data-plane
owners:
  - ravi-console
status: draft
normative: true
---

# Why

## Decision

Use Postgres as the Console source of truth and Cloudflare Hyperdrive as the
efficient Worker-to-Postgres access layer.

Do not make Cloudflare D1 the primary product database for CRM, runtime traces,
billing, audit, or enterprise data.

## Rationale

Console already uses Postgres + Drizzle for product state. CRM, runtime traces,
tool calls, billing facts, organization membership, project permissions, and
audit require relational constraints, transactions, indexes, joins, and
migration discipline.

Hyperdrive solves the specific problem Cloudflare Workers have with Postgres:
connection management and latency. It does not solve data modeling and should
not become an architectural excuse to expose Postgres to runtimes.

R2 is a better fit for large payloads because runtime traces can include
prompts, tool IO, provider raw events, stdout/stderr, and artifacts. Keeping
those blobs out of hot Postgres rows keeps timelines fast and retention policy
clean.

Durable Objects are a good live-session coordinator but a poor long-term
product database. They should fan out realtime state and buffer short-lived
events, while Queues and Postgres/R2 provide durable ingest.

## Alternatives Considered

- Direct runtime-to-Postgres: rejected because sandboxes would need database
  credentials and would bypass product authorization.
- Postgres inside every runtime VM: rejected because managed sandboxes are
  disposable and local-first sync needs portable event exchange.
- D1 as primary CRM database: rejected for P0 because Console already has a
  Postgres model and CRM needs relational product semantics.
- Vercel API as all ingest path: acceptable for low-volume admin calls, but not
  ideal for high-frequency runtime event streams. Worker + Queue is a better
  boundary for trace ingest and connector execution.

## Product Consequence

Ravi can stay local-first in the open-source repo while Ravi Cloud becomes a
remote peer and enterprise control plane. Customers get durable cloud records
and runtime observability without forcing the OSS runtime to depend on a remote
database.
