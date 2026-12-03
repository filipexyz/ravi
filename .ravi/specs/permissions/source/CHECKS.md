# Checks

- `LocalPermissionSource.decide` MUST return the capabilities and the ceiling the calculation of today returns, for a person in a chat nobody governs, a person with a profile grant in a governed chat, a person without a grant in a chat someone else governs, a blocked contact and an unknown contact (`src/permissions/source/local-default.test.ts`, against a live turn).
- A read that throws MUST raise `AUTHORITY_UNAVAILABLE` carrying the cause, and MUST NOT return an empty answer; removing that raise MUST fail `local.test.ts`.
- A malformed question MUST raise `ACCESS_QUERY_INVALID` without calling the calculation.
- The capability hash MUST NOT depend on order, repeats or the `source` label; including the label MUST fail `local.test.ts`.
- `permissionSourceMode` MUST be `legacy` for every value but the exact `source`, and for an unreadable setting.
- `settings set` and `settings delete` of every `permissions.source.<area>` MUST be refused to an enforced scope (`src/cli/commands/settings.test.ts`).
- `src/permissions/source` MUST NOT name any channel and `local.ts` MUST NOT import from `src/runtime`.
- `LocalPermissionSource` MUST equal a live turn for the owner (`permission-owner`) and for a full-access agent with a contact that has no grant, including the `deny_*` entries (`local-default.test.ts`).
- `ravi permissions show` MUST refuse a missing `--chat`, a missing or unknown `--agent`, an unknown contact and an unknown chat with a code and a next step, and MUST answer with a sentence and a hash otherwise (`permissions-show-inventory.test.ts`).
- `ravi permissions inventory` MUST print counts only: no contact name, phone, id, chat id or agent id; with `--code` it MUST fail with `SOURCE_TREE_REQUIRED` without a `src/` tree, and MUST leave out tests and `src/permissions/source/`.
- `ravi permissions show` MUST take the contact id only (a phone is `CONTACT_NOT_FOUND`) and MUST fail with `AUTHORITY_UNAVAILABLE` and the cause when the source cannot read, never answer with an empty decision (`permissions-show-unavailable.test.ts`); it MUST say break-glass is HELD for the real owner.
- `ravi permissions inventory --code` MUST be refused to an agent turn (`CODE_INVENTORY_OPERATOR_ONLY`), MUST NOT follow a symlink (a loop or a link out of the tree) and MUST refuse a tree with more than 20 000 entries.
- A new file that matches a permission family outside `src/permissions/source/`, or more matching lines in a baselined file, MUST fail `architecture.test.ts` naming the file; lower counts MUST NOT fail (`architecture.test.ts`).
- The baseline MUST equal the current count: `architecture.test.ts` MUST fail when it has slack (a baseline above the code).
- `src/permissions/source/code-baseline.json` MUST be written by `scripts/permission-code-baseline.ts` and MUST carry the scanner's `method`; `--update` MUST refuse to raise a count without `--allow-raise`.
- A turn MUST write exactly one `permissions.decision` event tied to its turn id, whose `hash` equals the hash of the capabilities of the context that turn ran with, and whose payload MUST NOT carry the capability list (`runtime/session-trace.test.ts`, `turn-decision-trace.test.ts`).
- `bun test src/permissions/source` MUST pass.
