# Why

Ravi agents become much more useful when they can send email, schedule
meetings, read documents, and post to chat on behalf of a user. To do that
safely, Ravi needs a first-class way to obtain and use third-party OAuth
credentials without ever putting those credentials on a developer machine,
in a terminal session, or in any runtime that is not specifically hardened
for token custody.

WorkOS gives us identity (who is this Ravi user?) but does not broker access
tokens for arbitrary third-party APIs. The OAuth dance and the token
storage have to live inside Ravi. The risk profile is high: a leaked
`refresh_token` for Gmail, GCal, or Drive can read years of customer email.
Treating tokens like any other secret is not strong enough.

Three design choices shape the rest of the spec:

1. **Console proxy, never token issuance.** The CLI never holds a provider
   token, ever. Every provider call goes through the connector runtime,
   which loads tokens from the vault, executes the call, and returns a
   minimized response. This trades a small amount of latency for the
   strongest possible blast-radius control: a CLI exfiltration can replay
   only the actions the CLI was already authorized to invoke during its
   session, not exfiltrate the underlying token for later misuse.

2. **All token custody in a Cloudflare Worker, not Vercel.** Vercel runs
   the Console UI and our regular HTTP API. Vercel is also the largest
   single point of compromise in our stack: it has access to environment
   variables, source code, build artifacts, and outbound network. Keeping
   plaintext provider tokens off Vercel entirely shrinks the surface that
   matters. The connector Worker is the only runtime that has the Secrets
   Store binding for the root wrap key, the only runtime that ever
   decrypts a `connector_credentials` row, and the only runtime that
   speaks the provider's API while holding a token.

3. **Defense in depth at the OAuth layer.** PKCE wherever supported,
   single-use short-TTL state tokens, redirect URI pinned to the Worker
   host, step-up auth required for destructive capabilities, forced reauth
   every 90 days, hard rate limits on KMS unwraps, and a daily provider
   audit cross-check. Each of these is cheap to implement and removes a
   category of attack.

The CLI never sees a provider token. The Vercel runtime never sees a
provider token. The Postgres dump alone never produces a plaintext token.
The connector Worker is the only component that can produce a plaintext
token, and only inside a single async handler scope, under explicit
authorization, with rate limits and audit on every operation.

A connection belongs to the person who connected it (or, later, to the
organization), never to a project: that is how every comparable product
works, and the Worker already listed, used and revoked by person. Who may use
a connection, as whom and where, and why writes need the owner's approval, is
argued in `console/connectors/personal-connections/WHY.md`. The connect link is
bound to the identity that started it for the same reason the OAuth layer pins
redirect URIs: a link that anyone can finish is a way to attach the wrong
account.

Capability mapping (turning provider scopes into Ravi capabilities) keeps
the agent surface stable as providers evolve, and lets policy and
rate-limit decisions be expressed in Ravi terms rather than in raw OAuth
scopes. It also makes adding the next provider (Slack, Notion, Microsoft
365) a matter of implementing one adapter module rather than reshaping
the proxy, vault, or CLI surface.

References checked on 2026-05-19:

- OAuth 2.0 Authorization Code Grant: https://datatracker.ietf.org/doc/html/rfc6749#section-4.1
- OAuth 2.0 PKCE: https://datatracker.ietf.org/doc/html/rfc7636
- OAuth 2.0 Security Best Current Practice: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-security-topics
- Google OAuth 2.0 for Web Server Applications: https://developers.google.com/identity/protocols/oauth2/web-server
- Google Workspace Admin Reports API: https://developers.google.com/admin-sdk/reports
- Cloudflare Workers limits and pricing: https://developers.cloudflare.com/workers/platform/pricing/
- Cloudflare Secrets Store: https://developers.cloudflare.com/secrets-store/
- Cloudflare Hyperdrive: https://developers.cloudflare.com/hyperdrive/
- Cloudflare Durable Objects (for rate-limit state): https://developers.cloudflare.com/durable-objects/
- OWASP Cryptographic Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
- NIST SP 800-38D (AES-GCM): https://csrc.nist.gov/pubs/sp/800/38/d/final
