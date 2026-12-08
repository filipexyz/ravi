# Checks

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/credentials/link-intake.test.ts src/credentials/intake.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/cli/commands/credential-intake.test.ts src/channels/slack/credential-intake.test.ts`
- The envelope test seals with the same WebCrypto calls the browser page uses;
  a change to the algorithm on one side fails it.
- Mutants that must fail a test: the private-chat guard, the owner-speaker
  guard, the recipient precheck before the row, the cancel on Console refusal,
  the submitter check, the request-id additional data, the field-count check,
  the link-shape check, the recipient-contact check on claim, the
  installation-owner check, the key-fingerprint comparison, the live authority
  recheck at store, `issuerRequired`, the key removal after the fetch, the key
  sweep (status and deadline), the store-failure close, the missing-key close,
  the pending refusal, the Slack-only binding, the link-only open, the Console
  origin and path, and the issuing agent and target on `request-status`.
