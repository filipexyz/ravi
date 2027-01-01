---
id: console/billing/contracts
title: "Console Billing Contracts, Invoices and Installation Inventory"
kind: feature
domain: console
capability: billing
feature: contracts
tags:
  - billing
  - invoices
  - installations
  - manage
owners:
  - ravi-console
status: draft
normative: true
---

# Console Billing Contracts, Invoices and Installation Inventory

## Intent

Ravi bills each client organization for what was negotiated with it. A platform
operator (see `console/platform-operators`) keeps the inventory of the Ravi
installations each client runs, writes each organization's contract, prepares
the monthly invoice and issues it through the payment provider. The
organization's billing people keep the billing details, see what the contract
includes, and pay the invoice inside Console.

This is enterprise-first, manual billing as described in `console/billing`:
there is no public price list and no self-serve plan.

## Roles

- Platform operator: everything under `/manage/clients` and
  `/manage/installations`, for every organization. Operator access never comes
  from an organization role and never grants access to an organization's
  projects, agents or data.
- Organization `owner`, `admin` and `billing`: read the contract, the month's
  usage and the invoices, and edit the billing details (feature
  `console.billing`).
- Organization `owner` and `admin`: also read the organization's billable
  installations.
- `developer` and `viewer`: no billing access.

Every operator write records an `audit_events` row with the operator as actor,
the organization as scope and a required `reason` where the action changes
money or billability.

## Installation inventory

An installation is a Ravi runtime (`local_installations`) signed in to Console
with `ravi login`. The operator sees every installation across organizations
with its organization, owner, host, platform, Ravi version, first and last
contact, and status.

The operator MAY mark an installation as billable (`billable = true`) with a
note. Marking records who and when. Billability is inventory, not usage: the
invoice is computed from the contract, and the count of billable installations
is shown next to the contract so the operator can compare what was negotiated
with what is running.

Registering an installation without a personal `ravi login` (an
operator-issued registration code) is a later phase and not part of this spec.

## Contracts

A contract belongs to one organization and has versions. A version has:

- `version` (1, 2, ...), unique per organization;
- `starts_period` (`YYYY-MM`), the first month it applies to;
- `ends_period` (`YYYY-MM`) or none;
- `currency`, `BRL` in v1;
- `due_day` (1 to 28), the day of the month after the billed month when the
  invoice is due;
- `notes`;
- items.

Saving a contract creates a new version. The previous open version ends the
month before the new one starts. A version never changes after an invoice was
issued from it; closed months are never recomputed.

The version that applies to a month is the one whose `starts_period` is on or
before it and whose `ends_period` is empty or on or after it.

Items are one of:

- `fixed`: a description, a quantity and a unit price. Billed every month as
  quantity x unit price, whatever is running. This is the main item: a client
  pays for the installations or agents negotiated, at the negotiated price.
- `metered`: a metric key from `console/billing/metering`, an included
  quantity, a unit price for each unit above it, and an optional cap. The cap
  only alerts in v1; nothing is blocked.

Money is stored in integer cents. Quantities are decimals.

## Invoices

An invoice belongs to one organization and one billed month (`period`). At most
one invoice per organization and month is not `canceled`.

States: `draft`, `issued`, `paid`, `overdue`, `canceled`, `refunded`.

- The operator prepares the draft for a month. Preparing again recomputes the
  draft from the contract and the usage, keeping operator adjustments.
- Usage for a month is summed from `usage_events` between the first and last
  instant of the month in `America/Sao_Paulo` (UTC-3, no daylight saving).
- An adjustment is a signed line with a description and a required reason.
- Issuing requires complete billing details (legal name, CPF or CNPJ, billing
  email) and a total above zero. Issuing creates the charge at the payment
  provider and stores the provider payment id, the hosted invoice URL, the Pix
  copy-and-paste code and the boleto digitable line when the provider returns
  them. A charge the provider already holds for the invoice id (from an attempt
  that failed after creating it) is reused, never duplicated. The first issued
  invoice moves a `trialing` billing account to `active`. After that, an
  `active` account becomes `past_due` while any invoice is overdue and returns
  to `active` once none is, whatever moved the invoice (payment, refund,
  cancel).
- The organization sees an invoice only once it is issued, without provider
  ids, the provider's hosted page or the operator's adjustment reasons.
- The due date is the contract's `due_day` in the month after the billed month,
  moved to three days from now when that date already passed.
- The operator MAY cancel an issued invoice, which cancels the charge at the
  provider.
- Provider notifications move the invoice to `paid`, `overdue`, `refunded` or
  `canceled`. The operator MAY refresh an invoice's status from the provider.

Overdue invoices only show as overdue in v1. Nothing is suspended. Invoices
reaching the client's Ravi as an inbox item and fiscal notes (NFS-e) are later
phases.

## Payment provider

The provider is Asaas, behind a Ravi-owned `PaymentProvider` interface in
`src/server/console/billing/payment-provider.ts`. Product code, organization
UI and APIs MUST NOT name the provider; only operator surfaces MAY show
provider ids for reconciliation.

Configuration (server environment only, never in the browser):

- `ASAAS_API_KEY`: the account's API key;
- `ASAAS_ENV`: `sandbox` (default) or `production`;
- `ASAAS_WEBHOOK_TOKEN`: the token Asaas sends in `asaas-access-token`.

Without `ASAAS_API_KEY`, issuing fails with `payment_provider_not_configured`
and nothing else changes.

The customer at the provider is keyed by the organization id
(`externalReference`). A charge is created with `billingType = BOLETO` (Pix
and boleto) and `externalReference` = the invoice id.

## Provider webhook

`POST /api/internal/billing/asaas/webhook` is public to the login proxy and
authenticated by comparing `asaas-access-token` with `ASAAS_WEBHOOK_TOKEN` in
constant time. A missing or wrong token answers 401 and changes nothing.

Each event is stored once in `billing_provider_events` keyed by the provider
event id; a repeated event answers 200 without reprocessing. The webhook
answers 200 for events it does not use, so the provider does not pause the
queue.

| Event | Invoice | Billing account |
| --- | --- | --- |
| `PAYMENT_CONFIRMED`, `PAYMENT_RECEIVED`, `PAYMENT_RECEIVED_IN_CASH` | `paid` | `active` unless another invoice is overdue |
| `PAYMENT_OVERDUE` | `overdue` | `past_due` |
| `PAYMENT_REFUNDED` | `refunded` | `active` unless another invoice is overdue |
| `PAYMENT_DELETED` | `canceled` | `active` unless another invoice is overdue |

An event moves an invoice only forward: a late `PAYMENT_OVERDUE` never turns a
`paid` invoice back to `overdue`.

## Surfaces

- `/manage/clients`: organizations with their contract, billable installations
  and the current month's invoice; creating an organization.
- `/manage/clients/:organizationId`: billing details (read only), contract
  editor, installations, invoices (prepare, adjust, issue, refresh, cancel).
- `/manage/installations`: every installation, filterable, with the billable
  switch.
- `/org/billing`: a Settings tab for `owner`, `admin` and `billing`: this
  month's contract and usage, billing details form, invoices with Pix and
  boleto, and (owner/admin) billable installations.

APIs:

- `/api/console/manage/billing/**`: operator only (404 for everyone else's UI,
  403 for the API).
- `/api/console/billing/**`: the selected organization, feature
  `console.billing`.
