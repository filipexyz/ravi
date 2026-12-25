---
id: console/bases
title: "Console Bases Checks"
kind: checks
domain: console
capability: bases
owners:
  - ravi-console
status: draft
normative: true
---

# Checks

## Surfaces

- The Console has one read-only Bases screen per project, under
  `src/app/(console)/p/[projectId]/bases` with its code in `src/features/bases`.
  Its data comes only from `/api/console/projects/<p>/bases/...`, the project's
  Pages site list (`/api/console/projects/<p>/pages`), and the base's activity
  (`/api/console/projects/<p>/bases/<b>/activity`). No other Console route or
  module renders bases, views, forms, or charts.
- No Console browser code calls the direct row endpoints (`rows/query`,
  `rows/aggregate`, `rows/<row>`, `rows/<row>/history`); the screen reads rows
  only through `views/<view>/query`, `views/<view>/rows/<row>`, and
  `views/<view>/rows/<row>/history`, managers included.
- The screen renders every view as a table, shows `layout` as a label, never
  renders a board, gallery, calendar, form, or chart layout, and never requests
  or renders chart data.
- The screen issues only `GET` requests and the `POST` of view queries (and,
  when it polls, `views/<v>/version`). It offers no create, update, archive, restore, revoke, or purge of bases,
  properties, views, charts, subscriptions, or rows.
- For a caller without `base.manage`, the screen shows no `query.filter`,
  `access`, property-naming invalid reason, deleted property, subscription, or
  member list, and derives none of them in the browser.
- A view whose filter references `$viewer.*` is shown with a notice that the
  rows are the current user's, unless a manager chose "Ver como". "Ver como",
  search, and CSV export are evaluated by the server (`asUserId`, `search`,
  paged `views.query`); the browser never evaluates a filter, and "Ver como"
  is offered only to managers.
- The CSV export holds at most 10,000 rows, uses the view's projected columns
  and the table's formatting, quotes per RFC 4180, prefixes `'` to any cell
  starting with `=`, `+`, `-`, `@`, tab, or carriage return (plain numbers in
  number columns excepted), and the screen says when the file was truncated
  (`src/features/bases/csv.test.ts`).
- "Ver como" with `viewingAs.admitted: false` shows "Esta pessoa não vê esta
  view", no rows, and no export.
- Approval and agent states are shown with words beside any color.
- Row bodies and values render as text, never as HTML.
- `console.bases` resolves as available for every organization plan (`free`
  included) with `source: default`; only an active entitlement with
  `enabled: false` makes it unavailable.
- Row event inbox items carry no Console links.
- A view's `layout` never changes which rows or columns a principal reads or
  writes; two views that differ only in layout return the same rows and
  columns to the same caller.

## Storage And Scope

- Every base row read and write is scoped by `organization_id` of the caller
  and a project resolved through `findAccessibleProjectRecord`.
- Org `viewer` and `billing` members and project `viewer` members get no direct
  row access; they reach rows only through views that admit them.
- A Pages caller never gets `base.manage`, even when the viewer is a project
  manager; `project_role` and `user` principals never admit it.
- `bases` and every `base_*` table with `project_id` are listed in the admin
  project-move table list.
- A member without project read named by a `user` principal of an active
  view lists only that base, sees only that view (public shape, no manage),
  reads rows through it, and gets `404` for other views, other bases, other
  projects, and on Pages; archiving the view closes it again
  (`service.db.test.ts`, "a member named by a view enters that base").
- `GET .../bases` also answers `project: { id, slug }` and nothing more of the
  project (`service.db.test.ts`, same test). The Console gate opens on it when
  the workspace project list leaves the project out, shows "does not exist or
  no access" on `404`, an error to retry on any other failure, and asks
  nothing when `console.bases` is off (`project-gate.test.tsx`).

## Query AST

- No API, CLI, connector, or tool accepts raw SQL; every row read compiles from
  the Query AST into parameterized SQL.
- The compiler rejects unknown operators, unknown or deleted properties, type
  mismatches, depth over 8, more than 64 leaves, more than 3 sort keys, and
  more than 2 group-by dimensions.
- `not` of any leaf returns exactly the complement of that leaf over active
  rows, including rows where the property is empty.
- `contains`, `not_contains`, and `starts_with` escape `%`, `_`, and `\`.
- A query referencing `$viewer.*` with no resolvable viewer fails closed.
- `$viewer.*` values come only from the authenticated caller, never from the
  request body, and are rejected outside the allowed operators and types.
- Filters with a `9999-12-31` day bound compile and match on `includeTime`
  dates, `created_time`, and `updated_time`; `after` `9999-12-31` matches
  nothing.
- A filter value that contains U+0000 is `invalid_filter`.
- `{ "prop": "amount", "op": "gtx", "value": 1 }` is `400 invalid_filter` with
  reason `Unknown operator "gtx".` (not `payload_invalid` "Invalid input")
  through row query, row aggregate, view query, and view create and update,
  and `invalid_filter` (code only, no reason) through Pages `views.query`; a
  leaf with an extra key, a leaf without `op`, an extra key beside
  `and`/`or`/`not`, and a non-object node are `invalid_filter` with a reason
  naming that key or node.

## Views

- A request-time filter through a view is ANDed with the view filter and can
  only narrow results.
- A request-time filter, sort, group-by, or chart field naming a column outside
  `view.columns` fails with `unknown_property`, identical to an unknown key.
- Responses through a view contain only the view's columns plus `rowId` and
  `version`, including in `409 version_conflict` bodies, history, and replays.
- A writer without row read on the view (a form or archive-only principal)
  gets `{ rowId, version, values: {} }` from every write through the view,
  including no-op updates and the `current` of `409 version_conflict`.
- A `chart` layout whose chart is archived after the view was saved leaves the
  view valid; `charts.data` for that chart returns `404 not_found`.
- Saving a `board`, `list`, `gallery`, or `calendar` layout with `widget`
  by `itemId` or `ref` stores `{ itemId, fields (property ids), variant }`
  and returns `{ itemId, ref, fields (keys), variant }`; `table`, `form`,
  and `chart` layouts with `widget`, and a widget with neither `itemId` nor
  `ref`, are `400 payload_invalid`.
- Saving a widget binding returns `validation_failed` with a
  `fieldErrors.layout.widget*` entry when the item is missing, of another
  organization, of another kind, of another project, archived, or never
  published, or when a mapped column is not projected or its type is not
  accepted by the widget field.
- Archiving the bound widget after the view was saved leaves the view valid;
  a rename without `layout` still saves.
- Property delete and type change reports list views whose `layout.widget`
  maps the property.
- View create and update audit events carry `widgetItemId`.
- Non-managers never receive `query.filter`, `access`, or non-projected
  property metadata.
- A view referencing a deleted or type-incompatible property returns
  `view_invalid` and no rows.
- A `view_invalid` reason that names a property reaches only callers with
  `base.manage`; other callers get the generic reason.
- `access.write.columns` outside `view.columns` is rejected when the view is
  saved; a create-enabled view that does not cover every required property is
  rejected when saved.
- Saving a view whose `page_viewer` site is not in the base's project returns
  `validation_failed` with `fieldErrors.access`.

## Writes

- A write through a view outside `access.write.columns`, or setting a key from
  `access.write.set`, is rejected.
- The same write by a manager succeeds: through a view, managers may change
  any projected non-system column, override a projected `write.set` key, create and
  archive without the grants, and move a row out of the filter, while an
  update or archive of a row outside the filter is still `not_found`. A
  manager's `describe` reports the manager's capabilities, not a
  `page_viewer`'s.
- An update or archive of a row outside the view filter returns `not_found`,
  never `version_conflict` or `forbidden`.
- Writes through a view lock the row before checking the view filter. A row
  that left the view while the write waited returns `not_found` and is not
  written, also with `lastWriteWins: true` and `allowEscape`.
- A write that moves a row out of the view's filter is rolled back with
  `write_escapes_view` unless `allowEscape` is true; a create whose post-image
  misses the filter is rejected the same way.
- A create through a create-enabled view that no longer covers a required
  property (made required after the view was saved) returns `view_invalid`
  and writes nothing.
- A create through a view whose `person` preset names someone who is no longer
  an active org member returns `409 view_invalid` (generic reason for
  non-managers) with no `fieldErrors`, and writes nothing.
- An update that resends a `multi_select` array holding an archived option the
  row already stores succeeds; adding an archived option the row does not
  hold returns `validation_failed`.
- Restore through a view is not possible; restore and purge are direct only.
- Stale `expectedVersion` returns a conflict and does not write; omitting it
  without `lastWriteWins: true` is a validation error.
- Retried writes with the same idempotency key and body create one row and
  return the same ids; the same key with a different body returns
  `idempotency_conflict`.
- Through a view, a replay whose row is now archived or outside the view filter
  returns only `rowId` and the stored version, with empty `values` and no
  `body`.
- Every row mutation appends a ledger entry with actor type, actor id, surface,
  view id when present, and changed property ids.
- A CLI write whose client hint names an agent stores `agent_id` and
  `local_installation_id` in the ledger entry while the actor stays the
  accountable user; history returns `agent: { id, installationId }`, with
  `installationId` null for non-managers reading through a view. Audit
  metadata of base, property, view, chart, and subscription changes carries
  `agentId` when known. Neither is used for authorization.
- Property mutations require `expectedSchemaVersion`; type migrations are
  dry-run by default and report rows that would be cleared.
- A `multi_select` to `select` migration over a row with three options reports
  it in `converted` and in `truncated` (it keeps its first option), not in
  `cleared`; the dry-run, the confirmed response, and the
  `bases.property.migrated` audit carry the same `truncated` count.
- Re-sending the active `config.options` by name (no ids) keeps their ids,
  colors, and groups and archives none of them, and rows holding them still
  match a filter by name; a listed archived name with no active option of the
  same name comes back with its old id. Re-sending a config that has an active
  and an archived option with the same name, without ids and with the
  `archived` flags, gives the same ids in any item order.
- A confirmed type migration increments the version of each changed row, sets
  its `updated_by` and `updated_time`, appends one `updated` ledger entry per
  changed row, and emits row events for the active ones (one bulk item per
  installation above 50).
- Concurrent creates and restores cannot exceed the active-row cap.
- Row values or a body containing U+0000 return `validation_failed`; other
  fields and path segments return `payload_invalid`; none is a 500.

## Ledger

- Directly, history needs `base.manage`.
- No job deletes ledger entries; only purge removes a row's entries.
- Through a view, history hides `updated` entries that change no projected
  column and shows only values of projected columns.
- Through a view, for callers without `base.manage`, `actorType`, `actorId`,
  and `surface` are null unless the view projects `updated_by` (or
  `created_by` for `created` entries), and `createdAt` is null unless it
  projects `updated_time` (or `created_time` for `created` entries).

## Approval Properties

- An approval config needs 1–20 approvers; a `user` approver that is not an
  active member of the base organization, a `resetOn` naming the approval
  itself, an agent, or another approval, and an unknown config key are
  `400 validation_failed`. Approval and agent properties cannot be required,
  and a type change to or from them is refused.
- Deciding (`approved`, `rejected`) by a caller that matches no approver is
  `403 approval_forbidden` on the Console, the CLI (delegated or not), and
  Pages, managers included; `system` and `anonymous` callers never decide.
  The same decision by a matching approver records `decidedBy`/`decidedAt`
  from the caller and the clock, never from the request.
- A request that sends `requestedBy`, `decidedBy`, or another extra key in an
  approval value is `validation_failed`.
- `pending` and null need only write access to the column.
- An update that changes a `resetOn` property of a decided approval, without
  setting the approval, returns it to `pending` in the same write.
- A view's `write.set` cannot hold an approval or agent value.
- `state_in` filters approvals by state; approvals are groupable, not
  sortable.
- Public descriptors of approval columns carry `config: {}`.

## Agent Properties

- Row create and update (direct, through a view, and from Pages) that send an
  agent value are `400 validation_failed` with `agent_readonly`; a view with
  an agent column in `writeColumns`, `write.columns`, or `write.set` is
  rejected when saved.
- Creating a row, or an update that changes the inputs hash, stores
  `pending` with the previous value and emits `bases.agent.requested`; an
  update that leaves the hash unchanged emits no agent item.
- A fill with a stale `inputsHash` is `409 agent_stale` with the current hash
  and writes nothing; a fill with the current hash stores `done` (or `error`,
  keeping the previous value), bumps the version, appends a ledger entry,
  emits `bases.row.updated` only, and a retry with the same key replays.
- A fill without an idempotency key is `400`; a fill or rerun needs
  `base.write_direct`.
- Creating an agent property on a base with active rows emits one
  `bases.agent.backfill` per matching subscription.
- Public descriptors of agent columns never carry `instructions` or `inputs`.

## Search, View-As, And Fingerprints

- `search` matches text, url, email, phone, and option names
  case-insensitively, only over columns the caller may reference; with no
  searchable column it matches nothing; `%`, `_`, and `\` are literal.
- `asUserId` from a non-manager is `403 base_forbidden`; from Pages, page
  chat, or MCP it is `403 base_forbidden`; on `rows/query` it is
  `400 payload_invalid`; a non-member is `400 validation_failed`
  (`fieldErrors.asUserId`).
- View-as returns `viewingAs: { userId, admitted }`, `rows: []` when the
  member is not admitted, and the member's `$viewer.*` rows when admitted;
  every view-as request writes `bases.view.viewed_as`.
- `views/<v>/version` returns a 32-hex fingerprint that changes when a row
  the caller sees through the view is created, updated, archived, or
  restored, or when the view or schema version changes, and is the same for
  two calls with no change in between.
- A delegated CLI contact that is not linked is refused with
  `ACTOR_NOT_LINKED` on reads (`GET`, `rows/query`, `rows/aggregate`,
  `views/<v>/query`, `views/<v>/version`, `charts/<c>/data`) and on every
  write, with a `cli.actor.denied` audit; nothing runs as the operator. A
  binding the person did not approve is refused the same way, a non-member
  with `PROJECT_ACCESS_DENIED`, a malformed contact with `PAYLOAD_INVALID`. A
  linked member reads as themselves; no header, or the operator's own
  contact, reads as the operator (`bun test src/server/console/bases/cli.test.ts`,
  `src/server/cli/actor.test.ts`).

## Idempotency And Activity

- Base, property, view, and chart creates with the same key and body return
  the same object (200) and create one; the same key with a different body is
  `409 idempotency_conflict`; creates without a key behave as before.
- The hourly tick (`/api/internal/admin/bases/tick`) deletes only
  `base_operations` records past `expires_at`; GET without the cron bearer is
  401 and 503 when `CRON_SECRET` is unset.
- `GET .../activity` is `base.manage` only, returns only `bases.*` audit events
  of that base (another base's events never appear), newest first, and a
  malformed cursor is `400 validation_failed`.

## Cursors And Reads

- A cursor replayed with a different view, view version, schema version,
  query, or caller returns `cursor_invalid`.
- A tampered or expired cursor returns `cursor_invalid`.
- A row query or aggregation that exceeds its `statement_timeout` returns
  `503 query_timeout`.

## Charts

- Chart fields must be columns of the referenced view; aggregation runs on the
  server and the client receives groups only.
- Chart data for a caller the view admits only to write returns
  `403 base_forbidden`; a caller the view does not admit gets `404 not_found`.
- Aggregate-mode principals get chart data only, with groups under 5 rows
  suppressed, and cannot read rows.
- A public chart spec (callers without `base.manage`) omits every field that is
  no longer an active column of its view; chart data for that chart returns
  `view_invalid`.

## Ravi Pages

- The eight `ravi.bases.*` actions (`views.describe`, `views.query`,
  `views.version`, `views.rows.get`, `views.rows.create`,
  `views.rows.update`, `views.rows.archive`, `charts.data`) are not in the
  implicit allowlist; a release without the called id in `uses` is refused.
- `views.version` returns only `{ fingerprint }`; `views.query` accepts
  `search` and never `asUserId`.
- `describe` capabilities carry `approve` (approval columns the viewer may
  decide).
- A Page reaches a view only with a `human_viewer` session for that site, the
  `console.bases` feature for the viewer's role, a view in the site's project
  and organization, and a `page_viewer` grant for that site. Capture and
  unscoped Pages sessions are refused with `connector_permission_required`; a
  password-only viewer has no Pages session and gets
  `401 connector_session_required` from the Worker.
- `rows.get` reads the filter match and the row in one snapshot: a row that
  leaves the view filter concurrently is never returned with its new values.
- Page writes (`rows.create`, `rows.update`, `rows.archive`) require an exact
  `Origin` match.
- A Page `rows.create` or `rows.update` reads a single string for a
  `multi_select` or `person` value, and a single `{ type, id }` for a `ref`,
  as a one-item array, as the API and CLI do; `""` and null clear. A numeric
  string for a `number` value (`"3"`) is stored as the number on Pages as on
  every other surface.
- `rows.get` returns the row projected through the view with `users`. A row
  outside the view filter, an archived row, and a missing row return the same
  `404 not_found`; a form or aggregate-only view returns `403 base_forbidden`;
  a view with no grant for the site returns `404 not_found`.
- `rows.archive` without the view's `archive` grant returns
  `403 base_forbidden`; a row outside the filter, archived, or missing returns
  `404 not_found`; a stale version returns `409 version_conflict` with
  `current` projected through the view. A successful archive appends an
  `archived` ledger entry with surface `page` and the view id, and a retry
  returns `404 not_found`.
- `query` rows never carry `body`.
- The record dialog's body edit reaches `rows.update` as `body`, never inside
  `values`; a near-live view reads `views.version`, not rows, while nothing
  changed; a `<ravi-chart>` page declares `charts.data` for its own chart id
  only.
- Only `validation_failed` (`fieldErrors`) and `version_conflict` (`current`)
  add a field to a Bases error body; a non-projected key and an unknown key get
  the same field message; `reason` and other service fields never reach the
  Page; other connectors return `{ error }` only.

## Events

- Row events are written as Agent Inbox items on `ravi.console.inbox.item`
  only for active subscriptions, one per installation, in the row write
  transaction.
- Row event payloads contain no property values and no property keys;
  approval items carry the state and never the note.
- Writes of more than 50 rows in one request emit one bulk item per
  subscription whose events include a verb of the batch, plus one
  `bases.agent.backfill` per requested agent property, and no per-row
  approval or agent items.
- A filtered subscription never delivers a row that its view filter, evaluated
  for the subscribing user, does not admit (after the write; before it for an
  archive), an event outside `events`, or a `row.updated` that changes none of
  its properties. A view that is archived or no longer compiles delivers
  nothing.
- Subscribing again with the same filter returns the existing subscription
  (200); a different filter creates a second one. An unknown view or property
  is `400 validation_failed`.
- Filtered items add `:<subscriptionId>` to the dedupe key and
  `subscriptionId` to the payload; unfiltered items keep the old key.
- A subscriber who loses manage access (org role and project role below
  `developer`, or no longer an active member) stops receiving items while the
  subscription stays active.
