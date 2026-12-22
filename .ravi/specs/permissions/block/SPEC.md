---
id: permissions/block
title: "Blocking a contact takes its access away, and only the owner lifts it"
kind: capability
domain: permissions
capability: block
tags:
  - permissions
  - contacts
  - block
applies_to:
  - src/permissions/source/block-policy.ts
  - src/permissions/source/block-revocation.ts
  - src/permissions/source/owner-check.ts
  - src/contacts.ts
  - src/cli/commands/contacts.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Blocking a contact takes its access away, and only the owner lifts it

This is how blocking works, with no switch. The setting `permissions.block.revokes` that guarded it while it was migrated is retired: the daemon deletes the row at boot (`src/permissions/source/retired-settings.ts`), and no code reads it, so a stale value of either kind changes nothing.

## Rules

1. **Block revokes.** `contacts block` removes (before it writes `blocked`, so a run that stops half way leaves an allowed contact and running it again finishes) every chat-scoped permission grant and every global permission tag of the contact, and revokes the live runtime contexts running on them. `contacts block --dry-run` (exit 3, `WRITE_REQUIRES_EXECUTE`) shows the grants and tags to remove and writes nothing; without it the command applies the block and the removal. Each step is idempotent: running it again finishes a run that stopped half way.
2. **Only the owner blocks and unblocks, by a positive allowlist.** The owner is (a) the local operator, a terminal with no turn and no agent, or (b) the DIRECT human turn of the contact tagged `permission-owner` and `allowed`: a turn the host stamped `directHumanTurn` at the channel entry (a person typing on a verified platform surface, with nothing else having produced the turn). The stamp is written only by the runtime context builder (`isDirectHumanTurn`), never taken from the caller's metadata, and a child context never carries it. Anything without the stamp is not the owner, so no list of exclusions is kept: a relay, a thread opened by a handoff, a cron, a trigger, a follow-up, an observer, a person credential, a Console bridge turn, a context another process issued (`context issue`, with or without `--with-session-actor`), a delegation, a projection, a chat-scoped full-access grant, a `permission-admin` tag and an autonomous agent are all refused. If the check is not registered in the process, or the stamp is missing (an older installation), only the operator's terminal counts (fail closed). A refusal carries `OWNER_REQUIRED_TO_BLOCK` or `OWNER_REQUIRED_TO_UNBLOCK` and the next step.
3. **Every door.** The rule is judged where a contact's status is written (`upsertCanonicalContactPolicy`), so `allow`, `approve`, an update that sets `status`, a merge and any other writer pass the same check. Inbound intake never changes a blocked contact (`shouldApplyInboundIntakeStatus`).
4. **The owner is never blocked.** A contact carrying the `permission-owner` tag is refused with `OWNER_PROTECTED`, for the owner too.
5. **Identities stay with a blocked contact.** `contacts link` to, `contacts unlink` from and `contacts remove` of a blocked contact are refused with `IDENTITY_OF_BLOCKED_CONTACT`, so the next message cannot open a new, unblocked contact for the same person. `contacts merge` of a blocked contact is the owner's. The owner contact must be the survivor: it keeps its `permission-owner` mark and its status, and the blocked contact enters with none of its power; folding the owner contact into a blocked one is refused (`OWNER_PROTECTED`). Any other survivor is blocked and revoked BEFORE the merge, so a run that stops between the two leaves the safe side, and revoked again after it. A non-owner is refused.
6. **Unblocking does not give the access back.** The grants and tags were removed at block time; the owner grants again, deliberately.

## Out of scope here

The owner card for a non-owner who needs a block lifted, the closing of an owner-less DM and the earlier claim of the owner code are separate steps of the permission plan.

## Known limits

- The owner's chat turn is judged under the agent's own ceiling: on an agent without `admin:system:*` the owner blocks and unblocks from the terminal, until the owner card exists.
- "No context and no agent" is the local operator. A shell that clears `RAVI_CONTEXT_KEY` and `RAVI_AGENT_ID` before the command is the same pre-existing gap as the operator's credentials on the machine (permission design I4); this policy depends on that being closed, it does not close it.
- Blocking and revoking are separate writes (the revocation goes first, so a stop in between leaves the contact allowed); a live turn could acquire a context between them.
