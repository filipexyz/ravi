# Why

Agents need email as a first-class interaction channel, not just notification
delivery. A support agent, sales agent, billing agent, or project-specific agent
needs a real inbox, reply semantics, attachments, delivery state, and contact
history.

The core risk is privacy. Email is high-sensitivity customer data and often
contains credentials, invoices, contracts, private customer communications, and
personal data. Ravi must therefore treat mail storage as a vault from day one.

Provider-native encryption at rest is not enough for the Ravi privacy promise.
If the database or object store contains readable plaintext, Ravi operators can
accidentally or intentionally access customer mail. The product requirement is
stronger: encrypted application payloads, scoped decrypt, audit, and
organization isolation.

Cloudflare Email Service is attractive as the first adapter because it combines
inbound routing, outbound sending, Workers, Queues, and object storage in one
programmable environment. It is still beta, so the product model must remain
adapter-neutral and allow future SES/Postmark/Resend adapters.

`ravi.bot` is the initial managed mail namespace because it is the core
product apex and where existing agent mail already lands. `ravi.so` is
reserved for platform surfaces such as `link.ravi.so` (Ravi Connectors)
and is intentionally NOT used for mail. `ravi.page` already carries the
hosted artifact/site meaning. Every managed local part is required to end
with `-<orgSlug>` so addresses stay globally unique on the shared apex
without leaking tenant slug inventory through "address unavailable"
errors. Customer-managed (BYO) domains are a planned next step and
intentionally exempt from the suffix rule.

References checked on 2026-05-11:

- Cloudflare Email Service overview: https://developers.cloudflare.com/email-service/
- Cloudflare Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Cloudflare Email Service limits: https://developers.cloudflare.com/email-service/platform/limits/
- Cloudflare Email Workers: https://developers.cloudflare.com/email-service/api/route-emails/email-handler/
- AWS SES pricing: https://aws.amazon.com/ses/pricing/
- OWASP Cryptographic Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
- AWS KMS envelope encryption: https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html
- NIST AES-GCM recommendation: https://csrc.nist.gov/pubs/sp/800/38/d/final
