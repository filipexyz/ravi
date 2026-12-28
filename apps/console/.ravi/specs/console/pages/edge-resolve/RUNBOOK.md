---
id: console/pages/edge-resolve
mode: runbook
---

# Edge Resolve Runbook

## Manifest Location

The active site manifest for a hosted Pages subdomain is stored at:

```text
sites/{hostname}/active.json
```

Example:

```text
sites/demo.ravi.page/active.json
```

## Debug Public Serving

When a public page unexpectedly calls the Console resolve endpoint:

1. Confirm the site has an active release.
2. Inspect the Worker usage event metadata for the edge-miss reason.
3. Confirm activation wrote `sites/{hostname}/active.json` to R2.
4. Confirm the manifest contains the requested route.
5. Confirm the route effective visibility is `public`.
6. Confirm the file exists in the top-level artifact version file list
   referenced by the route.
7. Confirm the file R2 key starts with the expected final prefix.
8. Inspect Worker logs for `pages_edge_manifest_missing`,
   `pages_edge_manifest_invalid`, or control-plane fallback errors.

Public fallback resolves may repair the active edge manifest automatically. If
fallbacks continue after one successful public request, inspect
`page_sites.metadata_json.edgeManifest` for `pending`, `failed`, stale release
ids, or a repair cooldown window.

## Debug Stale Public Content

When a public route serves old content after release activation:

1. Confirm the active site manifest state is `ready`.
2. Confirm the active site manifest's `release.id` is the intended release.
3. Confirm the Worker manifest cache TTL. It should be `0` unless an explicit
   invalidation path is deployed.
4. Retry after the TTL expires if a positive TTL is intentionally configured.
5. Inspect audit logs for superseded ready writers and pending barrier rewrites.
6. If still stale, rewrite the active site manifest from the Console repair
   path or re-activate the intended release.
7. Confirm entrypoint/browser cache is not holding old HTML.

## Debug Pending Or Failed Manifest

When public traffic keeps falling back to Console after activation:

1. Inspect `page_sites.metadata_json.edgeManifest`.
2. If status is `pending`, check whether activation was interrupted and whether
   the post-barrier repair logged an error.
3. If status is `failed`, inspect the matching audit event and storage error.
4. Confirm R2 write credentials are configured.
5. Re-activate the current release or run the repair path to rewrite the ready
   manifest.
6. Confirm `sites/{hostname}/active.json` has `edgeState: "ready"`.

## Debug Private Serving

Private pages should not be served solely from edge manifests.

If a private page serves without Console authorization:

1. Disable the Worker route.
2. Clear any edge cache.
3. Inspect the active manifest for an incorrect public visibility value.
4. Revoke the release or re-activate a corrected release.
5. Rotate relevant secrets if private object metadata leaked.

## Cost Review

Review these monthly:

- Worker requests and CPU.
- R2 storage, Class A operations, and Class B operations.
- Vercel edge requests, function invocations, function CPU, and bandwidth.
- Postgres compute and storage.
- WorkOS MAU and enterprise SSO connections.

Enterprise customers should have explicit manual limits before traffic is
opened broadly.
