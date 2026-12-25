# Why

Email providers differ strongly in maturity, price, inbound handling,
deliverability controls, and operational model.

Cloudflare Email Service is the best fit for a first Ravi-native agent mailbox
because inbound routing and Workers make it natural to create many agent
addresses, route mail to code, enqueue work, and keep the architecture close to
Ravi Pages.

Cloudflare's main risk is beta status and sending limits. That is why the Ravi
model must avoid depending directly on Cloudflare product semantics.

SES is cheaper and more mature for high-volume outbound, but it pushes more
operational complexity onto us. It is a good fallback adapter, not necessarily
the best initial product abstraction.

Provider neutrality gives us room to route:

- inbound agent mail through Cloudflare;
- high-volume transactional outbound through SES;
- developer-friendly transactional email through Resend/Postmark later;
- enterprise domains through customer-selected adapters.

References:

- Cloudflare Email Service: https://developers.cloudflare.com/email-service/
- Cloudflare Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Cloudflare Email Service limits: https://developers.cloudflare.com/email-service/platform/limits/
- Cloudflare Email routing rules and addresses: https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/
- AWS SES pricing: https://aws.amazon.com/ses/pricing/
