# Runbook

- Turn it on: `ravi settings set permissions.block.revokes on` (operator only). Off again: `ravi settings delete permissions.block.revokes`.
- See what a block would take: `ravi contacts block <contact> --dry-run` (exit 3). Apply: run it without `--dry-run`.
- A limited turn that must stop a contact revokes only the grant it gave: `ravi permissions deny <profile> --to contact:<id> --chat <chat> --apply`, then asks the owner to block.
- An unblock is the owner's: `ravi contacts allow <contact>` from a terminal or an owner turn. It does not restore access: grant it again on purpose.
- `IDENTITY_OF_BLOCKED_CONTACT` on link, unlink or merge: unblock first, then change identities.
- To merge a blocked contact, run `ravi contacts merge` as the owner: the result is blocked and keeps no access.
- If `contacts block` stops half way, the contact is still allowed and the access is partly gone: run it again.
