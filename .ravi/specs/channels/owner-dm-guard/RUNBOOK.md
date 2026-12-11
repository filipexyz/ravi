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
- The owner's DM to a NEW Slack app is held: the line `Slack DM held by the owner guard: operator recovery` (and the
  review event) carries `ownerHold` and
  `operatorCommand`. `sender_unlinked`: the new app has never seen the owner; if it is the owner, run the command
  (`ravi contacts link <owner> --channel slack --id <U…> --instance <instance>`) from the operator's terminal and ask
  the owner to write again. `identity_taken`: the id already belongs to another contact on that instance (often one
  contact intake created); `contacts link` will not move it. If that contact is the owner's, run
  `ravi contacts merge <that-contact> <owner> --execute`; if it is someone else, leave it held. Never link a sender you
  have not confirmed is the owner: the link gives them the owner's session. `owner_already_linked`: the id already
  resolves to the owner (the link was completed after this DM was held); nothing to run, the owner was told to send it
  again.
- A person says they got "Recebi sua mensagem, mas ela não foi entregue…": their DM is held for review
  (`ravi instances pending list <instance>`); they are told once, when the pending entry is created.
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
