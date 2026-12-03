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
  - src/permissions/block-policy.ts
  - src/permissions/block-revocation.ts
  - src/contacts.ts
  - src/cli/commands/contacts.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Blocking a contact takes its access away, and only the owner lifts it

Behind the setting `permissions.block.revokes` (default off; exactly `on` turns it on; refused to any enforced scope like every `permissions.*` setting). With it off, nothing in this spec applies.

## Rules (with the setting on)

1. **Block revokes.** `contacts block` removes every chat-scoped permission grant and every global permission tag of the contact, and revokes the live runtime contexts running on them. `contacts block --dry-run` (exit 3, `WRITE_REQUIRES_EXECUTE`) shows the grants and tags to remove and writes nothing; without it the command applies the block and the removal. Each step is idempotent: running it again finishes a run that stopped half way.
2. **Only the owner blocks and unblocks.** The owner side is the local operator or a principal holding `admin:system:*`. A limited turn is refused with `OWNER_REQUIRED_TO_BLOCK` or `OWNER_REQUIRED_TO_UNBLOCK`, with the next step in the error.
3. **Every door.** The rule is judged where a contact's status is written (`upsertCanonicalContactPolicy`), so `allow`, `approve`, an update that sets `status`, a merge and any other writer pass the same check. Inbound intake never changes a blocked contact (`shouldApplyInboundIntakeStatus`).
4. **The owner is never blocked.** A contact carrying the `permission-owner` tag is refused with `OWNER_PROTECTED`, for the owner too.
5. **Identities stay with a blocked contact.** `contacts link` to, `contacts unlink` from and `contacts merge` into or out of a blocked contact are refused with `IDENTITY_OF_BLOCKED_CONTACT`, so the next message cannot open a new, unblocked contact for the same person. Unblock first.
6. **Unblocking does not give the access back.** The grants and tags were removed at block time; the owner grants again, deliberately.

## Out of scope here

The owner card for a non-owner who needs a block lifted, the closing of an owner-less DM and the earlier claim of the owner code are separate steps of the permission plan.
