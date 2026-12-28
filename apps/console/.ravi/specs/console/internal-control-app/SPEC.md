---
id: console/internal-control-app
title: "Console Internal Control App"
kind: capability
domain: console
capability: internal-control-app
capabilities:
  - access-control
  - users
  - organizations
  - feature-access
  - operations
  - pages-diagnostics
  - audit
tags:
  - console
  - internal-control
  - support
  - pages
applies_to:
  - src/app/api/cli/internal/control/**
  - src/server/console/internal-control/**
owners:
  - ravi-console
status: draft
normative: true
---

# Console Internal Control App

## Intent

Ravi Console needs an internal operator app for support and platform control. The first concrete use case is handling requests where a user cannot self-create or self-join a Ravi organization and needs an owner or authorized operator to grant access before Ravi Pages can be configured.

The app MUST be a closed Console capability. It MUST NOT be shipped as an OSS Ravi App manifest, OSS skill, or OSS policy surface. Console owns all UI, policy, authorization, audit, WorkOS integration, user/org mutation, feature access, billing readiness, provider diagnostics, and data access.

## Operator Jobs

The app SHOULD support:

- triaging "needs Console org access" requests;
- finding a user by sanitized identity fields such as email or provider user id;
- showing user memberships, linked identities, account state, and effective Console features;
- finding target organizations and current owners/admins;
- showing organization billing summary, active plan, explicit entitlements, and effective feature access;
- inviting or adding a user to an organization with an explicit role;
- granting or revoking explicit feature entitlements for an organization;
- diagnosing Pages site/domain/private-auth readiness for a hostname;
- showing safe operator audit history for access, feature, Pages, domains, and auth actions.

## Authorization

- The app surface MUST be gated first by the central Console feature access
  layer through `console.internal_control`.
- Read access MUST require an internal operator capability such as `console.control.read`.
- Mutating access MUST require `console.control.write` plus the narrower target capability, such as `console.organizations.manage` or `console.pages.manage`.
- User mutation MUST additionally require `console.users.manage`.
- Feature entitlement mutation MUST additionally require `console.features.manage`.
- Organization owners MAY approve access to their own organization through a user-facing flow, but support/operator grants MUST be modeled separately and audited as platform actions.
- A Console CLI token MUST NOT become an internal operator token by default. Operator capability must be explicitly granted and visible in audit.
- Every mutation MUST write an audit event with actor, target organization, target user when applicable, role or feature key when applicable, reason, request id, request source, and idempotency key.

## Access Request Model

The Console-owned implementation SHOULD model access intake explicitly instead of relying on ad hoc chat messages.

Suggested state:

- `pending`: request captured but not resolved;
- `needs_owner`: target organization has owners/admins and should be approved by them;
- `approved`: operator or owner approved;
- `rejected`: request was denied;
- `fulfilled`: membership/invite has been created;
- `expired`: request can no longer be used.

Idempotency SHOULD be keyed by normalized email, target organization, requested role, and access request id.

## CLI/API Contract

Bootstrap/admin setup exposes:

- `POST /api/internal/admin/entitlements/grant`
- `POST /api/internal/admin/organizations/create`
- `POST /api/internal/admin/organizations/delete`
- `POST /api/internal/admin/organizations/members/upsert`
- `POST /api/internal/admin/organizations/members/remove`
- `POST /api/internal/admin/projects/move`
- `POST /api/internal/admin/managed-runtime/controllers/rotate`
- `POST /api/internal/admin/pages/sites/create`
- `POST /api/internal/admin/pages/sites/move`

These admin endpoints MUST require `RAVI_ADMIN_TOKEN`, MUST be narrow bootstrap/support operations, and MUST write audit in the same transaction as the mutation.

`POST /api/internal/admin/entitlements/grant` MUST allow only explicitly
supported bootstrap feature keys. The whitelist is `console.internal_control`
and `console.managed_runtime`; adding another key requires an explicit spec and
code change. `console.bugs_ops` MUST NOT be grantable. Platform bug-ops is a
global operator surface, not an organization entitlement. Managed Runtime
rollout SHOULD use an organization entitlement rather than changing the
organization's billing plan.

`POST /api/internal/admin/organizations/create` MUST be idempotent by organization slug, MUST validate the slug through the Console slug policy, MUST create or reuse a `free`/`trialing` internal billing account, MUST require an existing owner user ref, and MUST upsert that user as active `owner` membership before returning success.

`POST /api/internal/admin/organizations/delete` MUST require an existing organization ref, MUST only hard-delete bootstrap/admin-created organizations, MUST reject organizations that already own projects, Pages sites, domain claims, or mailboxes, and MUST write audit in the same transaction before deleting. This endpoint is for correcting accidental admin-created orgs, not general tenant offboarding.

`POST /api/internal/admin/organizations/members/upsert` MUST require an existing organization ref, MUST be idempotent by organization/user pair, MUST support only known organization roles, MUST mark the membership active, and MUST write audit in the same transaction. When explicitly requested through `createUserIfMissing`, it MAY create a Console user stub from a normalized email address before creating membership; that user creation MUST be audited in the same transaction and MUST NOT create provider identities or credentials.

`POST /api/internal/admin/organizations/members/remove` MUST require an existing organization ref and existing user ref, MUST mark the membership as `removed` instead of deleting it, MUST be idempotent for already removed memberships, MUST refuse to remove the last active owner, and MUST write audit in the same transaction when it changes state.

`POST /api/internal/admin/projects/move` MUST require an existing source organization ref, project ref, target organization ref, and operator reason. It MUST preserve the project id and slug, MUST reject target organization slug conflicts, MUST move project-owned denormalized `organization_id` rows transactionally, MUST preserve historical audit rows, and MUST write source and target organization audit events for cross-organization moves. It MUST reject active Pages upload sessions, custom Pages domain bindings, project mailboxes, and project provider connections until those transfer semantics are explicitly modeled.

`POST /api/internal/admin/managed-runtime/controllers/rotate` is a support and
incident-repair surface only. It MUST target one explicit managed instance,
require an idempotency key and operator reason, enqueue the canonical
`rotate_controller` operation instead of handling credentials directly, reject
deleted or project-unbound instances, and write same-transaction audit. It MUST
NOT return, accept, log, or persist controller claim tokens or context keys.

`POST /api/internal/admin/pages/sites/create` is support/repair only. It MUST require an active target organization and target project. If no target project is supplied, it MAY choose the only active target project and MUST reject ambiguous target organizations with multiple active projects. The normal hosted slug MUST be the derived `<organizationSlug>-<projectSlug>` Pages host; arbitrary hosted slugs MUST require an explicit operator reason and MUST NOT become a user-facing product path. The operation MUST validate the hosted slug through the Console slug policy, MUST preserve global hosted-slug uniqueness, MUST support choosing `defaultVisibility`, MUST refuse creating a second default site for a project, and MUST write audit in the same transaction.

`POST /api/internal/admin/pages/sites/move` MUST require an existing Pages site ref and target organization. If no target project is supplied, it MAY choose the only active target project and MUST reject ambiguous target organizations with multiple active projects. The operation MUST preserve the hosted slug/default hostname, MUST move the site and site-scoped Pages rows transactionally, MUST move artifacts only when they are exclusive to that site, MUST reject active upload sessions, MUST reject custom domain bindings until domain transfer is specified, and MUST write source and target organization audit events for cross-organization moves.

The initial implemented Console contract exposes sanitized JSON endpoints under:

- `GET /api/cli/internal/control/summary`
- `GET /api/cli/internal/control/orgs?query=:query`
- `GET /api/cli/internal/control/orgs/:orgRef`
- `GET /api/cli/internal/control/features`
- `GET /api/cli/internal/control/orgs/:orgRef/features`
- `GET /api/cli/internal/control/users?query=:query`
- `GET /api/cli/internal/control/users/:userRef`

These endpoints MUST require the standard CLI auth envelope, `console.control.read`, and enabled `console.internal_control` feature access for the CLI session organization. Read-only org/user endpoints MAY inspect Console-owned records across organizations for internal operators, but responses MUST be sanitized and MUST NOT return raw provider payloads, tokens, headers, cookies, or private content. `orgs/:orgRef/features` MUST only accept the current organization id or slug until cross-organization effective feature evaluation is modeled separately.

The future Console contract SHOULD also expose:

- `POST /api/cli/internal/control/orgs/:orgRef/entitlements`
- `DELETE /api/cli/internal/control/orgs/:orgRef/entitlements/:featureKey`
- `GET /api/cli/internal/control/access-requests`
- `GET /api/cli/internal/control/access-requests/:id`
- `POST /api/cli/internal/control/access-requests/:id/approve`
- `POST /api/cli/internal/control/access-requests/:id/reject`
- `POST /api/cli/internal/control/orgs/:orgRef/members`
- `DELETE /api/cli/internal/control/orgs/:orgRef/members/:userRef`
- `GET /api/cli/internal/control/pages/diagnostics?host=:hostname`
- `POST /api/cli/internal/control/pages/bindings/:bindingId/check`
- `POST /api/cli/internal/control/pages/sites/:siteRef/move`
- `GET /api/cli/internal/control/audit`

All endpoints MUST use the standard Console CLI auth envelope, return safe error codes, and avoid leaking whether another tenant owns an organization, hostname, domain, or user identity unless the caller has internal operator visibility.

## User And Organization Control

User and organization endpoints SHOULD return sanitized backoffice summaries:

- Ravi-owned user id, primary email, provider identity summary, account status, created/updated timestamps;
- organization id, slug/name, owners/admins summary, membership count, billing account summary, active plan key, explicit entitlements, and effective feature keys;
- membership state, role, source, and invitation status where the operator is allowed to see it.

The implementation MUST NOT expose WorkOS tokens, raw OAuth payloads, session cookies, auth headers, or provider secrets. Direct provider ids MAY be returned only when needed for operator diagnostics and only to actors with the internal control feature.

## Feature Access

Feature access endpoints SHOULD be backed by the central Console feature access layer, not a parallel entitlement evaluator.

The feature catalog response SHOULD include:

- feature key;
- display label;
- category;
- minimum plan;
- visibility state, including hidden/internal features;
- whether explicit entitlement can override plan access.

Organization feature responses SHOULD include:

- active plan key;
- explicit entitlements;
- denied or missing capabilities;
- effective allow/deny result with reason codes.

Grant/revoke operations MUST be transactional, idempotent, audited, and scoped to one target organization and feature key. They MUST NOT silently grant operator features such as `console.internal_control` without `console.features.manage` and an operator-visible reason.

## Pages Diagnostics

Pages diagnostics SHOULD summarize:

- hostname binding status;
- site and project references visible to the operator;
- default hosted hostname;
- custom hostname provider status;
- DNS instructions still required;
- private-auth return target validity;
- last edge resolve result when available;
- last provider error class, sanitized for UI/Sentry/audit.

The diagnostic endpoint MUST NOT return Cloudflare tokens, raw provider payloads, internal control tokens, or private page content.

## Invariants

- Internal app metadata MUST NOT be treated as authorization.
- Internal Console backoffice controls MUST NOT be shipped in the OSS runtime.
- Internal operator state MUST remain in Console-owned tables or Console-owned audit/event streams.
- Support actions MUST be reversible or explicitly terminal where reversal is impossible.
- Cross-tenant lookups MUST coarsen errors unless operator capability explicitly allows internal diagnostics.
- Every mutating operation MUST be transactional and idempotent.
- Feature entitlement changes MUST be reversible where possible and terminal where revocation is blocked by plan or compliance policy.
- The user-facing Console must remain separate from internal operator controls unless the actor has explicit internal capability.
