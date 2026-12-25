---
id: console/pages/routing
mode: runbook
---

# Routing Runbook

## Debug Wrong Artifact Served

1. Resolve the hostname to `page_site`.
2. Inspect `page_sites.active_release_id`.
3. Inspect route bindings for that release.
4. Apply match ordering manually: priority, then longest path.
5. Confirm artifact version id and manifest.

## Debug 404

1. Confirm DNS reaches the Worker.
2. Confirm site exists and is active.
3. Confirm site has an active release.
4. Confirm the request path matches a release route.
5. Confirm the file exists in the artifact manifest.
6. For SPA routes, confirm fallback is enabled.

## Debug Asset Breakage

1. Inspect browser network paths.
2. Confirm whether the artifact was mounted at `/` or a prefix.
3. For non-root `prefix`/`spa` mounts, confirm the bare mount returns `308` to
   the same path with one trailing slash.
4. Confirm a relative asset resolves below the mount and the Worker strips the
   mount prefix exactly once.
5. Check artifact package manifest `assetBase`.
6. Confirm generated immutable asset URLs point under `/_ravi/assets/...`.
