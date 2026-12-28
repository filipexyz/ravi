---
id: console/bases
title: "Console Bases"
kind: capability
domain: console
capability: bases
capabilities:
  - structured-data
  - views
  - access-views
  - forms
  - charts
  - programmable-data
tags:
  - bases
  - views
  - charts
  - data-plane
  - pages
  - agent-inbox
  - generated-ui
owners:
  - ravi-console
status: draft
normative: true
---

# Console Bases

## Intent

Bases are typed, project-owned databases that humans, agents, and Ravi Pages
read and write through one contract. They are Ravi's programmable equivalent of
Notion databases. The Console stores and serves them over HTTP APIs and has one
read-only operator screen per project to inspect them; the screens people use
day to day are Ravi Pages that agents generate over views.

Three properties distinguish Bases from a generic table editor:

- agents are first-class editors, and every row mutation is attributed and kept
  in a ledger;
- a **view** is the unit of sharing: it is a query, a column projection, and an
  access policy in one record, so the same view backs a generated table, board,
  form, or chart Page, a CLI read, and an API call;
- every base, property, view, and chart is a JSON spec that agents create and
  change through the CLI, so both the schema and the UI built on it come from
  conversation and code.

## Related

- `console/data-plane`: storage roles, payload limits, idempotency, request
  hashes.
- `console/projects`: project scope and role inheritance.
- `console/feature-access-control`: the `console.bases` feature. It is available
  to every organization by default, on any plan; an active organization
  entitlement with `enabled: false` turns it off. No admin endpoint writes a
  `console.bases` entitlement yet, so turning Bases off for one organization
  is an operator database change until the internal-control entitlement
  endpoints ship.
- `console/pages/connectors`: Pages read and write views through the existing
  connector dialect (the seven `ravi.bases.*` platform actions, their catalog
  entries, and their error bodies).
- `console/pages/private-auth` and `console/pages/viewer-assertions`: viewer
  identity on Pages.
- `console/agent-inbox` and `console/agent-inbox/event-contract`: delivery of
  row events to linked installations.
- `console/action-registry`: every operation has a stable `console.bases.*`
  action id so it can be projected by the registry once it exists.
- `console/slugs`: base slugs.
- `console/library`: the `widget` items a view's `layout.widget` names;
  `console/widgets`: the widget manifest and field matching it is checked
  with.
- `cli/bases` (OSS): the `ravi bases` CLI over the CLI envelope.
- OSS `bases` skill (`ravi-system` plugin): teaches agents to model bases and
  views and to generate Page UIs on views.

## Locked Decisions

- The Console owns storage, the engine, authorization, and the HTTP API. It
  ships one read-only Bases screen per project, an operator inspector (see
  Console Screen), and MUST NOT ship end-user UIs for bases: boards, galleries,
  calendars, forms, dashboards, and charts for people are Ravi Pages generated
  by an agent (see Surfaces And Generated UI). The Console screen is a client of
  the Console session envelope with no private endpoint and no extra authority;
  it makes no writes and never evaluates view policy in the browser.
- The source of truth for bases, rows, views, charts, ledger, and subscriptions
  is the Console Postgres database. There is no other authoritative copy.
- Filters, sorts, and aggregations are a JSON AST defined in this spec. Raw SQL
  MUST NOT be accepted from any caller, including operators and agents.
- Chart encodings are a declared subset of Vega-Lite (see Charts).
- The Console owns the engine, query compilation, authorization, and view
  policy. The OSS repo owns only the CLI, the SDK bindings, event consumption,
  and teaching skills (including the `bases` skill that generates Pages). The
  OSS repo MUST NOT evaluate view policy.
- Stored specs (views, charts) reference properties by `property_id`. Keys and
  slugs are input and output aliases only.

## Surfaces And Generated UI

Each job has one surface:

| Job | Surface |
|---|---|
| Create and change bases, properties, views, charts, and subscriptions | agents through the CLI (`ravi bases ...`, `cli/bases`), on the CLI envelope of the API |
| Read and write rows as an agent or operator | the CLI or the API, directly (`base.read_direct`, `base.write_direct`) or through a view |
| Inspect bases, schema, views, view access, the Pages hosts bound to views, subscriptions, and activity; browse rows through a view | the read-only Console Bases screen (`/p/<projectId>/bases`), on the Console session envelope (see Console Screen) |
| Tables, boards, lists, galleries, calendars, forms, dashboards, and charts for humans | Ravi Pages that an agent generates with the `bases` skill and publishes with `ravi pages ship` |
| Row change notifications | Agent Inbox items to subscribed installations (see Events) |

- A generated Page reads and writes only through views, with the
  `ravi.bases.*` connector actions (see Ravi Pages). It never calls the Console
  API, never reads a base directly, and never sees a view's filter or access.
- The agent creates the view first (projection, mandatory filter, principals
  including `page_viewer` for the Page's site), builds the Page from the view's
  `describe` output, and declares in the release `uses` every `ravi.bases.*`
  action called by any Page on the same host. The `uses` snapshot belongs to
  the host's active release, which carries every active route, so the last
  ship on any route sets the allowlist for all of them
  (`console/pages/connectors`).
- A view's `layout` is a rendering hint. `describe` returns it so the Page that
  renders the view can choose a table, board, form, or chart and its options.
  The Console screen shows it only as a label and renders every view as a
  table. It never changes which rows or columns a principal can read or write:
  access comes only from the view's `columns`, `query.filter`, and `access`.
- The Console session envelope serves the same API as the CLI envelope. The
  Console Bases screen calls it like any API client, for reads only.

## Console Screen

One read-only screen per project, at `/p/<projectId>/bases` (the list of bases)
and `/p/<projectId>/bases/<baseSlug>` (a base, with the tabs Rows, Schema,
Views, and Activity, each its own URL), gated by `console.bases`. It is where an
operator answers "what does this project store, what does each view expose and
to whom, and what does the data look like through a view". It is not where
people work with the data.

- The screen is a client of the Console session envelope with no private
  endpoint and no extra authority. Besides the Bases API it reads only the
  project's Pages site list (to name the host of a `page_viewer` principal).
  The Activity tab reads `GET .../bases/<base>/activity` (see Activity), with
  "Carregar mais" following `nextCursor`.
- The project comes from the workspace's project list, which holds only the
  projects the member can read. A member named by a view (Tenancy) is not in
  it, so the screen then opens on the `project` of `GET .../bases` (`id` and
  `slug`, all the server returns of a project the member cannot read); a `404`
  there reads as "this project does not exist or you have no access". With
  `console.bases` off the project stays hidden and nothing is asked.
- Rows are read only through a view: `views.query`, `views.rows.get`, and
  `views.rows.history`. The screen MUST NOT call `rows/query`,
  `rows/aggregate`, `rows/<row>`, or `rows/<row>/history`, also for managers; a
  manager reads every row through the base's default view.
- Every view renders as a table of its projected columns, with request-time
  sorts on projected columns only. `layout` is shown as a label. The screen
  MUST NOT render board, gallery, calendar, form, or chart layouts, and MUST
  NOT render chart data; it lists the charts on a view by name.
- `query.filter`, `access`, `invalidReason`, deleted properties, subscriptions,
  and `members` are shown only when the API returns them (managers). Callers
  without `base.manage` see only public view shapes and their own
  capabilities; the browser never deduces a rule the API did not return.
- A `page_viewer` principal is shown with the site's host, resolved through the
  Pages API, and with the disclosure that every route on that host reads the
  view as the visitor (Binding A View To A Site).
- When a view filter references `$viewer.*`, the screen states that the rows
  shown are the current user's, unless a manager chose "Ver como".
- The Rows tab has a labelled search box that sends the server `search` of
  `views.query` (trimmed, at most 200 characters, debounced; clearing applies
  at once) and says when no row matches.
- "Exportar CSV" pages through `views.query` with the table's sort, search,
  and "Ver como" (500 rows a request, at most 10,000 rows). The file is
  `<base-slug>-<view-name>.csv` (the view name in lowercase ASCII with
  hyphens), UTF-8 with a byte order mark, comma-separated with CRLF line ends
  (RFC 4180), with the projected columns in table order under their names and
  the values as the table formats them (`pt-BR` numbers and dates, option and
  person names, approvals as state, who and note, agent values as their
  output with the state when not filled). A cell that starts with `=`, `+`,
  `-`, `@`, tab, or carriage return gets a leading `'` so spreadsheets never
  run it, except a plain number in a number column. When more rows match than
  the file holds, the screen says the file has only the first 10,000.
- "Ver como" is offered only to managers: a picker of the base detail's
  `members` (plus "Eu"), kept in the URL (`?as=<userId>`), sent as `asUserId`
  on `views.query` and on `views.rows.get` when a row opens. The screen names
  the member it is viewing as and offers "Voltar a ver como eu". When the
  response says `viewingAs.admitted: false` it shows "Esta pessoa não vê esta
  view" and no table, and export is off. Row history is always read as the
  manager.
- Search, export, and "Ver como" are evaluated by the server; the browser
  never evaluates a filter.
- Approval cells show a state pill with its word ("Pendente", "Aprovado",
  "Recusado"), never color alone, and who requested or decided; the row
  drawer adds when, who requested, and the note. Agent cells show the value
  formatted by the output type and a state badge ("Preenchendo…", "Erro");
  the drawer adds the error text, the agent label, and when. History entries
  with `agent` say "via agente <id>".
- The screen makes no writes. It offers no create, update, archive, restore,
  revoke, or purge of bases, properties, views, charts, subscriptions, or rows.
  Schema, views, charts, access, and rows are changed by agents through the
  CLI. Lifecycle actions and row edits through a view each need their own
  approved section of this spec before code.
- Row bodies and every other value render as plain text, never as HTML.
- Responses are cached per organization, project, and base, so switching
  organization never shows another organization's data.

## Non-Goals (v1)

These are later phases. Each needs its own spec section approved before code:

- `public_link` (anonymous) views and public forms. Requires a link token,
  durable rate limiting at the Pages Worker, and a challenge.
- `relation`, `rollup`, and `formula` properties.
- `file` properties (R2 upload flow).
- `app` properties and row buttons (need a non-human `base_automation` actor and
  a Console-brokered App Gateway path; see `console/pages/app-gateway`).
- `base_row` Work Objects in channels (need a delegated-actor contract).
- A Cloud Sync read mirror of bases in local SQLite.
- Real-time collaborative editing of row bodies.
- Server-side chart images for channels.
- Org-level bases (bases without a project).

## Scope And Roles

A base MUST belong to exactly one organization and exactly one project.

Every request loads the base with `organization_id = <caller organization>`.
Projects are resolved through `findAccessibleProjectRecord`. A
client-supplied `project_id` MUST NOT be passed to `canAccessProject`.

A member without project read MAY still enter the Bases surface of a project
when an active view of an active base names them in a `{ "kind": "user" }` read
or write principal (`resolveBasesProject`, named-view admission). They MUST be
an active member of the organization, on a non-Pages surface, with no project
role. They resolve only the bases with such a view, see only the views that
admit them (public shape), and never hold `base.manage`, `base.read_direct`, or
`base.write_direct`. Every other base, the project's other surfaces (Pages,
meetings, knowledge) and other projects stay `404 not_found`. Archiving the
view, or removing them from it, closes the door on the next request.

Capabilities are derived only from current project access
(`src/server/console/project-access.ts`):

| Capability | Granted to |
|---|---|
| `base.manage`: create and archive bases, properties, views, charts, view access, subscriptions | project `write` (org `owner`, `admin`, `developer`; project `project_admin`, `developer`) |
| `base.read_direct`, `base.write_direct`: all rows, all columns, no view | same as `base.manage` |
| Reading or writing through a view | principals admitted by that view |

Org `viewer` members and project `viewer` members have no direct access. They
reach rows only through views that admit them; a view that names an org
`viewer` without project membership admits them too (named-view admission
above). Org `billing` members have no
access to Bases: `console.bases` does not authorize the role.

A Pages viewer never holds `base.manage`, `base.read_direct`, or
`base.write_direct`, whatever their project role. On Pages, only `page_viewer`
principals for the Page's site admit them.

`created_by` is attribution only and grants nothing. There is no "base owner".

An archived project makes its bases read-only. An archived base is read-only
and hidden from lists except for `base.manage` with `includeArchived`.

## Identifiers

- All ids are UUIDs: `base_id`, `property_id`, `row_id`, `view_id`, `chart_id`,
  `subscription_id`.
- Base `slug` follows `console/slugs` (DNS-label grammar, reserved words
  rejected) and is unique per project. API and CLI refs accept a base uuid or a
  slug inside an explicit project ref.
- Property `key` is not a Console slug:
  - grammar `^[a-z][a-z0-9_]{0,62}$`;
  - unique per base among non-deleted properties;
  - reserved: `row_id`, `version`, `created_time`, `created_by`,
    `updated_time`, `updated_by`, `archived_at`, `body`, `id`.

## Entities

### Base

`base_id`, `organization_id`, `project_id`, `slug`, `name`, `description`,
`icon`, `timezone` (IANA, default `UTC`), `schema_version` (integer, incremented
by every property change), `version` (integer, incremented by metadata edits),
`status` (`active` or `archived`), attribution columns
(`created_by_actor_type`, `created_by_actor_id`, `updated_by_actor_type`,
`updated_by_actor_id`), timestamps.

### Property

`property_id` (stable; renames never change it), `key`, `name`, `description`,
`type`, `config`, `position`, `required`, `deleted_at`.

v1 types:

| type | API value | stored value | notes |
|---|---|---|---|
| `text` | string | string | ≤ 16 KiB; every surface also stores a finite number as its string (`12` → `"12"`) |
| `number` | number | JSON number | finite IEEE double; `config.format`: `plain`, `percent`, `currency` (+ `config.currency`); display only; every surface, Pages included, also reads a numeric string (`"12"`, `" -2.5 "`, `"1e3"`) as that number, and `""` clears |
| `checkbox` | boolean | boolean | absent means `false`; every surface, Pages included, also reads the strings `"true"` and `"false"` (trimmed, any case), and `""` as `false` |
| `date` | `{ "start": D, "end": D \| null }`, the string `D`, or the string `D/D` (start/end) on input | same object | `D` is `YYYY-MM-DD` when `config.includeTime` is false, else a UTC ISO-8601 instant ending in `Z`; years 0001–9999; with `includeTime`, every surface (Pages included) stores an instant given with any offset in UTC and reads a `YYYY-MM-DD` as midnight in the base time zone |
| `select` | option id | option id | option names are accepted on input |
| `multi_select` | option id array | option id array | ≤ 100 ids; names accepted on input; every surface, Pages included, also reads a single string as a one-item array |
| `status` | option id | option id | options carry `group`: `todo`, `in_progress`, `done` |
| `url` | string | string | `http`/`https` only, ≤ 2048 |
| `email` | string | lowercased string | ≤ 320 |
| `phone` | string | string | `^[+0-9 ()./-]{3,40}$` |
| `person` | Ravi user id array | user id array | ≤ 50; every id MUST be an active member of the base organization at write time; every surface, Pages included, also reads a single id string as a one-item array |
| `ref` | `{ "type", "id" }` array | same | opaque external references (Work Objects, artifacts); ≤ 50; never dereferenced by Console; every surface, Pages included, also reads a single `{ "type", "id" }` as a one-item array |
| `approval` | `{ state, requestedBy, requestedAt, decidedBy, decidedAt, note }` | same object | see Approval Property; input is `"pending"`, `{ state, note? }`, or null |
| `agent` | `{ state, value, error, inputsHash, updatedAt }` | same object | see Agent Property; never written through row create or update |

System columns (read-only, addressable in views, filters, and sorts):
`created_time`, `created_by`, `updated_time`, `updated_by`. The row `body`
(markdown, ≤ 256 KiB) is addressable as the pseudo-column `body` in view
columns only; it is not filterable or sortable.

Select, multi-select, and status options live in `config.options` as
`{ id, name, color, group? }`. Option ids are stable. Options are never
hard-deleted: `archived: true` hides an option from pickers and rejects new
writes of it, while existing values and filters keep compiling. An update that
resends an archived option the stored value already holds (a `multi_select`
array sent back whole) is accepted. ≤ 200 options.

An options item without `id` reuses the existing option with the same name
(trimmed, NFC, case-insensitive) that no item references by `id`: first one in
the state the item asks for (active unless `archived: true`), then any, in
config order, each option at most once, whatever the item order: it keeps that
option's id, color, and group unless given, and is active unless it says
`archived: true`. Unmatched items get new ids; existing options left out are
archived.

Property rules:

- Every property mutation requires `expectedSchemaVersion` and increments
  `schema_version`.
- Changing a property `type`, or a date's `config.includeTime`, is a migration.
  It is dry-run by default and reports, over active rows, how many convert
  (`converted`), how many of those keep fewer values than they had
  (`truncated`: a `multi_select` becoming a `select` or `status` keeps only
  its first option, and options or comma-separated parts with no match in the
  target are dropped), how many would be cleared (`cleared`), and which views
  and charts depend on the property. The confirmed response and the
  `bases.property.migrated` audit carry the same counts. It runs only with
  `confirm: true`, synchronously, for bases up to 10,000 active rows. Larger
  migrations are refused (`migration_too_large`) in v1.
- A confirmed migration is a row mutation for every row whose stored value
  changes, archived rows included: the row `version` increments,
  `updated_by` and `updated_time` become the caller and the migration time, one
  `updated` ledger entry per changed row records the property's before and
  after values, and active rows emit `bases.row.updated` events (one
  `bases.rows.bulk_changed` item per installation above 50 rows).
- Deleting a property is a soft delete, restorable while its key is free. The
  dry-run lists dependent views and charts.
- Adding `required` does not validate existing rows (the dry-run reports the
  count of rows without a value). It is enforced on create and on updates that
  touch that property.
- `approval` and `agent` properties cannot be `required`, and type changes to
  or from `approval` or `agent` are refused (`400 validation_failed`).
- Config keys that do not apply to the type are field errors (`config.<key>`).
- Config that references other properties (`resetOn`, `inputs`) takes keys or
  ids in the API and stores ids; the API returns keys. A base create may
  reference properties defined in the same request.

### Approval Property

An `approval` property records a decision per row.

- Config: `{ approvers, resetOn? }`. `approvers` is 1–20 principals
  `{ kind: "project_role", minRole: "viewer" | "developer" | "project_admin" }`
  or `{ kind: "user", userId }` (an active member of the base organization when
  saved). `resetOn` lists properties (never the approval itself, an agent, or
  another approval).
- API value (absent means empty): `{ state: "pending" | "approved" |
  "rejected", requestedBy, requestedAt, decidedBy, decidedAt, note }`. User ids
  in it land in the response `users` map like `person` values.
- Input: `"pending"`, `{ state, note? }` (note ≤ 1,000 chars, trimmed), or
  null (clear). The server fills `*By` and `*At` from the caller and the
  clock; clients never send them (an extra key is a field error).
- Deciding (`approved` or `rejected`) requires a human caller (a user on the
  Console or Pages, or a CLI caller with a user, delegated or not) who is an
  active org member and matches an approver: a `user` principal by id, a
  `project_role` principal by effective project role ≥ `minRole` (Pages
  callers use their real project role; none matches nothing). Otherwise
  `403 approval_forbidden`, on every surface, managers included. Through a view
  the column must also be writable for the caller.
- `pending` and null need only write access to the column. `pending` sets
  `requestedBy`/`requestedAt` and clears the decision. Sending the same state
  and note again changes nothing.
- `resetOn`: an update that changes any listed property while the state is
  `approved` or `rejected`, and does not set the approval itself, also sets it
  to `pending` (requested by the caller, note null) in the same write.
- Filters: `state_in` (one state or an array), `is_empty`, `is_not_empty`.
  Not sortable. `groupBy` groups by state; `count_values` is allowed; chart
  encodings may use it as a nominal field.
- Public column descriptors (`describe`) carry `config: {}`: approvers and
  `resetOn` are never shown to non-managers.
- Approval values are the one exception to "ids and counts only" in event
  payloads: approval items carry the state (never the note).

### Agent Property

An `agent` property is a value an agent fills per row.

- Config: `{ instructions (1–4,000 chars), inputs (1–20 properties, never
  agent or approval), output: "text" | "number" | "checkbox" | "select" |
  "multi_select" | "url" | "date", options? (required for select and
  multi_select outputs, same rules as select options), agent? (≤ 64 chars,
  the OSS agent id expected to fill it; a label, never authorization) }`.
- API value: `{ state: "pending" | "done" | "error", value, error,
  inputsHash, updatedAt }`, `value` typed by `output` (null while empty).
- Never writable through row create or update on any surface
  (`400 validation_failed`, field error `agent_readonly`), never in a view's
  `writeColumns`, `write.columns`, or `write.set`.
- `inputsHash` is the first 16 hex characters of sha256 over the canonical
  JSON array of the stored input values in `inputs` order (empty is null). On
  row create, and on every update after which the hash differs from the stored
  one, the server stores `{ state: "pending", value: <previous value or null>,
  error: null, inputsHash }` in the same write and emits
  `bases.agent.requested`.
- Fill: `POST .../rows/<row>/agent/<prop>` (`base.write_direct`, idempotency
  key required) with `{ inputsHash, value }` or `{ inputsHash, error }` (error
  ≤ 1,000 chars). The value is validated as the output type (a checkbox keeps
  `false`; empty is null). A hash that is not the row's current one is
  `409 agent_stale` with `inputsHash: <current>` in the body. Success stores
  `done` (or `error`, keeping the previous value), bumps the row version,
  writes a ledger entry, emits `bases.row.updated` only, and returns the row as
  a direct read.
- Rerun: `POST .../rows/<row>/agent/<prop>/rerun` (`base.write_direct`,
  idempotency key optional) sets `pending` for the current inputs and emits
  `bases.agent.requested`.
- Creating an agent property on a base with active rows emits one
  `bases.agent.backfill` per matching subscription; those rows stay empty until
  filled. Changing `inputs` does not re-run existing rows; their next update
  does. A type migration of an input does not re-request either.
- Filters: `state_in`, `is_empty`, `is_not_empty` (on the filled value). Not
  sortable, not groupable.
- Public column descriptors carry `{ output, options?, agent? }`, never
  `instructions` or `inputs`.

### Row

`row_id`, `base_id`, `values` (map of `property_id` to stored value; absent
means empty), `body`, `version` (integer, starts at 1), `archived_at`,
attribution columns, timestamps.

- Row update is a property PATCH. Only the keys in the patch change.
- Every update and archive MUST pass `expectedVersion`, or explicitly opt into
  `lastWriteWins: true`. `lastWriteWins` is property-level, recorded in the
  ledger, and never the default for any surface.
- A stale `expectedVersion` returns `409 version_conflict` with the current row
  projected the same way as the caller's read.
- Archived rows are excluded from views, charts, and events (except
  `restored`). Get-by-id returns `not_found` unless the caller has
  `base.read_direct` and passes `includeArchived`.
- Restore and purge are direct operations. Through a view, a caller can archive
  (when granted) but not restore.
- Purge hard-deletes a row and its ledger entries. It requires `base.manage`
  and `confirm: true`, and writes an audit event without values.

### Ledger

Every row create, update, archive, restore, and purge appends a ledger entry
(purge deletes prior entries and appends a tombstone) with: base, row, version
after the write, action, `changed_property_ids`, `before` and `after` values of
the changed properties, `body_changed`, actor type and id, surface, view id (when
the write went through a view), request id, and an untrusted `client_hint`.

- Ledger values have the same at-rest protection as row values. There are no
  value hashes.
- Directly, the ledger is readable only with `base.manage`.
- Through a view, history needs view read and a row that currently matches the
  view filter (otherwise `not_found`). It hides `updated` entries that change
  neither a projected property nor a projected `body`, and shows only values
  of projected columns.
- Through a view, for callers without `base.manage`:
  - `actorType`, `actorId`, and `surface` are null unless the view projects
    `updated_by`, or, for `created` entries, `created_by`;
  - `createdAt` is null unless the view projects `updated_time`, or, for
    `created` entries, `created_time`;
  - `viewId` is shown only when it is this view.
- Base, property, view, chart, and subscription mutations write
  `audit_events`. Row writes write only the ledger.
- The ledger has no retention: history is the product. Only purge removes a
  row's entries.
- Agent attribution: the actor stays the accountable human. When the caller is
  a CLI installation whose client hint names an agent, the entry also stores
  `agent_id` and `local_installation_id` (installation-asserted, never used for
  authorization). History entries carry `agent: { id, installationId } | null`
  wherever they show the actor; `installationId` is null for callers without
  `base.manage` reading through a view. Audit metadata of base, property, view,
  chart, and subscription changes carries `agentId` when known.

### Actors And Surfaces

The ledger and attribution use the existing `actor_type` enum:

| Auth envelope | actor type | actor id | surface |
|---|---|---|---|
| Console session (API) | `user` (`anonymous` in anonymous local mode) | user id | `console` |
| CLI session | `cli` | user id | `cli` |
| Pages session (connector exec) | `user` | session user id | `page` |
| Internal jobs | `system` | null | `system` |

The OSS CLI MAY send `client_hint` (`{ agentId, sessionKey, sdk }`) as untrusted
metadata. It is stored in the ledger and never used for authorization.

## Query AST

Every read of rows compiles from this AST into parameterized SQL. The compiler
MUST reject unknown operators, unknown or deleted properties, and values whose
type does not match the property. It MUST NOT drop, ignore, or default a leaf.

```json
{
  "filter": {
    "and": [
      { "prop": "owner", "op": "contains", "value": "$viewer.raviUserId" },
      { "prop": "status", "op": "in", "value": ["<option id>", "Qualified"] },
      { "or": [
        { "prop": "amount", "op": "gte", "value": 1000 },
        { "not": { "prop": "priority", "op": "is_empty" } }
      ]}
    ]
  },
  "sort": [{ "prop": "amount", "dir": "desc" }],
  "limit": 100,
  "cursor": null
}
```

- `prop` is a property key, a property id, or a system column name.
- Logical nodes: `and` and `or` (1–32 children), `not`. Maximum depth 8,
  maximum 64 leaves.
- A filter that breaks this grammar is `400 invalid_filter`, never
  `payload_invalid`, on every surface that takes a filter (row query and
  aggregate, view query, view create and update, Pages `views.query`). The
  `reason` names the fault: the unknown operator (`Unknown operator "gtx".`),
  a leaf without `op`, the unknown key of a condition (only `prop`, `op`,
  `value`), the extra key beside `and`/`or`/`not`, an `and`/`or` that is not
  an array of 1–32 filters, a node that is not an object, or the depth or
  leaf limit. Pages receive the code without `reason`.
- Every leaf compiles to a total boolean: an empty or missing value makes the
  comparison false, so `not` is an exact complement. Empty values are tested
  only with `is_empty` and `is_not_empty`.

Operators by type:

| type | operators |
|---|---|
| `text`, `url`, `phone` | `eq`, `neq` (exact); `contains`, `not_contains`, `starts_with` (case-insensitive, `%`, `_`, `\` escaped); `is_empty`, `is_not_empty` |
| `email` | the text operators; `eq` and `neq` are case-insensitive |
| `number` | `eq`, `neq`, `lt`, `lte`, `gt`, `gte`, `between` (`[a, b]` inclusive), `is_empty`, `is_not_empty` |
| `checkbox` | `eq` |
| `date`, `created_time`, `updated_time` | `eq` (same day in the base timezone, or same instant), `before`, `after`, `on_or_before`, `on_or_after` (compare `start`), `between` (overlap with `[a, b]`), `within` (`{ "past": "7d" }`, `{ "next": "2w" }`, `"today"`, `"this_week"`, `"this_month"`, `"this_year"`), `is_empty`, `is_not_empty` |
| `select`, `status` | `eq`, `neq`, `in`, `nin`, `is_empty`, `is_not_empty`; `status` also accepts `{ "group": "done" }` as a value for `eq` and `neq` |
| `multi_select`, `person` | `contains` (element membership), `not_contains`, `contains_any` (array), `contains_all` (array), `is_empty`, `is_not_empty` |
| `ref` | `contains` (`{ type, id }` membership), `is_empty`, `is_not_empty` |
| `created_by`, `updated_by` | `eq`, `neq`, `in` (actor ids) |
| `approval` | `state_in` (`pending`, `approved`, `rejected`; one or an array), `is_empty`, `is_not_empty` |
| `agent` | `state_in` (`pending`, `done`, `error`), `is_empty`, `is_not_empty` (on the filled value) |

- Durations use `Nd`, `Nw`, `Nmo`, `Ny` (1 ≤ N ≤ 1000).
- `today`, weeks (starting Monday), months, and years use the base timezone.
- Option names in filter values are resolved to option ids when the filter is
  saved or compiled; an unknown name is `invalid_filter`.
- The date grammar has no day after `9999-12-31`, so on instant columns
  (`includeTime` dates, `created_time`, `updated_time`) the end of that day is
  `+infinity`: bounds on `9999-12-31` compile, `on_or_before` and `between` up
  to it match every instant through it, and `after` it matches nothing.
- A filter value that contains U+0000 is `invalid_filter`.
- `search` (1–200 chars, trimmed) on `rows/query`, `views/<v>/query`, and the
  Pages `views.query` input: an OR of case-insensitive `contains` over the
  `text`, `url`, `email`, and `phone` columns and the option names of
  `select`, `status`, and `multi_select` columns the caller may reference
  (through a view, its projected columns), ANDed with everything else. With no
  searchable column it matches nothing. It is part of the cursor's query hash.

### Viewer Variables

Filter values and `access.write.set` values MAY reference variables that the
server resolves from the authenticated caller, never from the request body:

- `$viewer.raviUserId`: the caller's Ravi user id;
- `$viewer.raviOrgId`: the base organization id;
- `$viewer.email`: the caller's primary email, lowercased;
- `$now`, `$today` (in the base timezone).

`$viewer.*` may appear only in these leaves: `contains`/`not_contains`
(array membership) on `person`; `eq`/`neq` on `email`; `eq`/`neq`/`in` on
`created_by` and `updated_by`. It is never used with substring operators.

A query whose caller has no resolvable viewer (for example a system job) MUST
fail closed when it references a `$viewer.*` variable. Missing viewer values
(including `$viewer.email` for a user without an email) are
`403 base_forbidden`.

### Sort, Pagination, And Aggregation

- `sort`: up to 3 keys on sortable columns. Ties are broken by `created_time`
  then `row_id`. Empty values sort last in both directions. The default sort is
  `created_time` ascending.
- Pagination is keyset-based with opaque cursors. A cursor is authenticated and
  encrypted with a server-side key and binds the base or view id, the view
  version, the schema version, a hash of the query, and the caller principal.
  It expires after 15 minutes. A mismatch returns `cursor_invalid`. Rows changed
  between pages may be skipped or repeated. `limit` is 1–500, default 100.
- Aggregation: `{ "groupBy": [{ "prop", "timeUnit"? }], "aggregate":
  [{ "op", "prop"?, "as" }], "filter"? }`.
  - `groupBy`: up to 2 dimensions on `select`, `status`, `multi_select`
    (one group per element), `checkbox`, `person` (one group per element),
    `created_by`, date columns with `timeUnit` (`day`, `week`, `month`,
    `quarter`, `year`), `number` (exact values), and `approval` (by state).
  - `aggregate`: `count` (no `prop`), `count_values`, `sum`, `avg`, `min`,
    `max` (`number` and dates for `min`/`max`).
  - Up to 5,000 output groups; more returns `aggregate_too_large`.

## Views

A view is the unit of reading, writing, and sharing, and the access contract
every generated Page is built on. It is stored with property ids. The API
accepts and returns keys.

```json
{
  "id": "6e0b…",
  "name": "My pipeline",
  "columns": ["name", "company", "status", "amount", "created_time"],
  "query": {
    "filter": { "prop": "owner", "op": "contains", "value": "$viewer.raviUserId" },
    "sort": [{ "prop": "amount", "dir": "desc" }]
  },
  "layout": { "type": "board", "groupBy": "status" },
  "access": {
    "read": [{ "kind": "project_role", "minRole": "viewer" }],
    "write": {
      "principals": [{ "kind": "project_role", "minRole": "viewer" }],
      "columns": ["status"],
      "create": false,
      "archive": false,
      "set": {},
      "allowEscape": false
    }
  },
  "version": 3
}
```

Creating a base also creates a default `table` view of its initial properties
and `body`, with empty `access` (managers only).

### Principals

- `{ "kind": "project_role", "minRole": "viewer" | "developer" | "project_admin" }`:
  the caller's effective project role, including org-role inheritance
  (`owner`/`admin` act as `project_admin`, `developer` as `developer`), is at
  least `minRole`. Never admits a Pages caller.
- `{ "kind": "user", "userId" }`: that user, who MUST be an active member of the
  base organization at request time. Never admits a Pages caller.
- `{ "kind": "page_viewer", "siteId" }`: a human viewer of that Ravi Pages site
  (see Ravi Pages). The site MUST belong to the base's project; saving a view
  with any other site is `400 validation_failed` with `fieldErrors.access`.

A read principal MAY carry `"mode": "aggregate"`. Such a principal can only call
chart data for charts on this view: fixed encoding, no request filters, no row
reads. Groups with fewer than 5 rows are suppressed for aggregate-mode callers.

Suppression is a reading aid, not a confidentiality control. It applies to
each chart on its own, so a total, or another chart on the same view grouped
another way, can reveal a suppressed group by difference (its row count and
the sum of its values). Data that must stay private per person or per small
group MUST NOT be exposed through an aggregate view.

Callers with `base.manage` (managers) are admitted to every view of the base,
whatever its `access`. Pages callers never hold `base.manage`. Through a view,
managers read with the view filter and projection applied, like a rows-mode
reader, and write with the exemptions in "Writes Through A View". The
`capabilities` in a view response (`describe`, view get) are the caller's
own: a manager gets every projected non-system column in `writeColumns` and `create`,
`archive`, and `manage` true, which says nothing about what a `page_viewer`
or another principal may do. A principal's grants are in the view's `access`.

### Rules

- `columns` is a projection. Responses through a view contain only the listed
  columns, plus `rowId` and `version`.
- The view `query.filter` is a mandatory row policy. It MAY reference
  non-projected properties. A filter added at request time is ANDed with it and
  can only narrow results.
- Request-time `filter`, `sort`, `groupBy`, `aggregate`, and chart encodings
  through a view MAY reference only columns listed in `view.columns`. A
  reference to an unknown or non-projected column fails with the identical
  error `unknown_property`.
- Callers without `base.manage` receive only the view's public shape: `id`,
  `baseId`, `name`, `description`, `layout`, `version`, `valid`, and for each
  projected column `{ key, name, type, config, required }` (`config` carries
  select options); plus their own capabilities (`read`, `aggregateOnly`,
  `writeColumns`, `create`, `archive`, `manage`, `approve`: the approval
  column keys in `writeColumns` the caller may decide). They MUST NOT receive
  `query.filter`, `access`, or metadata about non-projected properties.
- A view that references a deleted or type-incompatible property, or whose
  filter, sort, layout, writable columns, or presets no longer resolve, is
  `invalid`: reads, writes, and chart data return `409 view_invalid` and no
  rows until a manager fixes it. `describe` and `get` still return the view,
  with `valid: false`.
- A `view_invalid` reason that names a property goes only to callers with
  `base.manage`. Everyone else gets the generic reason "This view needs to be
  repaired by a project manager." Reasons that name no property (an archived
  view or chart) are returned as is.
- `layout` is a rendering hint for the Page that renders the view, returned by
  `describe`:
  - `table` (`columnWidths?`, `wrap?`);
  - `board` (`groupBy`, a projected `select` or `status` column;
    `hideEmptyGroups?`; `widget?`);
  - `list` (`widget?`);
  - `gallery` (`coverProp?`, a projected `url` or `text` column; `cardSize?`;
    `widget?`);
  - `calendar` (`dateProp`, a projected `date`, `created_time`, or
    `updated_time` column; `widget?`);
  - `form` (`title?`, `description?`, `submitLabel?`, `successMessage?`);
  - `chart` (`chartId`, a chart of this base).

  Layout column references are checked when the view is saved, and a column
  reference that breaks later makes the view invalid. A `chart` layout's
  chart is checked only when the view is saved: archiving the chart later
  leaves the view valid, and its `charts.data` returns `404 not_found`, which
  the Page MUST handle. Layout never changes which rows or
  columns a principal can read or write. A form is a view whose `access.read`
  is empty and whose `access.write.create` is true.
- `layout.widget` names the Library widget that draws each record:
  `{ itemId?, ref?, fields?, variant? }` on input, one of `itemId` or `ref`
  required (both must name the same item; `ref: null` counts as absent),
  `null` or absent for none. `ref` is `org/<slug>`, `<project-slug>/<slug>`,
  or a bare slug resolved in the base's project view (the project's widgets,
  then the organization's). `fields` maps widget field keys to column keys;
  `variant` is `compact`, `default` (the default), or `detail`. It is stored
  as `{ itemId, fields: { widgetKey: property id or column }, variant }` and
  returned as `{ itemId, ref, fields, variant }`, with `ref` the item's
  current ref (null once the item no longer exists) and `fields` by key,
  listing only projected columns that still exist.
- `layout.widget` is checked only when a request's `layout` carries it; any
  failure is `400 validation_failed` with `fieldErrors` under
  `layout.widget` (`itemId`, `ref`, `fields.<key>`, `variant`). The item MUST
  exist in the base's organization, be of kind `widget`, be an organization
  item or one of the base's project, not be archived, and have a published
  version. Every mapped column MUST be projected, and the current version's
  `widget.json` MUST declare the mapped field, with a type that accepts the
  column (`console/widgets` field matching), and the variant. Required widget
  fields left unmapped are fine (the Page matches them by name). An update
  without `layout` keeps the stored binding without checking the item again,
  but still rejects removing a mapped column from `columns`. The binding
  never makes a view invalid: when the item is archived or gone, or a mapped
  column no longer fits a new version, the Page falls back to the default
  card or to matching that field by name (deleting a projected property still
  invalidates the view through `columns`). Binding needs `base.manage` and the view
  `version` like any view change; the `bases.view.created` and
  `bases.view.updated` audit events carry `widgetItemId`. Property delete and
  type change reports list views whose `layout.widget` maps the property.
- View mutations require the view's `version` and are audited.

### Writes Through A View

Checks run in this order, in one transaction:

1. The caller is a manager or is admitted by `access.write.principals`.
   Admission to `access.read` does not imply write.
2. Every changed key is in `access.write.columns`, which MUST be a subset of
   `view.columns` (enforced when the view is saved). Keys in `access.write.set`
   cannot be supplied by the caller.
3. Update and archive: the row is locked (`FOR UPDATE`) first. The locked row
   must exist, not be archived, and match `view.query.filter` under the
   caller's viewer variables. Otherwise `not_found`, never `forbidden` or
   `version_conflict`. This holds with `lastWriteWins: true` and with
   `allowEscape`: a row that left the view while the write waited for the lock
   is `not_found`.
4. `expectedVersion` is checked. A conflict returns the current row projected
   through the view to callers with row read (managers and `access.read` rows
   mode). Writers without row read, such as form principals, get only
   `{ rowId, version, values: {} }`, in conflicts and in every write response
   through the view, so a write grant never reads rows.
5. Unless `allowEscape` is true, the post-image MUST still match the view
   filter; otherwise the transaction rolls back with `write_escapes_view`.

For managers, a write that names a view applies the view filter (step 3) and
the projection, but not `access.write.columns`, `access.write.set`, the
`create` and `archive` grants, or the escape rule (step 5): a manager may
change any projected column except the system columns (`body` included
when projected), supply or
override a projected `write.set` key (on create, presets still fill the keys
the manager leaves out), create and archive without the grants, and move the
row out of the view filter, as if `allowEscape` were true. Steps 3 and 4
still apply: a row outside the view filter is `not_found`, and
`expectedVersion` is checked.

Agent columns are never writable through a view, by managers either, and
`access.write.columns` and `access.write.set` refuse them when the view is
saved; `access.write.set` also refuses approval columns.

Create: the post-image is the submitted writable columns plus
`access.write.set` (literals, `$viewer.raviUserId`, `$viewer.email`, `$now`,
`$today`). It MUST satisfy the view filter unless `allowEscape` is true. A view
with `create` enabled MUST cover every `required` property through
`write.columns` or `write.set`, or it is rejected when saved. Every create
through the view checks this coverage again, because a property can become
required after the view was saved; a view that no longer covers a required
property returns `409 view_invalid`. A `person` preset that names someone who
is no longer an active member of the organization is also `409 view_invalid`,
never a field error on the preset key: presets are not submitted keys and may
not be projected.

### View-As

`views/<v>/query` (body `asUserId`) and `GET views/<v>/rows/<row>?asUserId=`
evaluate the view as another member: admission by the view's read principals
and `$viewer.*` bound to that member, with their project access on the
Console surface (no project read: no project role, so only a `user`
principal naming them admits, the same rule as their own request).

- Only managers on the `console` and `cli` surfaces may ask. Pages, page chat,
  and MCP never accept `asUserId` (`403 base_forbidden`; the Pages action input
  has no such field). `rows/query` refuses it (`400 payload_invalid`).
- `asUserId` must be an active member of the base organization
  (`400 validation_failed` with `fieldErrors.asUserId`).
- The response adds `viewingAs: { userId, admitted }`. When not admitted,
  `rows: []`; `rows.get` is `404 not_found` for a row the member cannot see.
- Every view-as request writes the audit event `bases.view.viewed_as`
  (view, member, admitted; `rowId` for `rows.get`). Cursors stay bound to the
  manager and to `asUserId`.

### Change Fingerprint

`POST views/<v>/version` (view read) returns `{ fingerprint }`: 32 hex
characters of sha256 over the count, the latest `updated_at` (microseconds),
and the sum of `version` of the rows the caller sees through the view, plus
the view version and the base schema version. One query under the 5 s
timeout. Pages poll it (`ravi.bases.views.version`) to refetch only on
change.

## Charts

A chart is a view plus an encoding. The spec is a subset of Vega-Lite:

```json
{
  "id": "0c7a…",
  "viewId": "6e0b…",
  "name": "Pipeline by month",
  "mark": "bar",
  "encoding": {
    "x": { "field": "created_time", "timeUnit": "month", "type": "temporal" },
    "y": { "aggregate": "sum", "field": "amount", "type": "quantitative" },
    "color": { "field": "status", "type": "nominal" }
  }
}
```

- Marks: `bar`, `line`, `area`, `point`, `arc` (pie and donut with
  `innerRadius`), `rect` (heatmap), `text` (single number).
- Channels: `x`, `y`, `color`, `theta`, `text`. `field` MUST name a column of the
  referenced view. Aggregation runs on the server through the Query AST; the
  client receives aggregated groups only.
- A chart inherits the read access of its view, including aggregate-mode
  principals.
- Chart data takes no request parameters. It returns
  `{ chart, fields, data, suppressedGroups, users }`: `data` holds one object
  per group keyed by channel name, `fields` describes each charted column like
  a view column, and `suppressedGroups` counts groups hidden from
  aggregate-mode callers.
- Callers without `base.manage` get the public chart
  `{ id, baseId, viewId, name, description, spec, version }`. Its `spec` drops
  the `field` of every channel whose field is no longer an active column of the
  view (the view's columns shrank or the property was deleted), so it never
  names a non-projected property. Chart data for such a chart returns
  `409 view_invalid`.
- Charts render only in generated Pages (data through `ravi.bases.charts.data`)
  or in other API clients. The Console Bases screen lists them by name and does
  not render them.

## Ravi Pages

Pages are the only end-user UI of Bases. They read and write through views
with the existing connector dialect (`console/pages/connectors`); there is no
separate `/_ravi/*` bridge. The connector spec owns the catalog entries and
JSON Schemas; this section owns what the actions may do.

Platform actions (all revision 1, excluded from the curated implicit allowlist,
so a Page MUST declare each one it calls in its manifesto `uses`):

| id | class | input | output |
|---|---|---|---|
| `ravi.bases.views.describe` | read | `{ viewId }` | `{ id, baseId, name, description, layout, version, columns, capabilities, valid }` |
| `ravi.bases.views.query` | read | `{ viewId, filter?, sort?, limit?, cursor?, search? }` | `{ columns, rows: Row[], nextCursor, users }` |
| `ravi.bases.views.version` | read | `{ viewId }` | `{ fingerprint }` |
| `ravi.bases.views.rows.get` | read | `{ viewId, rowId }` | `Row & { users }` |
| `ravi.bases.views.rows.create` | write | `{ viewId, values, body?, idempotencyKey }` | `{ rowId, version }` |
| `ravi.bases.views.rows.update` | write | `{ viewId, rowId, values, body?, expectedVersion, idempotencyKey }` | `Row` |
| `ravi.bases.views.rows.archive` | write | `{ viewId, rowId, expectedVersion }` | `{ rowId, version }` |
| `ravi.bases.charts.data` | read | `{ chartId }` | `{ chart, groups, fields, suppressedGroups, users }` |

- Inputs are strict: an unknown key or a malformed value is
  `400 payload_invalid` with no details, except that a `filter` breaking the
  filter grammar is `400 invalid_filter`. `viewId`, `rowId`, and `chartId` are
  UUIDs; `expectedVersion` is an integer ≥ 1; `sort` has at most 3 keys;
  `limit` is 1–500 (default 100); `filter`, `body`, and `cursor` may be null.
- `Row` is `{ rowId, version, values, body? }`. `values` holds only the view's
  projected columns, keyed by column key, with empty cells omitted. `body`
  appears in `rows.get` and `rows.update` output when the view projects it;
  `query` rows never carry it.
- `users` maps each user id referenced by `person`, `created_by`, and
  `updated_by` values in the output to `{ id, displayName, avatarUrl }`
  (`displayName` and `avatarUrl` nullable).
- `describe` works for any view that admits the viewer, including form and
  aggregate-only views. `layout` may carry `widget` (see Views); the action
  stays revision 1. `columns` are `{ key, name, type, config, required }`;
  `capabilities` are the viewer's own
  `{ read, aggregateOnly, writeColumns, create, archive, approve }`; `valid` is false
  while the view needs a manager. It never returns the view filter or access.
- `query` `filter` and `sort` are ANDed with the view and may reference only
  projected columns; `search` reads only projected columns. Pass `nextCursor`
  back as `cursor`.
- `version` needs row read on the view, like `query` (see Change
  Fingerprint). The kit derives it into `uses` for every `<ravi-view>`.
- `rows.get` needs row read on the view. A row outside the view filter, an
  archived row, and a missing row are the same `404 not_found`.
- `rows.create` and `rows.update` accept only keys in `writeColumns` (`body`
  is writable only when `writeColumns` lists it). `rows.update` changes only
  the keys present and requires `expectedVersion`; `lastWriteWins` is not
  exposed to Pages.
- Pages values follow the type table, including the conversions it lists for
  every surface: a single string (or a single `{ type, id }` for `ref`) is
  read as a one-item array, numeric strings convert for `number`, `"true"`
  and `"false"` for `checkbox`, numbers for `text`. Null clears, and `""`
  clears `multi_select` and `person`.
- `rows.archive` needs a write principal and the view's `archive` grant. It
  takes no idempotency key: a retry after a successful archive is
  `404 not_found` because the row left the view, and Pages treat it as done.
  Restore is not a Pages action.
- `charts.data` is the API chart data with `data` renamed `groups`. Each group
  maps channel names to a string, number, boolean, or null.

A request is admitted only when ALL of these hold:

1. The connector exec checks pass (release `uses` snapshot, catalog revision,
   a Pages session for this site host, membership, project read). The
   connector layer requires only project `read`, for writes too, because the
   view decides who may write.
2. The session is a `human_viewer` claim-code session for this site. Capture
   and unscoped Pages sessions are refused with
   `403 connector_permission_required`. A viewer with only a password session
   (or no session, on a public route) has no Pages session, so the Pages
   Worker answers `401 connector_session_required`, and signing in again
   cannot fix it: data Pages belong on private routes.
3. The `console.bases` feature is available and authorized for the viewer's
   org role (`403 connector_permission_required` otherwise).
4. Writes (`rows.create`, `rows.update`, `rows.archive`) carry an `Origin` that
   matches the request host exactly (`401 connector_unauthorized` otherwise).
5. The view or chart belongs to a base of the site's project and organization
   (`404 not_found` otherwise).
6. The view grants `page_viewer` for this site: `access.read` in rows mode for
   `query`, `version`, and `rows.get` (aggregate mode is enough for `charts.data`; any
   admission is enough for `describe`), and `access.write.principals` for
   writes, plus `create` for `rows.create` and `archive` for `rows.archive`. A
   view that admits the viewer in no way is `404 not_found`; an admitted viewer
   missing the needed grant is `403 base_forbidden`.

The caller is the session user with actor type `user`, surface `page`, and
idempotency source `pages_session`. `$viewer.*` resolves from the session user
and the site's organization.

### Error Bodies

Exec errors are `{ "error": "<code>" }`. Two Bases codes add exactly one field,
so generated forms can show field messages and resolve conflicts:

- `400 { "error": "validation_failed", "fieldErrors": { "<key>": "<message>" } }`
  from `rows.create` and `rows.update`. Keys are submitted value keys,
  writable columns the Page left empty (`required`), `body`, `values`,
  `expectedVersion`, or `idempotencyKey`. A non-projected key and an unknown
  key get the same message. A broken `write.set` preset is
  `409 view_invalid`, never a field error.
- `409 { "error": "version_conflict", "current": Row }` from `rows.update` and
  `rows.archive`. `current` is projected through the view, without `users`.
  For a viewer without row read on that view it is
  `{ rowId, version, values: {} }`.

The connector host re-validates both details (`fieldErrors` as a string map,
`current` as a `Row`) and drops `reason` and every other service field; a
detail that does not match its shape is dropped. Other codes a Page may
receive:

- `404`: `not_found`;
- `403`: `base_forbidden`;
- `400`: `unknown_property`, `invalid_filter`, `cursor_invalid`,
  `payload_invalid`;
- `409`: `view_invalid`, `write_escapes_view`, `idempotency_conflict`,
  `base_archived`, `limit_exceeded`;
- `403`: `approval_forbidden` (an approval decision by a non-approver);
- `503`: `query_timeout`;
- connector codes: `connector_unauthorized`, `connector_permission_required`,
  `connector_not_allowlisted`.

Denials are audited with the code only.

### Page Tags Over Bases

Agents build Bases screens with the page kit tags (`console/widgets` Page
tags and Runtime own the details). What they give a viewer, always within
the view's grants:

- `<ravi-view>` reads a view (layouts list, board, table, gallery, calendar
  on a date column, and form, which only creates), narrows it with `where`
  (`= != > >= < <= ~`), `search` and an optional `searchable` box, and
  re-reads within about 5 s of a change by polling `views.version` (30 s
  without it). Writable columns are edited in place (cards: select, status,
  checkbox, approval; table: every writable type but person and ref) and in
  the record dialog ("Abrir"), which also edits the body through
  `rows.update` `body`.
- Approval cells show the state as text; viewers in `capabilities.approve`
  get "Aprovar"/"Recusar" with an optional note, writers "Pedir aprovação".
  Agent cells are read-only and show "Preenchendo…" or "Erro".
- `<ravi-chart chart="<uuid>">` renders a chart's data as accessible SVG with
  a hidden data table, re-read every 60 s. The kit checks the chart as the
  shipping user and declares `charts.data` for that chart only.

### Binding A View To A Site

Adding a `page_viewer` principal discloses the view's rows, as the viewer, to
every artifact published on that site's host. The API does not warn: it checks
that the site belongs to the base's project and records the principal kinds in
the `bases.view.created` or `bases.view.updated` audit event. The agent that
adds the principal MUST tell the person who asked for it which host gains
access to which view; the `bases` skill teaches this.

## Events

Row changes are curated Agent Inbox producers. They use the existing canonical
subject `ravi.console.inbox.item`; there are no per-base subjects.

- Delivery is opt-in: a principal with `base.manage` subscribes a linked
  installation to a base (`console.bases.subscriptions.create`). Items are
  emitted only when active subscriptions exist, one per subscribed
  installation, with `target_type = local_installation`.
- An item reaches an installation only while its subscriber still holds manage
  access: the subscription is active; the installation is active, not revoked,
  and in the base organization; and the subscribing user is active, an active
  member of the organization, and either an org `owner`, `admin`, or
  `developer` or an active `project_admin` or `developer` of the base's
  project. A demoted subscriber's subscription stays but receives nothing.
- Items are written with `recordAgentInboxItem(item, tx)` in the same
  transaction as the row change, including confirmed type migrations.
- `category`: `bases`. `eventType`: `bases.row.created`, `bases.row.updated`,
  `bases.row.archived`, `bases.row.restored`, or `bases.rows.bulk_changed`
  (writes of more than 50 rows in one request emit one bulk item per
  subscription whose events include a verb of the batch, plus one
  `bases.agent.backfill` per requested agent property; no per-row approval or
  agent items). In addition, in the same write:
  - an approval entering `pending`: `bases.approval.requested`; entering
    `approved` or `rejected`: `bases.approval.decided`;
  - an agent value set to `pending`: `bases.agent.requested`;
  - a new agent property on a base with rows: `bases.agent.backfill`.
- `payload`: `{ baseId, baseSlug, projectId, rowId, version, schemaVersion,
  changedPropertyCount, surface }` (bulk: `{ baseId, baseSlug, projectId,
  rowCount, schemaVersion, surface }`). Approval items add `propertyId` and
  `state` (never the note); `bases.agent.requested` adds `propertyId` and
  `inputsHash`; `bases.agent.backfill` is `{ baseId, baseSlug, projectId,
  propertyId, rowCount, schemaVersion }`. Payloads MUST NOT contain property
  values or property keys. Agents read the row through the API with their own
  authorization.
- Items carry no links, including to the Console Bases screen.
- `dedupeKey`: `bases:row:<rowId>:v<version>:<verb>:<installationId>` (bulk:
  `bases:rows:<baseId>:<firstRowId>:v<version>:<verb>:<rowCount>:bulk_changed:<installationId>`;
  approval: `bases:approval:<rowId>:v<version>:<propertyId>:requested|decided:<installationId>`;
  agent: `bases:agent:<rowId>:v<version>:<propertyId>:requested:<installationId>`;
  backfill: `bases:agent_backfill:<baseId>:<propertyId>:<anchor>:<installationId>`).
- `sensitivity`: `metadata`. `severity`: `info`.

### Filtered Subscriptions

A subscription is unfiltered (every event above) or filtered by
`{ viewId?, properties? (keys or ids, 1–20), events? }`, where events are
`row.created`, `row.updated`, `row.archived`, `row.restored`,
`approval.requested`, `approval.decided`, `agent.requested`, `agent.backfill`.

- Stored as `filter_json` (`{ viewId, propertyIds, events }`, ids, sorted) and
  `filter_key` (32 hex of sha256 over the canonical filter; `''` when
  unfiltered). One active subscription per (base, installation, filter_key):
  the same filter again returns the existing subscription with 200. `viewId`
  must be an active view of the base and every property an active property
  (`400 validation_failed`).
- `BaseSubscription` returns `viewId`, `properties` (keys), and `events`.
- Matching runs at emit time in the write transaction: `events` must include
  the item's event; `properties` must intersect the changed property ids
  (`row.updated`) or contain the item's property (approval and agent items);
  with `viewId`, the row must pass that view's filter evaluated for the
  subscribing user (after the write; for archive, before). Bulk items skip the
  view and property tests. A view that is archived, or whose filter no longer
  compiles or names a changed or deleted property, delivers nothing.
- Filtered items add `:<subscriptionId>` to the dedupe key and
  `subscriptionId` to the payload. Unfiltered items keep the key and payload
  above.

### Activity

`GET .../bases/<base>/activity?cursor=` (`base.manage`) returns the base's
`bases.*` audit events: target the base, or one of its properties, views,
charts, or subscriptions (`metadata.baseId`), newest first, 50 per page, with
an opaque keyset cursor (`400 validation_failed` when malformed). Each event is
`{ id, t (epoch ms), type, project, target, actor, actorMark, color, note? }`.
Row changes are in each row's history, not here.

## API

Every operation has a stable action id `console.bases.<entity>.<verb>` and is
served on two envelopes with the same service functions:

- Console session: `/api/console/projects/<projectRef>/bases/...`, feature-gated
  by `console.bases`.
- CLI session: `/api/cli/projects/<projectRef>/bases/...`, requiring scope
  `console.bases.read` (reads) or `console.bases.write` (writes) plus the role
  checks above, and the `console.bases` feature. Reads are `GET` and the
  `POST`s to `rows/query`, `rows/aggregate`, `views/<v>/query`,
  `views/<v>/version`, and `charts/<c>/data`. The route passes that access
  to the CLI actor resolution, which (as on every CLI route) refuses a delegated
  contact that cannot be resolved (not linked, binding not approved by the
  person, not a member, malformed) is refused on reads exactly as on writes
  (`ACTOR_NOT_LINKED` 403 with the reason, `PROJECT_ACCESS_DENIED` for
  `not_member`, `PAYLOAD_INVALID` for a malformed contact; `cli.actor.denied`
  audit), so the local runtime starts the person's link flow and never shows
  them the logged-in operator's data. A linked member reads as themselves; a
  request without the header (the operator's own turn) and the operator's own
  contact read as the operator.

Both are HTTP APIs only. Agents reach the CLI envelope through `ravi bases`
(`cli/bases`); the read-only Console Bases screen calls the Console session
envelope (see Console Screen).

| Method and path (relative to `.../bases`) | Action id | Capability |
|---|---|---|
| `GET` | `console.bases.list` | project read, or named by a `user` principal of an active view (managers see all bases; others see bases with at least one view admitting them) |
| `POST` | `console.bases.create` | `base.manage` |
| `GET /<base>` | `console.bases.get` | managers: full schema, views, charts; others: public shapes of admitted views |
| `GET /<base>/activity` | `console.bases.activity.list` | `base.manage` |
| `PATCH /<base>` | `console.bases.update` | `base.manage` |
| `POST /<base>/archive`, `/restore` | `console.bases.archive`, `.restore` | `base.manage` |
| `POST /<base>/properties` | `console.bases.properties.create` | `base.manage` |
| `PATCH /<base>/properties/<prop>` | `console.bases.properties.update` | `base.manage` |
| `POST /<base>/properties/<prop>/delete`, `/restore` | `console.bases.properties.delete`, `.restore` | `base.manage` |
| `POST /<base>/rows/query` | `console.bases.rows.query` | `base.read_direct` |
| `POST /<base>/rows/aggregate` | `console.bases.rows.aggregate` | `base.read_direct` |
| `POST /<base>/rows` | `console.bases.rows.create` (single or `rows[]` batch ≤ 500) | `base.write_direct` |
| `GET /<base>/rows/<row>` | `console.bases.rows.get` | `base.read_direct` |
| `PATCH /<base>/rows/<row>` | `console.bases.rows.update` | `base.write_direct` |
| `POST /<base>/rows/<row>/archive`, `/restore`, `/purge` | `console.bases.rows.archive`, `.restore`, `.purge` | `base.write_direct` (purge: `base.manage`) |
| `GET /<base>/rows/<row>/history` | `console.bases.rows.history` | `base.manage` |
| `POST /<base>/rows/<row>/agent/<prop>`, `.../rerun` | `console.bases.rows.agent.fill`, `.rerun` | `base.write_direct` |
| `GET /<base>/views`, `POST /<base>/views` | `console.bases.views.list`, `.create` | list: admitted views; create: `base.manage` |
| `GET /<base>/views/<view>`, `PATCH`, `POST .../archive` | `console.bases.views.get`, `.update`, `.archive` | get: admitted; others: `base.manage` |
| `POST /<base>/views/<view>/query` | `console.bases.views.query` | view read (`asUserId`: managers on console and cli) |
| `POST /<base>/views/<view>/version` | `console.bases.views.version` | view read |
| `POST /<base>/views/<view>/rows` | `console.bases.views.rows.create` | view write `create` |
| `GET /<base>/views/<view>/rows/<row>` | `console.bases.views.rows.get` | view read |
| `PATCH /<base>/views/<view>/rows/<row>` | `console.bases.views.rows.update` | view write |
| `POST /<base>/views/<view>/rows/<row>/archive` | `console.bases.views.rows.archive` | view write `archive` |
| `GET /<base>/views/<view>/rows/<row>/history` | `console.bases.views.rows.history` | view read |
| `GET /<base>/charts`, `POST /<base>/charts` | `console.bases.charts.list`, `.create` | list: charts on admitted views; create: `base.manage` |
| `GET /<base>/charts/<chart>`, `PATCH`, `POST .../archive` | `console.bases.charts.get`, `.update`, `.archive` | get: view read; others: `base.manage` |
| `POST /<base>/charts/<chart>/data` | `console.bases.charts.data` | view read (aggregate mode allowed) |
| `GET /<base>/subscriptions`, `POST`, `POST /<base>/subscriptions/<id>/revoke` | `console.bases.subscriptions.list`, `.create`, `.revoke` | `base.manage`; create is CLI-session only and subscribes the calling installation |

Errors use `ConsoleApiError` codes: `validation_failed` (with `fieldErrors`
keyed by property key or field path), `payload_invalid`, `not_found`,
`project_forbidden`, `base_forbidden`, `unknown_property`, `invalid_filter`,
`view_invalid`, `version_conflict` (with `current`), `schema_version_conflict`
(with `schemaVersion`), `write_escapes_view`, `cursor_invalid`,
`aggregate_too_large`, `migration_too_large`, `idempotency_conflict`,
`limit_exceeded`, `slug_taken`, `key_taken`, `base_archived`, `query_timeout`
(503), `approval_forbidden` (403), `agent_stale` (409, with `inputsHash`),
`feature_unavailable`, `feature_forbidden`. CLI responses map them to
`CliErrorCode` and carry the Bases body as `details`:

- `NOT_FOUND` for 404;
- `VERSION_CONFLICT` for `version_conflict` and `schema_version_conflict`;
- `CONFLICT` for other 409s;
- `PAYLOAD_INVALID` for 400;
- `PROJECT_ACCESS_DENIED` for 403, and `ORG_ACCESS_DENIED` for the feature
  codes;
- `SERVER_UNAVAILABLE` (503) for `query_timeout`.

Input and execution rules:

- Strings that contain U+0000 are rejected, never stored, and never a 500: row
  values and the body are `400 validation_failed` (`fieldErrors`), filter
  values `400 invalid_filter`, and any other field or path segment
  `400 payload_invalid`.
- Row queries (5 s) and aggregations, including chart data (10 s), run under
  `statement_timeout`. A timeout is `503 query_timeout`; the caller narrows the
  filter and retries.

### Idempotency

Row creates (single and batch) and row updates through any surface require an
`idempotencyKey` (`^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$`, header
`Idempotency-Key` or body). The scope is (`organization_id`, `source_kind`,
`source_id`, operation, key), where `source_kind` is `user`,
`local_installation`, or `pages_session`. The record is reserved inside the
write transaction and stores the request hash and `{ rowIds, versions }` only.

- Same key and same request hash: replay. The rows are re-read and projected
  through the caller's current access.
- Through a view, a replayed row that is now archived or outside the view
  filter returns only `rowId` and the version the original write stored, with
  empty `values` and no `body`.
- Same key and different hash: `409 idempotency_conflict`.
- Records expire after 24 hours. A periodic job (`/api/internal/admin/bases/tick`,
  hourly) deletes records past `expires_at`.
- Base, property, view, and chart creates accept an optional key (same
  grammar, header or body). The record stores `{ createdId }` only. Same key
  and request: the created object is returned again with 200 (a property
  replay answers even after the schema version moved on); a new create is
  201 (property create keeps 200). Different request: `409
  idempotency_conflict`. A base create checks the key after the project lock
  and inserts the record after the base in the same transaction; a concurrent
  twin's unique violation rolls back and replays.
- Agent fills require a key; agent reruns accept one.

## Limits (v1)

- 100,000 active rows per base; 100 properties per base; 50 views and 50
  charts per base; 200 bases per project.
- Creates and restores take a per-base transaction lock before counting active
  rows, so concurrent writes cannot exceed the active-row cap
  (`409 limit_exceeded`).
- Row `values` ≤ 256 KiB serialized; text ≤ 16 KiB; body ≤ 256 KiB; ≤ 200
  options per select property.
- Request body ≤ 1 MiB; batch writes ≤ 500 rows.
- Query `statement_timeout` 5 s; aggregation 10 s.
- Filter depth ≤ 8 and ≤ 64 leaves; ≤ 3 sort keys; ≤ 2 group-by dimensions;
  ≤ 5,000 output groups.
- `search` ≤ 200 chars; ≤ 20 approvers per approval property; approval notes
  ≤ 1,000 chars; agent instructions ≤ 4,000 chars, ≤ 20 inputs, agent label
  ≤ 64 chars, fill errors ≤ 1,000 chars; ≤ 20 properties per subscription
  filter; activity pages of 50.

## Phases

1. Bases, properties, rows, ledger, Query AST, direct API, CLI.
2. Views as access contracts, Agent Inbox events with subscriptions.
3. Pages connector actions for views and charts, and the `bases` skill that
   generates Page UIs (tables, boards, lists, galleries, calendars, forms,
   dashboards, charts) on views.
4. Charts.
5. Relations, rollups, formulas, files.
6. Separate specs: `public_link`, app properties and row buttons, `base_row`
   Work Objects, the Cloud Sync mirror.

Phases 1–4 ship together in v1 as a backend. The read-only Console Bases screen
(see Console Screen) ships after them.
