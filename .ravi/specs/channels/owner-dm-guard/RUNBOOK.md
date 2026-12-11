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
- The owner writes to a NEW Slack app (another Slack instance) and gets no answer: Slack identities are scoped to the
  instance that receives them, so the new app does not know the owner yet and the guard holds the DM. Ravi never links
  it by itself; the operator does, from the terminal:
  1. `ravi instances pending list <new-instance>` shows the held DM with the sender's Slack user id (`U…`) and chat.
  2. Confirm out of band that this `U…` is the owner (for example in the Slack profile). Never link a sender you have
     not confirmed: the link gives them the owner's shared session.
  3. `ravi contacts link <owner-contact> --channel slack --id <U…> --instance <new-instance>`, then ask the owner to
     send the message again (the held one is not replayed).
  4. If `contacts link` refuses with `Platform identity … is owned by contact <id>`, the new instance already gave that
     id to another contact (often one contact intake created). Look at it first with `ravi contacts get <id>`. Only if
     it is the owner's own duplicate, merge it into the owner: `ravi contacts merge <id> <owner-contact>` (a dry-run
     that shows the plan), then the same command with `--execute`. If it is someone else, leave the DM held.
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
