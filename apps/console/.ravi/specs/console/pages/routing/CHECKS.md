---
id: console/pages/routing
mode: checks
---

# Routing Checks

- Hostname resolution starts from `page_site`.
- Requests use `page_sites.active_release_id`.
- Route conflicts fail before activation.
- `/_ravi/*` is reserved, including `/_ravi/connectors/*`
  (`console/pages/connectors`).
- Leading-dot path segments are blocked.
- Prefix mounted artifacts strip the route prefix exactly once.
- A bare non-root `prefix` or `spa` mount redirects to one trailing slash,
  preserves the query string, and then resolves relative assets below the mount.
- Root routes, exact routes, and descendant requests do not receive the mount
  redirect.
- Protected/private mount redirects occur only after authorization.
- SPA fallback does not apply to exact or prefix routes unless configured.
- SPA fallback never applies to the root route `/`: unknown paths on the host
  return `404`, not the home page.
- Private routes do not use shared public cache.
