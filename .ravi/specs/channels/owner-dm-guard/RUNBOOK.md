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
  agent's `dmScope: main`). Ravi never links the owner by itself; the operator does, from the terminal:
  1. `ravi instances pending list <instance-name> --json`: in the `contacts` entry, `phone` is the sender's Slack
     member id (`U…`) and `chatId` is the DM.
  2. Confirm that this exact `U…` is the owner's member id in the workspace that received the DM, from a channel the
     operator already trusts (the owner telling it in an existing verified conversation) or from the owner's profile
     identified beforehand by an independent source. A profile opened from the pending DM itself only shows which
     account sent it and does NOT count. Without this confirmation, leave the DM held: the link gives the sender the
     owner's shared session.
  3. The identity scope: `ravi instances show <instance-name>` prints `Instance ID`. The scope is that id, or the
     instance name when it says `(not set)`.
  4. Before creating a link, check both aliases: `ravi contacts find <U…> --json`, then
     `ravi contacts get <contact-id> --json` for each contact found, and read `platformIdentities` with `channel`
     `slack`, this `platformUserId`, and `instanceId` equal to the instance name or the Instance ID.
     - None: `ravi contacts link <owner-contact> --channel slack --id <U…> --instance <scope>`, then ask the owner to
       send the message again (the held one is not replayed).
     - Already the owner contact under both aliases: nothing to link; ask the owner to send it again.
     - Another contact (often one contact intake created), or the two aliases on different contacts: stop. Look at
       each contact with `ravi contacts get <contact-id> --json` (all its identities, not only this one). Only if it
       is the owner's own duplicate, merge it into the owner: `ravi contacts merge <contact-id> <owner-contact>` (a
       dry-run that prints the plan), then the same command with `--execute`. If it is someone else, leave it held.
     `contacts link` refuses with `Platform identity … is owned by contact <id>` only when the conflict is in the
     scope it was given; it does not check the other alias, which is why this step comes first.
- Nothing is held and colleagues still reach the shared session: no contact is
  tagged `permission-owner`, so the guard is off (fail-open). Tag the owner.
- The owner's own message was refused a private read: that is not this
  guard. See `cli/connectors`, "The owner's own turn" (usually the owner's
  account is not linked to this `ravi login`), and the `pages/read` and
  `knowledge` runbooks.
- To trace a held omni DM: `ravi sessions trace` shows `route.rejected` with
  `dm_owner_session_non_owner`.
