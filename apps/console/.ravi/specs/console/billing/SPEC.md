---
id: console/billing
title: "Console Billing and Quotas"
kind: capability
domain: console
capability: billing
tags:
  - billing
  - quotas
owners:
  - ravi-console
status: draft
normative: true
---

# Console Billing and Quotas

## Intent

Billing controls commercial access to Ravi Cloud capabilities without leaking pricing rules into unrelated product code.

## Billing Model

Billing SHOULD be organization-scoped.

Ravi Console starts with an enterprise-first commercial model. Enterprise
customers MAY have manually negotiated limits, allowlists, and support terms
before self-serve plans are exposed.

Self-serve plans SHOULD be introduced later as named bundles of entitlements
and quotas, not as conditionals scattered through feature code.

The model SHOULD include:

- `billing_account`
- `plan`
- `subscription`
- `entitlement`
- `quota_usage`
- `invoice`
- `payment_method`

The payment provider is selected in `console/billing/contracts` (Asaas, behind
a Ravi-owned interface). Contracts, invoices and the installation inventory
live there.

## Entitlements

Feature access MUST be checked through entitlements, not hardcoded plan names.

Plan names MAY exist for billing and UI, but product code MUST ask entitlement
questions such as "can publish private Pages?", "max hosted sites", or "monthly
public requests limit" instead of branching on `enterprise`, `pro`, or `free`.

Initial entitlement categories SHOULD include:

- maximum projects;
- organization seats;
- private artifacts;
- hosted Pages sites;
- hosted Pages public requests;
- hosted Pages private requests;
- storage;
- bandwidth;
- publish operations;
- active edge manifest cache policy;
- custom domains;
- retention period;
- team audit logs;
- enterprise SSO;
- Directory Sync.

## Initial Plan Direction

The initial production posture SHOULD be:

- `enterprise`: manually approved organizations, negotiated quotas, private
  Pages enabled, WorkOS organization auth, audit visibility, and operator
  support;
- `internal`: Ravi-owned testing organizations with explicit caps and no billing;
- future self-serve tiers: introduced only after cost telemetry, abuse controls,
  and quota enforcement are visible in Console.

Free or low-cost public hosting MUST NOT launch until edge, object storage,
application runtime, and database usage can be attributed to
organization/project/site.

User-facing billing, quotas, and usage UI MUST remain provider-neutral. Ravi may
use specific infrastructure providers internally, but users should see Ravi
usage concepts such as storage, requests, bandwidth, assets, releases, and
compute. Detailed usage metering rules live in `console/billing/metering`.

## Quotas

Quota usage SHOULD be tracked by organization, project, and time window where relevant.

Quota checks SHOULD be explicit before:

- creating a project;
- uploading an asset;
- publishing an artifact version;
- enabling private visibility;
- adding a custom domain;
- adding organization members.

## Acceptance Criteria

- Product code can ask whether an organization may perform an action.
- Plan changes do not require rewriting permission checks.
- Usage can be shown in Console before billing enforcement is turned on.
