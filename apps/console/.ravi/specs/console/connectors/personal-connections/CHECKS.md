---
id: console/connectors/personal-connections
mode: checks
---

# Personal Connections Checks

## Ownership And Data

- After migration 0050, no `provider_connections` row with `provider <> 'github'` has `scope_kind = 'project'` or a non-NULL `project_id` once the scheduled handler has run.
- Reclassified rows keep their ids and carry `metadata_json.legacyProjectId`; no API response contains the `legacyProjectId` key, and only CLI list and show items carry its value, as `projectId`.
- Inserting a `scope_kind = 'user'` row with a `project_id` fails the `provider_connections_user_no_project_check` CHECK.
- Inserting a GitHub row without `project_id` fails the `provider_connections_github_project_check` CHECK.
- A second live user row for the same (organization, user, provider, sub) violates `provider_connections_user_account_unique`; a revoked one does not.
- Two `is_default` user rows for the same (organization, user, provider) violate `provider_connections_user_default_unique`.
- Deleting a project leaves every user and organization connection unchanged.
- `GET /cli/connect/list` and `POST /ui/connect/list` never return a `provider = 'github'` row, with or without `projectId`.
- CLI list items carry a string `projectId` (row project, else `legacyProjectId`, else `""`) that both the released (`z.string()`) and current (`z.string().nullable()`) CLI return schemas accept, plus `externalAccountLogin`, `isDefault`, `accessMode` and `scopeKind`, ordered `is_default desc, created_at desc`. UI list items carry no project.
- A user list never contains another user's rows; history rows appear only with `includeHistory`.
- `gmail` without `--connector` uses the `isDefault` live row, else the newest active google row.

## Connect Link

- Start returns `<console>/connect/<token>`, never an `accounts.google.com` URL (except UI `continueNow`).
- The pending grant stores only the hash of the connect token; `project_id` is NULL; `expires_at` is start + 600 s.
- `GET /connect/<token>` changes no database row.
- `/connect/<token>` signed in as a user other than the initiator shows `user_mismatch` and no Continue button.
- `/connect/<token>` for a non-member, a role without `console.connectors`, or an org with Google disabled offers nothing.
- A second `continue` on the same grant fails; `continued_at` is set once.
- An expired or consumed connect token resolves to `expired` or `used`.
- The OAuth callback stores `code_encrypted`, sets `authorized_at` and redirects to `/connect/finish` without calling the token endpoint.
- `/connect/finish` signed in as a different user rejects the grant with `user_mismatch` and clears `code_encrypted`.
- A repeated finish with the same result token returns the same `connectionId` and makes no second exchange.
- `?error=access_denied` at the callback ends the grant `rejected` with `provider_denied`.
- Connecting an account already live for the same user updates that row (same id, `requires_reauth = false`) instead of inserting.
- Reconnect with the same sub updates the row; with a different sub, or on a row whose account is unknown, it inserts a new row and returns `accountChanged: true`.
- A token response with no `id_token` sub is rejected `identity_missing`; no row or credential changes.
- A finish for a member removed after the Console forwarded it, or while it stores, is rejected `not_member`; their suspended rows stay suspended and no new row is inserted. Member removal waits for a finish of that member that holds the member lock.
- Every authorization URL requests `openid`, `userinfo.email`, `userinfo.profile` and `include_granted_scopes=true`.
- A `read_only` connect requests no `gmail.send` scope and the row lists `accessMode: "read_only"`.
- "Allow writing" reconnects the same connection id with `accessMode = 'full'`.
- `POST /cli/connect/start` with a `projectId` from an old CLI succeeds and the resulting row has `project_id` NULL.
- `ravi connectors connect` refuses in a group or a non-owner turn, so the link is printed only in the terminal or the owner's DM.

## Turn Classes And Exec Context

- A contact turn linked to another Console user exits 3 `CONNECTOR_SPEAKER_NOT_OWNER` without calling the Worker.
- An unlinked contact, an agent relay, `automation:session:*`, a trigger, an observer, `session-followup` and `daemon-restart` exit 3.
- A context chain with no `actorPrincipal` fails closed.
- A group compartment exits 3 `CONNECTOR_GROUP_BLOCKED` with the "I'll send this to you privately." guidance, also for the owner.
- A cron job whose `owner_principal` is not the operator (and not NULL) cannot use a personal connection.
- `connectors list`, `show` and `revoke` follow the same table; a contact cannot list or revoke the owner's accounts.
- Every `/cli/exec/:id` call from the new OSS carries `X-Ravi-Exec-Context` with `v: 1`, under 2 KB, with no content fields.
- A runtime-turn exec carries `turnKey`; a terminal exec does not need one.
- The Worker answers `conversation: "group"` on a personal row with 403 `connector_group_blocked`.
- The Worker answers `speaker.kind: "agent"`, or `automation` without routine `cron`|`heartbeat`, with 403 `connector_speaker_not_owner`.
- The Worker answers a `contact` speaker whose `consoleUserId` is missing or differs from the row's `user_id` with 403 `connector_speaker_not_owner`.
- A call without the header is treated as terminal and recorded with `legacyCli: true` in usage.
- A call without the header whose policy needs approval gets 403 `connector_permission_required` with reason `cli_upgrade_required`, and no `connector_action_approvals` row is created.
- An exec through a revoked installation's session fails at step 1.
- An organization row called through `/cli/exec/:id` returns 403.

## Tool Policies

- With no policy rows, reads run without approval and `gmail.message.send` returns 409 `connector_approval_required`, also for the owner in the terminal.
- `writes_allowed = false` makes `gmail.message.send` return 403 `connector_tool_blocked`.
- A user policy `always_allow` under an org ceiling `needs_approval` fails with 409 `connector_policy_above_ceiling`.
- A user policy `blocked` on a read capability returns 403 `connector_tool_blocked` for that read.
- Org policy `enabled = false` makes exec return 403 `connector_disabled_by_org` and connect resolve to `disabled_by_org`.
- `gcal.freebusy.query` exists as a read capability requiring `calendar.readonly`.

## Approvals

- A pending approval expires 15 minutes after creation; an approved one 10 minutes after the decision.
- `params_hash` is the sha256 of the canonical JSON of the validated parameters; retrying with different parameters returns 400 `connector_approval_invalid`.
- An approved approval is consumed by exactly one exec; a second retry with the same id returns 400 `connector_approval_invalid`.
- An approval of another connection, capability, owner or requester is rejected with 400 `connector_approval_invalid`.
- A pending approval returns 409 `connector_approval_pending`; a denied one 403 `connector_approval_denied`.
- `preview_encrypted` decrypts only in `/ui/approvals/get/:id` for the owner; other users get `connector_forbidden` or 404.
- The Gmail send preview holds to, cc, bcc, subject and at most 4000 body characters.
- A read with a `turnKey` followed by a write with the same `turnKey` needs approval with reason `write_after_read` even when the write policy is `always_allow`.
- `connector_turn_reads` rows expire 6 hours after the read.
- `GET /cli/approvals/:id` returns 404 for an approval the requester did not create.
- In an agent turn, `gmail send --execute` on 409 exits 3 `CONNECTOR_APPROVAL_REQUIRED` with `retryWith: "--approval <id>"`.

## Usage And Routines

- Each successful exec upserts one `connector_usage` row per (connection, installation, agent, routine, mode) and bumps `use_count` and `provider_connections.last_used_at`.
- `connector.action.executed` audit metadata has agentId, routine kind, conversation, speaker kind and installation id, and no subject, body or address.
- `ravi cron add` from the terminal stores `owner_principal = 'operator'`; from a contact turn it stores that contact's `actorPrincipal`.
- `ravi cron show --json` returns `ownerPrincipal`.
- A routine whose connection needs reauth fails with `connector_reauth_required` and does not switch to another connection.

## Revocation

- Disconnect deletes every `connector_credentials` row of the connection, sets `revoked_at`, clears `is_default` and revokes the `agent_connector_grants` pointing at it.
- Disconnecting one of two live rows that share a Google sub (any org, any user) does not call Google's revoke endpoint.
- Disconnecting the last live row of a sub calls Google's revoke endpoint.
- A provider revoke failure leaves `revoke_pending`, keeps credentials and returns `connector_provider_error`; exec on that row is refused.
- After 5 failed retries the handler deletes credentials, marks `revoked_by_user` and audits `connector.revoke.provider_gave_up`.
- Removing a member, in one transaction, suspends their live user connections, inserts one `member_removed` outbox row each, revokes the `person_asking` grants they gave and every grant on the connections it suspended, expires their pending approvals and clears `managed_by_user_id` on rows they manage.
- A shared grant the removed member gave on an organization account stays active.
- A due outbox row ends `done` with the connection `revoked_by_operator` and no credentials; after 5 failures it ends `failed` with credentials deleted.
- Revoke installation sets the installation and its CLI sessions `revoked`, revokes its agent grants, expires its pending consent requests and audits `local_installation.revoked`.
- Only the installation owner or an org owner/admin can revoke an installation.

## The Person Asking (Phase 3)

- `/cli/agent-exec` without the exec context, its `agentId`, or (for `person_asking`) `speaker.contactId` is rejected before any binding or connection lookup.
- `/cli/agent-exec` ignores `speaker.consoleUserId`; a forged value does not change the resolved user.
- A contact with no active binding on the session's installation gets 403 `connector_not_linked`.
- A linked contact with no active grant gets 409 `connector_consent_required`; a repeat call reuses the same pending consent request.
- Creating a binding (`ravi link`) creates no `agent_connector_grants` row.
- The consent page names the operator, the machine and the agent, and a different signed-in user gets `user_mismatch`.
- `agent_connector_grants.granted_by_user_id` for `person_asking` is always the speaker who approved.
- With a grant and no live connection, the Worker returns 409 `connector_connection_required`.
- Approvals for a `person_asking` write go to the speaker, not the operator.
- A `person_asking` write the speaker set to `always_allow` still returns 409 `connector_approval_required`, with the approval owned by the speaker.
- `ravi connectors mode <agent> google person-asking` is a dry run (exit 3) without `--execute`; back to `owner` applies immediately.

## Shared Account (Phase 4)

- Organization rows have `user_id` NULL and `managed_by_user_id` set; "Change owner" changes no `connector_credentials` row.
- `mode: "shared"` without `shared_allowed` on the org policy is refused.
- A shared exec in a conversation not in `conversations_json` is refused.
- With default policies a shared row blocks `gmail.message.read` and allows `gcal.freebusy.query`.
- Shared write approvals go to `managed_by_user_id`, or to org owners/admins when it is NULL.

## Admin And Console

- `/ui/admin/*` with a role other than `owner` or `admin` returns 403 `connector_forbidden`.
- The Console forwards a member's organization accounts list, shared grant, shared revoke, shared list and organization reconnect to the Worker with their role, whatever it is; the Worker decides whether they manage the account.
- The Console refuses a new organization account, Change owner, the org policy and ceilings to a member who isn't an owner or admin before the Worker hears of it.
- The Console lets any active owner or admin of the approval's organization open and decide an approval on an organization account with no manager (the Worker checks again); a member who isn't an owner or admin gets not found without the Worker being asked.
- The organization computers list answers a member who isn't an owner or admin only when the Worker lists an account they manage.
- The members' connections list shows member, email, status and last used, and no token or content.
- `/connectors` shows no project selector, no "Stored in" and no GitHub row.
- `/p/<id>/connectors` redirects to `/connectors` without `?project=`.
- Every `src/app/api/internal/connectors/**` POST rejects a cross-origin request.
- No Console route imports the vault, crypto or adapter modules of `workers/connectors`.

## Rollout

- Migration 0050 is applied before the new Worker is deployed.
- An old Worker inserting a google row with `scope_kind = 'project'` passes the CHECKs, and the next scheduled run reclassifies it.
- The scheduled handler runs every 5 minutes and is idempotent on repeated runs.
- `--project` prints the stderr warning naming 2027-01-01 and changes nothing.
- No custom MCP proxy route exists in the Worker.
