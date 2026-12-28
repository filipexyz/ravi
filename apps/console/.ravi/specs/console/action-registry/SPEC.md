---
id: console/action-registry
title: "Console Action Registry"
kind: capability
domain: console
capability: action-registry
capabilities:
  - api
  - sdk
  - cli
  - tools
  - authorization
  - tanstack
  - audit
tags:
  - console
  - architecture
  - actions
  - codegen
  - tools
owners:
  - ravi-console
status: draft
normative: true
---

# Console Action Registry

## Intent

Ravi Console needs one canonical action model that can project into HTTP
endpoints, frontend SDK calls, TanStack Query helpers, CLI commands, Ravi Apps,
agent tools, and OpenAPI/codegen artifacts.

The goal is to remove scattered manual API surfaces and make Console development
as fast and inspectable as Ravi's annotated CLI model, without making the web app
shell out to CLIs or treating CLI syntax as the product source of truth.

The Console action registry MUST answer:

```text
What can this actor do, against which resource, through which surfaces,
with what input/output contract, audit policy, and feature requirement?
```

## Current Problem

Console currently has multiple overlapping API families:

- frontend routes under `/api/console/**`;
- local/OSS bridge routes under `/api/cli/**`;
- provider/internal routes under `/api/internal/**`;
- hand-written app manifests such as the internal control app;
- hardcoded shell navigation and page-specific fetchers.

This makes new product work slow because each feature tends to repeat:

- route parsing;
- auth/session checks;
- organization/project resolution;
- input validation;
- response shaping;
- frontend client functions;
- TanStack query keys;
- CLI or app wrappers;
- audit and observability metadata.

New Console product work SHOULD start by declaring an action, not by adding a
new bespoke route handler.

## Canonical Unit

The canonical unit is a Console action.

An action MUST have a stable Ravi-owned id:

```text
console.<domain>.<verb>
```

Examples:

- `console.projects.list`
- `console.pages.sites.publish`
- `console.pages.bindings.check`
- `console.org.members.upsert`
- `console.internal.users.show`

Action ids MUST be stable across URL, CLI, and SDK changes.

Pages connector dialect ids (`ravi.pages.sites.list`) are a curated catalog
slice for in-page agents, not a projection of this registry. Do not dump
`console.*` actions into Page JS. Mapping from a Pages catalog entry to a
backing helper MAY cite a candidate id such as `console.pages.sites.list`.
See `console/pages/connectors`.

## Action Metadata

Every registered action MUST declare:

- `id`: stable action id;
- `title`: short human label;
- `description`: operator/developer-facing description;
- `kind`: `query`, `mutation`, `stream`, `internal`, `provider-webhook`, or
  another explicit kind approved by the Console spec;
- `feature`: central Console feature key such as `console.pages`;
- `capabilities`: fine-grained capability requirements beyond feature access;
- `auth`: accepted auth envelopes;
- `workspace`: organization/project/site/domain resolution policy;
- `input`: Zod schema or equivalent structured schema;
- `output`: Zod schema or equivalent structured schema;
- `errors`: stable safe error codes;
- `handler`: server-side implementation;
- `projections`: where the action is exposed;
- `audit`: audit policy for mutation or sensitive reads;
- `observability`: safe metrics/logging/Sentry tags;
- `rateLimit`: rate limit class when applicable;
- `idempotency`: idempotency policy for mutations when applicable.

The registry MUST NOT store raw provider credentials, bearer tokens, cookies, or
secret env values in metadata.

## Auth Envelopes

Actions MUST explicitly declare accepted auth envelopes:

- `console-session`: authenticated web Console user;
- `cli-session`: Ravi local/OSS bridge token;
- `internal-admin-token`: bootstrap/support internal token;
- `provider-webhook`: provider-originated signed or otherwise verified request;
- `pages-edge`: Ravi Pages Worker/edge-to-console contract;
- `public`: unauthenticated public read, only when explicitly allowed.

Adding a new auth envelope is a core security change and MUST update this spec or
a child spec before implementation.

Auth metadata is not sufficient authorization. The action handler MUST execute
server-side auth, feature, capability, workspace, and resource checks before
performing reads or mutations.

## Workspace Resolution

Actions MUST define how organization and resource scope are resolved.

Supported initial workspace policies:

- `current-organization`: use the actor's selected/current organization;
- `organization-ref`: resolve an explicit organization id or slug;
- `project-ref`: resolve a project within an organization;
- `pages-site-ref`: resolve a Pages site within an organization/project;
- `domain-ref`: resolve a domain claim/binding visible to the actor;
- `none`: no tenant resource scope, only for tightly reviewed internal/public
  actions.

Cross-organization actions MUST be internal/operator actions and MUST coarsen
not-found/forbidden errors unless the actor has explicit internal visibility.

## Projections

The registry SHOULD project actions into:

- HTTP handlers;
- frontend SDK functions;
- TanStack Query/Mutation helpers and stable keys;
- CLI commands where useful;
- Ravi App operation manifests where useful;
- MCP/agent tool descriptions where safe;
- OpenAPI or equivalent machine-readable API descriptions.

Projections MUST be generated from action metadata where practical. Hand-written
projection wrappers MAY exist only for runtime-specific glue, streaming,
provider webhooks, or legacy compatibility.

Frontend code MUST call generated SDK/action clients. It MUST NOT shell out to
CLI commands.

CLI commands are a projection of the registry. CLI syntax MUST NOT be the only
source of truth for web product behavior.

## HTTP Projection

HTTP projections MUST declare:

- method;
- path;
- auth envelope;
- input location (`query`, `body`, `params`, or multipart/stream contract);
- response schema;
- safe error shape.

Generated route handlers SHOULD centralize:

- request id creation/propagation;
- auth envelope parsing;
- input validation;
- feature/capability/workspace guards;
- action dispatch;
- response sanitization;
- error mapping;
- audit and observability hooks.

Legacy routes MAY remain during migration, but new feature work SHOULD not add
large manual branch routers when an action can model the behavior.

## SDK And TanStack Projection

Frontend SDK projection MUST provide typed functions for registered web actions.

TanStack projection SHOULD provide:

- stable query keys;
- typed query functions for `query` actions;
- typed mutation functions for `mutation` actions;
- invalidation hints declared by action metadata;
- suspense/loading/error compatibility with the Console shell.

Query keys MUST include stable resource identifiers and MUST NOT include raw
tokens, cookies, secrets, or high-cardinality private payloads.

## CLI Projection

CLI projections SHOULD follow Ravi CLI conventions:

- concrete verbs such as `list`, `show`, `create`, `update`, `delete`, `sync`,
  `check`, and `run`;
- `--json` for machine use;
- bounded list defaults with pagination;
- explicit `--dry-run` for risky mutations when practical;
- safe human output and structured error output.

CLI projections SHOULD be generated from action metadata and MAY use
Ravi-compatible decorators or equivalent metadata helpers.

Actions with streaming, interactive, browser-bound, or provider-webhook behavior
MUST be marked CLI-incompatible unless a dedicated safe CLI projection exists.

## Tool Projection

Tool projections expose safe Console actions to agents, command palettes, or
Ravi Apps.

Tool exposure MUST be separately declared from HTTP/SDK exposure. A web action
being callable by the frontend does not automatically make it safe as an agent
tool.

Tool projection MUST include:

- tool id;
- short description;
- input schema;
- output schema;
- required feature and capabilities;
- allowed surfaces;
- resource/workspace resolver;
- mutation risk classification;
- audit policy;
- whether confirmation is required.

Sensitive mutations SHOULD require explicit user confirmation unless the caller
is an internal operator flow with its own approval contract.

## Errors

Actions MUST return safe, stable error codes.

Recommended baseline:

- `unauthorized`
- `forbidden`
- `feature_unavailable`
- `feature_forbidden`
- `not_found`
- `invalid_input`
- `conflict`
- `rate_limited`
- `provider_unavailable`
- `provider_rejected`
- `internal_error`

Errors MUST NOT reveal cross-tenant existence unless the actor is authorized for
internal diagnostics.

## Audit

Mutating actions MUST declare audit behavior.

Sensitive reads SHOULD declare audit behavior when they expose:

- internal operator data;
- billing/entitlement state;
- provider diagnostics;
- private Pages content;
- mail bodies or attachments;
- user identities across organizations.

Audit events MUST include safe actor, organization, resource, action id,
request id, source projection, idempotency key when applicable, and safe
before/after metadata where useful.

## Migration Plan

Phase 1 MUST be inventory and registry foundation:

- enumerate current `/api/console/**`, `/api/cli/**`, and `/api/internal/**`
  actions;
- assign stable action ids;
- define feature/capability/workspace metadata;
- add schemas for high-churn APIs first;
- generate read-only registry snapshots for inspection.

The current v0 inventory lives in
`console/action-registry/current-api-inventory` and SHOULD be refreshed before
route generation starts.

Phase 2 SHOULD generate frontend SDK/TanStack helpers for new actions while
legacy routes continue to work.

Phase 3 SHOULD migrate manual Console routes to generated dispatch where it
reduces duplication and risk.

Phase 4 SHOULD generate CLI/app/tool manifests from the same registry for safe
actions.

Phase 5 MAY deprecate legacy route-specific client code after coverage reaches
the product surfaces used by the shell.

## Invariants

- Action metadata MUST be the source for generated API/SDK/CLI/tool contracts.
- Action handlers MUST remain server-side TypeScript functions, not CLI
  subprocesses.
- Feature access remains the coarse product gate; action capabilities and
  resource permissions remain the fine-grained gate.
- Provider-specific details MUST remain behind Console-owned service modules.
- OSS `ravi.bot` MAY consume public CLI/HTTP contracts but MUST NOT receive
  proprietary Console policy or business-brain specs.
- Generated clients MUST preserve response sanitization and must not expose raw
  provider payloads by default.
