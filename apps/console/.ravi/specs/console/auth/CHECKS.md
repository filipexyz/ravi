---
id: console/auth
mode: checks
---

# Auth Checks

- No domain table uses a provider ID as its primary key.
- Every organization-scoped query includes `organization_id`.
- Every project-scoped query includes `project_id` and validates organization ownership.
- Browser sessions and machine tokens use separate authorization paths.
- Role checks happen server-side.
- Audit events identify both the internal actor and the provider identity when available.
