---
id: console/pages/publish
title: "Ravi Pages Publish"
kind: feature
domain: console
capability: pages
feature: publish
tags:
  - ravi-pages
  - publish
  - artifacts
  - object-storage
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Publish

## Intent

Publishing takes local or cloud artifact content, creates an immutable artifact
version, stores its files in private object storage, and optionally activates it
on one or more routes of a project's Pages host.

Publish MUST be safe for humans, CLIs, and agents. It MUST be idempotent,
auditable, resumable where practical, and designed so large files do not need to
flow through the Next.js request body.

## Comment Read Gate

Pages comments are part of the publish safety contract.

For every active publish or release activation that changes what a hosted route
serves, Console MUST check open comments on each target `site + path` before
creating or activating the release.

A publish actor has unread route comments when:

- the comment is still open;
- it belongs to the same Pages site and route path being published;
- it was created by another user or has no known author;
- and it is newer than that actor's last read receipt for that `site + path`.

If any unread route comments exist, Console MUST reject the active publish with
`publish_unread_comments` before creating a new artifact version, publish
record, release, or edge manifest mutation. The CLI-facing error SHOULD map to a
distinct actionable code telling the caller to read the Page comments before
retrying.

Reading Page details or the dedicated comments endpoint MAY mark the route
comments as read for the current user. Listing Pages without an explicit read
action MUST NOT silently acknowledge comments, because agents need to surface
new comments proactively before publishing.

Operational updates that do not publish content, such as the Pages operator
overlay visibility toggle and CLI
`PATCH /api/cli/projects/:projectRef/pages/visibility`, MAY bypass the
comment read gate when the mutation reason is explicit and audited
(`operator_visibility_update` or `cli_visibility_update`).

## Publish Modes

Phase 1 MUST support three publish modes.

### Local Artifact Version Source

Publishing SHOULD accept a local Ravi artifact id as the source:

```bash
ravi pages publish demo art_123 --route /
```

When the source is a local Ravi artifact, the CLI MUST resolve the selected
local artifact version and package its version assets. The Console artifact
payload MUST preserve the local identity through `localArtifactId`.

The default local artifact source SHOULD be the latest local artifact version.
The CLI SHOULD allow selecting a specific local version.

The Console MUST treat `localArtifactId` as provenance and sync identity, not
as global cloud identity. Cloud artifact identity remains project-scoped.

After finalization succeeds, the CLI SHOULD persist the returned cloud artifact,
artifact version, publish, release, routes, and URL metadata back into the local
artifact ledger. Local persistence MUST happen after the Console has completed
the publish and MUST NOT be required for the remote publish to remain valid.

Local publish state MUST be represented as publish/sync metadata and a timeline
event. It MUST NOT replace the local artifact lifecycle status. A generated
artifact may remain `completed` locally while also being published remotely.

Local artifact publication MUST fail before upload/finalize when the selected
version has no publishable local files, has only remote URI assets, has missing
local file/blob assets, or has invalid package paths.

### Existing Release Activation

After a local artifact version has already been published to a Pages site, the
CLI MUST support activating that known site release without creating a new upload
session, re-uploading files, creating a new cloud artifact version, or creating a
new publish record.

The primary UX SHOULD be:

```bash
ravi artifacts release activate art_123 --version 4
```

The CLI MAY also accept an explicit release id:

```bash
ravi artifacts release activate art_123 --release rel_123 --site demo
```

When `--version` is used, the CLI MUST resolve the local `published` timeline
event for that local artifact version and extract the Console site/release
mapping. If no release is recorded for the selected version, the command MUST
fail with an actionable error telling the caller to publish that version first.

Successful activation MUST append a local `release_activated` event and MAY
merge a compact summary into `cloud.publish.current`. This event means the
remote active site release changed; it MUST NOT imply a new content version was
created.

### Single Artifact As Whole Site

Publish one artifact to a project's root route:

```text
project: demo
host: <organization>-demo.ravi.page
route: /
artifact version: generated from ./dist
```

This is the simplest user experience:

```bash
ravi pages publish demo ./dist --route /
```

### Single Artifact To One Route

Publish one artifact mounted under a route:

```text
project: demo
route: /pitch
artifact version: generated from ./pitch
```

This enables:

```text
https://<organization>-demo.ravi.page/pitch
```

When an artifact is mounted outside `/`, the publish pipeline MUST validate that
asset references can work under the route. It SHOULD prefer Ravi-owned immutable
asset URLs under `/_ravi/assets/...`.

### Site Manifest

Publish or activate a complete site route map in one atomic release:

```json
{
  "site": "demo",
  "routes": [
    {
      "path": "/",
      "artifact": "art_home",
      "version": "current",
      "match": "spa"
    },
    {
      "path": "/pitch",
      "artifact": "art_pitch",
      "version": "current",
      "match": "prefix"
    },
    {
      "path": "/docs",
      "artifact": "art_docs",
      "version": "current",
      "match": "prefix"
    }
  ]
}
```

A manifest publish MUST create one `page_site_release` containing all route
bindings. The release MUST become visible atomically only after every referenced
artifact version is valid and every route binding passes policy checks.

## Release Cost And Query Budget

Activating a release keeps the whole site in one release: every route of the
active release is copied into the new one, and the edge manifest lists the files
of every artifact version of it. The cost of that copy MUST NOT be a database
round trip per route. A site of 1,500 routes taking 30 seconds to publish one
page was the production defect behind this section.

Let `R` be the routes of the resulting release, `V` the distinct artifact
versions among them, `k` the routes in the request, `B_r =
PAGES_RELEASE_ROUTE_INSERT_BATCH_SIZE` and `B_v = PAGES_VERSION_LOOKUP_BATCH_SIZE`
(both 500 in `publish.ts`). The release phase of a publication (everything
`createPageSiteRelease` and `activatePageSiteRelease` do, and what
`finalizePageUploadSession` does once the artifact version exists: the lock, the
copy of the routes, the activation and the edge manifest) MUST send at most:

```text
F + 3k + ceil(R / B_r) + (1 + g) * ceil(V / B_v)      with F <= 40
```

statements, whatever `R` is, where `g` is 1 when isolated origins are required
(`RAVI_AUTH_MODE=oidc`, one more read of the versions for the origin grants) and
0 otherwise. `F` covers the lock, the reads of project, site and active release,
the release row, the activation, audit, usage and the edge-manifest state; it
measured 29 on PostgreSQL 17 at 1,100 routes. The terms are:

- **Copy.** The routes of the new release are written by
  `repository.createReleaseRoutes`, one multi-row `INSERT ... RETURNING` per
  `B_r` rows, all inside the release transaction that holds the site lock. The
  merge rules (preserved routes first, in the order the active release lists
  them, then the routes of the request; a request route replaces the active
  route with the same path and match type; `replaceRelease` starts from an
  empty release) stay in `mergeReleaseRoutes`; the batch changes how rows are
  written, never which rows. The call returns rows in the order of its input
  (the unique `(release_id, route_id)` key restores it; `RETURNING` order is not
  trusted), and a statement that fails fails the call, so the transaction rolls
  back every row of the release.
- **Manifest files.** `buildSiteEdgeManifest` asks
  `listArtifactVersionFilesForVersions` once for all its routes. The repository
  reads `B_v` versions per statement, keys the answer by artifact id and version
  id, and orders the files of one version by path. A version with no files
  fails the manifest with `publish_validation_failed` exactly as before. The
  release comparison (`comparePageSiteReleases`) reads its versions the same
  way.
- **Origin grants.** With isolated origins (`RAVI_AUTH_MODE=oidc`),
  `assertReleaseOriginGrants` reads the versions of the release with
  `findArtifactVersions`, `B_v` per statement, scoped to the organization and
  project; a version of another organization is absent, never returned.

Not part of the budget, by design: the upload phase of `finalizePageUploadSession`
(one asset insert per file of the uploaded package, so it grows with the files of
the one artifact being published, never with the routes of the site); each route of the request still costs a
version read, a route lookup and possibly a route insert (`3k`, `k` is small
for a publish and is the caller's choice for a bulk release); each route with
`password` visibility costs a policy read; `findPageRouteConflicts` is
quadratic in `R` on the CPU (9 ms at 1,500 routes, 93 ms at 5,000); and the
manifest object written to storage grows with `R`. A change that adds a
statement per route of the active release breaks the budget and MUST NOT ship.

The serialization contract does not change: the site lock is taken before the
active release is read, the manifest is built and written after the transaction
commits and outside the lock, and the active-release checks around the manifest
write still skip a manifest that a newer release has superseded.

The budget is enforced by `publish-scale.db.test.ts` (real PostgreSQL: 1,100
routes, statement count, rows, order, manifest, rollback, concurrency,
isolation, with and without isolated origins: the statement count is checked
against the formula above, computed from the constants) and `publish.test.ts`
("the cost of a publication does not grow with the routes of the site",
repository calls at 10 and 1,500 routes). The
before/after measurement is `scripts/pages-publish-scale-bench.ts` (see the
runbook).

## Stage Timings

Every publication reports where its time goes, so a slow `pages ship` can be
read in production instead of guessed (`stage-timings.ts`). `createPageUploadSession`,
`finalizePageUploadSession` and `createPageSiteRelease` run inside a clock; each
stage adds its wall time under a fixed name:

| Operation | Stages |
|---|---|
| upload session | `upload_policy` |
| finalize | `prepare`, `pending_manifest`, `verify_staged`, `promote_objects`, `persist_release`, `active_manifest` |
| create release | `pending_manifest`, `persist_release`, `active_manifest` |
| inside `persist_release` | `release.lock`, `release.normalize`, `release.read_active`, `release.checks`, `release.create`, `release.copy_routes`, `release.activate`, `release.audit_usage` |
| inside `active_manifest` | `manifest.build`, `manifest.put` |

`total` is the whole operation. A stage that runs more than once adds up. Each
publication logs one `Ravi Pages publish timings` line (operation, `requestRef`,
`outcome` `ok` or `failed`, routes, release status, `timingsMs`) and finalize and
create-release return `timingsMs` in the result (the CLI route payload carries it
through). Names and milliseconds only: no path, hostname, file name, token or
content, and the request id (the caller's own `x-request-id` when it sends one)
is never copied as free text: `requestRef` is the id only when it has the shape of a UUID
(the server's own ids, and a caller's UUID, which is kept for correlation), else a short sha256
digest, on success and on failure. The same `requestRef` replaces the raw id in every publish error
log and in the Sentry event of a failed publication (the CLI and Console route failure logs, the thumbnail and Knowledge warnings after a publish, and the Sentry context); the `x-request-id` request header is stripped from every server-side Sentry event before it is sent (every `Sentry.init` of the Console server, including the lazy ones in the Console routes, carries the scrub), and an unexpected Console failure is also sanitized before the SDK captures it (no `cause`, `params` or `query`, message cut before `params:`), and the exception values, chained causes and message of every event are cut before Drizzle's `params:` section again on the way out. The SQL text before `params:` (placeholders only) is kept on purpose (`src/lib/sentry-scrub.ts`; limits are listed in that file: a driver message that repeats a rejected value outside `params:`, the browser client not covered; the span attribute `http.request.header.x_request_id` the Next SDK writes on a sampled root span is removed, by exact name, and proved with the attributes the SDK itself produces), and the two secondary persistence logs of a failed publication (the failure record and the failed mark of the artifact version) record the error kind only, never its message, and keep `reason` and `status` when present (the completion audit and the other logs keep the message, cut before `params:`); breadcrumbs are not inspected by this filter; the names removed are the header `x-request-id` and the span attributes `http.request.header.x-request-id` and `http.request.header.x_request_id`; the coverage is the publish path and the four Console API handlers, and other routes that still log a raw request id or error are left for a follow-up; any other logged error message is cut before Drizzle's `params:` section, because a failed statement repeats its parameters and the request id is one. The digest has no salt and 48 bits: it
correlates, it does not hide a guessable id from someone who can read the log. A reused upload session
reports `upload_policy` too. The clock is invisible to the stages (an `AsyncLocalStorage`), so outside
a publication a stage just runs, and two publications at once keep their own
clocks. Timings change no behavior: a failure is logged as `failed` and rethrown
unchanged.

## Route-Scoped Browser Permissions

Device motion is an explicit per-route opt-in. Publish `route` and `routes`
inputs MAY accept `allowDeviceMotion: true`; the CLI SHOULD expose the same
intent as `--allow-device-motion`. Console MUST persist this only as:

```json
{
  "browserPermissions": {
    "deviceMotion": "self"
  }
}
```

The edge manifest and control-plane resolve fallback MUST project only that
typed value. They MUST NOT accept or forward arbitrary response headers. The
Pages Worker MUST derive `accelerometer=(self)` and `gyroscope=(self)` only for
the matched opted-in route; every other route remains default-deny with
`accelerometer=()` and `gyroscope=()`. Browser-permission configuration MUST be
part of the site release manifest hash.

## Upload Flow

Large uploads SHOULD use a staged direct-to-object-storage flow:

```text
1. Client asks Console to create a page upload session.
2. Console authorizes project/site/publish permission.
3. Console creates a staging prefix and upload session.
4. Client uploads files directly to storage staging using scoped temporary access.
5. Client finalizes the upload session with file manifest, hashes, and publish intent.
6. Console validates staged objects.
7. Console creates or updates the cloud artifact and immutable artifact version.
8. Console creates assets rows and final private object keys.
9. Console creates a page publish record.
10. Console creates and activates a site release when route activation was requested.
```

The staged object upload contract, object key policy, upload policy response,
and CLI upload behavior are specified in `console/pages/upload`.

Publish finalization MUST NOT assume that manifest metadata means bytes exist.
It MUST verify staged storage before creating an active release.

Publish finalization MUST NOT hold a database transaction open while performing
network I/O against object storage. Storage verification,
promotion, and manifest writes MAY create recoverable intermediate state, but
database transactions SHOULD be short and limited to state transitions,
identity/version allocation, audit, and release activation.

Small uploads MAY use a simpler API path only if request body limits, timeout,
audit, and retry behavior remain acceptable.

## Artifact Package Manifest

Every published artifact version MUST have a package manifest.

Suggested shape:

```json
{
  "entrypoint": "index.html",
  "basePath": "/",
  "assetBase": "/_ravi/assets/art_123/ver_7/",
  "files": [
    {
      "path": "index.html",
      "objectKey": "org/org_1/project/proj_1/artifact/art_123/versions/ver_7/index.html",
      "sha256": "...",
      "sizeBytes": 1234,
      "contentType": "text/html; charset=utf-8",
      "cache": "entrypoint"
    },
    {
      "path": "assets/app.js",
      "objectKey": "org/org_1/project/proj_1/artifact/art_123/versions/ver_7/assets/app.js",
      "sha256": "...",
      "sizeBytes": 4567,
      "contentType": "application/javascript",
      "cache": "immutable"
    }
  ]
}
```

The manifest MUST be immutable for each artifact version.

The manifest MUST NOT contain secrets, raw provider tokens, WorkOS session
payloads, or user cookies.

The package manifesto MAY include a connector allowlist:

```json
{ "uses": ["ravi.pages.sites.list"] }
```

`uses` is a list of catalog action ids. Publish-time validation is a hint;
exec-time enforcement is the security boundary. Rules, snapshot of
`{ id, revision }`, and the host bridge live in `console/pages/connectors`.
Unknown or planned-only ids MUST fail publish once that catalog is
implemented. `uses` MUST NOT contain tokens, scopes, or connection ids.

Finalize also accepts the same list as `publish.uses` on the finalize request
(the form `ravi pages ship --uses` sends). It is validated the same way and
stored as if it were in the manifest, after the upload-session manifest check,
so a CLI that never put `uses` in the package manifest still records the
allowlist. When both `packageManifest.uses` and `publish.uses` are present
they MUST name the same ids, otherwise finalize fails with
`publish_validation_failed`.

## Presentation Metadata

Finalize accepts `publish.presentation`, the page kit's presentation (see Page
Kit) that `ravi pages ship` passes back unchanged:

```json
{ "v": 1,
  "runtime": { "version": "1.1.0", "sha256": "..." },
  "theme": { "itemId": "...", "ref": "org/acme", "version": 3, "hash": "..." },
  "themeSource": "effective",
  "widgets": [{ "itemId": "...", "ref": "org/pedido-card", "version": 2 }] }
```

It is optional. When present it MUST match that shape exactly (unknown keys
refused, `runtime` and `theme` may be null, `themeSource` is optional and one
of `effective`, `explicit`, `none`, at most 100 widgets) and be at most
16 KiB of JSON; otherwise finalize fails with `publish_validation_failed`
before any publish row exists. It is stored at
`artifact_versions.metadata_json.presentation`, never in the package manifest,
so it does not change the manifest hash the upload session checked.

## Page Kit

`POST /api/cli/pages/kit` is the step of `ravi pages ship` that turns the
`ravi-view`, `ravi-widget`, `ravi-form` and `ravi-chart` tags of the page's HTML files into a
working page before upload. The widget, theme and runtime contract is in
`console/widgets`; this section is the endpoint.

Request (at most 4 MiB, below the 4.5 MB body the Console's host accepts;
only `.html`/`.htm` package paths, each at most 2 MiB):

```json
{ "project": "<ref>", "site": "<site slug>", "route": "/", "visibility": "private",
  "theme": null, "files": [{ "path": "index.html", "html": "..." }] }
```

The caller MUST have what publishing needs: scopes `console.projects.link` and
`artifacts.publish`, an organization role that publishes Pages, and write
access to the project. `site` MUST be an active host of that project
(`404 NOT_FOUND` otherwise). The endpoint never answers a bare 404, because the
CLI reads one as a Console without the kit.

`theme` is null for the project's effective theme (project pointer, else org
pointer), `"none"` for no Library theme, or a theme ref. Refs (themes and
widgets) are `<slug>` (the page project's item, else the organization's),
`org/<slug>`, or `<project>/<slug>` for the page's own project; the item's
current published version applies. Pages with tags and no Library theme get
the default theme; when that is because no pointer applies (`theme` null),
the kit adds one warning `KIT_THEME_DEFAULT` (no `path`): "No Library theme
is active for this org or project, so the page uses Ravi's default theme. An
admin can set one with `ravi themes use <ref> --execute`." `--theme none` is
a choice and adds nothing.

Each file is rewritten by splicing at parser positions, never by serializing
the document again:

1. A file with no tags, no theme and no previously injected block is
   unchanged. An unchanged file is answered as `{ path, changed: false }`,
   without `html`.
2. Previously injected blocks (`#ravi-theme`, `#ravi-pieces`, `#ravi-kit`,
   `#ravi-runtime`) are removed, so shipping a downloaded page again gives the
   same bytes.
3. Right after `<meta charset>` (else after `<head>`, else in a new `<head>`):
   the theme style (when a theme applies), the pieces style (when tags), the
   kit JSON (when tags, or when the theme is live), and the pinned runtime
   (when tags) or else the theme-live script (`<script id="ravi-runtime"
   data-ravi-runtime="theme-live">`, when the theme is live), escaped like the
   runtime. The kit JSON escapes `<`, U+2028 and U+2029.
4. `<html lang>` from the theme locale when the page has none.
5. Each tag gets `data-ravi-id="r<n>"`; `ravi-view` and `ravi-chart` get a loading status
   placeholder in the theme locale and `ravi-widget data` its prerendered
   record. `ravi-form` keeps its content. The runtime adopts or replaces this
   content, never renders next to it: it sits in `<head>`, so while the
   document is loading it mounts each tag at `DOMContentLoaded`, after the
   parser has added the tag's children.

The theme is live (`kit.theme.live`, plus `ravi.pages.theme.get` in the
page's `kit.uses`) only on a `private` route following the effective pointer;
an explicit ref or `none` stays the shipped snapshot. The response `uses`
never holds `ravi.pages.theme.get` (or any id the exec host always allows,
`console/pages/connectors`): ship sends `uses` to finalize, and declaring it
would turn a release that declares nothing into one with an explicit
allowlist, dropping the curated platform ids for the whole host.

Views are described as the CLI user. Widget fields are matched to view columns
with the tag's `fields`, then the view's `layout.widget.fields` (when the tag's
widget is the layout's), then by key, name and type. A `ravi-view` without
`widget` uses the view's `layout.widget`; an unavailable one falls back to the
default card with a warning. A view the user cannot describe is an error only
when the widget has required fields.

`uses` holds the full catalog ids every tag needs: `ravi-view` describe,
query and version; rows.update for a board that is not `readonly`, an update
button, or an editor (a widget field not `editable="false"`, or without a
widget a view column, of a type the runtime edits: text, number, date, url,
email, phone, select, multi_select, status, checkbox, approval or body; not
`readonly`); rows.create with `create`, a create button or the form layout (not `readonly`); rows.archive with
`archive` or an archive button; rows.get for the record dialog (an open
button without `href`, the calendar layout, or any derived rows.update).
`ravi-form` describe and rows.create; `ravi-widget` nothing; `ravi-chart`
`ravi.bases.charts.data`. `kit.actions` pairs each Bases id with its view
(`{ id, viewId }`), and charts.data with its chart (`{ id, chartId }`).
Charts are checked as the CLI user (`console/widgets` Page tags).

Response: `{ files: [{ path, html?, changed }], uses, presentation,
diagnostics, warnings }`; `html` only when `changed`. Diagnostics carry
`severity`, `code`, `message` and, for a tag, the page `path`, `line` and
`column`; `KIT_WIDGET_UNAUDITED` (a widget with code whose version has no
passing audit, `console/widgets` Page kit) also carries `widget` and `url`.
Unknown tag attributes are warnings. The rewritten files, counted as
the JSON strings the response carries, MUST stay within 4,000,000 bytes; past
that the kit reports the error `KIT_TOO_LARGE` (on the first file that does not
fit), saying how many files fit and suggesting `--theme none` or fewer HTML
files per ship. A route whose last publish carried another theme version adds
the warning `Theme changed since the last publish of <route>: <ref> vN -> vM.`
Any error diagnostic answers `422 KIT_INVALID` with
`error.details.diagnostics` and `error.details.warnings`.

`GET /api/cli/pages/outdated?project=` (scope `console.projects.read`, project
read access) lists `{ items: [{ siteSlug, hostname, route, releaseId,
publishedAt, theme, widgets, runtime }] }` for active routes of active
releases whose stored presentation is behind: the theme is behind by its
`themeSource` (`theme: { pinned, current }`, else null; `pinned` is null for a
route shipped with no Library theme, `current` null when none applies now), a
widget has a newer published version (`widgets` lists only those), or the
runtime version is older than the one the kit inlines now (`runtime: { pinned,
current }`, null for routes shipped without it). Routes published without a
presentation are not listed. By `themeSource`: `effective` (and presentations
without it) is behind when the effective theme's hash differs from the pinned
hash, including a pinned null once an effective theme exists; `explicit` is
behind when the pinned item has a newer published version whose compiled hash
differs; `none` is never behind on its theme.

## Object Key Policy

Final object keys SHOULD include organization, project, artifact, and version
identity:

```text
org/{organization_id}/project/{project_id}/artifact/{artifact_id}/version/{artifact_version_id}/{path}
```

Staging keys SHOULD be isolated by upload session:

```text
staging/org/{organization_id}/project/{project_id}/upload/{upload_session_id}/{path}
```

Promotion from staging to final keys MUST occur only after validation passes.

## Validation

Publish finalization MUST validate:

- organization and project access;
- project/site ownership;
- project Pages host slug and route path policy;
- route does not claim `/_ravi/*`;
- no leading-dot path segments unless explicitly allowed by a future spec;
- object count and total bytes are within quota;
- file paths are normalized and cannot traverse directories;
- file hashes match the submitted manifest;
- required entrypoint exists;
- content type is known or safely defaulted;
- HTML asset references are compatible with the selected route mount;
- route conflicts do not exist in the target site release.

If validation fails, finalization MUST NOT activate a site release.

## API Surface

The CLI-facing Phase 1 API MUST expose:

```text
POST /api/cli/artifacts/upload-sessions
POST /api/cli/artifacts/publish
PATCH /api/cli/projects/:projectRef/pages/visibility
POST /api/cli/pages/kit
GET  /api/cli/pages/outdated?project=
```

`PATCH /api/cli/projects/:projectRef/pages/visibility` is not a content
publish. It reuses the current release artifact versions to change one
route's visibility. Site-only `defaultVisibility` remains
`PATCH /api/cli/projects/:projectRef/pages`.

The Console/browser API MAY expose first-party operations for:

```text
POST /api/console/pages/upload-sessions
POST /api/console/pages/publishes
GET  /api/console/pages/publishes/:id
POST /api/console/pages/sites/:siteId/releases
POST /api/console/pages/sites/:siteId/releases/:releaseId/activate
```

The exact API paths MAY change, but the domain operations MUST stay separate:

- create upload session;
- finalize artifact version;
- create publish record;
- create site release;
- activate site release.

## Idempotency

Publish APIs MUST support idempotency keys for client retries.

An idempotency key SHOULD be scoped by organization, project, actor, and publish
operation.

Upload-session idempotency retries MUST only reuse an existing session when the
session is still active, unexpired, and its stored manifest matches the retry
manifest. Expired, failed, finalized, or mismatched sessions MUST fail with a
coarse public error and MUST NOT reissue stale upload credentials.

Retrying an already completed publish with the same idempotency key MUST return
the original result instead of creating duplicate versions or releases.

Concurrent publishes for the same artifact or site MUST NOT allocate duplicate
artifact version numbers or site release numbers. The implementation SHOULD use
transaction-scoped locks, database sequences, or retry-safe unique-conflict
handling around number allocation.

## Error Model

User-facing publish errors SHOULD use stable coarse codes:

- `publish_validation_failed`;
- `publish_quota_exceeded`;
- `publish_forbidden`;
- `publish_site_unavailable`;
- `publish_route_conflict`;
- `publish_upload_missing`;
- `publish_storage_failed`;
- `publish_activation_failed`.

Detailed storage, provider, slug, and path rejection reasons MUST stay in audit
events or operator logs.

## Local Publish Awareness

The CLI MUST keep humans and agents aware of what happened remotely when the
source is a local Ravi artifact.

For every successful publish from a local artifact, the local ledger SHOULD
record:

- console base URL;
- project reference and project id when returned;
- site reference and site id when returned;
- cloud artifact id and slug;
- cloud artifact version id and version number;
- page publish id and status;
- site release id and release number when activated;
- published URL when available;
- selected local artifact version id and number;
- route path, route match mode, visibility, and activation intent;
- manifest hash or package hash when available;
- upload session id;
- idempotency key hash when used;
- timestamp of the successful sync.

The local record MUST be append-only in the timeline. A summary MAY also be
merged into artifact metadata for fast reads, but older publish events MUST
remain inspectable.

Publishing from a directory or file path MAY remain package-only and have no
local artifact to update. If a future UX creates a local artifact from the
package before publishing, that publish MUST follow the same local sync rules as
local artifact publishing.

Detailed local sync rules live in `console/pages/local-sync`.

## Audit

The Console MUST audit:

- upload session created/expired/failed;
- artifact version created from publish;
- publish started/completed/failed;
- site release created;
- site release activated;
- site release deactivated/replaced by another active release;
- route publish rejected;
- quota rejection;
- storage write failure.

Audit metadata MUST include actor, organization, project, artifact, version,
site, route, request id, idempotency key when available, and safe manifest
summary.

Audit metadata MUST NOT include raw file contents, cookies, WorkOS tokens,
storage credentials, provider tokens, or upload secrets.

## Acceptance Criteria

- A user can publish an artifact to the root of a Pages site.
- A user can publish a different artifact to `/pitch` on the same site.
- A user or agent can publish a complete multi-route site manifest atomically.
- Publishing one route to a site of thousands of routes sends a number of
  statements that does not grow with the routes of the site (see "Release Cost
  And Query Budget").
- Publishing creates immutable artifact versions.
- Publishing can activate a new site release.
- Failed validation never changes the active site release.
- Retried publish requests do not duplicate versions or releases.
- Large uploads do not require the Next.js route to buffer the full artifact.
- Publishing a local Ravi artifact leaves a local timeline record that shows
  where and how that local version is published.
