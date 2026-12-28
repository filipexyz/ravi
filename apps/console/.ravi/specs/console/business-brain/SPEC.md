---
id: console/business-brain
title: "Console Business Brain"
kind: capability
domain: console
capability: business-brain
tags:
  - cloud
  - business-brain
owners:
  - ravi-console
status: draft
normative: true
---

# Console Business Brain

## Intent

Ravi Console is the business brain for Ravi Cloud.

It is the system that understands the commercial, operational, customer, project, provider, billing, and automation state of the Ravi platform.

Console is not just a UI over Ravi primitives. It is the product intelligence layer that turns those primitives into a business.

## Console and core boundary

The Console, business brain included, is MIT-licensed and lives in `apps/console` of the public `ravi` repository (product owner decision, 2026-12-28). The boundary that matters is between the Console and the core runtime (everything outside `apps/console`), not between closed and open code.

The core runtime MAY expose generic primitives, but it MUST NOT own:

- customer intelligence;
- commercial product strategy;
- billing rules;
- quota rules;
- hosted runtime policy;
- `ravi.page` product operations;
- private asset authorization;
- provider automation policy;
- Project Lens behavior;
- business metrics;
- monetization logic;
- customer-facing Console workflows.

Moving any of these from `apps/console` into the core runtime MUST be explicit and reviewed.

## Responsibilities

The business brain SHOULD know:

- who the customer is;
- which organizations, users, agents, and projects exist;
- which artifacts and source resources belong to each project;
- which provider accounts are connected and what capabilities they grant;
- which automations are enabled, blocked, approved, or pending;
- what each project means through `.ravi/` metadata and Project Lens;
- what is billable, quota-bound, permissioned, private, public, or auditable;
- what actions agents are allowed to perform;
- what product signals should influence future customer workflows.

## Product Memory

Console SHOULD become the durable product memory for Ravi Cloud.

Product memory includes:

- organization and project state;
- source provider links;
- `.ravi/` snapshots;
- generated Project Lens snapshots;
- artifact histories;
- audit events;
- provider connection lifecycle;
- billing and entitlement state;
- automation definitions and runs;
- customer-approved notes and metadata.

Product memory MUST be permission-aware and auditable.

## Decision Support

The business brain MAY support future decision systems, including:

- identifying what a user should do next;
- suggesting project setup improvements;
- recommending provider connections;
- proposing automations;
- explaining billing and quota impact;
- summarizing project health;
- preparing agent context for work inside a project.

Decision support MUST NOT execute mutations by itself. Mutations still require explicit product services, permissions, policies, and audit.

## Agent Context

Agents MAY use the business brain as context when they have permission.

Agent access MUST be mediated through Ravi-owned APIs or broker services.

Agents MUST NOT bypass:

- organization permissions;
- project permissions;
- provider connection capabilities;
- approval policy;
- billing/quota policy;
- private/public visibility rules.

Business-brain context returned to agents SHOULD include provenance so agents can distinguish source records, generated summaries, stale snapshots, and human-curated notes.

## Audit

Business-brain mutations MUST emit audit events.

The audit trail SHOULD answer:

- who changed the business state;
- which customer, organization, project, or provider connection was affected;
- which agent or automation was involved;
- what policy allowed or denied the action;
- what safe before/after summary exists;
- which request id and source event caused the change.

Audit MUST NOT store raw secrets, provider credentials, private keys, session cookies, or full sensitive provider payloads.

## Acceptance Criteria

- A new engineer understands that the business brain lives in `apps/console`, not in the core runtime.
- Product features that monetize, govern, host, automate, or explain Ravi Cloud belong here by default.
- The core runtime can evolve independently without inheriting commercial product rules.
- Agents can use Console context only through permissioned, auditable business-brain APIs.
