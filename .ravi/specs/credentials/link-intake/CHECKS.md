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
  the Slack-only binding, the link-only open, the Console origin and path, and
  the issuing agent and target on `request-status`.
- Mutants added for the four review blockers (each fails a named test):
  the clock read before the fetch (deadline crossed during the read); a
  `consumed` read that removes the key or closes the row (two concurrent
  reads, one holding the envelope); an
  unconfirmed write closed as `failed` and reported to the Console (real store
  with an uncertain env write); the claim after decryption (a claim refusal
  never decrypts); a receipt in the link `request-status` output; an empty
  `?` or `#` in the link; Slack without its two named fields.
- The `onlyOpen` guard on `closeLinkIntakeRequest` (a read without the
  envelope never closes a claimed row) has its own test; dropping it fails it.
- Mutants for the key held by a claimed row (each fails a named test): the
  key removed after the claim instead of before (a process that dies
  mid-store must leave no key, the row `pending` and the target blocked); a
  failed removal that does not stop the read before the claim; the sweep
  skipping `pending` rows (an orphan key left by an older process).
- Mutant for the per-file sweep: one failed removal aborting the sweep (a
  stuck key file must not hide a `stored` outcome nor stop an open, the other
  eligible keys are still collected, and the next sweep removes it).
- Mutant for the directory listing: a listing failure returning silently (a
  directory that cannot be listed must log its code once per sweep, keep the
  key until it can be listed again, and not stop a `stored` read nor an
  open; a missing directory logs nothing).
