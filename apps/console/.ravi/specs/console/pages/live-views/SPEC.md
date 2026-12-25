---
id: console/pages/live-views
title: "Live views for Pages (the Console half)"
kind: feature
domain: console
capability: pages
feature: live-views
tags:
  - ravi-pages
  - bases
  - realtime
  - authorization
owners:
  - ravi-console
status: draft
normative: true
---

# Live views for Pages (the Console half)

## Intent

A Page that shows a Base through a view learns that the base changed in about a second instead of on its next poll. The
Console says "this base changed", the Worker passes it on, and the Page reads again through the view it already uses.
The Worker never sees a row, a value or a rule. This SPEC is the Console half: who may open a live socket, when the
Console tells the Worker, and what taking access away does to a socket. The Worker (a Durable Object per base) and the
Page runtime are separate changes; with `RAVI_PAGES_LIVE_EVENTS_ORIGIN` unset nothing is posted and Pages keep the poll
they have today.

## Open: `POST /api/internal/pages/live/open`

The Pages Worker calls it, with the Pages control token, before it opens a socket. Body: `host`, `viewId`, `pagesSession`,
optional `origin`. The Page names a **view**, never a base.

- The answer is the admission of `ravi.bases.views.version` through `admitPagesConnectorExec` (the same function
  `connectors/exec` runs), then the same view load for the same caller (`viewLiveTargetForCaller`, which is
  `loadViewForCaller(read)`). So a release that does not declare `ravi.bases.views.version`, a site that does not read the view, a guest or
  capture session, an expired or revoked session, a member removed since the session was issued, `console.bases` off for the organization, a
  view the person can not read and the exec rate ceilings each get the status and code `exec` gives.
- On success: `{ ok, baseId, viewId, siteId, userId, expiresAt, rowFiltered }`. `expiresAt` is the Pages session's fixed
  expiry (the Worker closes the socket then); `rowFiltered` says whether the view filters rows.
- An open counts against the exec ceilings and is audited (`pages.live.open.allowed` / `pages.live.open.denied`): a refusal is one event, named for open, written by the admission with the person when it knew them. Like `exec`, the rate ceiling answers `429` without an event.
- `viewId` must be a UUID, and the body an object with a `host`; anything else (a `null`, an array, a missing field) is `400 payload_invalid` before anything is read.

## Notices: Console to Worker

After a transaction commits, the Console posts one notice to `RAVI_PAGES_LIVE_EVENTS_ORIGIN` with
`Authorization: Bearer <Pages control token>`:

| Notice | Path | Body | When |
|---|---|---|---|
| changed | `/_ravi/live/internal/bases/<baseId>/changed` | `{ type: "changed", baseId }` | after every writer of base rows or schema |
| view.changed | same path | `{ type: "view.changed", baseId, viewId }` | after a view is edited or archived |
| user.revoked | `/_ravi/live/internal/users/<userId>/revoked` | `{ type: "user.revoked", userId }` | after access is taken away from a person |

- A notice is a hint: no row, no value, no time, no person beyond the one being revoked. A body is only the keys in the table.
- One notice per committed transaction: a batch of 500 rows is one `changed`. A replayed idempotent request, a write the base refused and a write that changed nothing post nothing: a preview (a type change or a delete without `confirm`), a delete of a property that is already deleted, a restore of one that is active, a row update that sends the stored values and body (the version stays), and an archive of a view that is already archived.
- Best effort, awaited for at most 500 ms (`PAGES_LIVE_PUBLISH_TIMEOUT_MS`), counted by the Console's own timer, so a transport that ignores its abort signal can not hold the write longer: a refusal, a network error or a timeout is logged
  with the failure class and dropped, never retried and never thrown. A write is never failed by its notice; the Page's own
  poll catches up.
- With the origin unset, not an http(s) URL, or no control token, nothing is posted. Plain `http:` is accepted only for `localhost`, `127.0.0.1` and `[::1]`: the control token does not cross a network in the clear. A redirect is a failure (`redirect: error`), so the token goes to the configured origin and nowhere else.

### Writers that post `changed`

The list is closed and a test (`live-writers.test.ts`) fails when it changes. Row writes: create (single or batch), update,
agent fill, agent rerun, archive and restore, purge. Schema writes: property create, update (which also migrates rows when
a type or `required` changes, the seventh row writer), delete, restore. Views: `view.changed` on update and on archive.
Not covered by this SPEC: base rename or archive, chart changes, subscription changes.

## Taking access away

Inside the same transaction as the change, the Console revokes the person's active Pages sessions
(`revokePagesSessionsForUser`: `status = revoked`, `revoked_at` set), and after the commit posts `user.revoked`:

- an organization member is removed (`console/members`, platform admin `removeAdminOrganizationMembership`): all their sessions in that organization;
- an active member's role is changed (`upsertConsoleOrganizationMember`, `upsertAdminOrganizationMembership`, and `createAdminOrganization` when it makes an active member of an existing organization its owner): all their sessions in that organization;
- a project member is removed or their project role is changed (`project-members`): their sessions of that project.

The next `exec` or `live/open` with a revoked session is `401`, whatever the Worker did with the socket. The audit event of a
removal carries how many Pages sessions went with it (`pagesSessions`). A removal of someone who is not a member, a role
change to the same role (through any of the routes above, the platform admin and the owner ensure included), a new organization and an add of someone new revoke nothing and post nothing. The revocation is a write to the database: it happens whether or not the notice transport is configured, so deploying this change ends the Pages sessions of the people it names even with `RAVI_PAGES_LIVE_EVENTS_ORIGIN` unset.

Not covered: moving a project to another organization (the session stops matching the site and a socket ends at the
session's fixed expiry), accepting an invite, signing in or linking a team to a project (none of them changes the role of an active member: a team link writes only over a membership that is not active), and editing or deleting the definition of an organization role (`authorization/role-admin.ts`) or changing a site's access: in those cases a socket keeps receiving `changed` until the session's fixed expiry. It learns that a base changed, never what; every read still goes through the view and is checked again.

Not measured here: the write latency (p99) with a Worker present. No Worker exists in this change; the 500 ms is a bound enforced and tested, not a measured p99. The measurement belongs to the Worker change.

## Rules

- The Console decides who may listen, at `open` and at every read through the view; the Worker never learns the policy of a view.
- The notice names a base, not a view's rows: a person with a socket on any view of a base learns when that base changed, not what changed (a known, accepted leak of timing; see WHY).
- No Console behavior depends on the Worker being reachable.
