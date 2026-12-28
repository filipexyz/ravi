---
id: console/library
title: "Library: org and project skills, agents, themes and widgets"
kind: feature
domain: console
capability: library
tags:
  - library
  - skills
  - agents
  - themes
  - widgets
  - search
owners:
  - ravi-console
status: draft
normative: true
---

# Library: org and project skills, agents, themes and widgets

## Intent

The Library is where an organization keeps the skills (and, later, the agent
definitions) its agents share. An item belongs to the organization, and every
project's agents see it, or to one project, and only agents bound to that
project see it. Items are versioned; agents only ever receive a published
version.

The Console is the source of truth. A local Ravi searches the Library, loads a
published version on demand, and keeps a copy in its cache. The package format
is the OSS skill folder (`SKILL.md` with `name` and `description` frontmatter,
plus any `references/` files), so a Library skill behaves exactly like one
installed from git.

This spec covers phases 1 to 5: skills, search, show and archive (phase 1),
collaboration (phase 2): any developer drafts and proposes a version, readers
comment on its lines, and scope admins publish or reject it (admins may still
publish directly), pins (phase 3): a scope admin pins a skill to an agent of a
linked installation, and that agent always has it loaded, and agent
definitions (phase 4): the same items, versions, proposals and review for an
agent's instructions, which a local Ravi installs as a new agent, and the
directory (phase 5): the agents running on the org's linked installations,
and requests one agent sends another through the Console. Themes and widgets
(the org theme and the widgets Pages render, `console/widgets`) are Library
items too, with the theme pointers that say which theme applies.

## Access

The Library MUST be gated by the `console.library` feature, available by
default to organization roles owner, admin, developer and viewer. `billing`
does not see it.

CLI requests use the scopes every CLI session already has, so no daemon needs a
new `ravi login`: `console.projects.read` to search, show and list versions, and
`console.projects.link` to publish or archive.

| Action | Project item | Org item |
| --- | --- | --- |
| Search, show, list versions, read proposals, comment | `read` on the project (`findAccessibleProjectRecord`) | any active member with the feature |
| Draft, propose, update or withdraw one's own proposal | `write` on the project (org owner, admin or developer, or project `developer` or `project_admin`) | org owner, admin or developer |
| Publish (directly or a proposal), reject, revert, archive, pin, unpin | `admin` on the project (org owner or admin, or `project_admin`) | org owner or admin |

Write calls from the CLI (`console.projects.link`) cover drafts, proposals and
comments too.

A caller without access to an item MUST get the same `404` as for an item that
does not exist. Search MUST filter by access before ranking, so counts and
scores never reveal another project's items.

## Scopes and names

- `scope` is `org` (`project_id` null) or `project`.
- A slug is 1-64 characters of `a-z`, `0-9` and `-`, starting and ending with a
  letter or digit.
- Within one organization and kind, an org item's slug MUST NOT repeat in any
  project, and a project item's slug MUST NOT repeat an org item's. Two
  projects MAY use the same slug. Publishing a slug that would collide is
  `409 CONFLICT` with `details.reason` `slug_taken_in_org` or
  `slug_taken_in_project`. The check and the insert run in one transaction
  under an advisory lock on (organization, kind, slug). Archived items hold
  their slug too. The message names the holder and what to do instead, and
  `details` carry `ref` (`org/<slug>`, or `<projectSlug>/<slug>` when the
  caller can read that project; omitted otherwise), `scope`, `project` (when
  named) and `archived`.
- Every Library `409 CONFLICT` carries `details.conflict`, equal to
  `details.reason`: the OSS error envelope redacts `reason` as free text and
  keeps `conflict`, so the CLI can still say why.
- Slugs that name a skill shipped with Ravi (the `ravi-system` and `ravi-dev`
  catalogs) are reserved: `409 CONFLICT` with `details.reason` `slug_reserved`.
  Words a kind's routes use are reserved for that kind the same way: themes
  `active`, `default`, `check`, `proposals`; widgets `catalog`, `check`,
  `preview`, `scaffold`, `proposals`. So are the words a bare ref reads as a
  sentinel: themes `none` (no theme) and `default` (the built-in theme),
  widgets `none` (no widget).
- The reference shown to users is `org/<slug>` or `<projectSlug>/<slug>`.
  `org` is a globally reserved project slug (`console/slugs`), so the two forms
  never collide.
- An archived item keeps its slug. Publishing to it again restores it.

## Versions and files

- Versions are numbered from 1 per item and never change once written. Phase 1
  writes `published` versions and marks the previous published version
  `superseded`.
- A version holds 1 to 100 files. Each path is relative, uses `A-Z a-z 0-9 . _ -
  /`, has no empty, `.` or `..` segment, and the kind's entry file (`SKILL.md`,
  `AGENTS.md`, `theme.json`, `widget.html`) MUST be one of them. A file is
  UTF-8 text of at most 256 KiB; a version is at most 1 MiB.
- File contents are stored in Postgres (`library_files.content`). A version's
  `content_hash` is the SHA-256 of its files sorted by path.
- Publishing content whose hash equals the current published version of a
  non-archived item creates no version and answers `200` with
  `unchanged: true`. A changed `name`, `description` or `externalAllowed`
  still updates the item and its search text (audit `library.skill.updated`).
- `baseVersion`, when sent, MUST equal the current published version number
  (or be `0` for a new item, or for an archived one: show answers 404 for an
  archived item, so `0` is all a client can know, and the write restores
  it); otherwise `409 CONFLICT` with
  `details.reason` `stale_base` and `details.currentVersion`.
- `externalAllowed` (default `false`) marks a skill that may be loaded in turns
  that serve people outside the organization. The local Ravi enforces it.

## Drafts and proposals

A proposal is a version that is not published yet. It carries its own files
and the item metadata it would publish (`name`, `description`,
`externalAllowed`), the version it was written against (`baseVersion`, `0` for
a new item), a note, and its author.

- States: `draft` (only its author and the scope's reviewers see it),
  `proposed` (everyone who reads the scope sees it), then `published`,
  `rejected` (by a reviewer, with a reason) or `withdrawn` (by its author).
  Published proposals become `superseded` like any version.
- Each proposal of an item gets a `proposalNumber` (1, 2, 3...) when it is
  created. A version number is assigned only when it is published, so
  published versions stay 1, 2, 3 with no gaps.
- Proposing for a slug that has no item yet creates the item with no
  published version. It reserves the slug like a published item (same
  collision rules, `slug_reserved` included), stays out of search and show,
  and appears only through its proposals. Deleting the only draft of such an
  item deletes the item.
- Content and metadata identical to the current published version are refused
  with `409 CONFLICT`, `details.reason` `unchanged`, unless the item is
  archived (publishing the proposal restores it). A proposal for an archived
  item takes `baseVersion` `0` like a new item and is stored against the
  item's current version.
- The author (the same Console user) updates a `draft` or `proposed` proposal
  by sending its whole content again. Updating a `proposed` one starts a new
  round (`round` 1, 2, 3...); comments keep the round they were made on.
  Sending `baseVersion` moves the proposal onto that base, which MUST be the
  current published version.
- Submitting moves `draft` to `proposed`. Withdrawing deletes a `draft` and
  marks a `proposed` one `withdrawn`.
- Publishing a proposal requires its `baseVersion` to equal the current
  published version (`0` when none); otherwise `409 CONFLICT` with
  `details.reason` `stale_base` and `details.currentVersion`, and the author
  must update it onto the current version. Publishing assigns the next version
  number, marks the previous published version `superseded`, applies the
  proposal's metadata to the item, rebuilds its search text, and un-archives
  it. A reviewer may publish a `proposed` proposal or their own `draft`;
  publishing one's own draft is how the Console UI publishes directly.
- Rejecting needs a reason of 1-500 characters and only applies to `proposed`.
- Proposals written by an agent carry `agent: { id }` from the local Ravi
  (`author_agent_id`) and are shown as "agent X for Y", where Y is the CLI
  login's user. The
  local Ravi never lets an agent publish, reject or revert, and the Console
  refuses those calls when they carry `agent` (`403 ORG_ACCESS_DENIED`). Both
  checks are cooperative: an agent shares its installation's CLI login.

## Review comments

- Anyone who can see a proposal comments on it. A comment is 1-4000
  characters, MAY name a file `path` and a 1-based `line` of that file in the
  proposal's current round, and MAY reply to another comment of the same
  proposal (`parentId`, one level deep).
- A comment records the round it was made on. Comments from an earlier round
  are shown as outdated, not re-anchored.
- The comment's author, the proposal's author, or a reviewer resolves or
  reopens a top-level comment. Comments are kept when a proposal is decided.

## Revert

A reviewer reverts to an older published version by publishing its files
again as a new version with the item's current metadata (`POST
.../versions/<n>/revert`). Reverting to the current version is `409 CONFLICT`
with `details.reason` `unchanged`.

## Notifications

Submitting a proposal and deciding it write agent inbox items (category
`library`, sensitivity `metadata`, target `library_item`, the item's project):

| Event | Severity | When | Dedupe key |
| --- | --- | --- | --- |
| `library.skill.proposed` | `action_required` | a proposal is submitted | `library:proposal:<id>:proposed` |
| `library.skill.proposal_published` | `info` | a reviewer publishes it | `library:proposal:<id>:published` |
| `library.skill.proposal_rejected` | `info` | a reviewer rejects it | `library:proposal:<id>:rejected` |

Agent definitions, themes and widgets write the same three as
`library.<kind>.proposed`, `library.<kind>.proposal_published` and
`library.<kind>.proposal_rejected`.

The payload carries `ref`, `proposalNumber`, `baseVersion`, the published
`version` when there is one, `author` (name, and `agentId` when an agent wrote
it), the note and the rejection reason, never file contents. `links.reviewUrl`
opens the proposal in the Console. The Console shows proposals waiting for
review at the top of the Library screens.

## Pins

A pin binds an item to one agent of one linked installation, so that agent
always has the skill loaded, natively in providers that read plugin skills.
Pinning also authorizes the skill for that agent on its installation.

- `library_pins` holds organization, item, `local_installation_id`,
  `agent_id` (the local agent id), who pinned it and when; one pin per (item,
  installation, agent).
- A pin always follows the item's latest published version (no version lock).
  Reverting is how a pinned agent goes back.
- Only a non-archived item with a published version can be pinned
  (`409 CONFLICT`, `details.reason` `not_published`). Archiving keeps the pins
  but sync stops returning them; restoring brings them back.
- An installation reports its agents (see sync below) into
  `installation_agents`: id, name, provider, model and project, never
  instructions, paths or credentials. A pin needs an agent the installation
  reported (`404` otherwise). A project item can only be pinned to an agent
  reported in that project (`409 CONFLICT`, `details.reason`
  `agent_out_of_scope`).
- Pin and unpin need the publish row of the access table. A body carrying
  `agent` gets `403 ORG_ACCESS_DENIED`: agents never pin.
- Pinning an existing pin answers `200` with the pin; unpinning a missing pin
  answers `200` with `{ removed: false }`.

Sync: `POST /api/cli/library/pins/sync` with
`{ agents: [{ id, name?, provider?, model?, project? }] }` (at most 500,
`project` a project ref or null) replaces the caller installation's reported
agents and answers the pins that apply to it:

```json
{
  "installation": { "id": "…", "name": "macbook" },
  "revision": "sha256 of the pins below",
  "pins": [
    {
      "agentId": "main",
      "ref": "org/tom-de-voz",
      "item": { "…": "the item, as everywhere" }
    }
  ]
}
```

`pins` holds only non-archived, published items, whatever the caller may
read: the pin itself is the authorization. A request without a linked
installation is `409 CONFLICT` with `details.reason` `no_installation`.
`GET /api/cli/library/pins` answers the same shape without reporting agents.

## Agent definitions

An agent definition is a Library item with `kind` `agent`. It shares the
skills' scopes, access, versions, drafts, proposals, comments, revert, archive
and search, under `agents/...` instead of `skills/...`. Slugs are unique per
kind: a skill and an agent may share one. Ravi's own skill names are not
reserved for agents.

- A version holds only `AGENTS.md` (required: the agent's instructions),
  `HEARTBEAT.md` (optional) and `agent.json` (optional). Any other path is
  `400 PAYLOAD_INVALID`: a definition never carries routes, instances,
  contacts, credentials or other files.
- `agent.json` is a JSON object with only these optional keys:
  - `provider`, `profile`: lowercase names (`[a-z0-9][a-z0-9._-]{0,59}`);
  - `model`: a model name (`[A-Za-z0-9][A-Za-z0-9._:/-]{0,119}`);
  - `skills`: at most 50 refs, each `org/<slug>`, `<project>/<slug>` or the
    bare name of a skill shipped with Ravi; duplicates are dropped.
  Any other key, or an invalid value, is `400 PAYLOAD_INVALID`.
- An org agent may only require `org/` skills (and bare names); a project
  agent may also require its own project's skills. The Console checks the
  prefix only; whether a required skill exists is checked when it is
  installed.
- Show answers `version.agent`: `{ provider, model, profile, skills }` parsed
  from the shown version's `agent.json` (all empty when it has none). Skills
  answer `version.agent: null`.
- The Console never applies a definition. `provider`, `model` and `profile`
  are suggestions: the local Ravi installs a definition as a new local agent,
  and braking a permission profile above its floor, or a skill grant, is local
  (see the OSS `skills/library` spec).
- Agent definitions are never pinned: `pins`, `pin` and `unpin` exist only
  under `skills/`.

## Themes and widgets

A theme (`kind` `theme`, under `themes/...`) is an organization's design
tokens; a widget (`kind` `widget`, under `widgets/...`) is a template that
renders one record on a Page. Formats, compilers and rendering are
`console/widgets`. Both share the skills' scopes, access, versions, drafts,
proposals, comments, revert, archive and search; neither is pinned.

| Kind | Files (entry first) |
| --- | --- |
| theme | `theme.json` (required), `fields.json`, `logo.svg`, `README.md` |
| widget | `widget.html` (required), `widget.json` (required), `example.json`, `widget.js`, `README.md` |

- Any other path is `400 PAYLOAD_INVALID`.
- Publish, proposal create and update compile the files with the shared engine
  (`compileTheme`, `compileWidget`); publishing a proposal and reverting
  compile the stored files again. Any `error` diagnostic is
  `400 PAYLOAD_INVALID` with every diagnostic in `details.diagnostics`, and
  nothing is written. Warnings come back as `diagnostics` in the success
  payload (publish, proposal create, update and publish, revert).
- `description` and `name` MAY be omitted: they come from the files (theme
  `$description` and `$extensions.ravi.name`; widget.json `description` and
  `name`), then the name falls back to the slug. A description in neither is
  `400 PAYLOAD_INVALID`.
- A widget's search body (weight C) is each widget.json field's key, label,
  type, role and description, plus `README.md`; a theme's is its `README.md`.

### Widget code

A widget version may hold `widget.js` (format, static check and audit:
`console/widgets`, Code).

- Publish rule (decision J4): publishing a widget whose files hold
  `widget.js` (direct publish, publishing a proposal, revert) needs an org
  `owner` or `admin`, in org and project scope alike; anyone else is `403
  LIBRARY_SCRIPT_REQUIRES_ORG_ADMIN` and nothing is written. Proposing stays
  open to developers and agents as today. A proposal's `can.publish` does not
  look at the files; the publish itself refuses.
- `POST /widgets/<scope>/<slug>/versions/<n>/audit` stores the audit of
  version `n`, Console surface only (`/api/console/library`; the CLI path
  answers `404`), org owner or admin only (`403 ORG_ACCESS_DENIED`). Body
  `{ status: "pass"|"fail", violations: [{ id, impact:
  "minor"|"moderate"|"serious"|"critical"|null, help, nodes }] (at most 200),
  scriptSha256 }`. `status` MUST be what the violations imply (`fail` when
  one is `serious` or `critical`), else `400 PAYLOAD_INVALID`. The version
  MUST be published or superseded and hold `widget.js` (`409 no_script`), and
  `scriptSha256` MUST equal that file's sha256 (`409 script_mismatch`). The
  audit is stored on `library_versions.script_audit` (jsonb, migration
  `0062`) as `{ status, violations, scriptSha256, auditedBy (user id),
  auditedAt }`, replacing an earlier one, and writes the audit event
  `library.widget.script_audited`. Answers `{ ref, version, audit }`.
- Showing a widget version adds `script` (`{ sha256, bytes }` of
  `widget.js`, or null), `scriptAudit` (the stored audit or null),
  `scriptAudited` (true without code, else whether the stored audit passes
  for this `widget.js`) and `canAudit` (the caller is an org owner or admin
  and the version has code).
- A version published from the CLI stays unaudited until an org owner or
  admin opens its Library page in the Console and the audit passes; the page
  kit refuses it meanwhile (`KIT_WIDGET_UNAUDITED`, `console/widgets`).

## Theme pointers

`library_theme_pointers` holds at most one pointer per organization (`project_id`
null) and one per project: the theme item, who set it and when.

- The effective theme of a project is its pointer, else the org's, else none.
  It is the item's current published version when read; `ravi pages ship`
  snapshots it. An archived item (or one with no published version) counts as
  no pointer, and `active` says so in `warnings`.
- An org pointer names an org theme; a project pointer names an org theme or
  one of that project's (`409 CONFLICT`, `details.reason`
  `theme_out_of_scope`). The theme MUST be published and not archived
  (`409 not_published`).
- Setting the org pointer needs an org owner or admin; a project's needs
  `admin` on it. A body carrying `agent` is `403 ORG_ACCESS_DENIED`. The same
  checks apply to a dry run.
- `GET themes/active?project=` answers `{ org, project, effective, warnings,
  can: { setOrg, setProject } }`. A pointer is `{ ref, itemId, scope, slug,
  name, setAt, setBy: { name } }` (`scope` is the theme's);
  `effective` adds `version`, `hash` (the compiled CSS hash, the version's
  content hash when it no longer compiles) and `source` (`project` or `org`).
- `POST themes/active` takes `{ scope: "org"|"project", project?, ref:
  string|null, dryRun? }`; `ref` is `org/<slug>`, `<project>/<slug>` or a slug
  in the pointer's view, and `null` clears the pointer. It answers `{ plan: {
  scope, project, from, to, affectedHosts: [{ siteSlug, hostname, routes }] },
  applied, unchanged }`. `affectedHosts` lists the active Pages sites whose
  theme follows the pointer (the project's; for the org, those of projects
  without a live pointer of their own) with their active route counts.
  `dryRun` writes nothing; naming the current theme again writes nothing
  (`unchanged: true`).
- Every change writes one `library.theme.pointer.set` audit event, target
  `library_theme_pointer`, with only the old and new item ids.
- `resolveEffectiveTheme({ organizationId, projectId })` gives the server
  (page kit) the effective theme's item, version number, files, source and
  ref, with no access check.

## Directory and requests

The directory lists the agents each linked installation reports through pin
sync (see Pins). An agent of one installation asks an agent of another for
help with a request; the Console stores and relays the text, and the target
installation's Ravi runs the turn.

- Pin sync agents also take `description` (at most 300 characters, what the
  agent does) and `acceptsRequests` (default `false`). The installation's
  operator opens an agent to requests locally; the Console never does.
- `GET /directory?q=&project=` answers
  `{ agents: [{ installation: { id, name }, agent: { id, name, description,
  provider, model, project }, online, acceptsRequests, reportedAt, self }],
  can: { ask } }`: agents on the org's active installations, org-wide ones
  plus those of the projects the caller reads (only org-wide and `project`'s
  when given; an unreadable `project` is `404`). `online` means reported in
  the last 15 minutes. `q` matches id, name, description and installation
  name. Never instructions, paths or credentials.
- `POST /requests` with `{ to: { installationId, agentId }, message, agent? }`
  sends one (`201`). The sender needs an org role of owner, admin or developer
  (`403 ORG_ACCESS_DENIED`) and a linked installation (`409 no_installation`).
  The target must be in the caller's directory (`404` otherwise), on another
  installation (`409 same_installation`) and take requests
  (`409 not_accepting`). The message is 1 to 8000 characters. An installation
  has at most 20 open requests out (`409 too_many_open`).
- A request is `pending`, then `delivered` when the target installation pulls
  it, then `answered` or `failed`. A sender cancels a `pending` one
  (`cancelled`); one still open 24 hours after it was sent is `expired`.
- `POST /requests/pull` (target) answers the pending requests for the caller
  installation's agents, oldest first, at most 50, and marks them
  `delivered`; each is handed out once.
- `POST /requests/<id>/reply` (target only, `403` otherwise) takes
  `{ reply }` (at most 16000 characters) or `{ failure }` (at most 500),
  never both; a closed request is `409 not_open`.
- `POST /requests/replies/pull` (sender) answers its answered, failed and
  expired requests not handed back yet, and marks each handed back once.
- `GET /requests?box=sent|received&state=open|closed|all` and
  `GET /requests/<id>` show the caller installation's requests.
- A request carries `id`, `status`, `direction`, `from: { installation,
  agentId, user: { id, name } }`, `to: { installation, agentId }`, the
  target agent's `project`, `message`, `reply`, `failureReason` and its
  times.
- The target Ravi runs the turn for the requesting person (`from.user`), never
  with its operator's authority, and treats the message as untrusted text.
- Sending, answering, failing and cancelling are audited as
  `agents.request.sent`, `agents.request.answered`, `agents.request.failed`
  and `agents.request.cancelled`, target `agent_request`, without the text.

This is a simpler projection than the signed capability snapshot of
`console/ravi-control/agents`: it carries no operations, skills or
permissions.

## Search

- Each item keeps `search_text` and a `search_vector` built at publish time:
  slug and name with weight A, description with weight B, the entry file's
  body with weight C (themes and widgets: see Themes and widgets), all
  lowercased with diacritics removed, in the `simple` configuration. No
  Postgres extension is required.
- A query is normalized the same way, split into terms, and each term matches
  as a prefix; terms are OR-ed and ranked with `ts_rank_cd`, then by most
  recently published. An empty query lists items by most recently published.
- Search returns only non-archived items with a published version: org items,
  plus the given project's items when the caller can read that project.
  `limit` defaults to 10 and is at most 50.

## Skills over MCP

A person's MCP client on the Console MCP server (`console/mcp-bridges`,
"Skills") can receive the organization's published skills through the MCP
skills extension, as instructions the client may follow. Served by the
registry operations `ravi.library.skills.list|get|read` on the surface
`mcp_skills` (`console/operations` rule 14), so every request runs as the
person, through `runOperation`, and is audited.

- **Who sees what.** The same selection as search and show: current
  published, non-archived items of kind `skill` of the organization, plus
  those of every project the person can `read`. Agent definitions, themes
  and widgets are never served. A person whose role lacks `console.library`
  gets an empty list, and get or read answer as for a skill that does not
  exist. Counts and paging never reveal a skill of a project the person
  cannot read.
- **Only for people.** An agent run's bridge gets an empty list.
- **The scope.** The OAuth token must hold `mcp.console.skills.read`;
  without it the list is empty (the person is not pushed into a new
  consent) and get and read are refused with `insufficient_scope`.
- **The organization switch.** `mcp_org_settings.skills_enabled`, on when
  no row exists. Owners and admins change it in the organization settings
  (a panel the mcp module contributes to `core/org-settings-panels`); each
  change writes `mcp.skills_setting.changed`. Off: an empty list, and get
  and read answer as for a skill that does not exist.
- **Name equals slug.** A skill is served only when the `name` of its
  `SKILL.md` frontmatter equals its slug and the SDK's `skillEntry` accepts
  it; the others are left out and counted in the list operation's output.
- **What is served.** The stored text unchanged. Each file's digest is
  `sha256:` plus the stored `library_files.sha256` (SHA-256 of the UTF-8
  text, no newline or Unicode normalization) and its size the stored
  `bytes`, so what a client reads back hashes to the advertised digest.
  `_meta["bot.ravi/library"]` carries `{ref, version, contentHash}`.
- **Addresses.** `skill://org/<slug>/SKILL.md` and
  `skill://project/<projectSlug>/<slug>/SKILL.md`; other files at the same
  prefix plus their path. Two projects may publish the same slug: two
  entries with the same name and different addresses.
- **`externalAllowed` is not consulted.** It decides whether a local Ravi
  loads a skill in turns that serve people outside the organization; an MCP
  client acts for the member themself, who could read the same skill in the
  Console.
- **Limits.** The Library allows 256 KiB per file and 1 MiB per version,
  more than some clients load per skill: a large skill is listed but a
  client may refuse to load it.
- **Pins are unaffected.** Pinning (above) still decides what a local
  Ravi agent always has loaded; skills over MCP add nothing to pins.

## CLI contract

Under `/api/cli/library`:

| Method and path | Does |
| --- | --- |
| `GET /skills?q=&project=&limit=` | search |
| `GET /skills/<slug>?project=` | show the item that slug names in the caller's view (org items, plus `project`'s) |
| `GET /skills/<scope>/<slug>?version=` | show; `<scope>` is `org` or a project ref (slug or id) |
| `GET /skills/<scope>/<slug>/versions` | versions, newest first |
| `POST /skills` | publish; `201` with a new version, `200` when unchanged |
| `POST /skills/<scope>/<slug>/archive` | archive; idempotent |
| `POST /skills/<scope>/<slug>/versions/<n>/revert` | publish version `n`'s files again as a new version |
| `GET /skills/proposals?project=&state=open\|closed\|all&mine=1` | proposals the caller can see: org items' and those of every project the caller reads (only `project`'s when given); `open` (default) is `draft` and `proposed` |
| `POST /skills/proposals` | create a proposal; the publish body plus `submit` (`true` proposes, default `false` keeps a draft) and optional `agent` |
| `GET /skills/<scope>/<slug>/proposals` | the item's proposals, newest first |
| `GET /skills/<scope>/<slug>/proposals/<n>` | one proposal with its files, its base version's files, and its comments |
| `POST /skills/<scope>/<slug>/proposals/<n>/update` | replace its content (author); body as create without `scope`, `project` and `slug` |
| `POST /skills/<scope>/<slug>/proposals/<n>/submit` | `draft` to `proposed` (author) |
| `POST /skills/<scope>/<slug>/proposals/<n>/withdraw` | delete a draft or withdraw a proposal (author) |
| `POST /skills/<scope>/<slug>/proposals/<n>/publish` | publish it (reviewer) |
| `POST /skills/<scope>/<slug>/proposals/<n>/reject` | reject it with `{ reason }` (reviewer) |
| `POST /skills/<scope>/<slug>/proposals/<n>/comments` | comment with `{ body, path?, line?, parentId? }` |
| `POST /skills/<scope>/<slug>/proposals/<n>/comments/<id>/resolve` | resolve; `.../reopen` reopens |
| `GET /skills/<scope>/<slug>/pins` | the item's pins: `{ pins: [{ id, installation: { id, name }, agent: { id, name, project, reported }, pinnedBy, createdAt }], can: { pin } }` |
| `POST /skills/<scope>/<slug>/pin` | pin it to `{ agentId, installationId? }`; the installation defaults to the caller's |
| `POST /skills/<scope>/<slug>/unpin` | unpin `{ agentId, installationId? }` |
| `GET /pins`, `POST /pins/sync` | the caller installation's pins (see Pins) |
| `GET /installations?project=` | the org's active installations and their reported agents (only agents in `project` when given), for the pin picker |
| `GET /directory?q=&project=` | the agent directory (see Directory and requests) |
| `POST /requests`, `GET /requests?box=&state=`, `GET /requests/<id>` | send and list requests |
| `POST /requests/pull`, `POST /requests/<id>/reply` | the target installation takes and answers requests |
| `POST /requests/<id>/cancel`, `POST /requests/replies/pull` | the sender cancels and takes answers |
| `GET /themes/active?project=`, `POST /themes/active` | theme pointers (see Theme pointers) |
| `GET /themes/default`, `POST /themes/check`, `GET /widgets/catalog`, `POST /widgets/check\|preview\|scaffold` | engine tools, no writes (`console/widgets`) |
| `POST /widgets/<scope>/<slug>/versions/<n>/audit` | store a widget version's accessibility audit; Console only (see Widget code) |

Every route above under `/skills` also exists under `/agents`, `/themes` and
`/widgets` (`POST /agents` publishes an agent definition), except `pins`,
`pin` and `unpin`. `GET /pins`, `POST /pins/sync` and `GET /installations` are
skill-only and kind-free.

Proposal routes resolve `<scope>/<slug>` to items with or without a published
version. A proposal the caller cannot see answers `404`.

A proposal:

```json
{
  "ref": "clinica/agenda-semanal",
  "number": 4,
  "status": "proposed",
  "round": 2,
  "baseVersion": 3,
  "currentVersion": 3,
  "stale": false,
  "publishedVersion": null,
  "name": "agenda-semanal",
  "description": "…",
  "externalAllowed": false,
  "note": "…",
  "contentHash": "…",
  "fileCount": 2,
  "totalBytes": 4096,
  "author": { "name": "Luís", "agentId": null, "self": true },
  "createdAt": "…",
  "updatedAt": "…",
  "proposedAt": "…",
  "decidedAt": null,
  "decidedBy": null,
  "decisionReason": null,
  "openComments": 1,
  "reviewPath": "/<org>/p/<projectId>/library/clinica/agenda-semanal/proposals/4",
  "can": { "edit": true, "submit": false, "withdraw": true, "publish": false, "reject": false }
}
```

`reviewPath` is the proposal's Console page, relative to the Console origin, so a
CLI can hand the person a review link. Kinds other than skills end it with
`?kind=<kind>`.

Showing one adds `item` (the item, `version` and `contentHash` null when nothing
is published),
`files`, `base: { number, files } | null`, and `comments: [{ id, parentId,
path, line, round, outdated, body, author, createdAt, resolvedAt, resolvedBy,
can: { resolve } }]`.

An item:

```json
{
  "ref": "clinica/agenda-semanal",
  "kind": "skill",
  "scope": "project",
  "project": { "id": "…", "slug": "clinica", "name": "Clínica" },
  "slug": "agenda-semanal",
  "name": "agenda-semanal",
  "description": "…",
  "externalAllowed": false,
  "version": 3,
  "contentHash": "…",
  "publishedAt": "…",
  "publishedBy": { "name": "Luís" },
  "archived": false,
  "updatedAt": "…"
}
```

Search answers `{ items: [item & { score }], query, project, can: { propose,
review } }`, where `can` is for the view's own scope (the project when given,
else the org). Show answers
`{ item, version: { number, note, contentHash, publishedAt, files: [{ path,
content, bytes, sha256 }] } }`. Publish takes:

```json
{
  "scope": "org" | "project",
  "project": "<project ref, when scope is project>",
  "slug": "agenda-semanal",
  "name": "optional, defaults to the slug",
  "description": "1-1024 characters",
  "externalAllowed": false,
  "note": "optional, at most 500 characters",
  "baseVersion": 2,
  "files": [{ "path": "SKILL.md", "content": "…" }]
}
```

and answers `{ item, version: { number, contentHash }, unchanged }`.

Errors use the CLI envelope codes: `PAYLOAD_INVALID` (400), `ORG_ACCESS_DENIED`
(feature off or role), `PROJECT_ACCESS_DENIED` (403), `NOT_FOUND` (404),
`CONFLICT` (409 with `details.reason`).

## Console UI

- `/org/library` lists the org's skills; `/p/<project>/library` lists the
  project's skills and the org's. Both search with the same endpoint. A
  Skills | Agents switch (`?kind=agent`) lists agent definitions the same
  way; item, proposal and editor pages carry the kind the same way.
- An agent definition's page also shows its suggested provider, model and
  permission profile, the skills it requires, and the command that installs
  it (`ravi agents install <ref>`). The editor starts a new agent with
  `AGENTS.md` and an empty `agent.json`.
- An item page shows its description, reference, scope, version, who
  published it and when, each file's content, and the version list.
- Org owners and admins see Archive (project admins archive from the CLI).
- People who may propose see "New skill" on the Library and "Propose a
  change" on an item. The editor holds the slug and scope (new items only),
  name, description, the outside-chats switch, a note, and every file as text.
  It saves a draft or proposes; reviewers also publish from it, which saves a
  draft and publishes it.
- A proposal page shows its state, author, base version and round, what it
  changes in the metadata, and each file's line diff against its base version.
  Clicking a line comments on it; comments show under their line, and
  outdated ones under the file. Authors edit, submit and withdraw; reviewers
  publish and reject. A stale proposal says which version it must catch up
  with.
- The item page lists open proposals, and reviewers see Revert on older
  versions.
- The item page lists where the skill is pinned (installation and agent).
  Reviewers pin it to an agent picked from the installations' reported
  agents, and unpin it.
- A Running agents tab (`/org/library/directory`, `/p/<project>/library/directory`)
  lists the directory with each agent's machine, project, online state and
  whether it takes requests, and the command that asks it.
- The Library screens list the proposals waiting for review first.
- The widget editor holds each file in a tab (`widget.html`, `widget.json`,
  `example.json`, `widget.js`, `README.md`); a diagnostic switches to its
  file's tab. With `widget.js` the preview runs in a `sandbox="allow-scripts"`
  frame and shows the axe-core result (passed, or each violation with its
  impact and help, in PT-BR). Publishing from the editor runs the full audit
  first and stops on a fail or a thrown error; after the publish it stores
  the audit on the new version. Publish is offered for a widget with code
  only to org owners and admins; others see why and propose.
- A widget version with code shows its audit on the item page ("Acessibilidade
  do código", `#auditoria`): the stored result, or that pages refuse the
  version until it passes. Org owners and admins run it there and it is
  stored. Publishing a proposal from its page does not run the audit; the
  version then waits for one on its item page.
- The UI uses the same routes through `/api/console/library`, signed in with the
  session cookie.

## Audit

Every publish, restore and archive writes `audit_events` with actions
`library.<kind>.published`, `library.<kind>.restored` and
`library.<kind>.archived` (`<kind>` is `skill`, `agent`, `theme` or `widget`), the item as
target, and the version number and content hash in `after_json`. Proposals add
`library.<kind>.proposal_created`, `library.<kind>.proposal_updated`,
`library.<kind>.proposed`, `library.<kind>.proposal_withdrawn`,
`library.<kind>.proposal_rejected` and `library.<kind>.reverted`; pins add
`library.skill.pinned` and `library.skill.unpinned`; publishing a proposal
writes `library.<kind>.published` with its `proposalNumber`; theme pointers
write `library.theme.pointer.set`; storing a widget's audit writes
`library.widget.script_audited` with the version, status and script sha256. Comments are not audited.

## Related

- `console/mcp-bridges`: the protocol side of skills over MCP (methods,
  scope, cache hints, errors).
- `console/widgets`: theme and widget formats, compilers, contrast and the
  accessibility lint publish runs, and how pages render them.
