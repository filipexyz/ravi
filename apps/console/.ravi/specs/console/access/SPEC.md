---
id: console/access
title: "Invites and Per-Person Access"
kind: capability
domain: console
capability: access
tags:
  - access
  - invites
  - sharing
  - pages
  - authorization
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - src/server/console/access
  - src/app/invite
  - src/app/api/console/invites
  - src/app/api/cli/access
  - src/app/access
  - src/server/console/pages/cli-read.ts
  - src/server/console/pages/auth.ts
  - src/server/console/pages/resolve.ts
  - src/app/api/pages/auth/start
  - src/server/db/schema.ts
---

# Invites and Per-Person Access

## Intent

Two light ways to let someone in without the admin endpoint:

1. **Organization invite.** An owner or admin creates a single-use link for one
   email and one role. Whoever opens it signed in with that verified email joins
   the organization with that role.
2. **Per-person Pages access.** Someone who can publish to a project gives one
   person, by email, access to one private page (route) or one whole Pages site.
   That person sees only what they were given.

## Organization Invites

- Table `organization_invites`. The raw token (`rvinv_` + 32 random bytes,
  base64url) is returned once, inside the invite URL, to whoever created it.
  Only `sha256("ravi-org-invite:" + token)` is stored.
- Invites last 7 days (`ORGANIZATION_INVITE_TTL_MS`). One pending invite per
  organization and email: creating another revokes the previous link.
- Only `owner` and `admin` create, list and revoke invites. Only an `owner` may
  invite an `owner`. Inviting an active member fails with `already_member`.
- `GET /invite/<token>` changes nothing (chat apps prefetch links). Only
  `POST /api/console/invites/accept` accepts, and it MUST pass the same-origin
  check used by `ravi link` (`Sec-Fetch-Site: same-origin`, Origin fallback).
- Accepting requires the signed-in WorkOS user's email to be verified and equal
  (case-insensitive) to the invited email. Impersonated and anonymous sessions
  never accept. Mismatches are audited as `organization_invite.accept_refused`.
- Accepting is single use and atomic: the invite flips `pending -> accepted`
  and the membership is upserted `active` with the invited role in one
  transaction. An already active membership keeps its role.
- Ravi does not email the link in v1; the Console shows it to copy. Agents get
  it from the CLI (see "CLI Contract").

## Per-Person Pages Access

- Table `access_grants` stores relation tuples in the OpenFGA shape
  (`object_type:object_id#relation@subject_type:subject_id`), with attribution
  (`created_by_*`), an optional `reason`, an optional `expires_at` and
  revocation (`revoked_*`). `page_site_id` scopes every Pages tuple so deleting
  the site deletes its grants; `meeting_bot_id` does the same for meeting
  tuples (see `console/meetings`, "Sharing and reading across
  organizations"). A check constraint requires `page_site_id` for
  `page_site`/`page_route` tuples and `meeting_bot_id` for `meeting` tuples.
  The model:

  ```text
  type user
  type page_site
    relations
      define viewer: [user]
  type page_route
    relations
      define site: [page_site]
      define viewer: [user] or viewer from site
  type meeting
    relations
      define viewer: [user]
  ```

- `canUserViewPagesRoute` is the single check: an unrevoked, unexpired
  `viewer` tuple for the route or its site, for an `active` user.
- Who shares: anyone with `write` on the site's project (org `owner`, `admin`,
  `developer`, or project `project_admin`/`developer`). Grants for a new email
  create a stub user that the person claims at first sign-in (see
  `console/auth`, verified email required).
- Sharing the same object with the same person again updates that grant (expiry,
  reason) instead of creating a second one. Expiry, when given, is in the
  future and at most 365 days out.
- Grants apply only to effective visibility `private` and `protected_link`.
  Public pages need none; password pages keep their password.

### What a person with access gets

A grant is never organization membership. A person admitted by a grant:

- sees the granted route (or every private route of a granted site) and the
  assets of that route;
- gets no Pages bar (`toolbar`), no Page Chat, no Pages connectors, no live
  Bases data and no Console workspace for that organization, because every
  one of those keeps calling `verifyPagesSessionForSite`, which requires an
  active membership and project read;
- sees the pages shared with them on the Console home when they have no
  organization ("Shared with you").

### Sign-in

`GET /api/pages/auth/start` first runs the member path. Only when it fails with
`workspace_selection_required`, `org_forbidden` or `project_forbidden` does it
try `createPagesGuestClaimCode`, which issues a claim code only when the
requested path matches a private route of the live release that the person was
given (alone or through its site). Matching the route at sign-in keeps the
Worker from looping between resolve and auth start on pages the person lacks.
Without such a grant, the original member denial is returned unchanged.

### Resolve

Resolve keeps checking members first. When the member check fails on a
`private` or `protected_link` route and a Pages session is present, it calls
`verifyPagesGuestSessionForRoute` for that route. The guest check reuses the
session scope rules (host, site, org, project, expiry, revocation) quietly,
because the member check already audited them, and requires a human-viewer
session.

## Access Requests

Someone who lacks access asks for it; whoever can share the page approves.

- Table `access_requests`: the resource organization, project, Pages site,
  the requested path (and its route when one matches), the requester user, an
  optional message (at most 500 characters, plain text), `via` (`page` for the
  denied page, `cli` for an agent), the CLI installation and agent when `via`
  is `cli`, and the decision (`pending -> approved | denied | cancelled`, who
  decided, when, and the resulting grant). Pending requests expire after 30
  days. One pending request per site, path and requester: asking again
  refreshes the message and returns the same request.
- Rate limit: at most 20 requests per requester per 24 hours.
- The approval link is `https://console.ravi.bot/access/requests/<id>` and MAY
  be forwarded to anyone: opening it changes nothing, and it shows the request
  only to its requester and to people who can share the site (`write` on its
  project). Everyone else signed in sees that only the page's managers can
  approve, without the page, the requester or the organization name.
- Approving is a same-origin POST by someone with `write` on the project. It
  creates the grant (`sharePagesAccess`, the route when the request matched a
  route, or the whole site when the approver picks it) attributed to the
  approver, with the request message as `reason`. Denying records the decision.
- A new request records an Agent Inbox item in the resource organization
  (`category: "pages"`, `eventType: "pages.access.requested"`,
  `severity: "action_required"`, `sensitivity: "customer_data"`) with the
  request id, site, path and approval link, so that organization's agents can
  tell its admins. An approved `via: cli` request records
  `pages.access.approved` in the requester's CLI organization, targeted at the
  requesting installation, so the agent can retry in the same conversation.
- The Pages "Access denied" screen links a signed-in person to
  `/access/request?returnTo=<page URL>` ("Pedir acesso"). That form (message
  field) posts to `POST /api/console/access/requests/create` (same-origin
  check) and redirects to the forwardable link.
- A requester who already has access gets `already_allowed` and no request.

## CLI Contract

Agents share, invite and ask through `ravi login` CLI sessions. Every route is
JSON over `POST` unless noted and answers with the CLI error envelope
(`src/server/cli/errors.ts`) on failure.

Scopes: reads need `console.projects.read`; `pages/share`, `pages/unshare`
also need `artifacts.publish`; invites and requests need
`console.projects.read`. The role checks below are the real gate, so existing
CLI sessions keep working without a new `ravi login`.

### Who acts

The body MAY carry `actor: { contactId }`, the contact who wrote the chat turn.
The Console resolves it through the caller installation's active `ravi link`
binding (`ravi_actor_bindings`); with no binding it answers
`403 ACTOR_NOT_LINKED` and the agent sends the person `ravi link`. With a
binding, the acting user is the bound Console user and:

- writes in the CLI session's organization (share, unshare, invites) require
  BOTH the CLI session user and the acting user to pass the role check, so an
  agent never does more than its operator could;
- an access request is made in the acting user's name.

Without `actor`, the CLI session user acts (terminal, the operator's own
turns, routines).

### Routes

| Route | Body | Answer |
| --- | --- | --- |
| `POST /api/cli/access/pages/share` | `url`, `email`, `site?` (whole site), `expiresAt?`, `reason?`, `actor?` | `201` or `200` `{ created, userCreated, grant }` |
| `POST /api/cli/access/pages/unshare` | `url` + `email` + `site?`, or `grantId`; `actor?` | `{ revoked }` |
| `POST /api/cli/access/pages/access` | `url`, `actor?` | `{ site: { id, host }, grants }` |
| `POST /api/cli/access/invites/create` | `email`, `role?`, `reason?`, `actor?` | `201 { invite, url }` |
| `GET /api/cli/access/invites` | none | `{ invites }` (pending only) |
| `POST /api/cli/access/invites/revoke` | `inviteId`, `actor?` | `{ revoked }` |
| `POST /api/cli/access/requests/create` | `url`, `message?`, `agent?: { id, name? }`, `actor?` | `201` or `200` `{ request }`, or `200 { status: "already_allowed", url }` |
| `GET /api/cli/access/requests/<id>` | none | `{ request }` |

`url` is a Ravi Page URL (`https://<host>/<path>`, default or custom domain).
`site: true` targets the whole site; otherwise the URL's path MUST match a
route of the live release (`route_not_found`). `grant` is `AccessGrantSummary`
(`id, email, name, userId, scope: route|site, routeId, routePath, url,
expiresAt, createdAt, createdBy`). `request` is `{ id, status, url, path, host,
createdAt, expiresAt, decidedAt }` and never names who decided. A request is
readable only by the installation that made it or its requester.

Error codes: `PAYLOAD_INVALID` (400), `ACTOR_NOT_LINKED` (403),
`PROJECT_ACCESS_DENIED` (403, the caller or actor lacks the role),
`ORG_ACCESS_DENIED` (403, the page belongs to another organization, for share,
unshare and access), `NOT_FOUND` (404: no such page, route, grant, invite or
request), `CONFLICT` (409, `already_member`), `RATE_LIMITED` (429).

### Reading across organizations

`POST /api/cli/pages/read` checks a private Page in another organization with
the CLI user's own membership there, when they have one, and with their grants
otherwise. `org_forbidden` remains only when neither admits them.

## Audit

`organization_invite.created|revoked|accepted|accept_refused`,
`organization_member.added` (with `inviteId`), `access_grant.created|updated|revoked`,
`access_request.created|approved|denied`, every one of them with `via` and,
for agents, the installation, agent and acting user,
`user.created_stub`, and the Pages `pages.private_auth.denied` /
`pages.private_route.allowed|denied` events with reasons `no_access_grant` and
`access_grant_allowed`.

## Not In This Phase

- Agents reading private Pages of another organization for the person asking
  in chat (consent per agent and organization, the per-organization setting
  for outside agents: phase 3b).
- Groups, custom roles and conditions (phase 5 of the study).
- Email delivery of invites and request notices.
- Grants on Bases views.
