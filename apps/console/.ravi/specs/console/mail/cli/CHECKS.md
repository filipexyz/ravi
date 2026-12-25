# Checks

- CLI uses Console auth token, not provider credentials.
- CLI mailbox disable calls the Console API contract instead of deleting local
  state or provider resources directly.
- CLI mailbox disable is idempotent and does not remove encrypted historical
  messages from the control plane.
- CLI list commands do not decrypt content.
- CLI read commands audit decrypt.
- CLI send commands check outbound send permission.
- CLI send commands use the default mailbox when `--from` is omitted.
- CLI does not expose `mail grants` commands in v1.
- CLI does not store plaintext mail locally unless explicitly exported.
- CLI docs avoid provider-specific commercial rules in `ravi.bot`.
