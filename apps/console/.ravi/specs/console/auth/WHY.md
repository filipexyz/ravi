---
id: console/auth
mode: why
---

# Auth Rationale

## Why WorkOS

Ravi Console is a B2B infrastructure product. It needs organizations, memberships, SSO, SCIM/Directory Sync readiness, RBAC, audit readiness, and enterprise onboarding more than it needs consumer auth UI speed.

WorkOS fits that shape better than a consumer-first auth stack.

## Why Not Couple to WorkOS IDs

Auth providers are infrastructure dependencies. Ravi Cloud identity is product data. Keeping local IDs as the source of truth prevents provider migration from rewriting the product.

## Why Machine Auth Is Separate

Agents, CLIs, and publish workers need credentials with different lifetime, scope, and audit semantics from human browser sessions.
