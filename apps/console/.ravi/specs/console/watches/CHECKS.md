---
id: console/watches
title: "Console Provider Watches Checks"
kind: capability
domain: console
capability: watches
tags:
  - watches
  - providers
  - github
  - inbox
owners:
  - ravi-console
status: draft
normative: true
---

# Console Provider Watches Checks

- CLI watch management requires `console.watches.read` or
  `console.watches.write`.
- Create validates active CLI session, local installation, membership, project
  access when project-scoped, and active provider connection when supplied.
- Repeated create with the same semantic watch returns the existing watch
  instead of creating duplicates.
- Capabilities expose `supportedEventTypes` and requested
  `unsupportedEventTypes`; create rejects unsupported events with
  `WATCH_UNSUPPORTED_EVENT`.
- GitHub create accepts repository identity through `providerResource`,
  `resourceRef`, or top-level `owner`/`repo`.
- Project GitHub App UI persists only safe provider connection metadata:
  installation id, account login, repository ids/full names, selected flags, and
  capabilities.
- Project GitHub App UI primary path starts a signed Console install flow and
  does not require pasted installation/repository ids.
- GitHub setup callback does not mark a connection ready from
  `installation_id` alone; ready state requires safe webhook/API metadata.
- GitHub install start persists one short-lived pending project connection; a
  verified installation webhook may auto-promote it only when it is the single
  unexpired pending candidate.
- Project GitHub page first viewport shows connection status, repository
  selection, watch creation/test path; diagnostics hide setup/webhook URLs and
  full event catalogs.
- Public errors do not include provider tokens, webhook signatures, raw provider
  payloads, or stack traces.
- GitHub webhook ingestion verifies signature before parsing payload.
- GitHub webhook processing verifies installation and repository selection
  before matching watches.
- Inbox payloads for watch events contain only safe normalized fields.
- A single provider webhook can produce multiple inbox items when it matches
  multiple active watches.
