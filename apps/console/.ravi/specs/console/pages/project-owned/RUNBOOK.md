---
id: console/pages/project-owned
mode: runbook
---

# Project-Owned Pages Runbook

## Diagnosing A Slug Conflict

When a project cannot claim `{organizationSlug}-{projectSlug}.ravi.page`:

1. Confirm the project exists in the intended organization.
2. Check whether a Pages host with the derived `org-project` slug already
   exists through the Console admin Pages diagnostics or create/move support
   endpoint.
3. If it exists in the correct project, treat setup as already complete.
4. If it exists in the wrong project or organization, use the admin move flow
   only when transfer guards pass.
5. If it is taken by another legitimate project, rename the organization or
   project slug, or use a custom domain. Do not create an extra Ravi-hosted site
   slug under the same project.

## Moving A Project Pages Host

Use the admin Pages move flow only for support/migration:

```text
siteRef: <host slug or site id>
targetOrganizationRef: <org slug or id>
targetProjectRef: <project slug or id>
reason: <operator reason>
```

After move:

```bash
ravi pages list --project <project> --json
ravi pages published --project <project> --json
```

`pages list` should show the project Pages host. `pages published` may remain
empty until a release is published.

## Publishing After Migration

Target command shape:

```bash
ravi pages publish <project> ./site --route / --visibility public --entrypoint index.html
```

During compatibility, old CLIs may still require a site argument:

```bash
ravi pages publish <project> <org-project-pages-slug> ./site --route / --visibility public --entrypoint index.html
```

Agents should prefer the target shape once the CLI supports implicit
project-owned host resolution.

## Migration Review

Before disabling arbitrary site creation:

1. List all active `page_sites`.
2. Group by project.
3. Identify projects with more than one active Ravi-hosted site.
4. Decide whether each extra site becomes a route, a custom domain alias, or a
   separate project.
5. Do not auto-merge sites with custom domain bindings, active upload sessions,
   or shared artifacts.
