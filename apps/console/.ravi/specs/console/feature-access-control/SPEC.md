---
id: console/feature-access-control
title: "Console Feature Access Control"
kind: capability
domain: console
capability: feature-access-control
capabilities:
  - access-control
  - entitlements
  - billing
  - navigation
owners:
  - ravi-console
status: draft
normative: true
---

# Console Feature Access Control

## Intent

Ravi Console features MUST be controlled by a central feature access layer instead
of ad hoc checks spread across pages, API routes, and product modules.

The layer answers one question for each organization and actor:

```text
Is this Console feature available to the organization and authorized for this role?
```

This is not a replacement for fine-grained authorization. Feature access decides
whether a whole product surface is available. Product code MUST still enforce
resource-level permissions, project roles, mutation-specific checks, quotas, and
audit requirements.

## Model

Feature access is organization-scoped and resolved from:

- the current organization billing account and `plan_key`;
- active organization entitlements in `entitlements`;
- the current membership role;
- the canonical Console feature catalog.

The canonical feature catalog MUST live in server code and expose stable keys.
Initial keys SHOULD include:

- `console.projects`
- `console.artifacts`
- `console.pages`
- `console.pages.custom_domains`
- `console.domains`
- `console.mail`
- `console.channels`
- `console.runtime_runs`
- `console.github`
- `console.connectors`
- `console.audit`
- `console.feedback`
- `console.bugs`
- `console.bases`
- `console.billing`
- `console.settings`
- `console.managed_runtime`
- `console.internal_control`

Keys MUST be stable, dot-separated Ravi-owned identifiers. UI labels may change
without changing the key.

`console.bugs_ops` MUST NOT be used. Platform bug-ops is a global management
surface gated by the Ravi `platform_operators` mirror, not an organization
entitlement. See `console/platform-operators` (not in this tree yet; arrives with the cloud modules port).

## Resolution

Feature resolution MUST distinguish:

- `available`: the organization has product access by default, plan, or entitlement;
- `authorized`: the actor role may see/use the feature surface;
- `enabled`: both `available` and `authorized`.

Active entitlements override default catalog availability:

- active entitlement with `value_json.enabled = false` disables the feature;
- active entitlement with no explicit `enabled: false` enables the feature;
- inactive, future, or expired entitlements are ignored.

An installation setting comes before any entitlement: when the Page chat engine
is off in this installation, `console.pages.chat` is unavailable
(`entitlement_disabled`) even with an active entitlement that enables it
(`src/server/console/feature-access.ts`). With the engine off, the response
for that feature has `available`, `visible` and `requestable` false; `authorized`
still comes from the role, and `enabled` needs both `available` and
`authorized`.

Features marked entitlement-required MUST remain unavailable unless an active
entitlement enables them. `console.internal_control` MUST be entitlement-required
and MUST NOT be enabled merely because the actor is an owner/admin.

## API Contract

Authenticated Console users SHOULD be able to read their resolved feature matrix:

```http
GET /api/console/features
```

The response MUST be sanitized and provider-neutral:

```json
{
  "organizationId": "org-id",
  "plan": "free",
  "role": "owner",
  "features": [
    {
      "key": "console.pages",
      "label": "Pages",
      "category": "pages",
      "available": true,
      "authorized": true,
      "enabled": true,
      "source": "default",
      "reason": "allowed"
    }
  ],
  "byKey": {
    "console.pages": { "...": "..." }
  }
}
```

The response MUST NOT include raw provider payloads, pricing rules, secret
metadata, or cross-tenant information.

## Enforcement

Console navigation SHOULD hide feature surfaces whose resolved `enabled` value is
false.

Console API endpoints MUST check the relevant feature before executing product
read or mutation logic. A feature guard failure SHOULD return:

- `feature_unavailable` when the organization does not have the feature;
- `feature_forbidden` when the organization has the feature but the role is not
  authorized.

Feature guards MUST happen before mutation-specific logic, but mutation-specific
logic MUST remain in place.

## Internal Control

Internal operator features MUST be modeled as Console features and then further
restricted by operator capabilities/scopes. Ravi App metadata in the OSS runtime
MUST NOT grant access by itself.

The first internal control feature key is `console.internal_control`. It is
closed by default and granted only through the bootstrap entitlement endpoint.

Platform bug-ops is not an organization feature. It lives under `/manage/bugs`
and is authorized by `platform_operators`, not `entitlements`.

## Acceptance Criteria

- Console has one canonical feature catalog.
- Existing shipped user surfaces remain available unless explicitly disabled by
  entitlement or role.
- Internal control is closed by default.
- The shell navigation consumes the same feature access result used by API
  guards.
- Feature access resolution is covered by focused tests.
