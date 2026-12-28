---
id: console/mail/server-foundation
title: "Ravi Mail Server Foundation"
kind: feature
domain: console
capability: mail
feature: server-foundation
tags:
  - mail
  - server
  - sdk
  - tests
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail Server Foundation

## Intent

This spec defines the implementation space for Ravi Mail before any CLI feature
work begins.

The server foundation owns the durable model, policy contracts, crypto boundary,
provider-neutral service API, and test harness that all other surfaces consume.

## Server-First Rule

Ravi Mail MUST be implemented in this order:

1. Pure policy and validation modules.
2. Storage schema, migrations, and repositories.
3. Server-side SDK/service contracts.
4. Internal Console API and Worker API boundaries.
5. Provider adapter implementations.
6. Console UI and agent tool surfaces.
7. CLI commands.

The CLI MAY be prepared for authentication/configuration in parallel, but it
MUST remain a consumer of already-tested server contracts.

## Test Space

Each implementation task MUST own at least one local test file.

Required first test surfaces:

- `src/server/console/mail/addressing.test.ts` for mailbox address,
  subaddressing, reserved local part, and coarse public error policy;
- `src/server/console/mail/policy.test.ts` for retention, size limits,
  visibility, and read/send decision contracts;
- `src/server/console/mail/encryption.test.ts` for envelope encryption metadata,
  AAD construction, key scope, and plaintext rejection boundaries;
- `src/server/console/mail/storage.test.ts` for schema/repository isolation,
  organization scoping, idempotency, and safe lookup behavior;
- `src/server/console/mail/provider-adapters.test.ts` for provider-neutral
  inbound/outbound adapter contracts;
- `workers/mail/src/index.test.ts` for Worker-side inbound routing, rejection,
  encryption-before-storage, queue payload safety, and usage event emission.

Tests MAY use in-memory fakes for repositories and adapters when the behavior is
pure. Database tests SHOULD only be introduced where schema/index/transaction
behavior matters.

## Service Contracts

The server foundation SHOULD expose provider-neutral functions for:

- normalizing and validating mail domains;
- normalizing and validating mailbox addresses;
- creating and listing mail domains;
- creating and listing mailboxes;
- resolving inbound recipients to routes/mailboxes;
- recording inbound encrypted message metadata;
- listing message metadata without decrypting content;
- listing/showing message metadata with an explicit encrypted address-summary
  decrypt option;
- decrypting a single authorized payload with audit;
- sending from a default or explicit mailbox;
- recording delivery events;
- emitting usage events without provider-specific metric names.

Public errors MUST stay coarse. Internal audit and diagnostic metadata MAY keep
specific rejection reasons when they do not contain plaintext mail content.

## Task Dispatch Rules

Tasks may run in parallel only when their write scopes are disjoint.

Safe first parallel tracks:

- addressing and route validators;
- encryption primitives and cipher reference contracts;
- storage schema and repository interfaces;
- provider adapter interface types;
- Worker skeleton and queue payload tests.

No task may implement CLI commands until the server/service tests for its
underlying operation pass.

## Next Parallel Tracks

After the initial server-foundation tests exist and pass, the next dispatch MAY
run these tracks in parallel:

- Console Mail service/API contracts for domains, mailboxes, routes, message
  metadata, decrypt, send, audit, and usage;
- Internal Worker-to-Console APIs for route resolution, encrypted inbound ingest,
  delivery event ingest, and usage event ingest;
- Mail Worker Cloudflare runtime wiring for R2, parse queue, outbound send
  binding, Secrets Store/control secrets, and no-plaintext observability;
- Parser/classifier job foundation that consumes encrypted raw MIME refs,
  decrypts only in authorized runtime, writes encrypted parsed payloads, and
  marks attachments `unscanned`;
- `ravi.bot` client/CLI consumer work that uses the Console auth boundary and
  server contracts, without embedding provider or product rules.

The `ravi.bot` CLI track MUST use mocked or local Console API contracts until the
server endpoints are available. It MUST NOT invent independent mail semantics.

## Current Test Gate

The first gate is satisfied when these focused tests pass together:

```text
bun test src/server/console/mail/*.test.ts workers/mail/src/index.test.ts
bun run typecheck
bun run build
```

Passing this gate allows downstream API, Worker runtime, and `ravi.bot` consumer
tasks to start. It does not authorize deploy or production resource changes by
itself.

## Acceptance Criteria

- A worker can implement a mail slice by starting from a named test file.
- CLI work is explicitly blocked until server contracts are validated.
- Provider-specific details are behind adapter interfaces.
- Mail policy can be tested without Cloudflare resources.
- Encryption metadata can be tested without storing plaintext payloads.
- Cross-organization lookup failures expose the same public error as missing
  resources.
