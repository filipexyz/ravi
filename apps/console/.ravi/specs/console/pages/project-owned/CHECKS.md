---
id: console/pages/project-owned
mode: checks
---

# Project-Owned Pages Checks

Before implementing the project-owned Pages model, verify:

- No UI, CLI, or public API path lets a user create arbitrary extra
  `*.ravi.page` slugs.
- Project creation or project Pages setup owns hosted slug allocation.
- A Pages-enabled project has at most one active Ravi-hosted default host.
- `ravi pages publish <project> <source>` can resolve the project Pages host
  without a site argument.
- Compatibility paths that still accept `siteRef` reject non-project-owned
  hosted slugs.
- Custom domains bind to the project Pages host and do not allocate Ravi-owned
  hosted slugs.
- Existing route/release/artifact history survives migration from multi-site
  data.
- Projects with multiple active sites are explicitly migrated, not silently
  collapsed.
- Admin site transfer remains support-only and audited.
- Slug conflicts use the coarse `slug_unavailable` contract.
