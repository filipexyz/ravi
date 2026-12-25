---
id: console/mail/custom-domains
title: "Ravi Mail Custom Domains"
kind: feature
domain: console
capability: mail
feature: custom-domains
tags:
  - mail
  - custom-domains
  - billing
  - inbound-gateway
applies_to:
  - mail_domains
  - mailboxes
  - mail_routes
  - mail provider adapters
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Custom Domains

## Intent

Custom mail domains let an organization receive and later send mail from a
domain it controls, while Ravi keeps the same mailbox, route, encryption,
guardrail, audit, and billing model used by Ravi-managed mail.

This capability is not part of the current self-serve custom-domain release.
The active customer-domain implementation is Pages-only. Mail custom domains
MUST remain hidden from public Console UI and public domain binding APIs until
Ravi implements Ravi-operated MX hosts or a provider inbound adapter that can
reliably receive mail for customer-managed domains.

Root domain ownership is governed by `console/domains`. This spec governs the
Mail binding on top of a verified organization domain claim.

Custom domains are a paid-product foundation. The implementation MUST make
domain ownership, routing, quotas, suspension, and provider state explicit from
the first version instead of treating a custom domain as just another mailbox
suffix.

## Invariants

- A custom mail domain MUST bind to an organization-level domain claim governed
  by `console/domains`.
- A mailbox or route MAY be scoped to a project, agent, user, or shared mailbox
  group, but the root domain claim belongs to exactly one organization.
- A customer-managed domain MUST NOT inherit the Ravi-managed `-<orgSlug>`
  suffix rule. The customer chooses the local part, subject to reserved local
  parts, policy, and billing limits.
- A Ravi-managed shared domain such as `ravi.bot` MAY be present in multiple
  organizations. A customer-managed domain MUST NOT be active or pending in more
  than one organization at a time.
- Public APIs and UI MUST return only Ravi-owned domain state. They MUST NOT
  expose Cloudflare zone ids, routing rule ids, Worker names, provider request
  payloads, provider tokens, or raw DNS API responses.
- Provider state MUST be treated as evidence for Ravi domain lifecycle state,
  not as the product model.

## Ownership And Binding Model

Root ownership claims MUST use the shared `console/domains` model. Mail MUST NOT
implement a competing ownership store.

The Mail binding model MUST still distinguish ownership mode explicitly because
Ravi-managed shared domains and customer-managed claims have different mailbox
addressing rules:

```text
ravi_managed
  A Ravi-owned shared or dedicated domain/subdomain that Ravi controls.

customer_managed
  A customer-owned domain/subdomain that the organization proves it controls.
```

`mail_domains` SHOULD become or behave as a Mail product binding. It SHOULD
store or derive at least:

- domain claim id when the domain is customer-managed;
- normalized ASCII domain;
- display domain;
- organization id;
- ownership mode;
- lifecycle status;
- ownership verification status;
- inbound routing readiness;
- outbound sending readiness;
- provider adapter;
- provider capability evidence stored in internal metadata only;
- created/verified/disabled/deleted audit timestamps.

Customer-managed domain claim uniqueness belongs to `console/domains`. Mail
public errors MUST still be coarse, for example `mail_domain_unavailable`,
without naming the owning organization or exposing provider evidence.

Mail domain binding normalization MUST use the root normalization rules from
`console/domains` and then validate Mail-specific constraints:

- the requested Mail binding hostname is equal to or under the verified claim;
- the binding does not conflict with an active Pages or Mail binding in a way
  that would require incompatible DNS records;
- the binding does not target a Ravi platform-reserved hostname.

## V1 Product Shape

The first customer-managed custom-domain release MUST use a provider-backed
routable mail domain mode. A Mail binding is not just ownership metadata: it
must correspond to infrastructure that can actually accept SMTP for the bound
recipient domain.

The only self-serve V1 mode is Ravi-managed delegated DNS/provider control for
the bound mail domain:

```text
supported V1:
  customer delegates the bound mail domain or subdomain to Ravi-controlled
  DNS/provider infrastructure

  Console creates a verified domain claim
    -> creates a Mail binding for the exact recipient domain
    -> provisions provider domain-level routing to the Ravi Mail Worker
    -> generates and checks inbound/outbound DNS readiness

future:
  customer manually adds MX/DKIM/SPF/DMARC records on their DNS provider, only
  after Ravi chooses an SMTP ingress or provider mode that can accept mail for
  domains outside Ravi-controlled DNS/provider infrastructure

future enterprise:
  customer connects their own Cloudflare/provider account through a scoped
  provider connection
```

Subdomain delegation, for example `mail.customer.com`, is the default V1
recommendation because it lets Ravi automate provider setup without taking over
the customer's existing corporate mail. That means addresses are under the bound
recipient domain, for example `support@mail.customer.com`.

A binding for `mail.customer.com` MUST NOT be presented as receiving
`support@customer.com`. Receiving at the customer's apex domain requires a Mail
binding for `customer.com` and an explicit provider mode that can route that
recipient domain safely.

Apex-domain mail routing MUST be a later explicit product decision with
migration checks for existing MX records, Google Workspace/Microsoft 365
coexistence, and support rollback unless the customer intentionally delegates
that exact mail domain to Ravi.

If a provider requires the domain to live in Ravi's provider account for Worker
email routing or sending, Console MUST surface that as a capability constraint
and MUST NOT pretend manual DNS alone is sufficient.

## Mail Binding Flow

The Mail custom-domain binding flow MUST start from a verified root claim from
`console/domains`.

Canonical flow:

```text
verified domain_claim
  -> user chooses Mail on the claim
  -> user selects mail hostname/subdomain, preferably mail.customer.com
  -> Console creates domain_binding(product=mail)
  -> Console creates or links mail_domain binding row
  -> Console generates inbound DNS instructions
  -> Console generates outbound DNS instructions when sending is requested
  -> DNS/provider checks update inbound/outbound readiness independently
  -> domain-level provider routing points the mail hostname to Ravi Mail Worker
  -> user creates mailboxes and routes under the Mail binding
  -> inbound delivery starts only after inbound_ready
  -> outbound sending starts only after outbound_ready and abuse controls
```

Mail binding creation MUST NOT create mailboxes automatically unless the user
explicitly requested a starter mailbox. A verified Mail binding MAY exist with
zero mailboxes while DNS setup is in progress.

The Mail binding readiness checklist MUST include:

- root ownership claim verified;
- Mail binding hostname is equal to or under the claim;
- inbound MX/routing records ready;
- Mail Worker route/provider route ready;
- DKIM/signing records ready when outbound is requested;
- SPF/DMARC guidance recorded;
- bounce/return-path readiness when outbound requires it;
- entitlements for domain, mailbox count, routes, catch-all, and outbound mode.

## Under The Hood

Mail custom-domain setup uses these internal boundaries:

```text
domain_claims
  root ownership, shared with Pages and future products

domain_bindings(product=mail)
  product activation for the mail hostname

mail_domains / mail_domain_bindings
  Mail readiness, provider adapter, inbound/outbound state

mail_routes
  Ravi-owned delivery policy for exact/local-part/subaddress/pattern/catch-all

mailboxes
  customer-visible addresses under the Mail binding
```

Provider setup MUST be asynchronous and idempotent. Re-running setup/checks MUST
not create duplicate provider routes, duplicate mail domains, duplicate
mailboxes, or duplicate Ravi routes.

## Lifecycle

The custom-domain lifecycle MUST separate ownership, inbound, and outbound
readiness. A single `verified` boolean is not sufficient.

Required lifecycle states or equivalent capability state:

```text
draft
  domain entered, not yet claiming provider/DNS resources

pending_ownership
  Ravi generated ownership verification records

ownership_verified
  DNS or delegation proves the organization controls the domain/subdomain

inbound_pending
  ownership is verified but MX/provider route/Worker route is not ready

inbound_ready
  Ravi can receive mail for the domain through the Mail Worker

outbound_pending
  sending records or sender reputation controls are not ready

outbound_ready
  Ravi can send from authorized mailboxes on the domain

active
  at least inbound is ready and the domain is enabled for mailboxes/routes

suspended
  Ravi disabled new delivery/sending due to abuse, billing, ownership loss, or
  operator action while preserving encrypted history

disabled
  organization intentionally turned off the domain

deleted
  domain no longer usable; historical messages/audit remain retained by policy
```

Inbound readiness and outbound readiness MUST be independent. A domain MAY be
inbound-ready while outbound is still pending.

Revocation handling MUST exist before self-serve custom domains ship. If DNS
ownership is lost, Ravi MUST suspend new inbound route changes and outbound
sending for that domain until ownership is restored or the domain is removed.

## Routing Strategy

Provider-level routing for customer-managed domains MUST be domain-level, not
mailbox-level.

The provider SHOULD route the full verified domain/subdomain to the Ravi Mail
Worker once. Ravi then decides delivery with internal `mail_routes`:

- exact address route;
- local-part route;
- subaddress route;
- pattern route when policy allows;
- catch-all route when the plan allows it.

Creating a mailbox on a customer-managed domain MUST create or validate the
matching Ravi route in Console storage. It MUST NOT require creating a new
provider-side routing rule per mailbox.

Catch-all on customer-managed domains MUST be opt-in and entitlement-gated.
Provider catch-all MUST NOT mean all mail is delivered. Unmatched mail MUST be
rejected or dropped before expensive parsing, guardrail calls, attachment
processing, local inbox projection, or agent notification.

Route ambiguity MUST fail closed. If two active routes have the same highest
priority for a recipient, Ravi MUST reject/drop according to domain policy and
emit sanitized audit.

## Mailbox Rules

Customer-managed mailboxes MUST use the exact customer-visible local part after
normalization. Ravi MUST NOT append organization slugs, project slugs, or agent
slugs.

Customer-managed mailbox creation MUST enforce:

- domain belongs to the active organization;
- domain is enabled and at least ownership-verified;
- local part is syntactically valid;
- local part is not a reserved system/compliance local;
- address is globally unique;
- mailbox and route quota allow the operation;
- the caller has mail manage permission;
- provider capability supports the requested mode.

Reserved local parts MUST include at least `postmaster`, `abuse`,
`mailer-daemon`, `security`, `admin`, and `root` until the product explicitly
models compliance/system ownership for those addresses. A later admin flow MAY
allow selected reserved locals after stricter policy and operator review.

## DNS And Provider Records

The setup UI/API MUST show separate record groups for:

- ownership verification;
- inbound MX/routing;
- outbound DKIM/signing;
- SPF guidance when needed;
- DMARC guidance;
- bounce/return-path records when sending requires them.

DNS check results MUST be persisted as sanitized state: expected record, observed
state, status, last checked at, and failure category. They MUST NOT store raw
provider API payloads in public metadata.

DNS records generated for ownership verification MUST be random, scoped to the
organization/domain, auditable, and rotatable. Expired or rotated tokens MUST no
longer verify the domain.

## Entitlements And Billing

Custom domains MUST be entitlement-gated before public self-serve creation.

Initial entitlement dimensions SHOULD include:

- number of customer-managed domains per organization;
- number of mailboxes per customer-managed domain;
- number of routes per domain;
- catch-all enabled/disabled;
- inbound messages per billing period;
- outbound messages and recipients per billing period;
- stored bytes and attachment bytes;
- guardrail scan volume;
- retention period;
- outbound automation enabled/disabled.

Outbound sending from customer-managed domains SHOULD remain disabled until the
domain has outbound readiness and abuse controls. Unlimited self-serve outbound
MUST NOT ship without recipient limits, bounce/suppression handling, usage
metering, and suspension controls.

Billing state MUST be checked before:

- creating a customer-managed domain;
- enabling catch-all;
- creating additional mailboxes/routes above plan limits;
- enabling outbound sending;
- increasing retention or attachment storage limits.

## Security

Custom-domain operations are security-sensitive organization mutations.

Every create, verify, DNS check, provider setup, route change, mailbox creation,
catch-all change, outbound enablement, suspension, disable, and delete operation
MUST emit audit.

Public errors MUST NOT reveal whether another organization owns a domain or
mailbox. Provider setup failures MUST be mapped to Ravi-safe failure categories.

The Mail Worker and internal APIs MUST NOT log sender, recipient, subject, body,
raw MIME, attachment filename, raw DNS tokens, or provider payloads. Route
resolution MAY use envelope sender/recipient transiently but MUST persist only
sanitized hashes/evidence unless the data is encrypted through the mail payload
path.

## Public Contract

Console and CLI APIs MAY expose custom-domain operations only after the
server-side service contract exists.

The public contract SHOULD include:

- list domains;
- create or select a root custom domain claim;
- create Mail binding for a verified claim/hostname;
- show setup state;
- rotate ownership verification token;
- run DNS/provider readiness check;
- enable or disable inbound;
- enable or disable outbound;
- disable/suspend/delete domain;
- create/list/disable mailboxes under a domain;
- create/list/disable routes under a domain.

Responses MUST include Ravi-owned ids/statuses and sanitized setup state only.

## Validation

- Add focused service tests for domain normalization and global claim uniqueness.
- Add tests proving `ravi.bot` remains multi-org while customer-managed domains
  are globally exclusive.
- Add mailbox creation tests proving Ravi-managed domains append `-<orgSlug>` and
  customer-managed domains do not.
- Add provider adapter tests proving custom-domain mailbox creation does not
  create one provider rule per mailbox.
- Add route tests for exact/local-part/subaddress/catch-all ambiguity and
  unmatched rejection/drop.
- Add entitlement tests for domain count, catch-all, mailbox count, route count,
  and outbound enablement.
- Add public API tests proving provider ids and cross-org ownership details are
  not leaked.

## Known Failure Modes

- Two organizations claim the same custom domain because uniqueness only used
  `(organization_id, domain)`.
- A mailbox on a customer domain receives `-<orgSlug>` and becomes an unusable
  address such as `support-acme@customer.com`.
- A provider rule is created per mailbox and hits provider route/address limits.
- A custom domain shows "verified" when inbound works but outbound DNS is broken,
  or vice versa.
- A manual DNS onboarding flow tells the user setup is complete even though the
  provider cannot route Worker email for domains outside Ravi's provider account.
- Catch-all accepts arbitrary inbound mail into agents, causing spam, cost, and
  privacy exposure.
- Public errors reveal another organization's domain or mailbox inventory.
