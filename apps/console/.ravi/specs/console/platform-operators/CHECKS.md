---
id: console/platform-operators/checks
title: "Console Platform Operators Checks"
kind: check
domain: console
capability: platform-operators
owners:
  - ravi-console
status: draft
normative: true
---

# Console Platform Operators Checks

- WorkOS user metadata key `ravi_platform_operator` with `true` / `"true"`
  upserts `platform_operators` for the mirrored Ravi user.
- Identity sync MUST prefer `GET /user_management/users/:id` metadata over the
  AuthKit session user. A session user without `metadata` and API metadata
  `true` MUST grant.
- Successfully resolved metadata that is absent or any other value clears the
  Ravi mirror. An unavailable User Management fetch MUST NOT revoke from a
  session profile that omitted the operator key.
- `assertPlatformOperator` reads `platform_operators` and ignores selected
  organization, org role, and organization entitlements.
- `/manage*` 404s for users without a Ravi platform-operator row.
- `RAVI_PLATFORM_OPERATOR_DEV_ALLOWLIST` is ignored on hosted/production
  runtimes.
- Product code MUST NOT authorize `/manage` from raw WorkOS IDs or session
  permission claims.
