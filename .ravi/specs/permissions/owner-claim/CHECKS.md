# Checks

- `src/permissions/owner-claim/service.test.ts`: claim by the verified sender
  (approved and tagged, single use); only the hash stored; no code and no claim
  with an owner (also an owner tagged after issue); a pending contact with the
  tag is no owner; locked after five wrong guesses; expiry; one live code; only
  an admin issues from a chat and only they redeem it; unknown sender refused;
  consume is single use.
- Intake: header line stripped; group, relay (`_turnOrigin`), task marker and
  text that is not only a code are never a claim; no live code lets the message
  through.
- Mutants killed: bound check, pending-owner filter, group check, relay check,
  lockout, single-use update.
- `src/permissions/source/no-owner.test.ts`: a pending owner counts (never "no owner"); a blocked owner does not;
  an unreadable owner set is unknown and neither starts nor clears the clock; the clock starts once, ends at the
  configured day, is cleared when an owner exists; a bad grace value is the default (0, negative, text, fraction,
  over 365); a clock in the future is restarted; a failed write never throws.
- `src/channels/owner-dm-guard.test.ts`: one definition of owner (a blocked-only set is held; a
  blocked owner's own DM is held; a pending owner is an owner), the guard asks the owner question once and never
  writes the clock (mutant: write in the read-only path). `src/channels/whatsapp/semantics/inbound-route.test.ts`
  ("owner DM close"): with the grace over, a stranger's DM is held with `dm_no_owner_closed` and a `route.rejected`
  that carries `NO_OWNER` (there is no switch); one hour before the grace ends the same DM is delivered; an owner delivers.
- `src/cli/commands/doctor.test.ts` ("installation owner presence"): ok with an owner; `warn` with the way to claim
  during the grace period; `error` after it; unknown is a warning that says why.
- `src/cli/commands/settings.test.ts` ("keeps the no-owner grace period for the installation owner"): an admin agent
  (scope not enforced) cannot set or delete `permissions.no_owner.*` (`since` and `grace_days`), the operator
  terminal can.
- `src/permissions/source/no-owner.test.ts` ("the owner question goes through the permission source"): a source with
  no owner contacts wired is unknown; only-blocked owners give the "no usable owner" notice; a pending owner next to
  blocked ones is an owner.
- `src/permissions/owner-claim/ingress.test.ts`: claimed by a verified human DM and answered; a code after the prompt
  header; a group, an echo or an agent identity never read and the code stays live; more than a code, or too long,
  goes on and spends no attempt; no live code is nothing; a wrong code counts and answers; a bound code from a
  stranger is refused with NO pending contact created (mutant: remove the check before the contact is created).
- Adapters: `src/channels/whatsapp/inbound.test.ts`, `src/omni/consumer-context.test.ts` and
  `src/channels/slack/socket-mode.test.ts` ("owner claim"): the claim is read before the link flow, the cloud chat,
  the dispatcher / route / hold (a colleague the owner guard holds still gets the code through), the reply goes out
  through the adapter's own sender, and an echo or a bot is never offered as a verified human.
- Close: `src/permissions/source/no-owner.test.ts` ("closing the DM of an installation with no owner"): open during
  the grace period and closed exactly when it ends, with no switch (mutant: drop the grace check); the clock is read
  and never written on the message path, and `clearNoOwnerClock` empties it when an owner is claimed; any non-blocked owner or an unreadable set never closes; blocked-only
  closes. `src/channels/owner-dm-guard.test.ts`: closes with `NO_OWNER` (mutant: ignore the close decision), does not
  ask when an owner exists or for a DM that is not the shared session. `src/channels/slack/socket-mode.test.ts`:
  with the grace over a colleague is held and a live code still makes the sender the owner.
- Cells {no route, `dmPolicy` open, pairing, closed} per adapter: `src/channels/slack/socket-mode.test.ts` ("in the cell",
  real claim service: the code still makes a newcomer the owner where an ordinary DM is held; mutant: the claim moved
  after the hold kills the pairing and no-route cells), `src/omni/consumer-context.test.ts` and
  `src/channels/whatsapp/inbound.test.ts` (the claim before the policy, route and dispatcher in each cell). A media caption
  with the code is never a claim on the Omni path.

