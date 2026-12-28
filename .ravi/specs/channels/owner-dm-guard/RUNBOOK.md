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
- The owner writes to a NEW Slack app (another Slack instance) and the DM is held because it would land in the
  shared session while the sender is not yet recognized as the owner on that instance (Slack identities are scoped to
  the receiving instance). The same pending queue also receives DMs held by a `pairing` policy and DMs with no route,
  so an entry alone does not say which case it is: check that the DM's route lands in the shared session (the
  agent's `dmScope: main`). Ravi never links the owner by itself. The operator follows these steps in order; at any
  STOP, leave the DM held and hand it to a senior operator.
  1. Read the entry: `ravi instances pending list <instance-name> --json`. In the `contacts` entry, `phone` is the
     sender's Slack member id (`<slack-member-id>`, starting with `U` or `W`; keep the exact value) and `chatId` is
     the DM.
  2. Confirm that exact `<slack-member-id>` is the owner's in the workspace that received the DM, from a channel the
     operator already trusts (the owner saying it in an existing verified conversation) or from the owner's profile
     identified beforehand by an independent source. A profile opened from the pending DM itself only shows which
     account sent it and does not count. STOP if it cannot be confirmed.
  3. Find the owner contact: `ravi contacts find permission-owner --tag --json`, confirm which one is this person and
     keep its contact id (`<owner-contact-id>`). STOP if more than one owner could be this person.
  4. Read the scopes and the contact links: `ravi instances show <instance-name>` prints `Instance ID`; the
     canonical scope is that id, or the instance name when it says `(not set)`. Then
     `ravi contacts find <slack-member-id> --json` and, for each contact found, `ravi contacts get <contact-id> --json`:
     look at `platformIdentities` with `channel` `slack`, this `platformUserId`, and `instanceId` equal to the instance
     name, the Instance ID, or empty (the legacy scope). STOP if any of them belongs to a contact other than
     `<owner-contact-id>`, or if the scopes disagree. STOP also when step 3 found no confirmed owner contact or a
     blocked one.
  5. Before writing, the CLI is not enough: these commands list contacts only, and an identity owned by an agent (in
     the instance name, the Instance ID or the empty scope) is not shown by any CLI command today. A link written next
     to such an identity can be shadowed by it or make the adapter treat the sender as unknown. So the procedure ends
     here in STOP unless whoever runs it has an exact read, by channel and member id in the three scopes, that returns
     the owner TYPE and ID of every holder. Hand it to the core owner with `<slack-member-id>`, the instance name,
     the Instance ID and `<owner-contact-id>`. A CLI read of the holders of a platform identity is a product gap to
     close; until it exists, the link in step 6 is for that core owner only.
  6. Only with that read showing no holder other than `<owner-contact-id>`: write what is missing
     (`ravi contacts link <owner-contact-id> --channel slack --id <slack-member-id> --instance <canonical-scope>`),
     or nothing when a scope already holds it for `<owner-contact-id>`. A duplicate contact is a STOP, not a merge.
  7. Ask the owner to send the message again: the held message is not replayed, and the resend is how delivery is
     checked. If the new DM is held again, STOP and do not link again; the hold may have other causes (a `pairing`
     policy, an unreadable owner set), so do not guess one.
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
- A Slack message was held with `slack_conversation_type_unknown` (warning in the log): Slack did not say whether the
  conversation is a DM or a group, and nothing was delivered. This is not a contact to approve and not a tag or identity
  problem. Restore the app's read access to the conversation (`conversations.info`: the `im:read`, `mpim:read`,
  `channels:read` and `groups:read` scopes) or wait out a rate limit, then ask the sender to send the message again:
  the new message is classified anew. The held message is never delivered by itself.
