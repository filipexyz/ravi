---
id: console/domains
title: "Console Domain Claims"
kind: capability
domain: console
capability: domains
tags:
  - domains
  - ownership
  - dns
  - pages
applies_to:
  - organization domains
  - Pages custom domains
owners:
  - ravi-console
status: draft
normative: true
---

# Console Domain Claims

## Intent

Console Domain Claims define how Ravi proves and owns customer-controlled
domains at the organization level before Ravi Pages binds those domains to
hosted sites.

A verified domain is not inherently a serving domain. It is an
organization-owned claim that Ravi Pages activates through a separate binding
with its own DNS records, readiness state, entitlements, and rollback.

Ravi Mail customer-managed domains are explicitly deferred until Ravi owns a
proper inbound gateway or provider-backed inbound adapter. The current Domains
surface MUST NOT create Mail bindings or ask customers to point MX records at
Cloudflare Email Routing.

## Invariants

- Domain ownership MUST be organization-scoped.
- A customer-managed root claim MUST NOT be active or pending in more than one
  organization at the same time.
- Products MUST NOT implement competing domain ownership stores.
- Current self-serve product binding support is Pages-only.
- Verifying a domain claim MUST NOT automatically enable Pages serving, Mail
  receiving, or Mail sending.
- Product-specific DNS readiness MUST be tracked on the product binding, not as
  the root ownership claim.
- Public errors MUST NOT reveal which organization owns or is verifying a
  domain.
- Provider-specific ids, DNS provider payloads, route ids, token values, and
  account ids MUST NOT be exposed in public UI or APIs.

## Model

The shared domain model SHOULD include:

```text
domain_claims
  id
  organization_id
  normalized_domain
  display_domain
  ownership_mode
  status
  verification_status
  verification_method
  verification_json
  created_by_actor_type
  created_by_actor_id
  verified_at nullable
  disabled_at nullable
  deleted_at nullable
  created_at
  updated_at

domain_bindings
  id
  organization_id
  domain_claim_id
  product
  hostname
  status
  readiness_json
  policy_json
  created_at
  updated_at
```

Product-specific tables MAY refine the binding:

```text
page_domain_bindings
  domain_binding_id
  page_site_id
  hostname
  edge_readiness_json

```

Existing product tables MAY be migrated toward this shape incrementally, but new
custom-domain work MUST preserve the separation between root ownership claim and
product binding.

## Ownership Modes

The root claim MUST distinguish:

```text
ravi_managed
  Domain or subdomain controlled by Ravi and shared or dedicated by product.

customer_managed
  Domain or subdomain controlled by a customer organization and verified by Ravi.
```

Ravi-managed shared domains (the managed mail zone and the Pages hosting zone; the list is `PLATFORM_RESERVED_SUFFIXES` in `src/server/console/domains.ts`) MAY be used by
many organizations through product-specific allocation rules. Customer-managed
domains MUST be globally exclusive across organizations for all non-deleted
claim states.

## Hostname Scope

A claim can cover a domain or delegated subdomain. A product binding can use the
claim itself or a hostname under the claim when policy allows it.

Examples:

```text
claim: empresa.example
  pages binding: www.empresa.example
  pages binding: app.empresa.example
```

Products MUST validate that a requested binding hostname is equal to or under
the verified claim and does not conflict with another active binding.

## End-To-End Linking Flow

Console MUST expose domain ownership and inventory from the organization
Domains surface. Creating a Pages custom hostname MUST happen from the target
Pages site configuration so the user does not have to choose project/site
context manually.

The canonical user flow is:

```text
1. User opens Organization -> Domains to create or verify reusable ownership
   claims.
2. User opens a Pages site configuration to add a custom hostname for that site.
3. User enters the root domain or delegated subdomain they control.
4. Console normalizes the input and checks global claim availability.
5. Console creates or reuses an organization domain claim.
6. Console generates ownership verification instructions.
7. User adds DNS TXT or delegates the requested subdomain.
8. Console runs DNS verification checks until ownership is verified.
9. From the Pages site configuration, user creates one or more Pages hostname
   bindings under that verified claim. Pages MUST default to `www.<domain>`.
   The apex MAY be bound as a serving hostname; its DNS instruction MUST say
   that the provider has to support CNAME flattening or ALIAS/ANAME at the
   root, because Ravi Pages has no fixed IPs for plain A records.
10. Each product binding shows its own DNS/provider readiness checklist.
11. Binding becomes active only after that product's readiness is satisfied.
```

Product-context shortcuts MUST still use the same underlying claim flow:

```text
Pages -> Add custom hostname -> create/reuse domain claim -> create Pages binding
```

The Pages CLI shortcut MUST be an idempotent setup operation, not a thin binding
call that assumes an undocumented claim already exists. Given a hostname, it
MUST derive the registrable ownership domain with a maintained Public Suffix
List, prefer an existing verified organization claim that covers the hostname,
and otherwise create or reuse the organization's pending claim.

The same command MUST advance setup on every execution:

```text
no claim
  -> create claim -> ownership DNS action
pending claim
  -> verify ownership -> ownership DNS action or Pages binding
verified claim
  -> create/reuse Pages binding -> CNAME/TLS action or ready
pending Pages binding
  -> provider readiness check -> CNAME/TLS action or ready
```

DNS propagation is asynchronous, so one invocation cannot guarantee a ready
domain. While external action is required, CLI responses MUST use the explicit
non-terminal code `DOMAIN_SETUP_REQUIRED` and include the hostname, exact safe
DNS record instruction, and instruction to rerun the same command.

Setup has three ordered steps per hostname: `ownership` (TXT on the claim),
`dns` (the hostname points to the Pages CNAME target) and `certificate`
(provider hostname and TLS active). The response MUST name the current step
(`step N of 3`) in the message and carry the steps in `error.details.setups`
with each step's status (`done`, `pending`, `blocked`) and safe records. While
ownership is pending, the response MUST already include the hostname's CNAME
with the TXT, so the customer can finish DNS in one visit.

A global host is customer-side wildcard DNS, `*.<parent> CNAME <target>`,
added once. Every later hostname under that parent passes the `dns` step
without a new record; Console still provisions one non-wildcard provider
custom hostname per bound hostname. Setup MUST offer the wildcard record for
subdomain hostnames and report whether it is already active (probed with a
random label). Unbound hostnames under a global host never reach the Pages
Worker, so they fail at the edge instead of returning a Pages 404. They MUST NOT
misclassify this state as malformed `PAYLOAD_INVALID` or require the user to
discover and operate a separate Console claim flow first.

The Console response message for `DOMAIN_SETUP_REQUIRED` remains authoritative
and MUST be actionable. CLI bridges MUST recognize this code and may surface
that server-authored DNS instruction; generic cloud-error redaction MUST remain
in place for every other unknown/provider error. Older clients may still reduce
the response to a generic local code until upgraded.

For Pages, the shortcut MUST surface the DNS target for the hostname and MUST
not leave the user with only duplicated raw status labels such as
`pending/pending`.

If the claim already exists for the organization, Console SHOULD skip ownership
verification and proceed to product binding setup, unless verification is stale,
revoked, disabled, or expired by policy.

## API Contract

The public/server contract SHOULD be shaped around root claims and bindings:

```text
GET    /api/console/domains
POST   /api/console/domains/claims
GET    /api/console/domains/claims/:claimId
POST   /api/console/domains/claims/:claimId/verify
POST   /api/console/domains/claims/:claimId/verification-token/rotate
GET    /api/console/domains/claims/:claimId/bindings
POST   /api/console/domains/claims/:claimId/bindings
GET    /api/console/domains/bindings/:bindingId
POST   /api/console/domains/bindings/:bindingId/check
POST   /api/console/domains/bindings/:bindingId/disable
```

Product APIs MAY wrap these endpoints for UX convenience, but they MUST call the
same domain service rather than duplicating claim logic.

When a Pages hostname binding already exists in the same organization, a
product-context create request from a different target Page site MUST rebind the
existing binding to that target site instead of returning a false idempotent
success for the old target. Same-hostname/same-site requests remain idempotent.
Cross-organization hostname conflicts MUST still return a coarse unavailable
error.

Binding creation input SHOULD include:

```json
{
  "product": "pages",
  "hostname": "www.empresa.example",
  "target": {
    "siteId": "page_site_id"
  }
}
```

Responses MUST include:

- Ravi-owned claim id;
- Ravi-owned binding id;
- normalized/display hostname;
- ownership status;
- product readiness status;
- safe DNS instructions;
- safe next actions.

Responses MUST NOT include provider account ids, provider route ids, provider
tokens, raw DNS provider payloads, or other organizations' ownership details.

## Under The Hood

The domain service owns root claim operations:

```text
normalize input
  -> validate public suffix / reserved platform domains / IDN equivalence
  -> check global customer-managed claim uniqueness
  -> create domain_claim
  -> generate verification token
  -> persist sanitized verification state
  -> emit audit
```

Verification checks run as idempotent operations:

```text
domain_claim
  -> DNS resolver/provider lookup
  -> compare expected ownership record/delegation evidence
  -> update verification_status
  -> emit audit/event
```

Product binding operations run after claim ownership is verified:

```text
domain_claim + product request
  -> validate hostname is within claim scope
  -> validate product entitlement/quota
  -> validate product-specific permissions
  -> create domain_binding
  -> create product-specific binding row
  -> create provider provisioning/check job when needed
  -> emit audit/event
```

A product binding is the durable Console control-plane record that connects one
hostname to one product target. For Pages, the binding MUST provision a
Cloudflare for SaaS Custom Hostname on the Pages hosting (SaaS) zone and keep the
customer-facing DNS instruction stable:

```text
customer hostname: www.empresa.example
DNS record:        CNAME www.empresa.example -> cname.pages.example.test
edge provider:     Cloudflare Custom Hostnames / SSL for SaaS
edge worker route: */* on the Pages hosting SaaS zone
runtime lookup:    page_domain_bindings.hostname -> page_site
```

Pages MUST support these binding modes:

```text
www.empresa.example
  serves the target Page site directly

app.empresa.example
  serves the target Page site directly

*.empresa.example
  serves any matching subdomain through the target Page site unless a more
  specific binding exists

empresa.example
  serves the target Page site directly (needs CNAME flattening or ALIAS at
  the customer's DNS). Bindings saved before apex serving keep their stored
  `redirect` policy, which redirects to www.empresa.example preserving path and
  query string, until they are rebound.
```

Specific hostname bindings MUST take precedence over wildcard bindings.
Wildcard bindings MUST use Cloudflare wildcard custom hostname support. Because
wildcard certificates cannot use HTTP DCV, Console MUST persist and display
safe provider validation DNS records when Cloudflare returns TXT/CNAME
validation evidence, whether the evidence is returned as SSL validation records
or delegated DCV records.

The Console check operation MUST be idempotent:

```text
domain_binding
  -> find existing Cloudflare custom hostname by hostname
  -> create it when missing
  -> patch it when present but not ready so HTTP DCV can retry after DNS changes
  -> persist only sanitized readiness state
```

Pages readiness is `ready` only when the Cloudflare custom hostname status and
the managed SSL status are both active. Pending certificate issuance,
unauthorized provider access, missing zone configuration, and rate limiting MUST
remain visible as sanitized readiness reasons without exposing provider ids,
account ids, API tokens, or raw Cloudflare payloads.

The Pages Worker MUST be routed broadly enough for customer custom hostnames.
The `*.pages.example.test/*` route covers Ravi-owned subdomains, but Cloudflare for SaaS
custom hostnames require traffic entering the SaaS zone to match a Worker route
such as `*/*`.

The Pages Worker MUST NOT reject customer custom hostnames with a
`*.pages.example.test`-only allowlist. The Worker should pass the request hostname and
path to the Console resolver, which remains the authority for whether a Page,
redirect, or not-found response exists for that hostname.

A product binding is not itself a DNS record, certificate, mailbox, or page
route. Product-specific provisioning jobs translate the binding into the
infrastructure needed by that product.

Provider provisioning/check jobs MUST be idempotent. Re-running a check MUST
update readiness state and safe evidence without creating duplicate provider
resources or duplicate product bindings.

Disabling a root claim MUST disable or suspend active Pages bindings for that
claim according to Pages retention rules. Disabling a product binding MUST NOT
disable the root claim.

## Product Binding Rules

Pages bindings own web serving concerns:

- hostname to site mapping;
- edge route readiness;
- TLS/certificate readiness;
- public/private access policy;
- cache/edge manifest state;
- Pages billing dimensions.

Pages MUST NOT mutate MX, DKIM, SPF, DMARC, or Mail Worker routing records.
Mail MUST NOT be exposed as a customer-managed domain binding until a dedicated
Mail custom-domain spec selects the inbound architecture.

## DNS And Verification

Root ownership verification SHOULD use DNS TXT or delegated-zone evidence. The
verification token MUST be random, scoped to organization and domain, auditable,
rotatable, and expirable.

Product bindings MAY require additional DNS records after ownership is verified:

- Pages: CNAME/A/AAAA, Worker route, TLS/certificate state.

The root claim MUST show ownership verification state. Product bindings MUST
show capability readiness state. UI MUST NOT collapse these into one generic
"verified" badge.

## Security

Domain claim operations are organization-security mutations. Create, verify,
rotate token, disable, delete, and transfer operations MUST emit audit.

Domain transfer between organizations MUST NOT be self-serve until a future spec
defines support and approval flow.

Domain normalization MUST:

- lowercase and trim input;
- convert IDN to ASCII/punycode for uniqueness;
- preserve a safe display form separately when needed;
- reject public suffixes, bare TLDs, malformed hostnames, IP literals, and Ravi
  platform-reserved domains;
- treat equivalent Unicode/ASCII spellings as the same claim.

## Validation

- Verify a customer-managed claim once, then bind one or more Pages hostnames
  without re-verifying root ownership.
- Prove that creating a Pages binding does not create or mutate Mail domain,
  mailbox, MX, DKIM, SPF, DMARC, or route state.
- Prove duplicate customer-managed claims across organizations are rejected with
  coarse public errors.
- Prove binding hostnames must equal or be under the verified claim.
- Prove root ownership verification is separate from Pages readiness.
- Prove provider ids and raw DNS/provider payloads do not appear in public API,
  CLI, or UI responses.

## Known Failure Modes

- Pages implements a separate claim table instead of using `console/domains`.
- A domain is marked "verified" in UI even though only ownership is verified and
  product DNS is incomplete.
- Mail setup mutates web DNS/edge routing or Pages setup mutates MX/DKIM records.
- A user can still create a Mail binding through the public Domains API before a
  dedicated Mail inbound architecture exists.
- A public error reveals which organization already owns a domain.
