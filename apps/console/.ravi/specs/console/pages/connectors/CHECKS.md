---
id: console/pages/connectors
mode: checks
---

# Ravi Pages Connectors Checks

Before implementing or changing Pages connectors, verify:

- Specs stay in this repo. No Pages connector policy, catalog dump, or
  business rules are copied into open-source `ravi.bot`.
- One catalog contains both `auth: platform` and `auth: oauth`. A second
  ad-hoc tool list is not invented in Page JS or Worker code.
- Platform actions use `providerId: ravi` and omit `connect`. There is no
  "Connect Ravi" OAuth grant and no `ravi` row in the OAuth provider
  registry.
- Oauth actions use the viewer's own connection (never the publisher's,
  never one chosen by project) and execute through `link.ravi.so`.
  Vercel and Page JS never see plaintext provider tokens.
- Exec identity is the viewer Pages session plus current membership, never
  the publisher CLI bearer or publisher vault connection.
- Password-visitor sessions cannot exec platform or oauth actions.
- `uses` is a publish-time allowlist of catalog ids. Exec rejects ids
  outside the release snapshot.
- `ravi pages ship --uses` (finalize `publish.uses`) produces the same stored
  snapshot as manifesto `uses`, so its ids are allowlisted at exec.
- Publish snapshots `{ id, revision }` and exec validates against that
  snapshot, not a later live breaking schema.
- Host bridge is same-origin `GET /_ravi/connectors/catalog` and
  `POST /_ravi/connectors/exec` only. User routes cannot claim `/_ravi/*`.
- Catalog GET defaults to the release allowlist and supports slice / `q` /
  `ids`. Agents are not given the full Console API as tools.
- Catalog GET actions, with or without a Pages session, carry only the public
  entry fields and the runtime projection (`allowlisted`, `executable`,
  `missingSession`, …). The `backedBy` implementer note stays in the Console.
  The public fields are copied by name (an allowlist), so a field added to
  catalog entries later stays in the Console until it is listed.
- Page JS does not call `console.ravi.bot/api/cli/**` or `link.ravi.so/**`.
- `ravi.projects.list` calls `listProjects` (viewer workspace from the
  Pages session) and projects `{ id, slug, name, description? }` only.
- `ravi.pages.sites.list` defaults to the current site's project, calls
  `listPageSitesForProject` (or equivalent), and projects through the
  locked output schema. Optional `projectRef` lists another same-org
  project only when the viewer can access it; otherwise
  `connector_permission_required`.
- `ravi.pages.published.list` is the sibling for published route URLs and
  accepts the same optional `projectRef` rule. It is not a silent
  widening of default `sites.list`.
- Catalog and exec responses are `private, no-store` (or equivalent) and
  never served from the public edge-manifest hot path.
- Exec is rate-limited after the Pages session is verified, per viewer on the
  site (120/min), per site (600/min), and per organization (1200/min), checked
  in that order so calls refused for one viewer do not use up the site or
  organization ceiling. The ceiling is never keyed on the request IP: every
  exec reaches the Console from the Pages Worker, so an IP key would put every
  site and organization in one bucket. Refusals return 429
  `connector_rate_limited`.
- Audit events for exec/denial contain no tokens, session secrets, or raw
  provider payloads.
- When this spec and `console/connectors`, `console/connectors/catalog`,
  `console/provider-registry`, or `console/action-registry` conflict, the
  more restrictive rule wins.
- v1 stores the publish `{ id, revision }` snapshot on artifact version
  `metadataJson.connectors` and page publish `metadataJson.connectors`.
  Exec reads the page publish copy. A legacy release with no snapshot is served
  the curated platform set (`ravi.projects.list`,
  `ravi.pages.sites.list`, `ravi.pages.published.list`,
  `ravi.pages.theme.get`) until a dedicated
  `page_site_releases`
  column exists. Empty stored `uses` still means the Page cannot exec anything
  but the always-allowlisted `ravi.pages.theme.get`.
  `ravi.identity.assertion` is opt-in and MUST NOT be added to that curated
  fallback. See `console/pages/viewer-assertions`.
- `ravi.pages.theme.get` is allowlisted on every release (stored snapshot or
  curated fallback) at the current revision; a snapshot that lists it keeps its
  own revision. The always-allowlisted set never holds a `ravi.bases.*` id or
  `ravi.identity.assertion`. Input is a strict `{}`; output is
  `{ hash, css, locale, version, ref }` of the site project's effective theme
  (project pointer, else org pointer) or `{ none: true }`, and nothing else
  (no files, no other project's theme). It follows the platform read session
  rules (no `human_viewer` requirement) and leaves the Bases admission and
  `describe` revision unchanged.
- `ravi.bases.*` actions (`views.describe`, `views.query`, `views.version`,
  `views.rows.get`, `views.rows.create`, `views.rows.update`,
  `views.rows.archive`, `charts.data`) are excluded from the curated fallback and run only for
  `human_viewer` claim-code sessions of this site. The connector layer checks
  project `read` for every class; the Bases caller comes from
  `basesCallerForPagesViewer` with `projectId = site.projectId`, and view
  policy (admission, filter, projection, writable columns, `archive`) is
  decided only by the Bases view services. Writes (`rows.create`,
  `rows.update`, `rows.archive`) require an exact `Origin` match. Denials are
  audited with the code only.
- `ravi.bases.views.rows.get` returns the row projected through the view plus
  `users`. A row outside the view filter, archived, or missing is the same
  `404 not_found`.
- `ravi.bases.views.rows.archive` needs a view write principal and the view's
  `archive` grant (`403 base_forbidden` otherwise), returns `404 not_found`
  for a row outside the filter or already archived, and requires
  `expectedVersion` (`409 version_conflict` with `current`). Pages cannot
  send `lastWriteWins` on any Bases write.
- Exec error bodies are `{ error }`. Only `ravi.bases.*` errors add a detail:
  `fieldErrors` with `validation_failed`, `current` (a `Row` projected through
  the view) with `version_conflict`. Both are re-validated; `reason` and any
  other service field never reach the Page. Other connectors' error bodies
  are unchanged, and the Pages Worker passes the body through unchanged.
- A viewer admitted to a view only as a writer gets `{ rowId, version,
  values: {} }` from `ravi.bases.views.rows.update` and in `current`; a stale
  `rows.update` or `rows.archive` never discloses row values without row read.
- `ravi.bases.views.query` rows never carry `body`, even when the view
  projects it. Its strict input accepts `search` and refuses `asUserId`
  (`payload_invalid`).
- `ravi.bases.views.version` returns only `{ fingerprint }`, needs view read,
  and is refused without the id in `uses`. The runtime reads it every 5 s
  while visible and re-reads rows only on a new fingerprint; a refused read
  falls back to the 30 s row poll.
- A page with `<ravi-chart>` declares `ravi.bases.charts.data`, and its
  `kit.actions` pair it with that chart's `chartId`; the runtime refuses
  another chart id locally (`not_declared`).
- `describe` `capabilities.approve` lists only approval columns the viewer may
  decide; a Page decision by a non-approver is `403 approval_forbidden`, and
  an agent value in `rows.create` or `rows.update` is `validation_failed`.
- The host allowlist is the union of the `uses` snapshots stored on the
  artifact versions served by the active release's routes. Shipping route B
  with other `uses`, or none, keeps route A's ids; re-shipping A without an id
  removes it unless another active route declares it; with no route snapshot
  the release gets the curated fallback.
- `ravi.knowledge.search` is in the catalog (platform, read, revision 1) and
  not in the curated implicit allowlist.
- Exec runs `ravi.knowledge.search` without the `uses` allowlist, refuses it
  with 403 `page_chat_disabled_for_site` when Page Chat is off, admits a guest
  (no member workspace) instead of 401 `connector_unauthorized`, and limits each
  viewer to 30 calls a minute per site. A guest calling any other action still
  gets 401 `connector_unauthorized`.
- `searchMarkedPagesForViewer` returns only `page_viewers`-marked routes of the
  site at the pinned version, filters a guest's routes by grant, answers
  `no_marked_pages` without marks, and writes one `page_viewer` run with no
  text plus one `knowledge.page_chat_searches` usage event
  (`src/server/console/pages/connectors/knowledge-search.db.test.ts`).
- The five `ravi.salas.*` ids are platform entries outside the curated and the
  always-allowlisted sets; no input schema of theirs has an owner, organization
  or project, and unknown keys are refused
  (`src/server/console/pages/connectors/catalog.test.ts`).
- Exec runs a `ravi.salas.*` id only for a `human_viewer` session of the site,
  with the id in the release's `uses`, `console.salas` on for the member and,
  for a write, the page's own `Origin`; the person, organization and project of
  what it writes are the session's and the site's
  (`src/server/console/pages/connectors/salas.db.test.ts`).
- The catalog GET offers a `ravi.salas.*` id as `executable` only with
  `console.salas` on for the member, asks once per request, and asks nothing
  for a release that lists none (`src/server/console/pages/connectors/host.test.ts`).
