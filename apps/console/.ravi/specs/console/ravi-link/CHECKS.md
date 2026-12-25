---
id: console/ravi-link
mode: checks
---

# Ravi Link / CHECKS

## Static Checks

- `ravi_actor_bindings` stores organization, installation, console user,
  contact, optional platform identity refs, status, and `linked_by` only.
- `ravi_link_requests` stores the token hash, never the raw token, and the
  email hint only as a keyed hash.
- Active uniqueness is `(installation_id, contact_id)`; pending request
  uniqueness is `(installation_id, contact_id) WHERE status = 'pending'`.
- `POST /api/cli/link` answers `410 LINK_APPROVAL_REQUIRED` for any
  authenticated CLI session, before reading the body, so old CLI builds with a
  local installation id get the update signal. Its audit is best effort; no
  code path writes a binding for the CLI session user.
- Bindings are written only in `approveRaviLinkRequest`, with
  `console_user_id = linked_by = approver`.
- Every `/api/cli/link*` handler is pinned to `auth.localInstallation.id`.
- `/link/[token]` performs no writes; approve/deny/revoke routes accept only
  `Sec-Fetch-Site: same-origin`, or, without that header, a Console `Origin`.
  A same-origin post with `Origin: null` is accepted (`ravi-link-web.test.ts`).
- Audit metadata never holds tokens or emails.

## Contract Checks

```bash
bun test src/server/console/ravi-link.test.ts src/server/console/ravi-link-requests.test.ts src/server/console/ravi-link-web.test.ts src/server/cli/errors.test.ts
```

Expected:

- the direct POST is closed and audited;
- another installation id is `INSTALLATION_MISMATCH`; an unknown session
  installation is `LOCAL_INSTALLATION_MISSING`;
- a request binds the approver, never the operator;
- a reused, replaced or cancelled link is `LINK_REQUEST_USED`; an expired one
  is `LINK_REQUEST_EXPIRED` and is persisted as expired;
- outsiders get `NOT_MEMBER`; impersonation or an email hint mismatch gets
  `LINK_USER_MISMATCH`;
- a contact bound to someone else is `CONFLICT` and the request stays pending;
- asking again while pending rotates the link; already linked writes nothing;
- the page view changes nothing;
- the installation and the bound user can revoke; nobody else can;
- an approved binding creates no `agent_connector_grants` row and, by itself,
  lets no agent use that person's connectors
  (`console/connectors/personal-connections`).

## Person Of The Turn

`bun test src/server/cli/actor.test.ts` covers: no header changes nothing; a
linked member acts with the lesser role and the executor kept; reads write no
audit; a write with no binding or a binding the person did not approve is
refused with `ACTOR_NOT_LINKED`, a non-member with `PROJECT_ACCESS_DENIED`, a
malformed contact with `PAYLOAD_INVALID` (no lookup), each recording
`cli.actor.denied`; a read (GET, or a POST marked `access: "read"`) with no
binding, an unapproved binding, a non-member or a malformed contact is refused
with the same error and `cli.actor.denied`, never served as the executor,
while a linked member reads as themselves without audit; the owner's own
contact delegates nothing.

- MUST: an executor whose organization role does not open every project
  (`viewer`, `billing`) is refused with `PROJECT_ACCESS_DENIED`, reason
  `executor_project_scoped`, recording `cli.actor.denied`, reads included and
  whatever the person's role (checked before the role pair).
- MUST: a `billing` person under a `developer` executor is refused with
  `PROJECT_ACCESS_DENIED`, reason `role_incomparable`, recording
  `cli.actor.denied`; a `billing` person under an `owner` or `admin` executor
  acts as `billing`; `lesserRole` treats inherited object keys
  (`constructor`, `toString`) as unknown roles.

## Database Check

`drizzle/0047_ravi_link_requests.sql` applied on top of the previous schema
must produce the same schema as `drizzle-kit push` of `schema.ts`.

## Browser Smoke

1. In a chat routed to a logged-in installation, run `ravi link` as the agent.
2. The author receives a DM with a link; nothing is printed in the channel.
3. Open it signed in as that person: the page names the channel kind,
   installation and organization. Approve.
4. The chat confirms in the DM and in the original thread.
5. Open the same link again: "This link was already used".
6. `/link` lists the chat account; Unlink removes it.
