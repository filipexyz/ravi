# Owner DM Guard / RUNBOOK

- A colleague says the bot ignores their DM: list held DMs with
  `ravi instances pending list <instance>`. Let them in with a session of
  their own, for example
  `ravi instances routes add <instance> <platform-user-id> <agent> --dm-scope per-peer`
  (add `--session <name>` to name it), or give a dedicated agent
  `ravi agents set <agent> dmScope per-peer`. A route into an agent whose DMs
  share one session (`dmScope: main`) still holds them, even with
  `--session <name>`: a forced name that does not exist yet lands in the
  shared key. Approving the pending contact alone does not route them.
- The route exists and the DM is still held: the route sends the person into a
  shared session, or the colleague's chat is attached to the shared session
  from an earlier DM and that attach outranks the route. On Slack a route with
  `--session` replaces routing's own attach; otherwise detach the chat with
  `ravi sessions detach <shared-session> --chat <chat-id>`.
- The owner's own DM is held: the owner contact is not tagged
  `permission-owner`, or the sender's platform identity is linked to another
  contact. Tag the right contact and check the identity link.
- The owner's DM to a NEW Slack app is held: the carry did not prove the same workspace. The log line
  `Owner Slack identity carried to a new instance of the same workspace` is missing; check that the first instance
  connected since this release (it records its workspace at `auth.test`), that both apps are in the same workspace,
  and that the owner's identity on the first instance belongs to the owner contact. If the workspaces differ (an
  Enterprise Grid org or another workspace), link it by hand from the operator's terminal:
  `ravi contacts link <owner-contact> --channel slack --id <U…> --instance <new-instance>`.
- The held DM's log line carries `ownerCarry` with the reason the owner was not carried: `identity_taken` means the
  owner's user id already resolves to another contact on this instance (for example one created by contact intake
  before): merge that contact into the owner (`ravi contacts merge`) or link the id by hand as above;
  `local_team_unknown`/`sender_team_unknown` mean Slack did not give the workspace: retry after the bot connects;
  `proof_unavailable` means a read failed (see the warning before it). If the new instance has contact intake on and
  the owner wrote in a channel there first, a discovered contact already holds the owner's id (`identity_taken`):
  merge it into the owner as above.
- A person says they got "Recebi sua mensagem. Ela está aguardando a liberação…": their message is held for review
  (`ravi instances pending list <instance>`); they are told once per person on that instance.
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
