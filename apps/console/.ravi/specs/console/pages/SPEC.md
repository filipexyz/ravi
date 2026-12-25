---
id: console/pages
title: "Ravi Pages"
kind: capability
domain: console
capability: pages
capabilities:
  - hosted-artifacts
  - page-routing
  - private-assets
  - password-access
  - screenshot-captures
  - versioned-publish
  - site-releases
tags:
  - ravi-pages
  - ravi-page
  - artifacts
  - cloudflare
  - workos
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages

## Intent

Ravi Pages turns versioned artifacts into hosted, addressable services on
`ravi.page`.

The product goal is to let humans and agents publish artifacts, keep every
version auditable, update routes safely, and serve public or private pages
without moving commercial hosting rules into open-source Ravi.

## Boundary

Ravi Pages is proprietary Ravi Cloud product surface.

The Console owns:

- hosted site identity;
- route mapping;
- publish authorization;
- private access policy;
- billing and quota hooks;
- edge serving policy;
- audit and observability;
- future custom domain bindings on top of shared Console domain claims.

Open-source `ravi.bot` MAY expose generic artifacts, versions, assets,
lineage, and CLI publish contracts. It MUST NOT own Ravi Pages product rules,
`ravi.page` routing policy, private edge auth, billing, quotas, or custom
domain operations.

## Phase 1 Scope

Phase 1 MUST support:

- default subdomains under `ravi.page`;
- one project-owned Ravi-hosted default hostname per Pages-enabled project;
- many published routes/pages inside the same project host;
- static artifact hosting;
- immutable artifact versions;
- publish records;
- route assignments by host and path;
- atomic site releases;
- public and private visibility;
- release switching by activating an existing site release;
- audit events for publish, route, visibility, and access decisions;
- Cloudflare Workers serving from a private R2 bucket.

Phase 1 MUST NOT require:

- customer custom domains;
- apex domain support;
- hosted server-side user runtimes;
- automatic GitHub push-to-publish;
- runtime stage objects;
- runtime rollout objects.

Custom domains are Phase 2 and MUST use the shared `console/domains` claim model
plus Pages-specific bindings. Pages MUST NOT implement a competing root domain
ownership store.

Detailed publish rules live in `console/pages/publish`.

Detailed local-to-cloud publish state and re-sync rules live in
`console/pages/local-sync`.

Detailed production private access rules live in `console/pages/private-auth`.

Detailed password-protected visitor access rules live in
`console/pages/password-access`.

Detailed public edge resolve and cost hot-path rules live in
`console/pages/edge-resolve`.

Detailed staged upload and R2 storage rules live in `console/pages/upload`.

Detailed route matching rules live in `console/pages/routing`.

Detailed project-owned Pages rules and migration from the old multi-site model
live in `console/pages/project-owned`.

Detailed logged-in operator overlay rules live in
`console/pages/operator-overlay`.

Detailed screenshot, thumbnail, and future segmented capture rules live in
`console/pages/captures`.

Detailed Pages connector catalog, manifesto `uses`, and host-bridge rules
live in `console/pages/connectors`. Those platform actions use the viewer
Pages session, not the OAuth vault in `console/connectors`.

## Semantic Hierarchy

Ravi Pages MUST use this semantic hierarchy:

```text
organization
  project
    artifacts
    project-owned Pages host
      page_routes
      page_site_releases
```

A project is the product/workspace container. It owns repository links, specs,
artifacts, provider connections, agents, automations, audit, billing context,
and Project Lens context.

A Pages host is the hosted web surface owned by a project. Internally this MAY
continue to be stored as `page_sites` during migration. It owns the
Ravi-hosted hostname, routes, visibility defaults, releases, and future custom
domain bindings.

A project MUST own at most one active Ravi-hosted default host under
`ravi.page`. Arbitrary additional Ravi-hosted slugs MUST NOT be user-creatable.

A host is still not the same thing as project identity, but hosted slug
allocation is now project-owned: the project owns the public Pages slug that
resolves to `{projectPagesSlug}.ravi.page`.

The public product language MUST distinguish the stored model from the user
model:

- `Artifact` means the versioned source bytes and metadata.
- `Release` means an immutable snapshot of one host's route map.
- `Host` means the project-owned serving namespace (`page_sites` internally),
  such as `acme-core.ravi.page`.
- `Domain` or `Alias` means an additional custom hostname bound to the project
  Pages host.
- `Page` means one active release route resolved to one or more clickable URLs.

Therefore a Page is not the same thing as a host record and is not the same
thing as a mutable route definition. A Page is the read-side projection of:

```text
active page_site
  active page_site_release
    page_release_route
      artifact_version
      default hostname + ready domain aliases
```

This read-side projection is the default shape for humans and agents that want
to inspect what is live. The write-side storage model remains `page_sites`,
`page_routes`, `page_site_releases`, and `page_release_routes`.

## Console Information Architecture

The Console Pages screens MUST optimize for published pages, not for internal
hosting containers. Publishing stays with agents and the CLI; the Console shows
what is live, who can open it, what people said about it and what changed.

Screens (app paths; the Console's link primitives add the organization when
URLs carry one):

- `/p/<project>/pages` lists the project's published pages.
- `/p/<project>/pages/<host>` is the same list, filtered to that host when it
  is an older one; the project's own host shows every page. The hosted Page's
  top bar links here (`Console`), so this path MUST NOT 404 for any host of the
  project, including older hosts.
- `/p/<project>/pages/<host>/<routeId>` is one page.
- `/p/<project>/pages/<host>/settings` is that host's settings.
- Older links `?page=<routeId>` and `?path=<path>` on the list MUST redirect to
  the page's screen, or say the page is no longer published.

The list:

- a "page" means a published URL derived from an active release route; the
  first view is every current page of every active host of the project, newest
  published first;
- each page is one card with its preview, title, path (host plus path for pages
  outside the default host), when it was published, its effective visibility
  and new comments; the whole card opens the page's screen, and Copy (the first
  URL) and Open (through Console Pages auth start) stay on the card;
- no host, release, artifact version or route-id detail on the card;
- pending access requests show above the list, with Approve and Decline, to
  people who can share;
- search (title, path, or a pasted link of any of the page's URLs) and a Show
  filter (all pages, new comments, each visibility, each host when there is
  more than one) appear once there are enough pages to need them, and their
  state lives in the URL so Back returns to the same filtered list;
- an empty project gives people who can publish one agent request to copy, and
  says Pages start private; others read that nothing is published yet;
- once there are pages, people who can publish SHOULD still find that request
  from the list (a "New page" action), since publishing happens through an
  agent and not in the Console.

One page:

- title, URL with Copy, Open and Share (Share only where a sign-in is needed
  and for people who can share);
- the large preview, and beside it who can open it (the effective visibility,
  in words, including people it was shared with and the host default that caps
  a Public route), when and by whom it was published, open comments and its
  other URLs;
- access requests for that page, its open comments (unread marked), people
  given it by email, and its history (published, new version, removed, set to
  another visibility, with who and when) behind a disclosure;
- changing visibility or a password, replying to comments and restoring a
  release stay in the hosted Page's top bar until the Console has write paths
  for them; the screen says so, and that a restore brings back every page of
  the host;
- when unread comments block the next publish, the screen says what is
  blocked (publishing the page and restores from the top bar) and how to clear
  it, since neither the Console nor the top bar marks comments read;
- people given the page by email show only where a share lets them in
  (Private and Protected); the page's history says when it only covers the
  host's latest releases.

Host settings:

- the host's default visibility and what it means for pages set to Public,
  with the CLI command to change it for people who can publish;
- people given the host's pages by email, custom domains (on the host, as
  `console/domains` requires), the host's release history with what each
  release changed, and developer settings behind a disclosure;
- other hosts of the project, each linking to its own settings.

This IA rule does not expose legacy multi-site storage as product language.
`page_sites` MAY remain the internal hosting namespace, `page_routes` remain
route definitions, and `page_release_routes` remain the published page snapshot
inside a release.

## API And CLI Compatibility

The clean public model MUST be introduced additively so current OSS clients do
not break.

Current compatibility contract:

- `GET /api/cli/projects/:projectRef/pages` remains the legacy host/site list.
- `ravi pages list` remains a host/site inventory command for the current OSS
  major line. Each host in `GET /api/cli/projects/:projectRef/pages`
  carries the same `customDomains` list as the published projection.
- `ravi pages create|update|visibility|domains` MAY continue to operate on
  hosts as compatibility commands while the project-owned API exists.
- `ravi pages visibility` without `--route` remains the host-only
  `defaultVisibility` update on `PATCH /api/cli/projects/:projectRef/pages`.
- `ravi pages visibility --route` updates one published route through
  `PATCH /api/cli/projects/:projectRef/pages/visibility` and MUST NOT require
  a content upload.
- `ravi pages create` MUST be deprecated as a public product operation. New
  behavior MUST NOT let users create arbitrary additional `*.ravi.page` slugs.
- `ravi pages publish` continues to publish content using the artifact
  upload/publish pipeline under the hood, but the target model resolves the
  project-owned host without requiring a separate site slug argument.

New read-side contract:

- `GET /api/console/projects/:projectRef/published-pages` returns the flat
  published Page projection used by Console screens.
- `GET /api/cli/projects/:projectRef/pages/published` returns the same
  compatible projection for local agents and the OSS CLI.
- `ravi pages published [project]` is the additive user-facing command for
  listing clickable published Pages and URLs.
- `GET /api/console/projects/:projectRef/pages/history?siteId=<id>[&routeId=<id>]`
  returns a host's activated releases (the latest 30), newest first, each with
  who published it, whether it is live, and what it changed against the
  release that was live when it was made: pages added, given new content,
  removed, or set to another visibility. With `routeId`, only the releases that
  changed that page. It also says how many releases it read
  (`releasesSearched`) and whether older ones exist (`truncated`). It needs
  project read access and is read-only.

The published Page projection SHOULD include:

- release route id;
- project id;
- host id, slug, and default hostname;
- route path and match type;
- artifact id, name, description, version id, and version label;
- release id, release number, and release status;
- visibility;
- latest screenshot thumbnail state for the active source artifact version,
  and whether a capture of that version is being taken or last failed (and,
  when it failed, whether a retry can still run);
- when the page's current content was published and by whom;
- comments summary, including open count, unread count for the current user,
  how many of those unread comments block the next publish, latest comment
  timestamps, last read timestamp, and a bounded list of recent open comments
  for the route. A route's comments are the ones left on any URL it serves
  (`/weekly/` and pages inside a mounted `/weekly`, since the Worker redirects
  `/weekly` to `/weekly/`), found by the comment's stable route id, or by an
  exact path for comments without one. The publish gate still checks only
  comments on the route's own path;
- resolved URL list with the default Ravi hostname first and ready custom
  aliases after it;
- the host's custom domains (`customDomains`), each `ready` or `pending`; a
  pending one carries its `nextAction` (code, message, DNS records) from the
  binding's last check, so a hostname that does not serve yet is never silent.
  Only `ready` domains appear in the URL list;
- title, description, compact status, and updated timestamp for human
  presentation.

Future major versions MAY repoint `ravi pages list` to the published Page
projection only after a deprecation window and a host-specific replacement
command or project host detail command is available. Until then, agents MUST
use `ravi pages published` when they need the user-facing list of live URLs.

Agents read a published route's content through
`POST /api/cli/pages/read` (`ravi pages read <url>`), with the viewer access
rule applied to the CLI user; see `console/pages/cli-read`.

New write-side route visibility contract:

```text
PATCH /api/cli/projects/:projectRef/pages/visibility
```

The body MUST be bounded JSON `{ siteRef, path, visibility }` where
`visibility` is `public|private|protected_link`. Console MUST resolve the
site inside the authenticated organization and project, match the path to
the active release route, and flip that route through the same authorized
release-reuse path used by the operator overlay
(`updateAuthorizedPagesRouteVisibility`). The mutation copies the current
release, reuses existing artifact versions, and MUST NOT require a new
upload.

`password` remains exclusive to `POST /api/cli/projects/:projectRef/pages/password`.
Site-only `PATCH /api/cli/projects/:projectRef/pages` with `defaultVisibility`
MUST stay unchanged. A site default of `public` MUST NOT override an explicit
non-public route visibility.

Write access requires `console.projects.link` and `artifacts.publish`. The
response MUST include `route` (with effective visibility), `site`, `url`,
`release`, and `changed`, and MUST use `Cache-Control: no-store`.

## Administrative Site Transfer

Moving a Pages host between projects or organizations is a support/operator
mutation for migration and repair, not a self-serve way to create additional
hosted slugs.

The transfer operation MUST:

- preserve the project-owned `org-project` slug and default `*.ravi.page`
  hostname unless an explicit rename flow exists;
- update site-scoped Pages rows transactionally, including routes, releases,
  release-route bindings, publishes, upload sessions, private auth claim codes,
  private sessions, and usage rows that reference the site;
- move referenced artifacts to the target project only when those artifacts are
  exclusive to the transferred site;
- reject transfer when referenced artifacts are shared with another Pages site;
- reject transfer while non-finalized upload sessions exist;
- reject transfer when custom domain bindings exist until `console/domains`
  defines a domain transfer approval flow;
- write audit events visible from the source and target organization for
  cross-organization transfers.

Object storage keys MAY retain the source organization/project path after an
admin transfer. The serving and manifest generation layers MAY use a stored key
when it is a final Pages object key for the same artifact, version, and path;
they MUST continue rejecting staging keys and keys for another artifact or
version.

The Console SHOULD create or reserve the project-owned Pages host when Pages is
enabled for a project. The project-owned host:

- SHOULD use `<organizationSlug>-<projectSlug>` as the hosted slug;
- MUST enforce global hosted subdomain uniqueness;
- MUST be created without publishing content unless the caller explicitly
  publishes content;
- MUST be the only user-creatable Ravi-hosted slug for that project.

If the project Pages slug is unavailable, the public error MUST be coarse and
consistent with `console/slugs`.

## Serving Topology

Ravi Pages SHOULD use:

- Cloudflare DNS for `ravi.page`;
- a wildcard DNS record for `*.ravi.page`;
- a Cloudflare Worker as the edge router;
- Cloudflare R2 as private object storage;
- Ravi Console as the control plane and authorization source.

Cloudflare Pages MUST NOT be the primary serving product for Ravi Pages because
wildcard tenant routing, private access, route indirection, and future custom
hostnames require a programmable edge boundary.

The edge Worker MUST be the serving boundary for public and private artifacts.
R2 buckets SHOULD remain private even for public artifacts so headers, metrics,
audit hooks, cache policy, route mapping, and private access checks remain
consistent.

## Custom Domain Bindings

Pages custom domains MUST bind a verified organization domain claim from
`console/domains` to a Pages site hostname. The root claim proves ownership; the
Pages binding proves web-serving readiness.

Pages bindings SHOULD model:

```text
page_domain_bindings
  id
  organization_id
  project_id
  site_id
  domain_claim_id
  hostname
  status
  dns_status_json
  tls_status_json
  edge_status_json
  policy_json
  created_at
  updated_at
```

Creating a Pages binding MUST:

- require the hostname to equal or be under the verified domain claim;
- require publish/manage permission for the target site/project;
- check Pages custom-domain entitlement and quota;
- verify that the hostname does not conflict with another active Pages binding;
- avoid mutating Mail MX, DKIM, SPF, DMARC, bounce, mailbox, or Mail route state;
- emit audit.

The primary Console UI for creating a Pages custom hostname MUST live on the
target Pages site configuration/detail surface. Organization -> Domains may show
ownership claims and existing bindings, but it MUST NOT require the user to
choose project/site context manually to bind a hostname.

Verifying a root domain claim MUST NOT automatically bind it to Pages. A Pages
binding is ready only when Pages-specific DNS, TLS/certificate, and edge route
state are ready.

If a domain is also used for Mail, Pages MUST show that as a separate product
binding state and MUST NOT collapse Mail readiness into Pages readiness.

Pages binding setup flow:

```text
verified domain_claim
  -> user opens target page_site configuration
  -> user enters hostname, defaulting to www.<verified-domain>
  -> Console creates domain_binding(product=pages)
  -> Console creates page_domain_binding(site_id, hostname)
  -> Console generates Pages DNS instructions, starting with CNAME hostname -> cname.ravi.page
  -> DNS/provider check validates hostname routing to Ravi edge
  -> TLS/certificate readiness is checked
  -> edge manifest/resolve path accepts the hostname
  -> binding becomes active
```

The Pages binding readiness checklist MUST include:

- DNS target record present;
- hostname resolves to Ravi edge;
- TLS/certificate ready;
- target site active;
- active release exists when the UI promises a live page;
- private/public access policy configured.

## Request Routing

Cloudflare MUST NOT create one route per artifact.

The edge serving routes SHOULD be wildcard boundaries, not per-artifact or
per-customer-hostname routes:

```text
*.ravi.page/*
*/* on the ravi.page SaaS zone
```

The Worker MUST resolve requests through Console-owned data:

```text
hostname + pathname -> page_site -> active_release -> route binding -> artifact_version -> R2 object
```

For public routes, the Worker SHOULD satisfy that mapping from a Console-written
active edge manifest in private R2 before calling the Console resolve API.
Console resolve remains the fallback and the private authorization path.

A single project Pages host MAY map different paths to different artifacts:

```text
https://demo.ravi.page/       -> art_123 current version
https://demo.ravi.page/pitch  -> art_321 current version
https://demo.ravi.page/specs  -> art_999 pinned version
```

Route matching SHOULD support:

- `exact` for one path;
- `prefix` for a mounted artifact subtree;
- `spa` for static applications that fall back to an entrypoint.

When multiple routes match, the highest priority and most specific route MUST
win. Ties MUST be rejected at write time.

## Reserved Runtime Namespace

Every Ravi Pages host MUST reserve:

```text
/_ravi/*
```

The reserved namespace is for edge/runtime concerns such as:

- `/_ravi/assets/{artifact_id}/{version_id}/...`;
- `/_ravi/auth/claim`;
- `/_ravi/health`;
- `/_ravi/connectors/catalog` and `/_ravi/connectors/exec`
  (`console/pages/connectors`);
- future runtime manifests or diagnostics.

User-defined routes MUST NOT be allowed under `/_ravi/*`.

Leading-dot path segments such as `/.well-known`, `/.env`, or `/.git` MUST be
blocked unless an explicit future spec permits a narrow case.

## Asset Addressing

Mounted artifacts MUST NOT rely on root-relative asset paths such as
`/assets/app.js` unless the artifact is mounted at `/` and the route policy
allows it.

For relative references such as `./assets/app.js`, a non-root `prefix` or `spa`
mount MUST canonicalize its bare route to a trailing-slash URL at the Worker so
the browser resolves the asset below the route mount. The route mapper MUST then
strip the mount prefix exactly once.

The preferred asset model is immutable Ravi-owned asset URLs:

```text
/_ravi/assets/{artifact_id}/{version_id}/{asset_path}
```

The publish pipeline SHOULD generate or validate a manifest that maps logical
artifact files to immutable R2 keys and edge URLs.

If additional HTML rewriting is needed to make a mounted artifact work at a
path such as `/pitch`, rewriting MUST happen during publish and produce a new
immutable version. The Worker SHOULD NOT perform broad HTML rewriting on every
request; its narrow mount canonicalization is routing behavior, not body
rewriting.

## Data Model

During migration, the Pages domain MAY continue to support these tables:

```text
page_sites
  id
  organization_id
  project_id
  slug
  default_hostname
  default_visibility
  active_release_id nullable
  is_default
  status
  created_by_actor_type
  created_by_actor_id
  created_at
  updated_at

page_routes
  id
  organization_id
  project_id
  site_id
  path
  match_type
  priority
  default_visibility
  visibility
  status
  created_at
  updated_at

page_site_releases
  id
  organization_id
  project_id
  site_id
  release_number
  previous_release_id nullable
  status
  reason
  manifest_hash
  created_by_actor_type
  created_by_actor_id
  activated_at nullable
  created_at

page_release_routes
  id
  organization_id
  project_id
  site_id
  release_id
  route_id
  path
  match_type
  priority
  artifact_id
  artifact_version_id
  entrypoint
  asset_base
  visibility
  route_config_json
  created_at

page_publishes
  id
  organization_id
  project_id
  artifact_id
  artifact_version_id
  site_id nullable
  site_release_id nullable
  source_type
  source_ref
  status
  manifest_key
  created_by_actor_type
  created_by_actor_id
  created_at
  completed_at nullable

page_access_tickets
  id
  organization_id
  project_id nullable
  site_id
  route_id nullable
  user_id
  status
  expires_at
  consumed_at nullable
  created_at
```

The exact table names MAY change during implementation, but the model MUST keep
project-owned host identity, route assignment, artifact identity, artifact
versions, publish records, and active releases separate. The public product
model MUST NOT allow arbitrary extra Ravi-hosted site slugs even if the
compatibility table is still named `page_sites`.

## Publish Model

Publishing content MUST create a new immutable artifact version.

A publish MAY create a new site release after the version is fully written and
validated. Site release activation MUST be atomic from the user's perspective.

Release activation MUST NOT mutate old files. Returning a site to prior content
SHOULD activate the existing prior site release when possible, or create a new
release whose route bindings match the intended prior state.

Restoring old content as a new artifact version MAY be supported when the
artifact ledger requires every content change to be represented as a new
version.

Publish records MUST include:

- actor;
- source CLI/session/agent when known;
- source commit or workspace metadata when known;
- source local artifact id and selected local version when known;
- artifact id;
- artifact version id;
- manifest hash;
- object count and total bytes;
- visibility;
- route changes requested;
- site release created when applicable;
- result status and error code when failed.

After a successful CLI publish from a local Ravi artifact, the CLI SHOULD record
the remote publish result in the local artifact ledger. This local record MUST
be treated as sync/publish metadata, not as the artifact lifecycle status.

## Visibility

Pages visibility SHOULD support:

- `public`;
- `private`;
- `protected_link`;
- `password` for anonymous visitors who know the configured route or site
  password.

Pages MUST use a Pages-specific visibility type for these values. The generic
artifact visibility type MUST remain limited to artifact policy and MUST NOT
gain password semantics.

`password` is mutually exclusive with the other effective visibility modes.
Its verifier and visitor sessions are governed by
`console/pages/password-access`; password material MUST NOT be stored in an
artifact, release manifest, edge manifest, route configuration JSON, or audit
metadata.

Private visibility MUST be enforced at the Worker boundary before reading or
returning private artifact bytes.

Repository privacy MUST NOT automatically determine Pages visibility. A private
GitHub repository may publish a public artifact, and a public repository may
publish a private artifact, only through explicit Ravi policy.

## Private Access

WorkOS authenticates the human. Ravi authorizes access.

Detailed production rules live in `console/pages/private-auth`.

The Worker MUST NOT treat a raw WorkOS token as sufficient authorization to read
a private Page.

Private access SHOULD use this flow:

```text
1. User requests https://site.ravi.page/private
2. Worker resolves route and detects private visibility
3. Worker redirects to Console private-page auth with a signed return URL
4. Console authenticates the user through WorkOS when needed
5. Console checks Ravi-owned organization/project/site/route permissions
6. Console creates a short-lived one-time Ravi Pages access ticket
7. Browser returns to https://site.ravi.page/_ravi/auth/claim?ticket=...
8. Worker validates and consumes the ticket through Console
9. Worker sets a host-only page session cookie
10. Browser retries the original private route
```

The page session cookie MUST be host-only:

```text
__Host-ravi_page_session
Secure
HttpOnly
SameSite=Lax
Path=/
```

The cookie MUST NOT set a `Domain` attribute. A cookie shared across
`.ravi.page` MUST NOT be used for artifact access because user-published pages
may execute JavaScript under different subdomains.

Private access tokens, tickets, and cookies MUST be scoped to the minimum
practical host, site, route, artifact, user, organization, and expiration.

## Cache Policy

Immutable asset URLs SHOULD use long-lived public cache headers when visibility
allows:

```text
Cache-Control: public, max-age=31536000, immutable
```

Current route entrypoints such as `/` or `/pitch` SHOULD use short TTLs,
conditional validation, or explicit purge by site/route tag.

Private responses MUST NOT be stored in shared public cache unless a future
policy proves the cache key includes all required authorization state.

## Custom Domains

Custom domains are Phase 2.

The first Pages custom-domain release MUST use Cloudflare for SaaS / Custom
Hostnames in front of the Ravi Pages Worker unless a later approved spec
replaces that provider path.

The MVP for custom domains SHOULD support subdomains such as:

```text
docs.customer.com CNAME cname.ravi.page
```

Apex domains SHOULD remain deferred until the product has a clear DNS,
validation, support, and pricing policy. The Console MUST NOT create apex Pages
bindings implicitly; if a user owns `customer.com`, the default Pages hostname is
`www.customer.com` unless the user enters a different subdomain.

Custom domain ownership validation, certificate issuance, canonical domain
selection, and domain takeover protection MUST be specified before custom
domains ship.

A Pages domain binding is control-plane state, not the edge route itself:

```text
domain_claim verified
  -> domain_binding(product=pages, hostname)
  -> page_domain_binding(site_id, hostname)
  -> Cloudflare Custom Hostname provisioning/check job
  -> TLS/certificate readiness
  -> Worker host/path resolver maps hostname to site release
```

## Audit And Observability

The Console MUST audit:

- site created/updated/disabled;
- route created/updated/disabled;
- publish started/completed/failed;
- site release created/activated;
- site release activation requested/completed/failed;
- site release deactivation or replacement requested/completed/failed;
- visibility changed;
- private access granted/denied;
- access ticket created/consumed/expired;
- object storage write failed;
- edge route resolution failed.

Audit events MUST include organization, project, actor, target resource, request
id, and safe metadata when available.

Audit metadata MUST NOT include WorkOS access tokens, Ravi page session cookies,
R2 credentials, raw provider tokens, presigned upload URLs, upload signatures,
or uploaded file contents.

## Error Model

Public serving errors SHOULD be coarse:

- `404` for unknown host, unknown route, missing active release, missing active
  version, or disabled site
  when revealing existence would leak information;
- `403` for authenticated users who are known but not allowed to access a
  private resource;
- `401` or redirect for private resources that require login;
- `503` for temporary control-plane or storage outage when retry is reasonable.

Detailed reasons MUST be captured in operator-visible logs and audit events.

Browser-facing Ravi Pages errors MUST render branded HTML error pages instead
of raw JSON. This includes unknown host, unknown route, missing object, method
not allowed, and temporary control-plane/storage failures. The body MUST stay
coarse and MUST NOT reveal whether a private site, route, artifact, object key,
or project exists.

Machine-only reserved endpoints MAY keep JSON. For example,
`/_ravi/health` remains JSON for health checks.

The apex host `https://ravi.page/` SHOULD render a standard Ravi Pages product
page that explains what Ravi Pages is, shows the minimal publish command, and
links users toward Console/login or project publishing. This page is owned by
the Worker default surface, not by any customer project.

Operator diagnostics MAY expose detailed Pages access decisions, but only
behind authenticated Console/CLI control surfaces. A diagnostic for a user and
Pages URL MUST show the resolved site, active route, effective visibility,
target user, organization membership, project membership, current
`canAccessProject` decision, and a coarse denial reason. It MUST NOT expose raw
Pages session cookies, claim codes, WorkOS tokens, bearer tokens, object storage
keys, or private file contents.

The diagnostic route MUST be project scoped. The caller MUST already be allowed
to inspect the target project before details about another user's access are
returned. Browser-facing private auth MUST continue returning coarse `404` or
HTML error pages even when diagnostics could explain the denial.

Public Pages responses MUST include conservative security headers by default.
A typed per-route browser-permission opt-in defined by `console/pages/publish`
MAY override only its named directives; arbitrary published response headers
MUST NOT bypass these defaults:

- `X-Content-Type-Options: nosniff`
- `Referrer-Policy: strict-origin-when-cross-origin`
- `Permissions-Policy` denying high-risk browser capabilities by default while
  allowing browser-prompted first-party media capture (`camera` and
  `microphone`) for the served document itself
- `Content-Security-Policy` for HTML entrypoints that allows the page's own
  inline package bootstrap only when the published artifact needs it
- frame protection for HTML entrypoints, unless a future embed policy opts in

These defaults MUST be applied at the Worker boundary so custom hostnames and
`*.ravi.page` hosts behave consistently.

Public Pages HTTP requests MUST be redirected at the Worker boundary to the
same host, path, and query over HTTPS with a permanent redirect before route
resolution, storage reads, private auth, or control-plane fallback. This applies
to `*.ravi.page` and customer custom hostnames; provisioning readiness remains
owned by the domain binding checks. The Worker MUST honor Cloudflare's original
visitor protocol headers, including `X-Forwarded-Proto` and `CF-Visitor`, not
only `request.url`, because edge/runtime normalization can hide the browser's
initial scheme.

Slug and route path validation MUST follow `console/slugs` and this spec's
reserved namespace rules.

## Acceptance Criteria

- `*.ravi.page` and customer custom hostnames can be routed by one Worker
  without one Cloudflare route per artifact or customer hostname.
- A site can map `/` to one artifact and `/pitch` to another artifact.
- Publishing new content creates an immutable artifact version.
- Activating a release updates the whole site route map atomically.
- Activating an existing release changes the active release without deleting
  version history or re-uploading artifact files.
- Private pages authenticate through WorkOS and authorize through Ravi-owned
  policy.
- Private page cookies are host-only and never shared across all of
  `.ravi.page`.
- Production private auth uses one-time claim codes and revocable Pages
  sessions as specified in `console/pages/private-auth`.
- R2 objects are not the public authorization boundary.
- `/_ravi/*` is reserved and cannot be claimed by user routes.
- Custom domains are handled through `console/domains` root claims plus Pages
  product bindings.

## Related

- `console/widgets`: the org theme, widgets, page tags and the page runtime
  that `ravi pages ship` injects through the page kit (`console/pages/publish`).
