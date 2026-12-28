# Checks

- No product copy calls the first slice an MVP.
- Cloudflare resources are documented before implementation.
- Email Sending and Email Routing readiness are tracked separately.
- `ravi.bot` catch-all routes to Worker but Ravi drops/rejects
  unconfigured addresses.
- Worker queue messages never include plaintext subject, body, raw MIME,
  headers, or attachment names.
- R2 stores ciphertext only.
- Secrets Store stores root/control secret material only.
- Web Crypto encryption uses unique nonce and authenticated encryption.
- Outbound sends enforce default mailbox or explicit `--from`.
- Inbound and outbound usage events are provider-neutral.
