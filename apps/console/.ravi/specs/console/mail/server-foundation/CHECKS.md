# Checks

- New mail implementation tasks identify their owned test file first.
- No CLI command depends on untested server logic.
- Address validation never leaks whether a different organization owns a
  mailbox.
- Policy tests cover read allowed, read denied, send allowed, send denied,
  retention, and size-limit decisions.
- Encryption tests cover AAD binding, nonce uniqueness, key version metadata,
  and decrypt failure with wrong context.
- Storage tests cover organization scoping and idempotent provider refs.
- Worker tests assert queue payloads contain no subject, body, raw MIME,
  attachment filename, or plaintext recipient list beyond safe routing refs.
