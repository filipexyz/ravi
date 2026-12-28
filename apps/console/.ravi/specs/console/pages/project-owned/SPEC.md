---
id: console/pages/project-owned
title: "Project-Owned Ravi Pages"
kind: feature
domain: console
capability: pages
feature: project-owned
tags:
  - ravi-pages
  - projects
  - routing
  - cli
owners:
  - ravi-console
status: draft
normative: true
---

# Project-Owned Ravi Pages

## Intent

Ravi Pages SHOULD be centered on Console projects, not on separately-created
host slugs.

The clean product model is:

```text
organization
  project
    project-owned ravi.page host
      published routes/pages
      custom domains/aliases
```

A user creates a project. The project owns its default hosted presence. A user
publishes pages/routes inside that project. The user does not create additional
`*.ravi.page` slugs by hand.

## Core Invariants

- A Pages-enabled project MUST own at most one Ravi-hosted default hostname
  under `ravi.page`.
- The Ravi-hosted default hostname MUST be derived from the organization slug
  followed by the project slug: `<organizationSlug>-<projectSlug>.ravi.page`.
- Arbitrary extra Ravi-hosted slugs MUST NOT be user-creatable.
- A project MAY expose many published pages, but those pages are route/release
  projections under the project host, not separate `*.ravi.page` sites.
- Custom domains MAY be added as aliases for the project Pages host, but custom
  domains MUST NOT create additional Ravi-owned hosted slugs.
- The Console UI and agent-facing language SHOULD say `Project`, `Page`,
  `Route`, `URL`, and `Domain`. It SHOULD avoid making `Site` the primary
  product concept.
- Internal storage MAY continue to use `page_sites` during migration, but the
  public contract MUST treat the active default site as the project Pages host.

## Slug Model

Each Pages-enabled project MUST have a globally unique hosted Pages slug for
the `ravi.page` namespace.

The hosted slug SHOULD be deterministic:

```text
hosted Pages slug = <organization slug>-<project slug>
```

This keeps project slugs scoped to their organization while making the default
Ravi-owned hostname globally unique and owner-readable.

During migration, this MAY be stored separately from the organization-scoped
`projects.slug`, for example as `projects.pages_slug`, `project_pages.slug`, or
another project-owned field. Product language SHOULD call it the project's
public Pages host.

The desired default is:

```text
organization slug: acme
project slug: core
project Pages slug: acme-core
default host: acme-core.ravi.page
```

When the requested project Pages slug is unavailable, the server MUST return the
coarse `slug_unavailable` contract from `console/slugs`. The user or agent MUST
choose a different project Pages slug or move the existing host through an
operator/admin flow.

The system MUST NOT solve slug conflicts by creating another site slug inside
the same project.

## Routes And Pages

A Page is the active published URL produced by:

```text
project Pages host
  active release
    route binding
      artifact version
```

Examples:

```text
https://acme-core.ravi.page/
https://acme-core.ravi.page/changelog
https://acme-core.ravi.page/docs
```

The publish pipeline SHOULD grow by adding or replacing route bindings under
the project Pages host.

Publishing to `/docs` MUST NOT require or create `docs.ravi.page`. It creates a
published route at
`https://{organizationSlug}-{projectSlug}.ravi.page/docs`.

## CLI Contract

The target CLI UX SHOULD be project-first:

```bash
ravi pages publish core ./site --route /
ravi pages publish core ./docs --route /docs
ravi pages published core
ravi pages domains list core
ravi pages domains add core docs.example.com
```

`ravi pages publish <project> <source>` SHOULD resolve the project-owned Pages
host implicitly. A `siteRef` argument SHOULD NOT be required for the common
path.

Legacy commands MUST be handled deliberately:

- `ravi pages create <project> <site-slug>` MUST be deprecated as a public
  product operation.
- A compatibility implementation MAY treat `ravi pages create <project>
  <project-pages-slug>` as "ensure the project Pages host exists".
- A compatibility implementation MUST reject or warn when `<site-slug>` is not
  the project's derived `org-project` Pages slug.
- CLI JSON responses SHOULD include the effective organization, project, and
  project Pages host.
- Agents SHOULD prefer `ravi pages publish` and `ravi pages published` over any
  host/site management command.

## API Contract

Project creation or project Pages configuration MUST be the authority for
allocating the `ravi.page` slug.

The Console API SHOULD expose project-owned Pages through project-scoped
operations:

```text
POST /api/console/projects
PATCH /api/console/projects/:projectRef/pages
GET /api/console/projects/:projectRef/pages
GET /api/console/projects/:projectRef/published-pages
POST /api/cli/artifacts/upload-sessions
POST /api/cli/artifacts/publish
GET /api/cli/projects/:projectRef/pages/published
```

Upload-session and publish APIs SHOULD allow `siteRef` to be omitted. When
omitted, the server MUST resolve the project-owned Pages host.

APIs MUST NOT accept arbitrary user-created hosted slugs outside project Pages
configuration.

## Data Model Direction

The implementation MAY keep `page_sites` as the internal host table while
migrating. In that compatibility phase:

- every Pages-enabled project SHOULD have exactly one active Ravi-hosted
  `page_sites` row representing the project Pages host;
- that row SHOULD be marked `is_default = true`;
- its `slug` and `default_hostname` MUST correspond to the project Pages slug;
- new user-created `page_sites` rows for additional `*.ravi.page` slugs MUST NOT
  be allowed;
- custom domains MUST bind to the project Pages host row.

A future schema MAY rename or wrap `page_sites` behind a project Pages host
model. That future change MUST preserve route/release/artifact history.

## Migration Plan

Migration from multi-site Pages MUST be explicit and audited.

For each project:

1. Choose the canonical project Pages host:
   - prefer an active default site whose slug matches the desired project Pages
     slug;
   - else prefer an active site whose slug matches the desired project Pages
     slug;
   - else require an operator/user decision.
2. Move or attach the chosen host to the project if it exists in another
   project or organization and transfer guards pass.
3. Preserve active releases, route bindings, artifact versions, visibility, and
   audit history.
4. Convert any additional project sites into one of:
   - routes under the canonical project host;
   - custom domains/aliases bound to the canonical project host;
   - separate projects, when they represent a distinct product/workspace.
5. Reject automatic migration for sites with custom domain bindings, active
   upload sessions, or shared artifacts until the relevant transfer/merge rule
   is specified.

Admin transfer remains a support tool. It MUST NOT become the user-facing way
to create extra hosted slugs.

## Console UX

Project overview and Pages screens SHOULD show:

- live published pages first, each with its preview and URL;
- the project Pages host, custom domains/aliases and release history on the
  host settings screen;
- an agent request to copy when nothing is published yet.

The screens and their paths are in `console/pages` (Console Information
Architecture).

They SHOULD NOT show a primary "create site slug" action.

If the project has no Pages host yet, the UI SHOULD offer a project Pages setup
action that reserves the project's hosted slug. It MUST NOT ask for an
unrelated site slug.

## Acceptance Criteria

- Creating or enabling a project can reserve exactly one default `*.ravi.page`
  host for that project.
- Publishing a route does not require choosing a site slug.
- `ravi pages publish core ./site --route /` publishes to
  `https://acme-core.ravi.page/` when the active organization is `acme`.
- `ravi pages publish core ./docs --route /docs` publishes to
  `https://acme-core.ravi.page/docs`, not `https://docs.ravi.page`.
- Users cannot create arbitrary extra `*.ravi.page` slugs through Console UI,
  CLI, or public API.
- Custom domains bind to the project Pages host without creating new Ravi-owned
  hosted slugs.
- Legacy multi-site data can be migrated without losing releases, routes,
  artifacts, visibility, or audit.
