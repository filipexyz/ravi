# Checks

- Uses authenticated encryption, not encryption-only modes.
- Generates unique nonce per encryption operation.
- Stores AAD or AAD hash binding ciphertext to org/mailbox/message.
- Stores key version and algorithm with every cipher ref.
- Does not store plaintext keys.
- Does not log plaintext email content or keys.
- Does not decrypt for list views.
- Emits audit for decrypt, key rotation, key disable, and export.
- Key revocation blocks new decrypt operations immediately.
- Default retention is 130 days unless organization/mailbox policy overrides it.
- Attachments are marked `unscanned` or `unknown` until a safety scanner exists.
- Tests include cross-org decrypt denial and tampered ciphertext denial.
