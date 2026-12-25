---
id: console/mail/console-ui
title: "Ravi Mail Console UI"
kind: feature
domain: console
capability: mail
feature: console-ui
tags:
  - mail
  - console
  - agents
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Console UI

## Intent

Console is the primary management surface for Ravi Mail. It MUST let users
operate domains, mailboxes, routing, agent ownership, and message metadata
without requiring the CLI.

## Surfaces

Console SHOULD expose:

- organization mail management at `/org/mail`;
- project mail management at `/p/:projectId/mail`;
- domain inventory;
- custom-domain setup and readiness;
- mailbox inventory;
- project and agent ownership metadata;
- route/message counters;
- recent message metadata.

The UI MUST NOT decrypt message bodies, subjects, sensitive headers, raw MIME,
attachments, or plaintext external participants by default.

Message rows MAY show safe metadata such as direction, status, received/sent
timestamps, size, `fromHash`, `toHashesJson`, and whether encrypted address
summary exists.

## Mailbox Creation

Authorized organization admins/developers MAY create mailboxes from Console.

Creating a mailbox from Console SHOULD also create the matching local-part
delivery route so inbound mail works without a second manual step.

Project-scoped creation MUST bind `project_id` to the selected project.

Agent-scoped creation MAY store `agent_id` as metadata/reference, but access is
still enforced through Ravi policy. A mailbox can be shared by multiple agents
later; direct `agent_id` is a convenience pointer, not the full grants model.

When the selected domain is Ravi-managed, Console MUST preview and apply the
mandatory `-<orgSlug>` suffix. When the selected domain is customer-managed,
Console MUST NOT apply the suffix and MUST preview the exact customer-visible
address that will be created.

Mailbox creation under a customer-managed domain MUST block when ownership is
not verified or the plan does not allow additional mailboxes/routes. When
ownership is verified but inbound is not ready yet, Console SHOULD allow mailbox
and route preconfiguration while clearly showing that messages will not be
received until inbound setup completes.

## Custom Domains

Organization mail management MUST include a custom-domain surface before
self-serve custom domains ship.

The custom-domain UI SHOULD provide:

- domain inventory grouped by ownership mode;
- add custom domain flow;
- recommended delegated-subdomain onboarding;
- DNS ownership verification instructions;
- inbound routing readiness;
- outbound sending readiness;
- record-by-record status with safe expected/observed summaries;
- catch-all enablement only when entitled;
- mailbox and route counts against plan limits;
- suspend/disable state with clear impact on inbound/outbound.

The UI MUST distinguish:

- ownership verified;
- inbound ready;
- outbound ready.

It MUST NOT show a single "verified" badge when only one of those states is
ready.

The UI MUST NOT display provider zone ids, routing rule ids, Worker names,
provider API responses, provider tokens, or raw DNS verification secrets after
initial creation. Debug details MAY exist behind an operator-only internal
surface with redaction.

## Agent Addressing

`+` is reserved for subaddressing. Console MUST NOT create canonical mailbox
records like `agent+org@ravi.bot` until aliases are explicitly modeled.

For v1 managed mailboxes, Console SHOULD suggest plus-free local parts derived
from normalized agent and organization slugs and MUST enforce the mandatory
`-<orgSlug>` suffix described in `console/mail/SPEC.md`. The Console form MAY
preview the final address (`<input>-<orgSlug>@ravi.bot`) and MUST not
duplicate the suffix when the user already typed `-<orgSlug>`.

```text
agent-org@ravi.bot
```

If a future product surface wants `agent+org@ravi.bot`, it MUST be
implemented as an alias/route that points to a canonical mailbox and
preserves auditability.

## Acceptance Criteria

- Users can see mailboxes in Console.
- Project pages can show only mailboxes scoped to that project.
- Mailbox creation does not expose provider details.
- Mailbox creation returns coarse address-unavailable errors.
- Customer-domain setup separates ownership, inbound, and outbound status.
- Customer-domain mailbox creation does not apply the Ravi-managed org suffix.
- Custom-domain UI shows billing/entitlement blockers before mutation.
- The UI shows safe message metadata but never plaintext content by default.
