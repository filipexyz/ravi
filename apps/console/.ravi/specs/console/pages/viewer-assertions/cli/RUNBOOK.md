---
id: console/pages/viewer-assertions/cli
mode: runbook
---

# Pages Viewer Assertion Audiences CLI Runbook

Intended local commands, once the OSS client lands:

```bash
ravi pages assertion audiences list --site demo.ravi.page --json
ravi pages assertion audiences set --site demo.ravi.page --aud https://api.customer.example --origin https://demo.ravi.page --execute
ravi pages assertion audiences remove --site demo.ravi.page --aud https://api.customer.example --execute
```

The Console routes those commands call:

```text
GET    /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
PUT    /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences
DELETE /api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences?aud=<aud>
```

Use the existing CLI bearer token. List needs `console.projects.read`. Set and remove need `console.projects.link` plus project write. An origin on another hostname is rejected. Removing an `aud` that is not registered returns 404 and leaves other audiences in place.

App-gateway is not part of this surface.
