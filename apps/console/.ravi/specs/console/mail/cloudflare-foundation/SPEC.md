---
id: console/mail/cloudflare-foundation
title: "Ravi Mail Cloudflare Foundation"
kind: feature
domain: console
capability: mail
feature: cloudflare-foundation
tags:
  - mail
  - cloudflare
  - email-service
  - workers
  - encryption
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Cloudflare Foundation

## Intent

This spec defines the Cloudflare resources and implementation boundaries needed
to run Ravi Mail end to end: inbound mail, outbound mail, encrypted storage,
async processing, audit, metering, and CLI/Console control.

This is the first production slice of Ravi Mail. It MUST NOT be described as an
MVP in product/spec language. The implementation can be incremental, but the
architecture is the final direction unless a later spec supersedes it.

## Cloudflare Resources

Ravi Mail needs these Cloudflare resources:

- Email Service onboarded for `ravi.bot` or the chosen managed mail apex/subdomain;
- Email Routing rule for catch-all inbound to the Ravi Mail Worker;
- Email Sending enabled for outbound from verified Ravi-managed and customer
  domains;
- a dedicated Mail Worker with `email`, `fetch`, and `queue` handlers;
- `send_email` binding for outbound;
- R2 bucket for encrypted raw MIME, parsed payload blobs, and attachments;
- Queue for inbound parse/classify jobs;
- Queue for outbound send jobs if sends are initiated from Console/API;
- Queue for usage/audit delivery when hot paths should not block;
- Dead-letter queues for parse, send, and usage jobs;
- Secrets Store binding for root mail wrapping material and internal control
  tokens;
- Worker secrets or Secrets Store entries for Console internal API credentials;
- observability/logs with strict no-plaintext policy.

The first concrete Worker MAY be named `ravi-mail`. The exact name is not
product-visible.

## Managed Domain Setup

`ravi.bot` is the initial Ravi-managed mailbox namespace.

Cloudflare Email Service domain onboarding MUST verify:

- sending DNS readiness;
- routing DNS readiness;
- DKIM/SPF/DMARC readiness;
- MX records for routing;
- bounce handling records for sending;
- subaddressing setting if used;
- catch-all rule pointing to the Mail Worker.

Cloudflare docs state that Email Sending and Email Routing have separate DNS
records and verification flows. Ravi MUST track both states separately.

## Customer Domain Setup

Customer-managed domains MUST be represented in Ravi as `mail_domains`.

Cloudflare-backed customer domains MUST use a routable Cloudflare domain mode.
Cloudflare Email Routing and Email Service require domain configuration and DNS
verification before routing or sending can be used. The self-serve V1 mode is a
domain or subdomain delegated to Ravi-controlled Cloudflare infrastructure.

Manual MX-only onboarding for domains that are not controlled by Ravi's
Cloudflare account is NOT a supported Cloudflare V1 mode. If Ravi wants that UX,
Ravi must add a separate SMTP ingress or provider adapter that can accept mail
for externally hosted domains.

The first customer-managed Cloudflare setup SHOULD prefer a delegated
subdomain, for example `mail.customer.com`, controlled by Ravi's Cloudflare
account. Customer-owned Cloudflare account onboarding MAY be added later as a
separate provider capability.

The Console setup flow MUST:

- collect the customer domain or subdomain;
- generate ownership verification instructions;
- verify ownership before enabling inbound or outbound;
- verify sending records separately from routing records;
- verify routing records separately from sending records;
- show separate inbound and outbound readiness;
- let the customer choose explicit routes and, when allowed, catch-all;
- avoid exposing provider-specific ids in public APIs.

If Cloudflare requires the domain to be in the same Cloudflare account for
managed onboarding, Ravi MUST model that as a provider capability constraint.
If customer-owned Cloudflare account onboarding is required later, it MUST be a
separate provider-connection flow.

Cloudflare Email Routing and Email Service provider setup for customer-managed
domains SHOULD create domain-level routing to the Mail Worker. Mailbox creation
MUST NOT require a new Cloudflare routing rule for each mailbox on that domain.
Ravi `mail_routes` remain the source of truth for exact local parts, aliases,
patterns, and catch-all behavior.

If provider limits make domain-level routing impossible for a domain mode, the
adapter MUST report a capability error before domain activation instead of
silently falling back to mailbox-level provider rules.

## Inbound Flow

Inbound mail MUST use the Worker `email()` handler.

Required flow:

```text
Cloudflare Email Routing
  -> Mail Worker email(message, env, ctx)
  -> normalize envelope metadata
  -> route lookup in Console or local route cache
  -> reject/drop unmatched mail
  -> size and abuse checks
  -> encrypt raw MIME before durable storage
  -> put ciphertext in R2
  -> enqueue parse/classify job
  -> persist/ingest metadata through Console API
  -> emit audit and usage events
```

The Worker MUST NOT log sender, subject, body, raw MIME, attachment names, or
decrypted content.

If route lookup requires Console and Console is unavailable, the Worker SHOULD
choose the least risky behavior: temporary failure/retry if supported by the
Email handler, or safe drop with operator alert for configured low-value
catch-all mail. The exact failure mode MUST be validated during implementation.

## Encryption In Worker

The Worker SHOULD perform first-write encryption before R2 persistence.

Required crypto primitives:

- CSPRNG via Workers `crypto.getRandomValues`;
- authenticated encryption via Workers Web Crypto `crypto.subtle`;
- default algorithm `AES-256-GCM`;
- random 96-bit nonce per encryption operation;
- AAD binding ciphertext to organization, mailbox, message, payload kind, and
  key version.

Secrets Store MAY provide root wrapping material to the Worker. Ravi still owns:

- mailbox/message key generation;
- wrapped key records;
- key versions;
- key rotation state;
- decrypt policy;
- audit.

Plaintext keys and plaintext email payloads MUST NOT be stored in R2, database,
KV, logs, queue messages, or analytics.

## Parse And Attachment Flow

Parsing MUST be asynchronous when possible.

Parse queue messages MUST contain only:

- organization id;
- mailbox id;
- message id;
- encrypted object refs;
- safe size/hash metadata;
- request id.

Parser jobs MAY decrypt temporarily after policy validation. Parsed results MUST
be re-encrypted before persistence.

Attachments in first production slice MUST be stored encrypted and marked
`unscanned` or `unknown`. Attachment safety scanning is deferred to a later
service.

## Outbound Flow

Outbound mail SHOULD be initiated through Console API or `ravi mail`.

Required flow:

```text
Console/CLI/Agent send request
  -> policy check
  -> select default mailbox or explicit from
  -> render MIME
  -> encrypt outgoing copy
  -> send through Mail Worker or REST adapter
  -> persist delivery state
  -> emit audit and usage events
```

Preferred first adapter path:

- Workers `send_email` binding for sends originating in Cloudflare runtime;
- REST API only when sending from non-Worker runtime is materially simpler.

Outbound MUST enforce:

- verified sender/domain;
- mailbox send permission;
- recipient limits;
- message/attachment size limits;
- suppression/bounce policy;
- idempotency key.

## Runtime And Console Boundary

Console remains the source of truth for:

- organizations/projects/users/agents;
- mail domains;
- mailboxes;
- routes;
- access policy;
- key metadata;
- audit;
- usage rollups;
- CLI auth.

Cloudflare Worker MAY cache route/domain state only when the cache cannot create
cross-tenant leaks and has safe fallback behavior.

## Acceptance Criteria

- `ravi.bot` can receive configured addresses through Cloudflare Email
  Routing and the Mail Worker.
- Inbound raw MIME is encrypted before R2 persistence.
- Inbound unmatched catch-all mail is rejected or dropped before expensive work.
- Parse jobs use queue messages without plaintext.
- Outbound sends can use the default mailbox or explicit `from`.
- Outbound sends are copied to encrypted storage before or immediately after
  provider send.
- Secrets Store is used only for root/control secrets, not plaintext mail.
- Console remains the source of truth for mail state and policy.
