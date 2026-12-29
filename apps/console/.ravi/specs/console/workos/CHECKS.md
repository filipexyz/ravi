---
id: console/workos
mode: checks
---

# Console WorkOS Boundary / CHECKS

- Product authorization uses Ravi user, organization, and membership ids, not
  raw WorkOS ids.
- Org-scoped WorkOS CLI tokens accept Console roles and the WorkOS default
  `member` slug (mapped to `viewer` only).
- Nested `{ slug }` and `roles[]` claims are parsed; unknown slugs stay
  fail-closed for first-time org-scoped exchange.
- `ORG_ACCESS_DENIED` remains the stable CLI error code when an org-scoped
  token has no Console-compatible role and no existing Ravi membership.
- Identity-mapping logs include claim shape, slug, parser path, and org id
  suffix, and omit raw tokens and full emails.
- Device approval (`/cli/authorize`) and WorkOS token exchange surface the
  same class of org-access failure to humans.
