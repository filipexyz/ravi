# Why

Envelope encryption is the right default because it separates high-volume data
encryption from key management. Message payloads can be encrypted locally with
fast symmetric keys, while key-encryption keys can be rotated, scoped, audited,
and eventually backed by an external KMS.

Unique per-message CEKs reduce blast radius. A compromised content key exposes
one message or attachment, not an entire organization.

AES-GCM is the conservative first choice because it is widely available in
standard runtimes and is specified by NIST as an authenticated encryption mode.
Authenticated encryption matters because email payload integrity is as important
as confidentiality; the agent must not operate on tampered content.

R2 encryption at rest and provider storage encryption are useful but
insufficient. They protect against low-level storage compromise, not against
application/database/operator access to plaintext. Ravi's promise requires
application-level encryption before persistence.

The v1 enterprise posture is Ravi-managed keys because it keeps onboarding
simple and lets Ravi own the full security/control plane. Customer-managed keys
can be added later if enterprise demand requires stronger customer custody, but
BYOK would add key availability, support, recovery, and UX complexity before the
core mail plane is proven.

Cloudflare Secrets Store fits the current direction because Ravi Pages and the
mail adapter are already Cloudflare-oriented. The important boundary is that
Secrets Store stores sensitive root material for Workers; Ravi still owns the
mail-specific envelope encryption model and metadata needed for per-org,
per-mailbox, and per-message isolation.

References:

- OWASP Cryptographic Storage Cheat Sheet: https://cheatsheetseries.owasp.org/cheatsheets/Cryptographic_Storage_Cheat_Sheet.html
- AWS KMS envelope encryption: https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html
- Google Cloud KMS envelope encryption: https://docs.cloud.google.com/kms/docs/envelope-encryption
- NIST SP 800-38D AES-GCM: https://csrc.nist.gov/pubs/sp/800/38/d/final
- Cloudflare R2 data security: https://developers.cloudflare.com/r2/reference/data-security/
- Cloudflare R2 SSE-C: https://developers.cloudflare.com/r2/examples/ssec/
- Cloudflare Secrets Store Workers integration: https://developers.cloudflare.com/secrets-store/integrations/workers/
