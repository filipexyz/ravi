---
id: console/security
title: "Console Security"
kind: capability
domain: console
capability: security
tags:
  - security
  - authorization
owners:
  - ravi-console
status: draft
normative: true
---

# Console Security

## Tenant Isolation

Every organization-scoped resource MUST include `organization_id`.

Every project-scoped resource MUST include `project_id` and be validated against its organization.

Queries MUST NOT infer organization access from slugs alone.

## Authorization

Authorization MUST be server-side and policy-driven.

The minimum policy inputs are:

- actor;
- organization;
- project when applicable;
- site or route when applicable;
- action;
- resource;
- source credential type.

Machine or CLI credentials MUST be authorized by both capability scope and the
actor's current organization/project role. Possessing a scope such as
`artifacts.publish` MUST NOT bypass membership role checks for the target
resource.

## Secrets

Secrets MUST NOT be returned to the browser after creation.

Secrets SHOULD be encrypted at rest using an infrastructure-managed key strategy.

Resource-specific secrets MUST stay scoped to their owning resource.

Temporary provider credentials, presigned upload URLs, signed query parameters,
R2 signatures, WorkOS tokens, Ravi session cookies, refresh tokens, and provider
access tokens MUST NOT be written to audit metadata, durable product JSON
columns, CLI result JSON, or operator logs except through explicitly redacted
forms.

## Audit Events

Security-relevant actions MUST emit audit events:

- sign in;
- sign out when available;
- organization switch;
- member invite/remove;
- role change;
- token create/revoke;
- secret create/update/delete;
- artifact publish;
- Pages site release activation/deactivation;
- visibility change;
- billing change.

## Private Asset Access

Private asset serving MUST not rely on obscurity of URLs.

Private asset access SHOULD support short-lived signed access or edge authorization.

Production private asset access MUST avoid raw bearer tokens in URLs. If a
browser redirect is required, it MUST use a short-lived one-time code that is
exchanged for a host-scoped session through the serving boundary.

Private asset sessions MUST be revocable, scoped to the minimum resource set,
and authorized against current server-side policy before private bytes or object
metadata are returned.

## Acceptance Criteria

- Cross-organization reads are prevented by schema and service checks.
- Machine tokens cannot act outside their explicit scope.
- Destructive actions can be audited with actor and target.
- Private artifacts can be represented before the serving layer exists.
