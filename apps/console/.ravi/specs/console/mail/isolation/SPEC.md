---
id: console/mail/isolation
title: "Ravi Mail Isolation"
kind: feature
domain: console
capability: mail
feature: isolation
tags:
  - mail
  - isolation
  - authorization
  - agents
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Isolation

## Intent

Mail isolation prevents data leakage between organizations, projects, agents,
mailboxes, threads, messages, and contacts.

Isolation is a product invariant, not a UI convenience.

## Tenant Boundaries

Every mail resource MUST include `organization_id`.

Every project-scoped mail resource MUST include `project_id` and be validated
against the owning organization.

Every agent mailbox MUST be scoped to:

- organization;
- optional project;
- optional agent;
- domain;
- route policy.

All reads and writes MUST include organization context. Address, slug, provider
id, or message id alone MUST NOT authorize access.

## Mailbox Access

Mailbox access MUST be explicit and policy-based.

The access binding SHOULD live in Ravi's existing agent assignment/permission
system instead of a dedicated mail grants UI. Regardless of storage shape, the
effective policy MUST include:

- subject type: user, agent, service job, or system;
- subject id;
- mailbox id;
- scopes;
- expiry or revocation fields;
- created/audited actor.

Initial scopes SHOULD include:

- `mail.metadata.read`;
- `mail.message.read`;
- `mail.attachment.read`;
- `mail.message.send`;
- `mail.message.reply`;
- `mail.thread.classify`;
- `mail.route.manage`;
- `mail.keys.rotate`.

Possessing a provider credential MUST NOT grant mailbox access.

Read and send scopes SHOULD remain separate internally even if v1 product flows
make "configured agent can send" feel simple. This preserves a path to tighten
permissions later without changing the data model.

The permission model MUST support:

- one mailbox accessible by multiple agents;
- one agent with access to multiple mailboxes;
- mailbox access assigned to a user and an agent independently;
- mailbox ownership by organization/project without direct agent ownership.

## Error Privacy

Public and cross-tenant APIs MUST return generic unavailable/not-found errors
when a mailbox, route, domain, or message exists but the actor is not allowed to
know it exists.

Validation errors MUST NOT reveal:

- whether another organization's mailbox exists;
- whether a local part is reserved by another customer;
- whether an email address belongs to a specific agent;
- exact provider rejection details when they expose customer data.

## Runtime Isolation

Agent runtime context MUST include:

- organization id;
- project id when applicable;
- agent id;
- granted mailbox ids;
- allowed mail scopes;
- request id.

Runtime prompts and tool outputs MUST NOT include mail from ungranted mailboxes.

The mail tool layer MUST enforce policy even if the agent prompt claims access.

## Search And Indexing

Search indexes MUST be tenant-scoped.

Full-text indexes over decrypted mail MUST NOT be stored unless they are
encrypted or isolated under the same key/policy model. The first implementation
SHOULD avoid plaintext full-text indexing and rely on metadata, hashes, agent
summaries, or encrypted search alternatives later.

## Acceptance Criteria

- Cross-organization mailbox lookup is impossible through service APIs.
- Cross-project mailbox lookup is denied unless explicitly granted.
- Agent mailbox access is independently revocable.
- Shared mailbox access is independently revocable per agent/user through the
  existing assignment/permission service.
- List APIs do not decrypt content.
- Search cannot leak plaintext from another mailbox.
- Error responses do not expose mailbox existence across tenants.
