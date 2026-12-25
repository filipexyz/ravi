# Why

Cloudflare is a strong first implementation target because the pieces line up
with the Ravi Pages architecture:

- Email Routing can hand inbound email to Workers.
- Email Service can send outbound email through Workers bindings or REST API.
- Workers provide Web Crypto for first-write encryption.
- R2 can store encrypted raw MIME and attachments.
- Queues can decouple parsing, delivery, and metering.
- Secrets Store can centralize root/control secrets for Workers.

The main caveat is that Email Service is still beta and Cloudflare Secrets Store
is a secrets-management service, not a full external KMS. Ravi therefore must
keep the product and encryption model provider-neutral.

Important reference findings checked on 2026-05-11:

- Cloudflare Email Service is the new home for Email Routing and adds sending.
- Email Routing rules can route to Workers with an `email` handler.
- Catch-all and subaddressing are supported by Email Routing.
- Email Sending and Email Routing have separate DNS records and verification
  flows.
- Email Sending supports Workers binding and REST API.
- Workers Web Crypto exposes `crypto.getRandomValues` and `crypto.subtle`.
- Secrets Store provides account-level encrypted secrets and Worker bindings,
  but requires async `get()` and production/local setup differences.

References:

- Cloudflare Email Service: https://developers.cloudflare.com/email-service/
- Domain configuration: https://developers.cloudflare.com/email-service/configuration/domains/
- Routing rules and catch-all: https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/
- Inbound Email handler: https://developers.cloudflare.com/email-service/api/route-emails/email-handler/
- Send emails Workers API: https://developers.cloudflare.com/email-service/api/send-emails/workers-api/
- Send emails REST API: https://developers.cloudflare.com/email-service/api/send-emails/rest-api/
- Cloudflare Agents Email reference: https://developers.cloudflare.com/agents/api-reference/email/
- Workers Web Crypto: https://developers.cloudflare.com/workers/runtime-apis/web-crypto/
- Secrets Store Workers integration: https://developers.cloudflare.com/secrets-store/integrations/workers/
- Email storage and processing example: https://developers.cloudflare.com/email-service/examples/email-routing/email-storage/
