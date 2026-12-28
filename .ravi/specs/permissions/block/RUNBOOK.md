# Runbook

- There is no switch: blocking always revokes. The old setting `permissions.block.revokes` is deleted at boot; writing it does nothing (the row stays inert until the next boot, and nothing reads it).
- See what a block would take: `ravi contacts block <contact> --dry-run` (exit 3). Apply: run it without `--dry-run`.
- A turn that is not the owner's cannot stop a contact: revoking a grant (`ravi permissions deny <profile> --to contact:<id> --chat <chat> --apply`) and blocking are the owner's, from their own turn or the operator terminal; an agent turn is refused, writes nothing and asks the owner; the guard's code is `FULL_ACCESS_APPROVAL_REQUIRED` (`contact-authority-writers.test.ts`, "refuses every write to a contact's authority from an agent turn; the owner's turn and the terminal write it"), and a command that first checks its own permission can refuse earlier with `PERMISSION_DENIED` (`permissions/agent-identity`).
- An unblock is the owner's: `ravi contacts allow <contact>` from a terminal or an owner turn. It does not restore access: grant it again on purpose.
- `IDENTITY_OF_BLOCKED_CONTACT` on link, unlink or merge: unblock first, then change identities.
- To merge a blocked contact, run `ravi contacts merge` as the owner: the result is blocked and keeps no access.
- If `contacts block` stops half way, the contact is still allowed and the access is partly gone: run it again.
- Merging the owner contact's own duplicate is a terminal act (break-glass): `ravi contacts merge <duplicate> <owner contact> --execute`, with the owner contact as the target.
- To remove a blocked contact: unblock it first (the owner), then `contacts remove`.
