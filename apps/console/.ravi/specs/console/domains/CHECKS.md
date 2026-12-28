# Console Domain Claims / CHECKS

## Checks

- Customer-managed domain claims are globally unique across non-deleted states.
- Organization-level domain linking flow can create a claim with no product
  binding, then add Pages bindings later.
- Organization-level Domains UI does not require users to choose a project/site
  to create a Pages hostname; that action belongs to the target Pages site.
- Pages bindings shown in Domains or Page site configuration display the expected
  CNAME target and do not show duplicated raw status labels as the only next
  step.
- Active Pages bindings do not show DNS instructions, a `Check` action, or a
  redundant `Ready` label.
- Pages readiness checks provision or refresh exactly one Cloudflare custom
  hostname for the binding hostname.
- Pages readiness becomes ready only when Cloudflare custom hostname status and
  managed SSL status are both active.
- New apex Pages bindings serve the target site; their DNS instruction names
  CNAME flattening or ALIAS/ANAME. Older apex bindings with a stored `redirect`
  policy still redirect to `www.<domain>` with path and query until rebound.
- `DOMAIN_SETUP_REQUIRED` names the current step (`step N of 3`), lists the TXT
  and the hostname CNAME together while ownership is pending, and carries the
  steps in `error.details.setups`.
- Subdomain setups offer the global host record `*.<parent> CNAME <target>` and
  report whether it is already active.
- Specific Pages hostnames take precedence over wildcard Pages bindings.
- Wildcard Pages bindings use provider-supported wildcard custom hostnames and
  display any safe TXT/CNAME validation records returned by the provider.
- Pages readiness persists sanitized provider state only; public API/UI output
  does not include Cloudflare custom hostname ids, account ids, API tokens, or
  raw provider payloads.
- The Pages Worker route configuration captures Cloudflare for SaaS custom
  hostname traffic, not only `*.pages.example.test` traffic.
- The Pages Worker passes customer custom hostnames to the Console resolver
  instead of rejecting them with a `*.pages.example.test`-only hostname guard.
- The Pages Worker redirects public HTTP requests to the same custom hostname,
  path, and query over HTTPS before route resolution.
- The Pages resolve path maps active `page_domain_bindings.hostname` records to
  the target active Page site.
- Product-context shortcuts for Pages still create or reuse the same organization
  domain claim service.
- The Pages CLI shortcut derives `cliente-1.example.test` from
  `teste.cliente-1.example.test` and handles multi-label public suffixes and private
  suffixes through a maintained Public Suffix List instead of last-two-label
  string splitting.
- A first Pages CLI domain setup creates or reuses a pending claim and returns
  `DOMAIN_SETUP_REQUIRED` with the exact ownership TXT instruction; it never
  returns message-less `PAYLOAD_INVALID` for missing ownership state.
- Re-running the same Pages CLI domain command verifies ownership, creates or
  reuses the binding, checks provider readiness, and remains idempotent at every
  stage.
- The OSS CLI bridge recognizes `DOMAIN_SETUP_REQUIRED` and surfaces its
  server-authored, sanitized DNS instruction; unrelated provider errors remain
  redacted by the generic cloud-error contract.
- Pages binding creation does not mutate Mail readiness, MX/DKIM/SPF/DMARC, or
  mailbox/route state.
- Mail binding creation is not exposed through the public Domains API until a
  dedicated Mail inbound architecture exists.
- Binding hostnames must be equal to or under the verified claim.
- Root ownership verification is shown separately from Pages readiness.
- Re-running claim verification and product binding checks is idempotent and does
  not create duplicate provider resources or duplicate bindings.
- Creating a Pages hostname binding from a target Page site reuses an existing
  same-organization hostname binding only when it already points to that site;
  when it points to another Page site in the same organization, Console rebinds
  the hostname to the requested site and audits the move.
- Disabling a Pages binding does not disable the root claim.
- Disabling the root claim suspends product bindings according to product
  retention rules.
- Public APIs return coarse unavailable errors for cross-org domain conflicts.
- Public APIs, CLI, and UI do not expose provider account ids, route ids, raw DNS
  provider payloads, or verification token secrets.
- Every root claim mutation and every product binding mutation emits audit.
- Domain transfer is not self-serve unless a future transfer spec exists.
