---
id: console/connectors/personal-connections
title: "Personal Connections"
kind: feature
domain: console
capability: connectors
feature: personal-connections
tags:
  - connectors
  - oauth
  - identity
  - approvals
  - ravi-link
  - security
  - cli
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - workers/connectors/src
  - src/app/api/internal/connectors
  - src/app/api/cli/connectors
  - src/app/(console)/connectors
  - src/features/connectors
  - src/server/console/members.ts
  - src/server/db/schema.ts
  - drizzle/0050_personal_connections.sql
---

# Personal Connections

## Intent

A connection belongs to a person. Ravi decides, on every use, whether that use
may reach the account. This spec defines who owns a connection, how it is
created (an identity-bound connect link), who may use it and as whom (three
modes), which tools run without asking, how writes are approved, and how
access ends.

It refines `console/connectors` (vault, OAuth mechanics, proxy, Worker) and
`console/provider-connections` (domain model). When they conflict, the more
restrictive rule wins. Luís approved the model on 2026-10-10 (decisions 1-12 of
the study Doc "Conectores no Ravi: estudo de mercado e novo modelo").

## Vocabulary

- **Connector**: a catalog entry. Today only `google` (Gmail + Calendar).
- **Connection**: one external account of one person (`scope_kind = 'user'`)
  or, in phase 4, of the organization (`scope_kind = 'organization'`). People
  see it by the account email (`external_account_login`). A person MAY have
  several connections for the same connector.
- **Use**: who may use a connection, as whom, and where. Every use runs in one
  of three modes (see "Modes").

## Ownership

- A user connection has `user_id` = its owner, `project_id` NULL,
  `managed_by_user_id` NULL. Only the owner lists, shows, renames, reconnects,
  sets defaults on, changes tool policies of, and disconnects it. An org
  owner/admin MAY also revoke it from the members' connections list.
- An organization connection (phase 4) has `user_id` NULL, `project_id` NULL
  and `managed_by_user_id` = the member who manages it.
- A connection MUST NOT belong to a project. Deleting or archiving a project
  MUST NOT change any connection. No connector surface (CLI, Console, Worker
  response) shows a project for a connection.
- GitHub stays a project installation (`provider = 'github'`,
  `scope_kind = 'project'`, `project_id` required), managed under the
  project's settings, Integrations (`console/github`). Connector lists,
  defaults, usage and the
  `/connectors` screen MUST NOT return GitHub rows; the Worker filters them,
  not only the UI.
- Google identity: `external_account_id` = the Google `sub`,
  `external_account_login` = the account email. `metadata_json.googleSub`
  always carries the sub, including on a legacy duplicate row that cannot take
  `external_account_id` (it also stores `metadata_json.duplicateOf`).
- One live row per account: at most one live user row per
  (organization, user, provider, sub) and one live organization row per
  (organization, provider, sub). Live statuses: `active`, `degraded`,
  `suspended`, `revoke_pending`. History statuses: `revoked_by_user`,
  `revoked_by_operator`, `revoked_by_provider`, `tampered`.
- "Make default": at most one `is_default` user row per
  (organization, user, provider). The CLI uses it when no `--connector` is
  given; without one it uses the newest active row for the provider.

Migration `0050_personal_connections` reclassified every non-GitHub
`scope_kind = 'project'` row to `scope_kind = 'user'`, `project_id = NULL`,
`metadata_json.legacyProjectId = <old project>`, keeping ids so
`--connector <id>` keeps working. `legacyProjectId` MUST NOT be exposed by any
API, except as the `projectId` value of CLI list and show items (see "Lists
And Identity Backfill"). The schema in `src/server/db/schema.ts` is the code
truth for columns, CHECKs and indexes.

## Modes

| Mode | UI label | Account used | Phase |
| --- | --- | --- | --- |
| `owner` | Only when I ask | the owner's connection, only for the owner's own requests | default; only mode until phase 3 |
| `person_asking` | The person asking | the speaker's own connection, after the speaker consents for that agent | 3 |
| `shared` | Shared account | an organization connection with restricted tools, only on chosen agents and conversations | 4 |

`owner` serves only: the owner in the terminal, the owner in their own DM (a
contact linked by `ravi link` to the same Console user as the installation's
CLI session), and routines the owner owns. Anyone else gets a clear refusal.

Who decides what:

| Decision | Who |
| --- | --- |
| Connect, rename, make default, reconnect, allow writing, disconnect | the account owner |
| Tool policy of a connection, within the admin ceiling | the account owner (managing member for organization rows) |
| Approve or deny a pending write | the account owner; for organization rows the managing member, or an org owner/admin when there is none |
| The mode of an agent on an installation (`owner`, `person_asking`, `shared`) | the installation operator, locally (`ravi connectors mode`, braked when it expands) |
| Consent for an agent on an installation to use my account (`person_asking`) | the account owner, per agent and installation |
| Which agents and conversations use a shared account | the managing member, or an org owner/admin |
| Connect a new organization account | an org owner or admin |
| Reconnect, tool policy and disconnect of an organization account | its managing member (any role), or an org owner/admin |
| Google enabled, writes allowed, tool ceilings, shared allowed, change owner, revoke a member's connection | an org owner or admin |
| Revoke installation | the installation owner or an org owner/admin |
| Who a routine runs as | fixed when the routine is created (see "Routines") |

## Connect Link

The connect flow is bound to the person who started it. A link opened by
someone else MUST NOT attach their account to the initiator.

1. **Start.** From the CLI through Console `POST /api/cli/connectors/connect/start`,
   from a legacy CLI through Worker `POST /cli/connect/start`, or from the
   Console UI through `POST /ui/connect/start`. Start requires the CLI bearer
   (active session, active membership, active installation) or the
   HMAC-signed Console identity, and org policy `enabled`. It inserts a
   `connector_grants_pending` row bound to (organization, user) with
   `target_scope_kind`, `access_mode`, optional `reconnect_connection_id`,
   `project_id` NULL, a placeholder `state_token_hash`, the hash of a
   single-use connect token (32 random bytes, base64url) and
   `expires_at = now + 600 s`. It returns
   `connectUrl = <console>/connect/<connectToken>`, never a provider URL
   (the UI `continueNow` path below is the only exception).
2. **`/connect/<token>`.** Console page, login required. GET MUST be inert
   (chat apps prefetch links). The page resolves the token through Worker
   `POST /ui/connect/resolve` with the signed-in user. It enforces the single
   "who can connect" rule: active member of the grant's organization, role
   authorized for feature `console.connectors`, org policy enabled. A user who
   is not the initiator gets `user_mismatch` and nothing to click. Otherwise it
   shows the provider, what the connection will allow (read only or full), the
   machine name for CLI starts, the expiry, and "Continue to Google".
3. **Continue.** POST from the page to Worker `POST /ui/connect/continue`.
   Atomically sets `continued_at` only when it is NULL, the grant is `pending`,
   unexpired, and the user matches; generates state and PKCE; replaces
   `state_token_hash`; returns `{ authorizationUrl }`.
4. **Callback.** `GET /oauth/:provider/callback?code&state` on the Worker
   finds the grant by state hash (pending, continued, not authorized,
   unexpired), stores the code encrypted (`code_encrypted`), sets
   `authorized_at`, issues a one-time result token, and redirects to
   `<console>/connect/finish?p=<pendingId>&r=<resultToken>`. It MUST NOT
   exchange the code. `?error=` from the provider rejects the grant with
   `provider_denied` and redirects to `/connect/finish?...&error=provider_denied`
   when the state resolves; otherwise a plain 400 JSON error.
5. **Finish.** `/connect/finish` (login required) POSTs, idempotently, to
   Worker `POST /ui/connect/finish`. The Worker verifies the signed-in user is
   the initiator (else `rejected` with `user_mismatch`, code discarded) and the
   result token, claims the grant (`consumed`), decrypts code and PKCE
   verifier, exchanges, reads `sub` and `email` from the `id_token`, and
   upserts the connection (below). A repeated finish with the same valid result
   token returns the stored result and MUST NOT exchange again.
6. **Status.** The CLI polls `GET /cli/connect/status/:pendingId` (shape
   unchanged) until `consumed` (with the connector id), `rejected` or
   `expired`.

Rules:

- The connect link is single use and expires about 10 minutes after start
  (600 s). An expired, used or invalid token shows a safe state and offers
  nothing.
- The link is sent only privately to the person who asked: printed in the
  terminal or sent in that person's DM, never in a group.
- `code_encrypted` is cleared when the grant is consumed or rejected.
- Rejected reasons: `user_mismatch`, `provider_denied`,
  `account_mismatch_org`, `disabled_by_org`, `exchange_failed`,
  `identity_missing`, `not_member`.
- The UI "Connect" button passes `continueNow: true`; the Worker runs start and
  continue for the same signed-in user and returns
  `{ authorizationUrl, pendingGrantId, expiresAt }`. Finish still checks the
  user.

Upsert at finish:

- User scope: a live row with the same (organization, user, provider, sub) is
  updated in place (same id, new credentials and scopes,
  `requires_reauth = false`, `last_reauth_at = now`, status `active`).
  Otherwise a new `scope_kind = 'user'` row with `project_id` NULL.
- A token response without a Google `sub` (the identity scopes taken out of
  the sign-in URL) names no account: finish rejects it `identity_missing` and
  stores nothing.
- Reconnect (`reconnect_connection_id` set) accepts only the same Google
  account: when the sub matches, that row is updated; when it differs or the
  row's account is unknown, a new connection is created and the result says
  `accountChanged: true`. Reconnect MUST NOT swap the account under existing
  uses.
- The store transaction takes the member lock (see "Member removal") and then
  re-checks the initiator's active membership: a member removed after the
  Console forwarded the finish gets `not_member`, and no row is brought back
  or created for them.
- Organization scope (phase 4): same, keyed by (organization, provider, sub),
  `user_id` NULL, `managed_by_user_id` = the initiator.
- Finish returns `{ connectionId, provider, email, created, reconnected,
  accountChanged, origin }`.

Scopes:

- Identity scopes `openid`, `userinfo.email`, `userinfo.profile` are always
  requested.
- "Read only" (`access_mode = 'read_only'`) drops every write scope
  (`gmail.send`). Lists derive `accessMode`: `read_only` when no write scope is
  granted, else `full`.
- Grants are incremental (`include_granted_scopes=true`). "Allow writing" is a
  reconnect of the same account with `accessMode = 'full'`.

## Lists And Identity Backfill

- CLI `GET /cli/connect/list` and UI `POST /ui/connect/list` return only the
  caller's own rows (history only with `includeHistory`), never GitHub, ordered
  `is_default desc, created_at desc`.
- `projectId` / `project` are accepted and ignored. UI items carry no
  project.
- CLI items: `{ id, provider, displayName, status, requiresReauth, scopes,
  projectId, createdAt, externalAccountLogin, isDefault, accessMode,
  scopeKind }`. Until 2027-01-01 `projectId` is a string, because the
  released CLI's return schema (`projectId: z.string()`) fails the whole
  `list`/`show` answer on `null` in agent turns: the row's `project_id`, else
  `metadata_json.legacyProjectId`, else `""`. Newer CLIs accept a string or
  `null` and ignore it.
- Legacy rows without `external_account_login` are backfilled from the stored
  `id_token` (up to 10 per list call, 50 per scheduled run).

## Turn Classes (Daemon Contract)

The local daemon is the only component that knows who is speaking. It MUST
classify every connector call (`connect`, `list`, `show`, `revoke`, `exec`,
`gmail`) from the runtime context (`RAVI_CONTEXT_KEY`, walking
`parentContextId` to the nearest context with `actorPrincipal`; no actor
anywhere fails closed) and honor this table:

| Turn | Result |
| --- | --- |
| No runtime context (terminal) | active session; speaker `terminal`, conversation `terminal` |
| `automation:operator:local` (operator's `ravi sessions send`) | active session; speaker `owner` |
| `contact:<id>` linked to the active session's Console user | active session; speaker `owner` (with contactId, consoleUserId) |
| `contact:<id>` linked to another user | refuse, exit 3 `CONNECTOR_SPEAKER_NOT_OWNER` (phase 3: `/cli/agent-exec` when the agent's mode is `person_asking`) |
| `contact:<id>` not linked, `missing_contact`, unknown | refuse, exit 3 `CONNECTOR_SPEAKER_NOT_OWNER` |
| `agent:<id>` relay, `automation:session:*` | refuse, exit 3 |
| `automation:cron:<jobId>` | active session only when the job's owner is the operator; speaker `automation`, routine `cron` |
| `automation:heartbeat` | active session; routine `heartbeat` |
| `automation:trigger:*`, `observer:*`, `session-followup`, `daemon-restart` | refuse, exit 3 |
| Group compartment (`chat:<id>`) for any personal-account use | refuse, exit 3 `CONNECTOR_GROUP_BLOCKED` |

- A permission tag such as "dono" is not identity.
- A contact can never connect, list, show or revoke the owner's accounts.
- In a group the agent tells the owner "I'll send this to you privately." and
  asks them to repeat the request in their DM. A personal account is never
  used in a group, even by its owner.
- Refusal lines for the agent: other person: "I can't use <owner>'s Gmail for
  your request." (PT "Não posso usar o Gmail de <dono> para o seu pedido.");
  expired connection, only to the owner privately: "Your Gmail connection
  expired. Reconnect: <link>" (PT "Sua conexão com o Gmail expirou. Reconecte:
  <link>").
- The OSS implements this classification, the exec context header and the
  refusals only. Tool policy, ceilings, approvals, consent and connection
  selection stay in the Worker; they MUST NOT be reimplemented in the OSS.

## Exec Context

The daemon sends `X-Ravi-Exec-Context` on every `/cli/exec/:id` and
`/cli/agent-exec` call: base64url of JSON, at most 2 KB, version 1.

```ts
type ExecContextV1 = {
  v: 1;
  agentId?: string;          // stable agent id, e.g. "main"
  sessionName?: string;
  routine?: { kind: "cron" | "heartbeat" | "trigger"; id?: string };
  speaker: {
    kind: "terminal" | "owner" | "contact" | "agent" | "automation";
    contactId?: string;
    consoleUserId?: string;  // from the local ravi link binding cache
  };
  conversation: "terminal" | "dm" | "group" | "automation";
  turnKey?: string;          // sha256 hex of the root runtime turn context id
  agentDisplayName?: string;
};
```

- The daemon MUST build it from the same classification as the turn table and
  MUST send `turnKey` for every call made inside a runtime turn.
- A missing header (old CLI) is treated as
  `{ conversation: "terminal", speaker: { kind: "terminal" } }` for policy and
  recorded as `legacyCli` in usage. An old CLI can neither wait for an
  approval nor send it back: a call whose policy needs approval gets 403
  `connector_permission_required` (reason `cli_upgrade_required`) before any
  approval row or preview is created.
- The header MUST NOT carry content (no email bodies, subjects or addresses).

### Trust model

- The Worker cannot verify the header. It trusts the daemon, which holds the
  operator's CLI session. That is why "Revoke installation" exists: the damage
  a compromised installation can do is the sum of the grants made to it.
- An agent with unrestricted shell access on the machine is equivalent to the
  operator: it can read the session and call the Worker directly. "Only when I
  ask" is a daemon rule against requests from other people and against
  injection that goes through the CLI. It becomes a hard boundary only when
  connector calls go through the daemon gateway and the session leaves the
  agent's reach (not part of this spec).
- `/cli/agent-exec` never trusts `speaker.consoleUserId`; it resolves the
  speaker from `ravi_actor_bindings`.

## Exec Order (Worker `POST /cli/exec/:id`)

1. CLI bearer → principal and `localInstallationId` from `cli_sessions`; the
   installation MUST be `active`.
2. Connection in the principal's organization, live, provider matching the
   capability; only `active` rows execute.
3. Ownership: a user row only for `user_id == principal.userId`. An
   organization row only through `/cli/agent-exec` with a shared grant (403 on
   `/cli/exec`).
4. Exec context (personal rows): `conversation == "group"` → 403
   `connector_group_blocked`. `speaker.kind` `agent`, or `automation` without
   routine kind `cron`|`heartbeat` → 403 `connector_speaker_not_owner`.
   `speaker.kind == "contact"` with a missing or different `consoleUserId`
   than the connection's `user_id` → 403 `connector_speaker_not_owner`.
5. Org policy `enabled = false` → 403 `connector_disabled_by_org`.
6. Effective tool policy (see "Tool Policies"); `blocked` → 403
   `connector_tool_blocked`.
7. Write-after-read (see "Approvals").
8. Rate limits (`console/connectors`), provider scopes and Zod input
   validation.
9. Approval when the effective policy is `needs_approval`.
10. Step-up when the capability requires it (`console/connectors`), token
    refresh (on `invalid_grant` persist `requires_reauth = true` and audit),
    adapter call, Zod output projection, audit `connector.action.executed`
    with agentId, routine kind, conversation, speaker kind and installation id,
    never content.
11. Usage upsert and `provider_connections.last_used_at`.

## Tool Policies

- Every capability of a connection has one policy: `always_allow` (Always
  allow), `needs_approval` (Needs approval) or `blocked` (Blocked). The
  Console groups tools as Read and Write.
- Defaults by class: read → `always_allow`; write and destructive →
  `needs_approval`, for every mode and also for the owner.
- The admin ceiling (`connector_org_policies.tool_ceilings_json` per
  capability, and `writes_allowed = false` making every write/destructive
  capability `blocked`) is the upper bound. A person only restricts.
- Effective policy = the strictest of ceiling, `writes_allowed`, the owner's
  policy row (`connector_tool_policies`) and the class default, ordered
  `blocked > needs_approval > always_allow`.
- Setting a policy above the ceiling MUST fail with 409
  `connector_policy_above_ceiling`; the Console disables those options with a
  hint.
- New read capability `gcal.freebusy.query` ("See when you're free or busy",
  scope `calendar.readonly`). Labels: `gmail.message.list` "Search your
  email", `gmail.message.read` "Read your email", `gmail.message.send` "Send
  email", `gcal.event.list` "Read your calendar".

## Approvals

- Write-after-read: every successful read exec with a `turnKey` upserts
  `connector_turn_reads` (installation, sha256(turnKey)), valid 6 hours. A
  write or destructive exec with a `turnKey` that matches an unexpired read
  needs approval (reason `write_after_read`) even when its policy is
  `always_allow`.
- Without `X-Ravi-Approval`, a `needs_approval` exec creates a
  `connector_action_approvals` row (`pending`, expires in 15 minutes) bound to
  the connection, capability, owner, requester user, and `params_hash` (sha256
  of the canonical JSON of the validated parameters), with an encrypted
  preview (Gmail send: to, cc, bcc, subject, first 4000 characters of the
  body; other capabilities: validated parameters truncated to 4 KB), and
  returns 409 `connector_approval_required`
  `{ approvalId, approvalUrl: <console>/connectors/approvals/<id>, expiresAt, reason }`.
- The owner decides in the Console (`/connectors/approvals/<id>` or "Waiting
  for you" on `/connectors`). Only the owner sees the decrypted preview. No
  answer means nothing happens. Approving gives 10 minutes to use it.
- With `X-Ravi-Approval`, the approval MUST match connection, capability,
  `params_hash`, owner and requester, be `approved` and unexpired; it is then
  set `consumed` atomically and the exec proceeds. `pending` → 409
  `connector_approval_pending`; `denied` → 403 `connector_approval_denied`;
  anything else → 400 `connector_approval_invalid`. An approval is single use
  and never covers different parameters.
- `GET /cli/approvals/:id` returns `{ status, expiresAt, capability }` for the
  requester's own approvals, 404 otherwise.
- CLI: in a TTY with no runtime context it prints the URL, opens the browser,
  polls every 2 s for up to 10 minutes, then retries with the header. In an
  agent turn it exits 3 `CONNECTOR_APPROVAL_REQUIRED` with
  `{ approvalId, approvalUrl, expiresAt, retryWith: "--approval <id>" }`; the
  agent sends the link to the owner privately and re-runs the same command
  with `--approval <id>` after approval.
- Approval creation, decision and consumption are audited with ids and
  capability only.

## Usage, "Used by" And "Runs as"

- Every successful exec upserts `connector_usage` keyed by (connection,
  installation, agent, routine, mode) with the conversation, last capability,
  use count and timestamps.
- The Console shows "Used by" per connection (installation, agent, routine,
  mode, last used) and lists it in the Disconnect dialog as what will stop.

### Routines

- Every routine has an explicit owner. `ravi cron add` records
  `owner_principal`: `operator` when created from the terminal or an owner
  turn, else the creating `actorPrincipal`. Legacy NULL means operator. The
  CLI shows it as "Runs as" (`ownerPrincipal`).
- A cron job runs with the owner's connection only when its owner is the
  operator. A routine created at someone else's request MUST NOT use the
  owner's account. Triggers from external events MUST NOT use a personal
  account.
- When the connection needs reauth, the routine stops with
  `connector_reauth_required` and MUST NOT fall back to another account.

## Revocation

### Disconnect

- Owner only for user rows; the managing member or an org owner/admin for
  organization rows.
- Always delete the row's credentials (crypto-shred: the wrapped DEK goes with
  them), set `revoked_by_user` (owner) or `revoked_by_operator` (admin or
  system), `revoked_at`, clear `is_default`, and revoke every
  `agent_connector_grants` row that points at it.
- **Google revoke rule.** Call the provider revoke endpoint only when no other
  live row (any organization, any user) has the same Google sub
  (`external_account_id` or `metadata_json->>'googleSub'`), because Google's
  revoke ends the whole grant of the Ravi OAuth client, i.e. every other
  connection of that account. When the sub is unknown, call it only when the
  user has no other live row for that provider.
- Provider revoke failure: status `revoke_pending` (never used for exec),
  credentials kept for the retry, response `connector_provider_error` (UI
  "Disconnecting…"). The scheduled handler retries; after 5 failed attempts
  it deletes the credentials anyway, marks `revoked_by_user` and audits
  `connector.revoke.provider_gave_up`.

### Member removal

In the same transaction as `removeConsoleOrganizationMember`, the Console
MUST: set every live user connection of that member in that organization to
`suspended`; insert one `connector_revocation_outbox` row per connection
(reason `member_removed`); revoke the `person_asking` grants the member gave
in the organization and every grant that points at a connection it just
suspended; expire the pending approvals they must decide; set
`managed_by_user_id = NULL` on organization connections they manage (an admin
picks a new owner; until then approvals go to org owners/admins). Shared
grants the member gave stay active: they belong to the organization account,
and the Worker moves their `granted_by_user_id` to the next manager.
Before suspending, the removal takes the member lock, the transaction
advisory lock `(hashtext('ravi-connectors:member'),
hashtext('<organizationId>:<userId>'))` a connect finish also takes before
it checks the membership and stores: a finish either commits first and its
row is suspended here, or waits and finds the member removed.

The scheduled handler processes due outbox rows: decrypt the refresh token,
provider revoke under the Google revoke rule, delete credentials, status
`revoked_by_operator`, outbox `done`. Failures back off (5 minutes × attempt);
after 5 attempts it deletes the credentials anyway and marks the row `failed`.

### Revoke installation

The installation owner or an org owner/admin MAY revoke a local installation:
`local_installations.status = 'revoked'` and `revoked_at`, every
`cli_sessions` row of it `revoked`, its `agent_connector_grants` `revoked`, its
pending consent requests `expired`, audit `local_installation.revoked`. This
is a Console-owned write.

## The Person Asking (Phase 3)

- The operator sets the agent's mode locally
  (`connectors.mode.<agentId>.<provider>`). In a contact turn that is not the
  owner, an agent in `person_asking` calls Worker `POST /cli/agent-exec`
  `{ provider, capability, parameters, mode: "person_asking" }` with an exec
  context that carries `agentId` and `speaker.contactId`.
- The Worker resolves the speaker from `ravi_actor_bindings` (installation =
  the CLI session's installation, `contact_id`, status active), never from
  the header's `consoleUserId`. No binding → 403 `connector_not_linked`. The
  bound user MUST be an active member of the organization.
- An existing binding grants nothing by itself. Use requires an active
  `agent_connector_grants` row (installation, agent, provider,
  `person_asking`) granted by that person, who is always the account owner.
  Without one the Worker creates or reuses a pending consent request (24 h)
  and returns 409 `connector_consent_required`
  `{ consentRequestId, consentUrl: <console>/connectors/consent/<token>, expiresAt }`.
  The agent sends the link privately to that person: "To use your Gmail here,
  approve it once: <link>" (PT "Para eu usar o seu Gmail aqui, aprove uma vez:
  <link>").
- The consent page (login required, only the speaker may decide, else
  `user_mismatch`) MUST name the operator, the machine and the agent, e.g.
  "<operator>'s Ravi on <machine> will be able to read your Gmail when you
  talk to <agent>. What it reads stays on <operator>'s computer." It lets the
  person pick one of their connections or "Connect an account".
- Connection used: the grant's connection when live, else the person's
  default, else their newest active row; none → 409
  `connector_connection_required` `{ connectorsUrl: <console>/connectors }`.
- The exec runs as that person: their tool policies apply, approvals go to
  them, groups are blocked. A write or destructive capability is always at
  least `needs_approval` in this mode, even when the person set it to Always
  allow for their own use: the operator's computer is what says who is
  asking, so Ravi never writes on that claim alone. Blocked stays blocked;
  reads follow the person's policies.
- The person sees and revokes these grants under "Agents that can use your
  account" on `/connectors`.

## Shared Account (Phase 4)

- A shared account is an organization connection, never a person's. An org
  owner/admin connects it from `/org/connectors`; the initiator becomes the
  managing member. "Change owner" updates `managed_by_user_id` only;
  organization rows carry `user_id` NULL in the vault AAD, so it never
  re-encrypts.
- Requires org policy `shared_allowed`. The managing member grants it to
  chosen (installation, agent) pairs with `conversations_json` ⊆
  {`dm`, `group`}.
- `POST /cli/agent-exec` with `mode: "shared"` needs an active shared grant
  for (installation, agent, provider), a live organization connection, and the
  turn's conversation in the grant's conversations.
- Restricted tools by default: reads `blocked` except `gcal.freebusy.query`
  (`always_allow`); writes `needs_approval`, decided by the managing member.

## Admin Minimum

`/org/connectors` (owners/admins; members see a read-only note, and a member
who manages an organization account also sees "Accounts you manage": the
accounts the Worker lists for them, with Reconnect, Tools, the agents that
share it (Add, Revoke) and Disconnect; never Change owner, the policy or
ceilings, nor "Connect organization account"):

- "Google enabled for this organization" (`enabled`). Off: start resolves to
  `disabled_by_org` and exec returns `connector_disabled_by_org`.
- "Allow writing tools" (`writes_allowed`) and per-tool ceilings.
- The members' connections list: member, account email, status, last used,
  Revoke. It MUST NOT show tokens or content.
- Phase 4: organization connections, Change owner, shared grants.

No `connector_org_policies` row means defaults: enabled, writes allowed, no
ceilings, shared off. Admin endpoints require role `owner` or `admin`, sent by
the Console in the HMAC body.

## Console Surfaces

- `/connectors` (account menu): "Connectors", "Accounts you connected. Agents
  use them only as you allow." Sections: Waiting for you (hidden when empty),
  Your connections (account email, status, permissions sentence, "Used by: …
  · last used …"), History (collapsed), Add connection ("Connect", "Read
  only"), Agents that can use your account (phase 3, hidden when empty), Your
  computers (Revoke). No project anywhere.
- The connection drawer: account and Rename, Tools (Read/Write, policy per
  tool), Used by, Recent activity (last 20 audit actions, no content),
  Reconnect, Make default, Allow writing (read only rows), Disconnect.
- `/connect/[token]`, `/connect/finish`, `/connectors/approvals/[id]`,
  `/connectors/consent/[token]` (phase 3), `/org/connectors`. All login
  required. `/connectors/connected` stays for the old redirect without "Stored
  in". `/p/<id>/connectors` redirects to `/connectors`.
- Status labels: Connected, Needs reconnecting, Disconnecting…, Paused by Ravi
  (`suspended`, `degraded`); history rows: Disconnected.
- Console routes under `src/app/api/internal/connectors/**` authenticate the
  Console session, workspace and `console.connectors`, check same origin on
  every POST, and forward `{ userId, organizationId[, role] }` to the Worker
  over HMAC. They never decrypt. `projectRef` is ignored.

## Error Codes

All Worker errors are `{ error, requestId, ...details }`.

| Code | HTTP |
| --- | --- |
| `connector_group_blocked` | 403 |
| `connector_speaker_not_owner` | 403 |
| `connector_disabled_by_org` | 403 |
| `connector_tool_blocked` | 403 |
| `connector_approval_required` | 409 |
| `connector_approval_pending` | 409 |
| `connector_approval_denied` | 403 |
| `connector_approval_invalid` | 400 |
| `connector_consent_required` | 409 |
| `connector_not_linked` | 403 |
| `connector_connection_required` | 409 |
| `connector_policy_above_ceiling` | 409 |
| `connector_forbidden` | 403 (admin endpoints, actions by a non-owner) |

The CLI maps policy blocks (group blocked, speaker not owner, disabled by org,
tool blocked, approval required/pending/denied, consent required, not linked)
to exit 3.

## Scheduled Handler

The Worker `scheduled()` export (cron `*/5 * * * *`) MUST, idempotently:

- reclassify google rows the old Worker inserted as `scope_kind = 'project'`
  (same UPDATE as migration 0050);
- process due `connector_revocation_outbox` rows;
- retry `revoke_pending` rows;
- expire pending grants, approvals and consent requests past `expires_at`, and
  delete expired `connector_turn_reads`;
- backfill identity for up to 50 rows.

## Rollout And Compatibility

Order:

1. Merge the Console change; the deploy runs migration `0050`.
2. Deploy the `ravi-connectors` Worker from the operator's deploy environment
   (`bun run connectors:worker:dry-run`, then `bun run connectors:worker:deploy`,
   see `console/connectors` "Worker Deploy").
3. Release the OSS.

Compatibility:

- An old CLI calling `POST /cli/connect/start` with `projectId` keeps working:
  it gets the Console connect link and `projectId` is ignored.
- `projectId` (Worker) and `--project` (CLI, no-op with a stderr warning) are
  accepted and ignored until 2027-01-01 and MAY be removed after it.
- The CHECKs of migration 0050 accept google rows the old Worker still inserts
  with `scope_kind = 'project'` during the window; the scheduled handler
  reclassifies them.
- `/connectors/connected?connector=<id>` keeps working.
- Release note: the owner runs `ravi link` in their own chat to keep using
  Gmail from WhatsApp; legacy cron jobs run as the operator.

## Out Of Scope

- Custom MCP servers proxied by the Worker without giving tokens to the
  daemon: a later phase-4 item, not implemented.
- OSS local credentials (`ravi credentials connections`) and calendar sources,
  which do not pass through the Worker.
- Oauth view-time use from Pages (`console/pages/connectors` residual).

## Acceptance Criteria

- No connector list, response or screen shows a project; GitHub rows never
  appear in connector lists.
- A connect link opened by another signed-in user ends in `user_mismatch` and
  connects nothing.
- Reconnect with a different Google account creates a new connection and
  leaves the old one unchanged.
- A contact turn, relay, trigger or group cannot use the operator's
  connection; the daemon exits 3 and the Worker returns 403 for the same
  context.
- A write runs only after its owner approves the exact parameters, once.
- Removing a member suspends and then revokes their connections without
  revoking a Google grant another live row still uses.
- An existing `ravi link` binding gives no connector access until the person
  consents for that agent.
