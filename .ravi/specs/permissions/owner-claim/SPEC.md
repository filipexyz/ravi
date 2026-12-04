---
id: permissions/owner-claim
title: Owner Claim
kind: capability
domain: permissions
capability: owner-claim
capabilities:
  - bootstrap
  - approval
tags:
  - owner
  - break-glass
  - channel-free
applies_to:
  - src/permissions/owner-claim/code.ts
  - src/permissions/owner-claim/store.ts
  - src/permissions/owner-claim/service.ts
  - src/runtime/owner-claim-intake.ts
  - src/runtime/session-dispatcher.ts
  - src/cli/commands/owner.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Owner Claim

## Intent

An installation with no owner gets one without ids, tags or a terminal recipe.
A one-time code is issued; the person who sends it to the bot in a direct
message becomes the owner (`permission-owner`, contact approved). From then on
every access request reaches that person in the chat.

## Rules

- **MUST** issue a code only while the installation has no owner (no contact
  tagged `permission-owner` with status `allowed`). With an owner, issuing and
  redeeming are both refused (`OWNER_ALREADY_SET`, reply `owner_exists`).
- **MUST** issue only for: the operator at the host terminal (unbound code), or
  a contact who holds `admin:system:*` asking from a turn of their own verified
  channel message (`verifiedBy: channel_sender`, spec runtime turn attribution).
  A relay, an automation, a thread an agent opened or a person without admin is
  refused (`OWNER_CLAIM_NEEDS_PERSON`, `OWNER_CLAIM_NOT_ADMIN`).
- **MUST** bind a code issued from a chat to the contact who asked: only that
  contact redeems it (`not_your_code`), so showing it in a chat leaks nothing.
- **MUST** store only the SHA-256 of the code; the code is shown once to the
  issuer and never logged. Twelve Crockford base32 symbols (60 bits), ten
  minutes, single use (one row update from `active` to `consumed`), one live
  code at a time (a new code revokes the old), locked after five wrong guesses.
- **MUST** read the code at the FIRST point of each channel adapter's inbound path (`consumeOwnerClaimAtIngress`:
  WhatsApp native `inbound.ts`, the Omni consumer, Slack `routeMessage`), before the link flow, the cloud chat, the
  route, `dmPolicy` (`closed`, `pairing`), the "no route" discard and the owner guard, so a DM those would hold for
  review still reaches the code. It is taken only when the platform says it is a direct message (a thread inside a DM
  is the same DM) from a verified human: not an echo of the account's own send, not an agent identity (WhatsApp native
  waits, bounded, for Ravi's send record when the number is also an agent account of another instance; the Omni
  path has no such proof and counts that number as an agent, so it fails closed), not a bot, not an edit, not a
  history sync;
  and only when the whole message is the code (explicit shape, at most 400 characters; a line before the code that is
  not the channel's own header makes it a note, not a claim). The adapter answers in the
  same chat and acknowledges the message; a reply that does not go out never holds a claim already decided. The
  session dispatcher keeps reading the code as a reserve (`interceptOwnerClaimPrompt`): a code consumed at the channel
  is no longer live there. Anything else goes on untouched; a code-shaped message with no live code is not a claim.
- There is no switch for this reading, on purpose: without a live code it is a no-op (nothing is read, no reply, no
  attempt is spent), and a live code exists only for ten minutes after the operator asked for one. While one is live,
  a code-shaped DM from any verified human is answered, even under `dmPolicy` `closed`: a stranger can spend attempts
  (five per sender, fifty in total locks the code, and the operator issues another); a separate budget for senders
  with no contact is a follow-up. "Verified" is the platform's identity of the sender, not the tenant's: a human of
  another Slack workspace (Slack Connect) is a verified human sender, and the secret is the code. The Omni path offers
  only `text` messages, like WhatsApp native.
- **MUST** check, for a code bound to a contact, that the sender IS that contact BEFORE any contact is created for
  the sender: a stranger who sends a bound code is refused (`not_your_code`) and leaves no pending contact behind.
- **MUST** take the claimant from the platform sender the channel verified
  (`resolveVerifiedSenderOwner`), never from text. An unresolved sender is
  refused (`unknown_sender`) and nothing is written.
- **MUST** approve the contact and tag it `permission-owner` together, inside
  `runApprovedBreakGlassGrant`, with the claimant as the event actor; the claim
  is announced on `ravi.audit.owner_claim`.
- **MUST** read the code only in its explicit shape: `XXXX-XXXX-XXXX` (hyphens required) or after a fixed
  word (`código`, `code`, `claim`). A loose word of twelve letters or a bare number is never a code, goes on to
  the agent and spends no attempt.
- **MUST** count wrong guesses per verified sender: five lock that sender out of that code only; the code itself
  locks only at fifty wrong guesses in total, announced on `ravi.audit.owner_claim_locked`.
- **MUST** approve and tag together, or neither: a write that fails half-way is undone (status back, tag removed
  if it got in) and the code is live again.
- **MAY** create the contact of a first-time sender from the platform sender the channel verified, pending,
  before approving it; a sender that cannot be a contact is refused (`unknown_sender`).
- **MUST** report an installation with no owner instead of staying silent: at every daemon boot (a warning) and in
  `ravi doctor` (`permissions.owner_presence`, always `warn`, even after the grace period: nothing closes the DM yet
  and a doctor that exits 1 for it would turn a monitor red for no reason), naming the way out
  (`ravi owner claim`). "No owner" here means no contact holding the `permission-owner` tag that is not blocked, so
  an owner who is still `pending` is NOT "no owner" and is never locked out; whether that contact holds any
  capability is the permission source's question, and the claim above still treats a pending owner as no owner.
- **MUST** keep the clock of a grace period (`permissions.no_owner.since`, started the first time the installation is
  seen without an owner, cleared as soon as one exists; `permissions.no_owner.grace_days`, default 14, a whole
  number from 1 to 365, anything else is the default). An unreadable owner set is "unknown": it neither starts nor
  clears the clock and never reads as "no owner". The clock is bookkeeping only: nothing in it closes a door.
  The question "does the installation have an owner" is asked of the permission source
  (`PermissionSource.ownerPresence()`, `AUTHORITY_UNAVAILABLE` when the read fails), never read from the contacts
  store by the caller; a contact blocked while holding the tag is counted apart (`blockedOwnerCount`), and the
  notice then says there is no USABLE owner and how to unblock, instead of the "DM lands in the operator's session"
  text. The notice by channel to the operator is not possible with no owner contact (there is nobody to send it to):
  boot and `doctor` are the notice.
- **MUST** keep `permissions.no_owner.*` (the grace period and its clock) for the installation owner: `settings set`
  and `settings delete` refuse them unless the caller is the operator at the host terminal or the owner's own direct
  turn, so holding `admin:system:*` (a full-access agent) cannot stretch the grace period or reset its clock. Reading
  them stays open: the values are a day count and a timestamp.
  The DM close below is the one thing that acts on that clock.
- **MUST** close the DM of an installation with no owner only when ALL of these hold: no contact holds the owner tag
  that is not blocked, the grace period is over, and the operator switched `permissions.no_owner.close_dm` to
  exactly `on` (anything else, an unreadable value included, is off). The shared-session owner guard
  (`channels/owner-dm-guard`) then holds a DM to the operator's agent session for review, as it does for a colleague,
  and records the cause: `NO_OWNER` in the guard result and the log, `dm_no_owner_closed` in `route.rejected`. The
  sender gets no reply, like any other held DM (a reply to strangers is a product decision, not made here).
- **MUST** use ONE definition of "owner" in the guard and in the presence report: the permission source's
  `ownerPresence` (a contact that holds the tag and is not blocked; `pending` counts). The guard reads it once per
  message and passes it on. A blocked-only owner set is not a fresh installation but a decision: the guard holds the DM
  whatever the switch and the grace period say, and the notice says there is no usable owner.
- **MUST** keep the message path free of writes: the guard reads the clock but never starts or clears it (the daemon
  boot and `ravi doctor` do). With no clock recorded the reading counts the grace period as just started, so a missing
  clock never closes anything.
- **MUST** be honest about the terminal: the code is ISSUED at the host terminal (`ravi owner claim --execute`); only
  sending it back is done in a DM, at the channel's first point, under any `dmPolicy`. An operator with no terminal
  cannot issue a code (issuing one from a chat is a decision for the owner, not made here). With the switch off nothing
  is read and no clock is touched. While the DM is closed, a held sender waits as a pending contact with nobody to
  review: only a claim reopens the installation; the count of held senders in `ravi doctor` and a summary for the new
  owner are follow-ups.
- **MUST** keep `permissions.no_owner.close_dm` with the grace period: the installation owner changes it, not an agent
  that merely holds `admin:system:*`. `ravi doctor` is an `error` only when the DM is actually closed.
- **MUST NOT** depend on any channel: Slack, WhatsApp and the rest only deliver
  the message and its verified sender.

## Out of scope

- A second account of the same person (link by code) and the access verbs of
  `permissions/access-surface`.
