---
id: console/pages/edge-resolve
mode: checks
---

# Edge Resolve Checks

- Public route serving does not require Console resolve on every request.
- Private route serving still rechecks Console authorization when a Pages
  session exists.
- Edge manifests are stored in private R2, not exposed as public static files.
- Edge manifests do not contain secrets or user tokens.
- Worker validates final R2 key ownership before reading an object.
- Worker falls back to Console resolve when the manifest is missing or invalid.
- Worker falls back to Console resolve when the manifest state is `pending` or
  `failed`.
- Worker sends only coarse edge-miss reasons to Console; it does not send raw
  storage keys, object metadata, cookies, or provider details.
- Console can opportunistically repair a public fallback miss from the database
  active release.
- Automatic repair is scheduled after fallback response creation when the
  runtime supports it.
- Automatic repair has a cooldown for recently pending or failed manifests.
- Automatic repair never lets the Worker mutate active site manifests.
- Release activation writes or rewrites the active site manifest.
- Re-activating an old release rewrites the active site manifest.
- Activation writes a pending barrier manifest before changing the database
  active release pointer.
- R2 manifest writes do not run while a database transaction is open.
- R2 manifest writes include explicit byte length.
- Ready manifest writes happen after the database transaction commits.
- If publish or activation fails after a pending barrier was written, the active
  edge manifest is repaired from the current database active release when one
  exists.
- Failed ready manifest writes emit audit and persisted edge manifest state.
- Ready manifest writers re-check active release before and after writing.
- Superseded ready writers rewrite a pending barrier instead of leaving stale
  ready content.
- Manifest cache TTL defaults to `0` until explicit invalidation exists.
- Edge manifests deduplicate artifact version file lists across route bindings.
- Billing and plan checks stay entitlement-driven, not hardcoded by plan name.
