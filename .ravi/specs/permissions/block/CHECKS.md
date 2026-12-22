# Checks

- A limited turn MUST NOT block, and a block MUST take the access away, even with the retired setting written as `off`; `block-policy.test.ts` ("there is no switch") fails if anything reads the setting again, and `retired-settings.test.ts` fails if any source file names a retired key. The boot deletion is idempotent, exact-key and never throws (`retired-settings.test.ts`).
- A block MUST remove every chat grant and permission tag and be idempotent; the test fails if the grant deletion is removed.
- `contacts block --dry-run` MUST write nothing and exit 3; without it the block MUST apply and remove the access.
- A limited turn MUST NOT block (`OWNER_REQUIRED_TO_BLOCK`) or lift a block (`OWNER_REQUIRED_TO_UNBLOCK`) through allow, approve or an update that sets `status`; the test fails if the check at the status writer is removed (4 tests).
- The `permission-owner` contact MUST NOT be blocked (`OWNER_PROTECTED`), for the owner too; the test fails if the check is disabled.
- Unlink, link and merge MUST be refused for the identities of a blocked contact; the test fails per door if its guard is removed.
- A contact holding `admin:system:*` through a chat grant or a `permission-admin` tag MUST NOT block or lift a block; the test fails if the owner check goes back to "has admin".
- `contacts remove` of a blocked contact MUST be refused; the test fails if the guard in `deleteContact` is removed.
- The owner's merge of a blocked contact MUST leave the survivor blocked with no chat grant; the test fails if the re-block is removed.
- An inbound message MUST NOT change a blocked contact's status.
- Merging a blocked duplicate INTO the owner contact MUST leave it allowed with `permission-owner`; folding the owner into a blocked contact MUST be refused with nothing merged; the tests fail if the keep-owner plan or the owner-as-source refusal is removed.
- A turn that only projects the owner's identity MUST NOT block; the test fails if the `actorProjection` check is removed.
- A context issued by another process (host-set `parentContextId` or `identityDelegation`) MUST NOT count as the owner even when it carries the owner as actor; the test fails if that check is removed.
- The owner MUST be only the operator or a host-stamped direct human turn; the table test in `block-policy.test.ts` (relay, thread, cron, trigger, child, delegation, projection, bare context) fails if the stamp requirement is removed from `owner-check.ts`, and `runtime-request-context.test.ts` fails if the stamp is written on a turn another turn or an automation produced.
