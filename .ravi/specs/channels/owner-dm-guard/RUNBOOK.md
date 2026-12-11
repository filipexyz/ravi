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
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
- A Slack message was held with `slack_conversation_type_unknown` (log, or the event `ravi.inbound.held`): Slack did
  not say whether the conversation is a DM or a group, and nothing was delivered. This is not a contact to approve and
  not a tag or identity problem. Restore the app's read access to the conversation (`conversations.info`: the
  `im:read`, `mpim:read`, `channels:read` and `groups:read` scopes) or wait out a rate limit, then run the `recovery`
  command from the event once, `ravi slack messages-replay <conversation> <ts> --force --execute`. The replay asks Slack
  again and the guard applies to the result. If you run more than one Slack channel config, add `--channel <name>`.
  If it answers `duplicate` and the message was not delivered, the message changed since (a reaction, an edit, a reply
  in the thread) or the replay was already used: ask the sender to send the message again; the new message is
  classified anew.
