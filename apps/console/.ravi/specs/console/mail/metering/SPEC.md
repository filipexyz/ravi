---
id: console/mail/metering
title: "Ravi Mail Metering"
kind: feature
domain: console
capability: mail
feature: metering
tags:
  - mail
  - billing
  - usage
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Metering

## Intent

Ravi Mail Metering records provider-neutral usage signals for future billing,
quotas, cost analysis, abuse detection, and enterprise reporting.

Mail usage MUST be attributed to organization and SHOULD be attributed to
project, agent, mailbox, route, thread, message, and attachment when known.

## Metric Keys

Initial metric keys SHOULD include:

- `mail.domains.customer_managed.active`;
- `mail.domains.customer_managed.created`;
- `mail.messages.inbound`;
- `mail.messages.outbound`;
- `mail.recipients.outbound`;
- `mail.bytes.inbound`;
- `mail.bytes.outbound`;
- `mail.routes.active`;
- `mail.attachments.bytes_stored`;
- `mail.attachments.count`;
- `mail.parser.jobs`;
- `mail.guardrail.scans`;
- `mail.delivery.events`;
- `mail.suppression.events`;
- `mail.decrypt.operations`;
- `mail.key.rotation.operations`.

Metric keys MUST be Ravi-owned and provider-neutral.

## Raw Events

Raw mail usage events MUST be append-only.

Count/gauge metrics such as active customer-managed domains MUST be derived from
append-only lifecycle events or materialized rollups. The raw metering stream
MUST NOT require mutable usage rows to represent active state.

Each event SHOULD include:

- organization id;
- project id when known;
- agent id when known;
- domain id when known;
- domain ownership mode when known;
- mailbox id;
- route id when known;
- thread id when known;
- message id when known;
- attachment id when known;
- source;
- event type;
- metric key;
- quantity and unit;
- dimensions;
- measurements;
- safe internal evidence;
- idempotency key;
- request id;
- occurred at.

## Cost Strategy

Cloudflare Email Service current pricing:

- inbound routing: unlimited;
- outbound sending: Workers Paid required, 3,000 included per month, then
  provider-priced per 1,000 outbound emails.

AWS SES current public pricing is materially cheaper for raw high-volume
outbound, but introduces more infrastructure and deliverability choices.

Ravi MUST therefore meter independently from provider invoices. Provider costs
are reconciliation inputs, not the primary customer usage source of truth.

## Quotas And Abuse

Mail quotas SHOULD eventually cover:

- customer-managed domains per organization;
- mailboxes per organization/project/agent;
- mailboxes per customer-managed domain;
- routes per domain;
- catch-all enablement;
- inbound messages per month;
- outbound messages per month;
- recipients per day/hour;
- bytes stored;
- attachment bytes;
- guardrail scans;
- decrypt operations;
- parser/classifier jobs;
- failed delivery/bounce thresholds.

Outbound abuse controls MUST exist before self-serve unlimited sending.

Custom-domain entitlements MUST be checked before:

- creating a customer-managed domain claim;
- enabling catch-all;
- creating mailboxes/routes above plan limits;
- enabling outbound sending;
- extending retention/storage limits.

Internal/free plans MAY set permissive limits, but the entitlement boundary MUST
exist before custom domains are exposed outside internal use.

## Acceptance Criteria

- Inbound mail records usage.
- Outbound mail records usage.
- Stored attachments record bytes and count.
- Decrypt operations can be counted for auditing/cost.
- Usage can be grouped by organization, domain, project, agent, mailbox, and
  message.
- Custom-domain creation, active-domain count, catch-all, and outbound enablement
  are entitlement-checkable.
- Provider pricing changes do not alter metric keys.
