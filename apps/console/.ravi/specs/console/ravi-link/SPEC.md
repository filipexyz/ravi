---
id: console/ravi-link
title: "Ravi Link Actor Bindings"
kind: capability
domain: console
capability: ravi-link
tags:
  - ravi-link
  - actor-bindings
  - cli
  - identity
  - ravi-control
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - src/app/api/cli/link
  - src/app/api/console/link
  - src/app/link
  - src/server/cli/actor.ts
  - src/server/cli/auth.ts
  - src/server/console/ravi-link.ts
  - src/server/console/ravi-link-requests.ts
  - src/server/console/ravi-link-web.ts
  - src/server/db/schema.ts
---

# Ravi Link Actor Bindings

## Intent

`ravi link` binds the person who wrote a chat message (a local Ravi contact on
one installation) to that same person's Console user, so the identity chain is
one: chat account -> Console user -> Pages viewer -> Ravi session. Later turns
use this binding to act as that user (Console identity and access). A binding
grants no connector access by itself: connectors use it only as defined in
`console/connectors/personal-connections` (the owner's own DM in "Only when I
ask", and per-agent consent by that person in "The person asking").

Console is the source of truth for the binding. The binding is written only
after the person approves it in the browser while signed in to Console. There
is no manual mapping between Slack, WhatsApp, Pages and Ravi.

This capability materializes `ravi_actor_bindings` from `console/ravi-control`.
It is identity binding only.

## Why The Approval Step Exists

v1 accepted `POST /api/cli/link` from the installation's CLI session and bound
the turn's contact to the CLI session user, which is the operator who ran
`ravi login`. In a shared channel that bound any author to the operator's
Console account. v2 closes that endpoint (`410 LINK_APPROVAL_REQUIRED`): the
installation can only ask; the person approves.

## Flow

1. Someone writes in a channel, thread or DM; the agent runs `ravi link` in
   that turn. The local daemon resolves the requester from the message author
   only (never the channel, never a flag).
2. The daemon calls `POST /api/cli/link/requests` with that contact. If the
   contact already has an active binding on this installation, Console answers
   `already_linked` and writes nothing.
3. Otherwise Console creates a single-use link request and returns an approve
   URL `<console>/link/<token>`. The daemon DMs it to the author and never
   prints it.
4. The author opens it, signs in (WorkOS), sees what is being linked and
   approves or answers "This wasn't me".
5. Approval writes the binding for the approver in one transaction and audits
   it. The daemon polls `GET /api/cli/link/requests/:id`, caches the binding
   and confirms in the DM and in the original thread.
6. Pages viewer assertions carry `sub = users.id`, the same id as the binding's
   `console_user_id`, so the installation resolves the Pages viewer to the same
   contact. The Pages bridge opening that user's Ravi session is
   `console/pages/app-gateway` (later scope).

## Security Contract

- The approve link is single-use, expires 10 minutes after creation and has a
  fixed audience: the raw token is valid only for `POST /api/console/link/approve`
  and `POST /api/console/link/deny`, and it is bound to one
  (installation, organization, contact).
- Console stores only `hashToken("ravi-link-request:" + token)`. The raw token
  never reaches audit events, logs or CLI responses other than the
  `approveUrl` handed to the daemon, which sends it only to the author's DM.
- Asking again while a request is pending cancels it (`failure_reason =
  rotated`) and creates a new one: one pending request per
  (installation, contact).
- Nobody can start a link for someone else: the CLI endpoint takes no target
  user, and the binding's `console_user_id` is always the approver.
- "Different user" fails with `LINK_USER_MISMATCH`: an impersonated Console
  session, or a request carrying an email hint (the chat account's email, when
  the channel exposes it) that does not match the approver's verified email.
  The hint is stored only as `HMAC-SHA256(RAVI_CLI_ACCESS_TOKEN_SECRET,
  "ravi-link-email:" + lower(trim(email)))`. Without a hint, delivery to the
  author's DM is the possession proof.
- The browser receives no Ravi credentials, context or source access. The link
  page shows only the requester display name, channel kind, installation name
  and organization name.
- Opening `/link/<token>` changes nothing (chat apps fetch links to build
  previews). Only the POST buttons act. The POST routes accept a browser-set
  `Sec-Fetch-Site: same-origin` and refuse any other value; only when that
  header is absent does an `Origin` equal to the Console origin decide (a
  missing or `null` Origin is rejected). The page uses referrer policy
  `same-origin`, so the token never reaches other sites in `Referer`.
- Every failure is audited and shown with fixed copy that never echoes emails,
  contact ids or other users.

## Product Boundary

- Console stores Ravi-owned ids: `organization_id`, `installation_id`,
  `console_user_id`, `contact_id`, optional platform identity refs, status,
  and audit.
- Console MUST NOT store third-party OAuth tokens, refresh tokens, provider
  secrets, or connector credentials for this flow.
- The binding is OS-agnostic.
- `ravi login` / local CLI enrollment remains `console/auth/local-ravi-link`.
  The CLI endpoints consume an already-authenticated CLI session.

## Data Model

```text
ravi_actor_bindings
  id
  installation_id             -- FK local_installations
  organization_id             -- FK organizations; must match installation
  console_user_id             -- FK users; the approver
  contact_id                  -- local Ravi contact id
  platform_identities_json    -- optional safe refs; never tokens
  status                      -- active | revoked
  linked_by                   -- FK users; the approver
  linked_at
  revoked_at
  created_at, updated_at

ravi_link_requests
  id
  token_hash                  -- unique; hashToken("ravi-link-request:" + token)
  installation_id             -- FK local_installations (cascade)
  organization_id             -- FK organizations (cascade)
  requested_by_user_id        -- FK users (set null); CLI session user, audit only
  cli_session_id              -- FK cli_sessions (set null)
  contact_id
  platform_identities_json    -- same sanitizer as bindings
  requester_display_name      -- <= 80 chars, display only
  expected_email_hash         -- optional keyed hash (see Security Contract)
  status                      -- pending | approved | denied | expired | cancelled
  expires_at                  -- created + 10 minutes
  approved_by_user_id, approved_at, denied_at, cancelled_at
  binding_id                  -- FK ravi_actor_bindings (set null)
  failure_reason              -- safe code: rotated | cancelled | denied | expired
  created_at, updated_at
```

Indexes: unique `token_hash`; partial unique `(installation_id, contact_id)
WHERE status = 'pending'`; `(installation_id, status)`; `(expires_at)`.
Migration: `drizzle/0047_ravi_link_requests.sql`.

## Uniqueness

- One active binding per `(installation_id, contact_id)`, enforced by a partial
  unique index. A conflict MUST fail with `CONFLICT` and MUST NOT overwrite.
- One Console user MAY link many contacts on the same installation.
- Revoked rows do not block a later link. Approving for the same
  `(installation_id, contact_id, console_user_id)` reactivates the latest
  revoked row.

## Installation Pinning

Every `/api/cli/link*` call acts on the CLI session's own installation
(`auth.localInstallation.id`). The CLI SHOULD NOT send `installationId`. When
it does and it differs, Console answers `403 INSTALLATION_MISMATCH`. An unknown
session installation is `404 LOCAL_INSTALLATION_MISSING` (v1 answered
`400 PAYLOAD_INVALID "Unknown installation."`, which is what `ravi link`
users saw when the OSS sent its own locally generated installation id).
`organizationId`, when sent, must equal the installation's organization
(`409 INSTALLATION_ORG_MISMATCH`). The caller's membership in that
organization must be active (`403 NOT_MEMBER`); a revoked installation is
`403 INSTALLATION_REVOKED`.

## API Surface

### CLI (bearer CLI session)

```text
POST   /api/cli/link/requests
GET    /api/cli/link/requests/:requestId
DELETE /api/cli/link/requests/:requestId
GET    /api/cli/link                    -- resolve
DELETE /api/cli/link                    -- revoke
POST   /api/cli/link/unlink             -- revoke
POST   /api/cli/link                    -- closed: 410 LINK_APPROVAL_REQUIRED
```

#### POST `/api/cli/link/requests`

```text
body (strict; snake_case aliases accepted):
  contactId               string, required (<= 256, control chars stripped)
  platformIdentities?     object (safe refs: channel, accountId, platformUserId, platformIdentityId)
  requester?              { displayName?: string }
  expectedEmail?          string (chat account email hint)
  installationId?         must equal the session installation
  organizationId?         must equal the installation organization

200 { version: 1, status: "already_linked", binding: ActorBinding }   -- no state written
201 { version: 1, status: "pending",
      request: { id, status: "pending", expiresAt },
      approveUrl: "<console origin>/link/<token>" }
```

More than 5 requests for the same (installation, contact) in 10 minutes is
`429 RATE_LIMITED`. Audit: `ravi_link.request.created` (ids and
`emailHint: boolean` only).

#### GET `/api/cli/link/requests/:requestId`

```text
200 { version: 1,
      request: { id, status, expiresAt, approvedAt?, failureReason? },
      binding?: ActorBinding }       -- only when approved and still active
```

A pending request past `expires_at` is persisted and reported as `expired`. A
request of another installation, or an unknown id, is `404 NOT_FOUND`.

#### DELETE `/api/cli/link/requests/:requestId`

Pending becomes `cancelled` (audit `ravi_link.request.cancelled`). Terminal
states are returned unchanged. `200 { version: 1, request }`.

#### GET `/api/cli/link`

Query `contactId` and/or `consoleUserId` (at least one; missing both is
`PAYLOAD_INVALID`), always on the session installation:

- `contactId`: `{ version: 1, binding: ActorBinding | null }`
- `consoleUserId`: `{ version: 1, bindings: ActorBinding[] }`
- both: the binding for that pair or `null`

#### DELETE `/api/cli/link` and POST `/api/cli/link/unlink`

Body or query `contactId` or `bindingId` (missing both is `CONTACT_REQUIRED`).
Revokes the binding when it belongs to the session installation, whoever the
bound user is: revoking only removes access, and the daemon calls this when the
person runs `ravi unlink` in their own turn. Bindings of other installations
stay invisible (`binding: null`). Idempotent. Audit
`ravi_link.binding.revoked` with `scope: "self" | "installation"`.

### Browser (WorkOS session)

```text
GET  /link/:token                           -- approval page, read-only
POST /api/console/link/approve              -- form: token
POST /api/console/link/deny                 -- form: token
GET  /link                                  -- the signed-in user's linked chat accounts
POST /api/console/link/bindings/:id/revoke  -- self-only revoke
```

Page states: pending (approve / This wasn't me), approved (by this user),
used, expired, invalid, not a member, wrong account. POSTs answer `303` back
to the page, with `?error=<CODE>` on failure.

Approve runs in one transaction with the request row locked:

1. unknown token -> `LINK_REQUEST_INVALID`;
2. status `expired` -> `LINK_REQUEST_EXPIRED`; other non-pending -> `LINK_REQUEST_USED`;
3. `expires_at <= now` -> mark `expired`, `LINK_REQUEST_EXPIRED`;
4. approver not an active member of the request organization -> `NOT_MEMBER`;
5. impersonated session, or email hint not matching a verified email ->
   `LINK_USER_MISMATCH`;
6. installation revoked -> `INSTALLATION_REVOKED`;
7. active binding of another user for the contact -> `CONFLICT` (request stays
   pending); same user -> reuse;
8. insert or reactivate the binding (`console_user_id = linked_by = approver`);
9. conditional update `pending -> approved` with `binding_id`; losing a race
   rolls back and is `LINK_REQUEST_USED`.

Deny: pending -> `denied` by any active member of the organization.

### ActorBinding

```text
id, installationId, organizationId, consoleUserId, contactId,
platformIdentities, status, linkedBy, linkedAt, revokedAt, createdAt, updatedAt
```

## Acting As The Person Of The Turn

Every CLI request runs with the installation's `ravi login` session (the
executor). When the agent turn running the CLI was written by someone other
than the operator, the daemon sends that person's local contact in
`x-ravi-actor-contact` (taken from its own record of the turn, never from a
value the agent's shell sets). `authenticateCliRequest` then acts as the bound
person, so Pages publishes, Bases rows and audit credit the person:

- The binding MUST be active (`status=active`, `revoked_at` null) for the
  session's installation and organization, and approved by that same person
  (`linked_by = console_user_id`).
- The person MUST be an active user with an active membership in the
  session's organization, which owns every project the session reaches.
- `user` and `membership` become the person's; the role is the lesser of the
  executor's and the person's, so a turn never does more than either may.
  `owner > admin > developer > viewer` is a chain; `billing` is below only
  `owner` and `admin`, and has no lesser role beside `developer` or `viewer`
  (each opens features the other does not), so such a pair is refused
  (`role_incomparable`) instead of acting with either role. An unknown role
  loses. The executor's role MUST open every project of the organization
  (`owner`, `admin`, `developer`): project lookups run as the person, so an
  executor without org-wide reach (`viewer`, `billing`) is refused
  (`executor_project_scoped`). The token's scopes, installation and CLI
  session stay the executor's, and `delegation.executor` keeps the
  executor's user and membership.
- Residual, admin level: the lesser role bounds organization roles and project
  read/write reach, but project-level roles still come from the person's own
  project memberships, so an explicit `project_admin` of the person can act
  above a `developer` executor. It is resolved at the single access decision
  point (`console/authorization`), where a delegated decision is the AND of
  the executor's and the person's decisions.
- No header (the operator's own turn, the terminal, background work, or a
  turn the daemon could not attribute) changes nothing: the executor acts.
  The operator's own contact also leaves the executor.
- When a header names someone and any check fails, the request is refused
  before it runs, reads (GET, HEAD, OPTIONS, or a POST the route marks
  `access: "read"`) exactly like writes. The `ravi login` session
  authenticates the installation; it never lends its owner's permissions to
  someone else's turn, so a named person is never served as the executor:
  `ACTOR_NOT_LINKED` (403, "send them `ravi link`") for `not_linked` and
  `not_approved_by_person`, `PROJECT_ACCESS_DENIED` (403) for `not_member`,
  `role_incomparable` and `executor_project_scoped`, `PAYLOAD_INVALID` (400)
  for `invalid_contact`. A write is never credited to
  the executor on someone else's behalf, and never falls back to any other
  member.
- Every write records both identities: `cli.actor.delegated` (actorType
  `agent`, actorId the executor, target the person; metadata executor and
  person ids and roles, effective role, contact, binding, installation, CLI
  session, method, path), or, for a refused write, `cli.actor.denied`
  (actorType `agent`, the executor; metadata the reason
  `invalid_contact | not_linked | not_approved_by_person | not_member |
  role_incomparable | executor_project_scoped`). They
  share `request_id` with the write's own audit, ledger and publish rows. Both use
  actorType `agent` so usage metrics, which count `user` and `cli`, do not
  count them as activity.
- Routes about the installation itself, or with their own actor model, pass
  `actor: "executor"` and ignore the header: `/api/cli/me`,
  `/api/cli/installations`, logout, `link/**`,
  `access/**` (body `actor`), Knowledge (`X-Ravi-Exec-Context`), connectors
  connect, MCP, inbox, watches, sync, runtime traces, internal control and
  viewer assertion audiences.

## Error Codes

| Code | HTTP | When |
| --- | --- | --- |
| `CONTACT_REQUIRED` | 400 | contact missing or empty |
| `PAYLOAD_INVALID` | 400 | invalid JSON, unknown fields, bad email hint, secret-like identity keys |
| `LOCAL_INSTALLATION_MISSING` | 404 | the CLI session's installation is not registered |
| `INSTALLATION_MISMATCH` | 403 | a call names an installation other than the session's |
| `INSTALLATION_ORG_MISMATCH` | 409 | `organizationId` does not match the installation |
| `INSTALLATION_REVOKED` | 403 | installation revoked |
| `NOT_MEMBER` | 403 | caller or approver is not an active member |
| `LINK_APPROVAL_REQUIRED` | 410 | direct `POST /api/cli/link` |
| `RATE_LIMITED` | 429 | too many requests for one contact |
| `NOT_FOUND` | 404 | request or binding not visible to the caller |
| `LINK_REQUEST_INVALID` | 404 | unknown or malformed token |
| `LINK_REQUEST_EXPIRED` | 410 | link expired |
| `LINK_REQUEST_USED` | 409 | link already approved, denied or replaced |
| `LINK_USER_MISMATCH` | 403 | approver is not the chat account's owner (see Security Contract) |
| `CONFLICT` | 409 | contact actively bound to another Console user |

## Audit

`ravi_link.request.created | cancelled | rate_limited` (actorType `cli`),
`ravi_link.request.approved | denied | rejected` (actorType `user`, or
`anonymous` in local dev), `ravi_link.binding.created | reactivated` (approver,
metadata `viaRequestId`), `ravi_link.binding.revoked` (`cli` or `user`),
`ravi_link.binding.denied` (`cli`). Metadata holds ids and reason codes only:
never tokens, emails or raw provider payloads.

## Failure And Revoke Semantics

- Unlink sets `status=revoked` and `revoked_at`; rows are never deleted.
- Revoking a local installation cascades bindings and requests.
- A revoked binding is never returned by resolve. The installation re-checks
  its cached bindings periodically and drops revoked ones.
- Workers MUST treat a missing or revoked binding as "no user scope" and MUST
  NOT fall back to another member.

## Out Of Scope

- `ravi link` started from a Page, and the Pages bridge opening the user's Ravi
  session (`console/pages/app-gateway`).
- Connector use by the linked person: `console/connectors/personal-connections`.
  Bindings created before or after it get no connector access without that
  person's consent per agent and installation.
- Admin-on-behalf-of linking.

## Acceptance Criteria

- `ravi link` in a channel or thread DMs the author; nobody else can start a
  link for that person.
- After approval the same person is recognized in Pages and in Ravi.
- Repeating the command says the link already exists and writes nothing.
- An expired link, a different user, or a reused link fails with a safe reason.
- The binding is audited and revocable (`ravi unlink`, `/link`).
