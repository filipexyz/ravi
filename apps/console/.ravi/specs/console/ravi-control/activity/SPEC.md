---
id: console/ravi-control/activity
title: "Ravi Control Activity And Audit"
kind: feature
domain: console
capability: ravi-control
feature: activity
tags:
  - ravi-control
  - activity
  - audit
  - observability
  - incidents
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Activity And Audit

## Intent

Activity is the human operational timeline; audit is its immutable security and
compliance evidence. They share correlation but not necessarily retention or
visibility. Activity MUST explain what happened without becoming a content or
secret store.

## Correlation

Every remote action SHOULD correlate:

- Console user/service actor and organization;
- optional project and resource scope;
- installation, agent, chat/session, and operation;
- product action, risk, and compiled capability group;
- Console policy decision id/version/reason;
- operation grant and adapter path;
- local Ravi decision and approval result;
- timing, attempts, connection/cursor state, and terminal outcome.

Provider ids, VM ids, host ids, and relay cell ids MAY appear only in
operator-authorized infrastructure diagnostics as provenance. They are not
normal product identity.

## Safe Metadata

Safe activity MUST exclude:

- prompts, chat message bodies, assistant content, and raw event deltas;
- tool arguments/results, file names/content, and artifact bytes;
- credentials, tokens, keys, context ids, private endpoints, and secrets;
- provider request/response payloads and raw local policy documents.

Content history follows the encrypted chat/artifact retention policy and is
fetched only through its independently authorized surface.

## Activity Types

Activity MAY include installation enrollment/revoke, lifecycle changes,
connection transitions, chat/turn summaries, approvals, capability/version
drift, policy decisions, access changes, backup/restore, incidents, retries,
failures, and terminal outcomes.

The normal timeline MUST deduplicate transport noise and group related phases
under the operation. Raw diagnostic events belong in a scoped operator view.

## Audit Properties

- Security-sensitive records are append-only and immutable to product users.
- Corrections append new evidence and never rewrite history.
- Actor, policy, operation, local decision, adapter, and terminal evidence are
  independently queryable by opaque ids.
- Export enforces organization/resource scope, audit permission, retention,
  residency, redaction, and bounded size.
- Time and sequence anomalies are detectable and included in incident signals.

## Observability

Metrics and traces SHOULD cover operation latency by phase, authorization
denials, approval age, connection age/reconnect, stream lag, queue depth,
adapter errors, compatibility drift, lifecycle outcomes, backup/restore, and
revocation SLO. Labels MUST remain low-cardinality and secret-free.

Sentry/log events use coarse codes and correlation ids. They MUST NOT include
message content, grant bytes, SDK contexts, provider credentials, or raw local
payloads.
