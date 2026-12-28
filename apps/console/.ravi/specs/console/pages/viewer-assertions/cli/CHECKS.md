---
id: console/pages/viewer-assertions/cli
mode: checks
---

# Pages Viewer Assertion Audiences CLI Checks

- CLI list, set, and remove use `authenticateCliRequest`. There is no second auth stack.
- List requires `console.projects.read` and project read. Set and remove require `console.projects.link` and project write.
- `:siteRef` accepts a site id, site slug, default hostname, or active Pages custom hostname in that project.
- Set uses the console audience registry validation: https origins only, no wildcards, and the origin hostname must be the site default or an active custom hostname.
- Repeating an audience replaces its origins.
- Remove addresses the audience string. An unknown audience returns 404 and does not delete another row.
- Audit actions match the console registry (`pages.viewer_assertion_audience.upserted` and `pages.viewer_assertion_audience.deleted`) and do not include JWTs or signing keys.
- These routes do not mint viewer assertions.
- App-gateway is unchanged.
