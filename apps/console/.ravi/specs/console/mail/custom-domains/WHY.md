# Ravi Mail Custom Domains / WHY

## Rationale

Custom domains are not just cosmetic aliases. They affect trust, billing,
deliverability, DNS ownership, abuse risk, and cross-tenant isolation. Modeling
root ownership through `console/domains` keeps the claim reusable by Pages and
Mail while allowing each product to own its readiness and billing.

## Why Organization-Level Ownership

A domain is a company asset. Projects and agents can use mailboxes under that
domain, and Pages sites can use hostnames under that domain, but neither should
own the root claim itself. Organization-level ownership also gives Ravi one
place to enforce suspension, DNS revocation, operator actions, and audit.

## Why Subdomain Delegation First

The first self-serve version should prefer delegated subdomains such as
`mail.customer.com`.

That avoids breaking the customer's existing Google Workspace, Microsoft 365, or
other apex-domain mail. It also gives Ravi room to automate Cloudflare/provider
setup without requiring the customer to give Ravi broad DNS credentials for
their whole company domain.

Apex-domain support remains valuable, but it needs a migration wizard, existing
MX detection, coexistence rules, rollback, and support readiness. It should not
be the first implementation path.

## Why Not One Provider Rule Per Mailbox

Ravi already has a route table. Provider-level mailbox rules duplicate that
state and do not scale. Cloudflare Email Routing has low practical rule/address
limits compared with the number of addresses a customer may expect from a mail
product. A single domain-level Worker route plus internal Ravi routing is the
correct control-plane/data-plane split.

## Why No Org Suffix On Customer Domains

The org suffix exists only because `ravi.bot` is a shared managed namespace. A
customer-managed Mail domain is already exclusive to the organization, so Ravi
must not append `-<orgSlug>` to addresses under that bound domain. If
`customer.com` is the exact bound routable Mail domain, `support@customer.com`
is the expected product behavior. If the V1 binding is the delegated
`mail.customer.com` subdomain, the corresponding address is
`support@mail.customer.com`.

Appending `-<orgSlug>` to customer-domain addresses would make custom domains
feel broken and would leak Ravi's internal multi-tenant addressing strategy into
the customer's brand.

## Why Separate Inbound And Outbound Readiness

Receiving mail and sending authenticated mail require different provider and DNS
state. A domain can receive through MX/routing before DKIM/SPF/DMARC/bounce
records are ready for sending. Collapsing that into a single `verified` state
causes confusing UI and unsafe outbound enablement.

## Why Billing Gates Must Exist Early

Custom domains are planned as a paid service. Adding them without entitlement
checks creates migration pain later because free organizations may accumulate
unbounded domains, catch-all routes, storage, and outbound reputation risk.
Entitlement checks can initially be permissive for internal plans, but the
contract must exist before public self-serve.

## References Checked

Checked on 2026-06-05:

- Cloudflare Email Service overview: https://developers.cloudflare.com/email-service/
- Cloudflare Email Service domain configuration: https://developers.cloudflare.com/email-service/configuration/domains/
- Cloudflare Email Service pricing: https://developers.cloudflare.com/email-service/platform/pricing/
- Cloudflare Email Routing limits: https://developers.cloudflare.com/email-routing/limits/
- Cloudflare routing emails to Workers: https://developers.cloudflare.com/email-service/get-started/route-emails/
