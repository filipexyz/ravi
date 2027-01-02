---
id: console/platform-operators
title: "Console Platform Operators"
kind: capability
domain: console
capability: platform-operators
tags:
  - console
  - auth
  - workos
  - manage
owners:
  - ravi-console
status: draft
normative: true
---

# Console Platform Operators

## Intent

Platform management surfaces in Console (starting with `/manage`) are global
operator tools. They MUST NOT be unlocked by organization membership, selected
organization, org role, or organization entitlements.

WorkOS is the v0 source of truth for who is a platform operator. AuthKit proves
identity. Console MUST mirror the WorkOS signal onto a Ravi-owned record and
authorize only against that mirror.

## WorkOS Signal

v0 reads WorkOS **user metadata**, not organization RBAC.

- Metadata key: `ravi_platform_operator`
- Granted values: boolean `true` or string `"true"` (case-insensitive)
- Any other value, including absent metadata, means the user is not an operator

WorkOS User Authentication / AuthKit session payloads MUST NOT be treated as
the metadata source of truth. WorkOS returns user `metadata` on User Management
API reads (`GET /user_management/users/:id` with `WORKOS_API_KEY`), not on
authentication responses. AuthKit `withAuth().user` therefore often omits
`metadata` even after logout/login.

On each identity sync into Ravi `users`, Console MUST:

1. Prefer User Management API metadata for this gate when that fetch succeeds.
2. Fall back to session-profile metadata only when the API is unavailable and
   the session profile already includes the `ravi_platform_operator` key.
3. If the API is unavailable and the session profile does not include that
   key, leave the existing `platform_operators` row unchanged (do not revoke
   from an incomplete AuthKit user object). Local/dev allowlist MAY still
   grant.

AuthKit session resolution already exposes WorkOS `permissions[]` / `roles[]`
claims, but those claims are organization-scoped and are not used as the product
gate. A dedicated WorkOS permission MAY replace metadata later if it is assigned
on the user independently of organization membership. The Ravi mirror and
global (non-org) semantics MUST stay. JWT templates are not required for v0.

## Ravi Mirror

Table `platform_operators`:

| Column | Type | Rules |
| --- | --- | --- |
| `user_id` | uuid pk | FK `users.id`, `on delete cascade` |
| `source` | text | `workos_metadata` or `env_allowlist` |
| `created_at` | timestamptz | required |
| `updated_at` | timestamptz | required |

On each successful AuthKit session resolution / identity sync into Ravi `users`:

1. Load WorkOS user `metadata` from User Management API when possible, then
   read `ravi_platform_operator` from that metadata object (not from the
   AuthKit cookie user object alone).
2. If the metadata grants operator status, upsert the row with
   `source = workos_metadata`.
3. If metadata was successfully resolved and is absent or false, clear the
   row unless a labeled local/dev allowlist grants the user.
4. Product authorization MUST call `assertPlatformOperator(user)` against this
   table. It MUST NOT read raw WorkOS IDs, metadata, or session claims.

## Local/dev allowlist

`RAVI_PLATFORM_OPERATOR_DEV_ALLOWLIST` is an optional break-glass list of Ravi
user ids and/or emails. It is honored only outside hosted/production runtimes
(same host check as anonymous mode). Production assignment is WorkOS metadata.

The allowlist is applied during identity sync and written to the Ravi mirror
with `source = env_allowlist`. Runtime authorization still reads the mirror.

## Management area

`/manage` is a Console shell section outside organization and project
navigation. Selected organization MUST NOT affect access. Missing operator
status MUST 404 the UI.

The first module is Bug ops at `/manage/bugs` and `/manage/bugs/:id`.
`/admin/bugs*` MAY redirect to `/manage/bugs*`.

## Assignment

Operators are assigned in the WorkOS Dashboard (or User Management API) by
setting user metadata `ravi_platform_operator = true` on the staff user's
WorkOS user record. No Ravi organization membership is required.
