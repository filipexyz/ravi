# Checks

- With the setting off, a limited turn MUST still block and unblock and leave the access on the contact; `block-policy.test.ts` fails if the flag stops gating.
- A block MUST remove every chat grant and permission tag and be idempotent; the test fails if the grant deletion is removed.
- `contacts block --dry-run` MUST write nothing and exit 3; without it the block MUST apply and remove the access.
- A limited turn MUST NOT block (`OWNER_REQUIRED_TO_BLOCK`) or lift a block (`OWNER_REQUIRED_TO_UNBLOCK`) through allow, approve or an update that sets `status`; the test fails if the check at the status writer is removed (4 tests).
- The `permission-owner` contact MUST NOT be blocked (`OWNER_PROTECTED`), for the owner too; the test fails if the check is disabled.
- Unlink, link and merge MUST be refused for the identities of a blocked contact; the test fails per door if its guard is removed.
