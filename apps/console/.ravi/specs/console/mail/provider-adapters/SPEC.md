---
id: console/mail/provider-adapters
title: "Ravi Mail Provider Adapters"
kind: feature
domain: console
capability: mail
feature: provider-adapters
tags:
  - mail
  - providers
  - cloudflare
  - ses
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Provider Adapters

## Intent

Provider adapters connect Ravi Mail to external email infrastructure without
letting provider vocabulary leak into product logic.

The first recommended adapter is Cloudflare Email Service because it supports
inbound routing, outbound sending, Workers, Queues, and object storage close to
the existing Ravi Pages architecture.

AWS SES SHOULD remain the main fallback candidate for mature high-volume
outbound or enterprise deliverability needs.

## Adapter Boundary

Adapters MUST translate provider facts into Ravi mail facts.

Provider-specific ids, request ids, routing rule ids, bucket/object keys, API
tokens, SMTP credentials, and raw provider event payloads MUST NOT appear in
user-facing API responses.

Provider facts MAY be stored as internal evidence when:

- hashed or redacted where possible;
- scoped to organization and mailbox;
- excluded from UI and CLI default payloads;
- safe to include in support/debug output.

## Initial Cloudflare Adapter

The Cloudflare adapter SHOULD use:

- Email Routing for inbound;
- Email Workers `email()` handler for ingress;
- Email Sending Workers binding or REST API for outbound;
- Workers Queues for asynchronous parse/classify/delivery processing;
- R2 or equivalent object storage for encrypted raw MIME and attachments;
- Analytics/logs only for operational metadata, not plaintext content.

For the initial Cloudflare implementation, Console SHOULD remain the control
plane for auth, policy, encrypted storage, audit, and usage. The Mail Worker
SHOULD remain the provider data plane for outbound delivery via the
Cloudflare `send_email` binding. Console may pass plaintext outbound
subject/body to the Worker only after send authorization and only over the
internal bearer-token boundary; that transient payload MUST NOT be persisted or
logged by either side.

Cloudflare is beta for Email Service as of 2026-05-11. The adapter MUST be
isolated behind a capability boundary so provider changes do not force Ravi
model changes.

The Cloudflare adapter MUST support Ravi-managed domains for default agent
addresses.

For customer-managed domains, the initial Cloudflare adapter MUST support only
provider-backed routable domain modes. Ownership DNS verification alone is not
sufficient. The V1 self-serve mode is a domain or subdomain delegated to
Ravi-controlled Cloudflare infrastructure so Cloudflare can configure Email
Routing and Email Service for that recipient domain.

Manual MX-only onboarding for externally hosted DNS MUST be reported as
unsupported by the Cloudflare adapter until Ravi adds a separate SMTP ingress,
customer-owned Cloudflare connection, or another provider adapter that can route
mail for externally hosted domains.

The first Ravi-managed mailbox namespace MUST use `ravi.bot`. `ravi.so`
is reserved for platform surfaces such as `link.ravi.so` (Ravi Connectors)
and MUST NOT be used as a mail apex. `ravi.page` SHOULD remain focused on
Pages/site hosting.

The Console domain setup flow SHOULD track:

- MX/routing readiness;
- SPF/DKIM/DMARC or equivalent sending readiness;
- inbound route readiness;
- outbound sender readiness;
- whether the provider can actually route the requested recipient domain;
- provider limits that affect the domain.

Catch-all support MUST be represented as a Ravi route capability. For
`ravi.bot`, provider catch-all SHOULD be enabled and Ravi MUST route only
configured addresses, aliases, or route patterns. Unmatched mail MUST be
rejected or dropped before expensive processing.

For customer-managed domains, catch-all MUST be opt-in/configurable.

For customer-managed domains, provider setup SHOULD be domain-level. The adapter
MUST NOT require one provider routing rule per mailbox as the normal path.
Mailbox creation should create Ravi `mail_routes` only after the domain-level
provider route is ready.

If an adapter cannot route a whole verified domain/subdomain to the Ravi Mail
Worker, it MUST declare that limitation in its capability matrix. Console MUST
then block customer-domain activation or route creation with a Ravi-safe
capability error instead of creating an unbounded number of provider rules.

Provider limits that affect mailbox count, route count, catch-all, sending, or
DNS onboarding MUST be normalized into Ravi capability state and internal setup
evidence. Users see Ravi limits and readiness, not provider quota names.

## Future SES Adapter

The SES adapter SHOULD be considered when:

- Cloudflare beta limits block production sending;
- dedicated IP/reputation controls become necessary;
- enterprise customers require AWS-native infrastructure;
- pricing at high outbound volume makes SES materially cheaper.

SES-specific receipt rules, S3 objects, SNS/SQS events, Mail Manager, dedicated
IPs, and deliverability features MUST still be translated to Ravi mail events.

## Capability Matrix

Every adapter MUST declare:

- inbound support;
- outbound support;
- attachments support;
- maximum message size;
- recipient count limits;
- custom domain support;
- catch-all/subaddress support;
- suppression/bounce event support;
- delivery event support;
- rate limit model;
- domain-level routing support;
- mailbox-level routing support, when needed as a legacy fallback;
- customer-owned provider account support;
- delegated subdomain support;
- cost dimensions;
- beta/GA support status.

Ravi MUST not schedule work on an adapter feature unless the adapter declares
that capability.

## Pricing Dimensions

Provider cost MUST be normalized into Ravi usage events:

- `mail.messages.inbound`;
- `mail.messages.outbound`;
- `mail.recipients.outbound`;
- `mail.bytes.inbound`;
- `mail.bytes.outbound`;
- `mail.attachments.bytes_stored`;
- `mail.parser.jobs`;
- `mail.delivery.events`;
- `mail.suppression.events`.

Pricing calculations MUST be internal and provider-neutral. Users see Ravi Mail
usage, not provider line items.

## Acceptance Criteria

- Product code depends on `MailProviderAdapter`, not on a provider SDK directly.
- Provider beta/limit failures are surfaced as Ravi capability errors.
- Inbound/outbound events are normalized before persistence.
- Provider payloads never bypass encryption rules.
- Usage events can attribute cost by org, project, mailbox, agent, and message.
