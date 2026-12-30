# Console Domain Claims / RUNBOOK

## Link A Domain

1. Create or select the organization domain claim.
2. Show ownership verification instructions.
3. Verify the claim through DNS TXT or delegated-zone evidence.
4. Create a product binding:
   - Pages binding for a site hostname;
   - Mail binding for a mail hostname/subdomain.
5. Run product-specific readiness checks.
6. Activate the binding when its readiness checks pass.

The Pages CLI performs these stages through one idempotent command. It is
expected to pause when DNS is required:

```bash
ravi pages domains <project> <site> <hostname> --execute
```

Add the TXT or CNAME record shown by the command, wait for DNS propagation, and
rerun the exact same command. `DOMAIN_SETUP_REQUIRED` means the setup was saved
and is waiting for the displayed external action. `PAYLOAD_INVALID` is reserved
for malformed input and is not a valid ownership/readiness state.

Example combined setup:

```text
claim: empresa.example
  verified by TXT

pages binding:
  hostname: www.empresa.example
  target: page_site_id

mail binding:
  hostname: mail.empresa.example
  target: Ravi Mail Worker + mail routes
```

## Debug Flow

Use this flow when a domain appears available or verified in one product but not
in another.

1. Locate the root domain claim by normalized domain.
2. Confirm it belongs to the expected organization and is not deleted,
   suspended, or disabled.
3. Confirm ownership verification status separately from product readiness.
4. List product bindings for the claim.
5. For a Pages issue, inspect only the Pages binding: hostname, site id, edge
   readiness, TLS state, active release, and route state.
   - The customer-facing DNS record should be `CNAME <hostname> -> cname.pages.example.test`.
     The names in this runbook are examples: the real target is the default in
     `src/server/console/domains.ts` and `src/features/pages/domains-model.ts`,
     and the Pages hosting zone is the zone that serves Ravi-owned page hosts.
   - The Console edge check should create or refresh a Cloudflare for SaaS
     Custom Hostname in the Pages hosting zone.
   - The binding should stay pending until both the custom hostname and managed
     SSL statuses are active.
   - Apex hostnames such as `empresa.example` serve the site once the customer's
     DNS flattens the CNAME at the root (Cloudflare does; others need ALIAS or
     ANAME). Older apex bindings may still be redirect bindings to
     `www.empresa.example`; rebinding them switches them to serving.
   - A customer who adds `*.empresa.example CNAME cname.pages.example.test` once (the global
     host) only needs `ravi pages domains <site> <hostname> --execute` for each
     new subdomain. A subdomain that was never bound answers Cloudflare 522,
     not a Pages 404, because it has no custom hostname in the SaaS zone.
   - Wildcard hostnames such as `*.empresa.example` may require extra TXT/CNAME
     validation records returned by Cloudflare; those records should appear in
     the binding DNS checklist after Check.
   - Normal subdomain bindings using HTTP validation should show the
     customer-facing CNAME as the primary action. Do not show Cloudflare
     `_cf-custom-hostname` ownership TXT as a required user action when the
     CNAME/HTTP path is sufficient; keep that provider record as internal
     evidence or expose it only as fallback edge validation.
   - The Worker route set must include a SaaS-wide route such as `*/*`; a route
     limited to `*.pages.example.test/*` will not capture customer vanity hostnames.
   - A missing Page/release for an active custom hostname should return a
     Pages-level `404`, not Cloudflare `522`. A `522` means the request reached
     the fallback origin instead of the Pages Worker, so inspect the Worker
     deployment, route capture, and Cloudflare for SaaS fallback origin before
     debugging Page content.
   - HTTP requests should redirect to HTTPS before content is served. The Pages
     Worker contains a fallback redirect, but production should also enable the
     Cloudflare zone setting `always_use_https=on` on the Pages hosting (SaaS) zone
     when an operator token with Zone Settings Edit is available.
   - Once active, the Console resolve endpoint must find the Page site through
     `page_domain_bindings.hostname`.
6. For a Mail issue, inspect only the Mail binding: inbound readiness, outbound
   readiness, MX/DKIM/SPF/DMARC/bounce state, mailbox routes, and catch-all
   policy.
7. If one product works and the other does not, do not re-run root ownership
   verification unless the claim itself is stale or revoked.

## Pages Provider Configuration

Production Pages custom hostname checks require:

- `CLOUDFLARE_API_TOKEN` as a Cloudflare API Token, not Wrangler OAuth, scoped
  to the Pages hosting zone with `SSL and Certificates Write` (and Read is safe
  to include for diagnostics).
- `RAVI_PAGES_CUSTOM_HOSTNAME_ZONE_ID` set to the Pages hosting zone id.
- A Cloudflare for SaaS fallback origin configured in the Pages hosting zone.

Optional overrides:

- `RAVI_PAGES_CUSTOM_HOSTNAME_CNAME_TARGET`: unset or empty, the Console uses
  the default target in `src/server/console/domains.ts`; set it only to point
  customers at another target. It is the customer-facing target and MUST NOT be
  sent as `custom_origin_server`.
- `RAVI_PAGES_CUSTOM_HOSTNAME_ORIGIN_SERVER` should stay unset unless Ravi is
  intentionally using Cloudflare's custom origin feature for a specific
  hostname target. If set, it must be an explicit proxied A/AAAA/CNAME record
  in the Pages hosting zone; a wildcard record is not enough for this field.

If the binding readiness reason is
`cloudflare_custom_hostname_provider_unauthorized`, the token is missing the
accepted Custom Hostnames API permission or is not scoped to the Pages hosting
zone. If the reason is `cloudflare_custom_hostname_zone_unavailable`, verify the
zone id and token zone scope first.

## Cloudflare Token Matrix

`CLOUDFLARE_API_TOKEN` in the Console runtime is a control-plane token. It MUST
stay narrowly scoped and MUST NOT be reused as a Wrangler deploy token.

Current Pages-only custom-domain runtime:

- Scope: the Pages hosting zone.
- Required: `SSL and Certificates Write`.
- Safe diagnostics: `SSL and Certificates Read`.
- Optional only when `RAVI_PAGES_CUSTOM_HOSTNAME_ZONE_ID` is missing: `Zone
  Read` for zone lookup.
- Optional for operator automation, not binding readiness: `Zone Settings Read`
  and `Zone Settings Edit` to enable `always_use_https` on the Pages hosting zone.
- Not required: `DNS Write`, `Workers Scripts Write`, `Workers Routes Write`,
  `Workers R2 Storage Write`, `Queues Edit`, Email Routing, or Email Sending.

Current Ravi Mail routing runtime, when the Cloudflare Email Routing provider is
enabled in this same deployment:

- Scope: managed mail zone (its default is in `src/server/console/mail/managed-domains.ts`).
- Required for the existing `/email/routing/rules` calls: `Email Routing Rules
  Read` and `Email Routing Rules Edit`.
- Optional only when `CLOUDFLARE_ZONE_ID_<DOMAIN>` is missing: `Zone Read` for
  zone lookup.
- Not required by the current code path: `Email Routing Addresses Edit`, `DNS
  Write`, `Workers Scripts Write`, `Workers Routes Write`, R2, or Queues.

Each product surface MUST use its own runtime token, so a Mail rule-management
token cannot mutate Pages custom hostnames and a Pages custom-hostname token
cannot mutate Mail routing.

Future Cloudflare-backed capabilities MUST add permissions only when the
shipping code path actually calls those APIs:

- Pages managed DNS automation for Ravi-controlled zones: `DNS Read` and `DNS
  Write` on the specific Ravi-controlled zone.
- Pages binding deletion/offboarding: still `SSL and Certificates Write` for
  deleting Custom Hostnames.
- Mail destination address management: `Email Routing Addresses Read/Edit` only
  if Console starts creating Cloudflare destination addresses.
- Mail outbound through Cloudflare Email Sending REST: an account-scoped Email
  Sending permission on the sending account; confirm the exact permission group
  through Cloudflare's permission-groups endpoint before enabling because the
  Email Sending API docs currently document the need for a send-capable API
  token but do not expose a stable permission name in this runbook.
- Customer-owned Cloudflare account onboarding: use per-customer provider
  connections stored in the token vault, not Ravi's global runtime token.
- Wrangler/deploy/infra automation: use a separate operator/CI token with the
  exact deploy permissions for the Worker being deployed, for example Workers
  Scripts, Workers Routes, Workers R2 Storage, Queues, Secrets Store, and any
  account read permissions needed by Wrangler. This token MUST NOT live in
  Vercel runtime env.

## Safe Evidence

Allowed user-facing evidence:

- domain claim id;
- normalized/display domain;
- ownership verification status;
- product binding id;
- product readiness status;
- expected DNS record instructions with secrets redacted after creation;
- sanitized failure category.

Do not expose:

- another organization's ownership;
- provider account ids;
- provider route ids;
- raw DNS provider payloads;
- raw verification token values after initial creation;
- Mail plaintext or Pages private asset data.
