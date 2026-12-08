# Checks

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/credentials/link-intake.test.ts src/credentials/intake.test.ts`
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/cli/commands/credential-intake.test.ts src/channels/slack/credential-intake.test.ts`
- The envelope test seals with the same WebCrypto calls the browser page uses;
  a change to the algorithm on one side fails it.
- Mutants that must fail a test: the private-chat guard, the submitter check,
  the request-id additional data, the field-count check, the link-shape check
  and the recipient-contact check on claim.
