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
- **MUST** read the code before any agent: the session dispatcher takes a
  direct channel message (context and source present, not a group, no turn
  origin and no relay/task/decision/heartbeat/observation marker) whose only
  content is the code, while a code is live. Anything else goes on untouched; a
  code-shaped message with no live code is not a claim.
- **MUST** take the claimant from the platform sender the channel verified
  (`resolveVerifiedSenderOwner`), never from text. An unresolved sender is
  refused (`unknown_sender`) and nothing is written.
- **MUST** approve the contact and tag it `permission-owner` together, inside
  `runApprovedBreakGlassGrant`, with the claimant as the event actor; the claim
  is announced on `ravi.audit.owner_claim`.
- **MUST NOT** depend on any channel: Slack, WhatsApp and the rest only deliver
  the message and its verified sender.

## Out of scope

- A second account of the same person (link by code) and the access verbs of
  `permissions/access-surface`.
