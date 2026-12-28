---
id: console/watches
title: "Console Provider Watches"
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

# Console Provider Watches

## Intent

Console provider watches let a local Ravi installation declare interest in
provider events while Console owns provider credentials, webhook ingress,
authorization, normalization, dedupe, audit, and delivery through Agent Inbox.

The first remote provider watch is GitHub. Local `ravi.bot` MAY expose
`ravi watch create github ... --placement console`, but Console MUST remain the
runtime that receives GitHub App webhooks and turns selected provider facts into
safe inbox items.

Watch event catalogs, event namespaces, delivery modes, fidelity, required
Ravi capabilities, and provider permissions MUST come from
`console/provider-registry`. GitHub is the first implemented adapter, not the
place where watch core semantics are defined.

Provider resource resolution MUST follow `console/provider-resources`. Runtime
adapter contracts, cursors, runs, source modes, and provider-neutral event
dispatch MUST follow `console/watches/runtime`.

## Boundary

Console MUST own:

- provider app configuration and webhook secrets;
- webhook signature verification;
- provider installation, repository, and permission validation;
- watch storage and status;
- provider event normalization;
- provider event registry lookup;
- event dedupe and replay identity;
- inbox item creation and watermark advancement;
- audit and secure operator diagnostics.

Open-source `ravi.bot` MAY own:

- CLI UX for declaring watches;
- placement selection;
- local watch implementations for providers that can be safely polled locally;
- local inbox delivery, NATS publish, replay, and trigger creation.

Open-source `ravi.bot` MUST NOT store GitHub App private keys, webhook secrets,
installation tokens, raw webhook bodies, provider access tokens, or Console
product policy.

## CLI API Surface

Console SHOULD expose these CLI endpoints:

```text
GET    /api/cli/watches/capabilities
GET    /api/cli/watches/providers/github/installations
GET    /api/cli/watches/providers/github/installations/:installationId/repos
POST   /api/cli/watches
GET    /api/cli/watches
GET    /api/cli/watches/:watchId
PATCH  /api/cli/watches/:watchId
POST   /api/cli/watches/:watchId/enable
POST   /api/cli/watches/:watchId/disable
DELETE /api/cli/watches/:watchId
GET    /api/cli/watches/:watchId/status
```

Watch management endpoints MUST require an active CLI session, active local
installation, active organization membership, and explicit watch scopes:

- `console.watches.read`
- `console.watches.write`

Inbox delivery remains governed by `console.inbox.*` scopes.

Watch create MUST NOT require callers to discover or pass a subscription id for
the common Console inbox delivery path. When `delivery.type` is omitted or set
to `inbox` without `delivery.subscriptionId`, Console MUST resolve the active
global inbox subscription for the authenticated local installation, creating or
reactivating it when needed. `subscriptionId` is an internal delivery address;
it MAY be returned for diagnostics/mirroring, but it MUST NOT be part of the
primary product setup flow.

`GET /api/cli/watches/capabilities` MUST expose the supported Console subset
and any requested unsupported events:

```text
supportedEventTypes
unsupportedEventTypes
inboxAvailable
installNeeded
missing
missingCapabilities
eventTypes
```

`create` and `update` MUST return `WATCH_UNSUPPORTED_EVENT` for any event type
outside `supportedEventTypes`.

## GitHub App Model

GitHub webhook placement SHOULD use one Ravi GitHub App shared across tenants.

Each GitHub App installation SHOULD map to a Ravi provider installation and
each selected repository SHOULD map to a provider resource. Until those generic
tables are fully materialized, Console MAY store safe external installation and
repository identifiers directly on the watch record, but it MUST treat them as
provider provenance, not Ravi identity.

GitHub App permissions are configured at the app/installation level. Console
MUST map watch event families to Ravi capabilities and required provider
permissions before allowing a watch.

Project-level Console UI MUST provide a low-friction GitHub App install flow for
the project. The primary path MUST be a single Console-originated install action
that sends a signed state to GitHub, accepts the GitHub setup redirect, and
hydrates the project-scoped `provider_connection` from safe
`installation`/`installation_repositories` webhook metadata when available. A
manual metadata form MAY exist only as an advanced fallback. The UI MUST NOT ask
the user to paste repository ids or installation ids in the primary path.

The GitHub setup redirect's `installation_id` MUST NOT be treated as sufficient
proof of ownership. Console MUST pair it with signed Ravi state and SHOULD use
verified webhook data or GitHub API verification before marking a connection
ready for watches. Console MUST NOT collect or persist GitHub App private keys,
installation access tokens, webhook secrets, raw webhook payloads, or user OAuth
tokens in the project UI.

Before redirecting to GitHub, Console SHOULD persist a short-lived pending
project connection for that install attempt. This lets verified installation
webhooks attach to the intended project even when GitHub setup redirect is
delayed, not configured yet, or loses state. A webhook MUST only auto-promote a
pending connection when there is a single unexpired pending candidate.

After connection, the project GitHub page MUST prioritize the user's next
valuable action: choose a repository, create a watch, trigger a GitHub event,
and verify inbox delivery. It MUST NOT make raw webhook/setup URLs, full event
catalogs, or full repository dumps the primary viewport. Those belong in
diagnostics or advanced surfaces.

## Placement

`placement = console` means Console receives provider events and delivers a
normalized inbox item to local Ravi.

`placement = auto` MAY be accepted by the CLI, but Console SHOULD persist the
effective placement as `console` for remote provider watches that require a
public webhook endpoint.

For GitHub webhook-only events, `auto` MUST NOT silently fall back to local
polling when the GitHub App installation, repository selection, permissions, or
inbox delivery is missing. It MUST return an actionable error.

## Watch Model

A Console watch SHOULD store:

```text
console_watches
  id
  organization_id
  project_id nullable
  created_by_user_id
  local_installation_id
  provider
  placement
  provider_connection_id nullable
  provider_installation_id nullable
  provider_resource_id nullable
  resource_ref
  watch_key
  name nullable
  description nullable
  event_types_json
  filters_json
  delivery_json
  status
  last_event_at nullable
  last_delivery_at nullable
  last_error_code nullable
  disabled_at nullable
  deleted_at nullable
  metadata_json
  created_at
  updated_at
```

`watch_key` MUST be deterministic for the semantic watch within an
organization. Repeated create requests for the same provider, placement,
installation, resource, events, delivery, and filters SHOULD be idempotent.

## Webhook Dedupe

Console SHOULD dedupe at two levels:

1. Provider webhook delivery dedupe, keyed by provider, provider installation,
   and provider delivery id.
2. Inbox event dedupe, keyed by watch and provider delivery or semantic provider
   object.

This allows one GitHub webhook to match multiple watches without collapsing
their inbox items into one delivery.

## Event Contract

Console watch inbox items MUST use `eventType = watch.<provider>.<event>`, for
example:

- `watch.github.push.branch`
- `watch.github.push.default_branch`
- `watch.github.push.tag`
- `watch.github.pull_request.opened`
- `watch.github.pull_request.merged`
- `watch.github.issue.opened`
- `watch.github.workflow_run.completed`

The category SHOULD be `source_control` for GitHub source-control events.

The normalized payload MUST include safe provenance and watch metadata. It
SHOULD include:

```json
{
  "watch": {
    "id": "wat_...",
      "provider": "github",
      "placement": "console",
      "resourceRef": "owner/repo",
      "eventTypes": ["watch.github.pull_request.merged"]
    },
  "source": {
    "provider": "github",
    "providerEventType": "pull_request",
    "providerAction": "closed",
    "deliveryId": "github-delivery-guid",
    "installationId": "123",
    "repositoryId": "456",
    "repositoryFullName": "owner/repo",
    "requestId": "req_..."
  },
  "payload": {
    "action": "closed",
    "number": 42,
    "state": "closed",
    "merged": true,
    "baseRef": "main",
    "headRef": "feature",
    "headSha": "abc123",
    "authorLogin": "octocat",
    "htmlUrl": "https://github.com/owner/repo/pull/42"
  }
}
```

Payloads MUST NOT include raw webhook bodies, webhook signature headers, raw
provider headers, provider tokens, app private keys, patches, diffs, raw commit
contents, or other fields not explicitly normalized as safe.

Watch create MUST accept GitHub repository input as either `resourceRef`,
top-level `owner`/`repo`, or `providerResource: { owner, repo }`. When a durable
`providerResourceId` is present, Console SHOULD persist it and keep
`resourceRef` as safe display/lookup metadata.

Watch responses SHOULD include:

- `id`, `provider`, `placement`, `status`;
- `providerInstallationId`, `providerResourceId`;
- `resourceRef` and `providerResourceRef`;
- `eventTypes`, `effectiveEventTypes`, and `eventSubjects`;
- `delivery`, `filters`, `statusUrl`, timestamps, and last error fields.

## Errors

Public CLI errors SHOULD be coarse and stable:

- `AUTH_REQUIRED`
- `WATCH_CAPABILITY_UNAVAILABLE`
- `INSTALLATION_MISSING`
- `REPO_NOT_SELECTED`
- `PROVIDER_PERMISSION_MISSING`
- `PROVIDER_CONNECTION_UNAVAILABLE`
- `PROVIDER_RESOURCE_UNAVAILABLE`
- `WATCH_UNSUPPORTED_EVENT`
- `WATCH_ALREADY_EXISTS`
- `WEBHOOK_UNHEALTHY`
- `INBOX_SUBSCRIPTION_MISSING`
- `LOCAL_INSTALLATION_REVOKED`
- `RATE_LIMITED`

Detailed provider failures MUST live only in operator logs, audit metadata, or
secure diagnostics.

## Acceptance Criteria

- The OSS CLI can discover whether Console placement is available for GitHub
  watch event types.
- The OSS CLI can create, list, show, disable, enable, delete, and inspect a
  Console watch through `/api/cli/watches/*`.
- Watch create is idempotent for the same semantic watch.
- Missing GitHub App installation, repo selection, provider permissions, or
  inbox subscription produces actionable coarse errors.
- Future GitHub webhook processing can create one safe inbox item per matching
  active watch without exposing raw webhook data.
