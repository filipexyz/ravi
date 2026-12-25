# Ravi Mail Custom Domains / CHECKS

## Checks

- Customer-managed domain creation rejects malformed domains, public suffixes,
  IP literals, reserved Ravi platform domains, and IDN spoof duplicates after
  normalization.
- Customer-managed domain claims are globally unique across non-deleted states.
- Customer-managed Mail domains bind to `console/domains` root claims instead of
  owning root verification in `mail_domains`.
- A verified claim can have both a Mail binding and a Pages binding without
  duplicate ownership verification.
- Mail binding can be created after root ownership verification and before any
  mailbox exists.
- Mail binding setup exposes separate inbound and outbound readiness checklists.
- Mail binding activation requires a provider-backed routable recipient domain;
  ownership TXT verification alone is not enough.
- Cloudflare V1 blocks manual MX-only onboarding unless the bound domain or
  subdomain is delegated/routeable through Ravi-controlled Cloudflare
  infrastructure.
- Ravi-managed shared domains such as `ravi.bot` can still exist in multiple
  organizations.
- Public create/check APIs return coarse `mail_domain_unavailable` style errors
  when another organization owns a domain.
- Customer-managed mailbox creation does not append `-<orgSlug>`.
- Ravi-managed mailbox creation still appends `-<orgSlug>` idempotently.
- Custom-domain mailbox creation checks domain ownership, domain lifecycle,
  mail manage permission, reserved local parts, address uniqueness, and
  entitlements.
- Provider adapter tests prove custom-domain mailbox creation updates Ravi
  `mail_routes` only and does not create one provider routing rule per mailbox.
- Domain setup tests separate ownership verification, inbound readiness, and
  outbound readiness.
- Provider setup/check replays are idempotent and do not duplicate provider
  routes, Mail bindings, mailboxes, or Ravi routes.
- Mail setup tests prove Mail does not mutate Pages site/edge/TLS/release/cache
  state.
- Catch-all can only be enabled when the plan/policy allows it.
- Unmatched custom-domain inbound mail is rejected or dropped before parsing,
  guardrail scans, attachment processing, local inbox projection, or agent
  delivery.
- Ambiguous highest-priority routes fail closed and emit sanitized audit.
- DNS check responses persist expected/observed/status metadata but not raw
  provider payloads or secrets.
- Public UI/CLI/API responses never expose provider zone ids, rule ids, Worker
  ids, tokens, or provider API responses.
- Disabling or suspending a custom domain prevents new inbound route changes and
  outbound sending while preserving encrypted historical messages and audit.
- Outbound enablement requires outbound readiness, quotas, suppression/bounce
  policy, and abuse controls.
- Every custom-domain lifecycle mutation emits audit.
- Usage metering attributes inbound, outbound, recipients, storage, attachments,
  and guardrail scans by organization and domain when known.
