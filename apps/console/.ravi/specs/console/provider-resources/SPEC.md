---
id: console/provider-resources
title: "Console Provider Resources"
kind: capability
domain: console
capability: provider-resources
tags:
  - providers
  - integrations
  - resources
  - core
owners:
  - ravi-console
status: draft
normative: true
---

# Console Provider Resources

## Intent

Provider resources are the durable, provider-neutral records for external
objects a user selects, watches, or invokes through connector actions.

They exist so watches, automations, UI, and CLI commands can refer to a stable
Ravi-owned resource id instead of parsing provider-specific metadata from a
connection row.

## Boundary

Provider resources MUST be scoped by organization and MAY be scoped to a
project.

Provider resources MUST be derived from a provider connection or provider
installation. They MUST NOT store provider credentials, access tokens, refresh
tokens, app private keys, webhook secrets, API keys, raw webhook bodies, raw API
responses, or unsafe customer payloads.

Provider resources MAY store safe display metadata needed for selection,
diagnostics, matching, and audit.

## Identity

Proposed: this tree has no general provider resource table yet. What exists
today is a provider resource id stored as text on watches and on webhook
deliveries (`provider_resource_id` in `console_watches` and
`provider_webhook_deliveries`, `src/server/db/schema.ts`). Each writer sets it
from its own source: on a watch, the watch service from the integration's
resource lookup (`src/server/console/watches.ts`); on a GitHub webhook delivery,
the repository id of the event, or its full name when the event has no id
(`src/server/console/github-webhook.ts`); on a meeting bot delivery, the bot id
(`src/server/console/meetings/store.ts`). The identity below is the target
model.

Every provider resource MUST have:

- `id`: Ravi-owned stable id;
- `organizationId`;
- `projectId` nullable;
- `provider`: registry provider id such as `github`, `tiny`, `ga4`;
- `connectionProviderId`: credential provider id such as `google`;
- `providerConnectionId` nullable when a channel/provider does not use a normal
  provider connection;
- `providerInstallationId` nullable;
- `resourceType`: a resource type declared in `console/provider-registry`;
- `externalResourceId` nullable;
- `externalResourceKey`: stable lookup key inside the provider;
- `resourceRef`: safe human-readable ref;
- `displayName`;
- `status`: `active`, `degraded`, `not_selected`, `missing_permission`,
  `not_found`, `disabled`, or `deleted`;
- `capabilitiesJson`;
- `metadataJson`;
- `lastSeenAt`, `createdAt`, `updatedAt`.

`externalResourceKey` MUST be unique per organization, provider, resource type,
and provider connection/installation boundary. For GitHub repositories this MAY
be the lower-case full name when the repository id is unavailable; for Google
properties/customers/locations/channels it SHOULD be the provider resource id.

## Resource Types

Resource types MUST come from the provider registry.

Initial resource types SHOULD include:

- GitHub: `repository`;
- Google OAuth base: `google_account`, `calendar`;
- Merchant Center: `merchant_account`, `product`;
- GA4: `property`;
- Google Ads: `customer`, `campaign`;
- Search Console: `site`;
- Business Profile: `location`;
- YouTube: `channel`, `video`;
- Tiny: `company`, `order`, `product`;
- WhatsApp: `instance`, `chat`;
- Telegram: `bot`, `chat`;
- Mercado Livre: `seller`, `order`, `question`.

## Discovery

Provider adapters MAY discover resources through:

- OAuth/account API list calls;
- provider installation payloads;
- webhook installation events;
- manual user input;
- CLI-provided `providerResource` or `resourceRef`;
- refresh/sync jobs.

Discovery MUST upsert resources idempotently. A replayed provider payload MUST
not create duplicate resources.

Discovery MUST normalize display fields and strip unsafe payload fields before
persistence.

## Selection

When a provider exposes explicit selection, Console MUST represent selected and
unselected states on provider resources.

Examples:

- GitHub App selected repositories;
- selected Merchant Center account;
- selected GA4 property;
- selected Google Ads customer;
- selected Search Console site;
- selected Business Profile location;
- selected YouTube channel;
- selected Tiny company.

Watch creation MUST target a provider resource id when available. Legacy inputs
such as `owner/repo`, `resourceRef`, or provider-specific ids MAY be accepted,
but Console SHOULD resolve them to a provider resource before persisting the
watch.

## Public API

Proposed, not implemented in this tree: Console SHOULD expose provider-neutral resource endpoints for CLI/UI:

```text
GET  /api/cli/provider-resources
GET  /api/cli/provider-resources/:resourceId
POST /api/cli/provider-resources/sync
```

Useful filters:

- `projectRef`;
- `provider`;
- `connectionProviderId`;
- `providerConnectionId`;
- `resourceType`;
- `status`;
- `q`.

Responses MUST include safe fields only:

- `id`, `provider`, `connectionProviderId`, `resourceType`;
- `projectId`, `providerConnectionId`, `providerInstallationId`;
- `externalResourceId` when safe;
- `resourceRef`, `displayName`, `status`;
- `capabilities`, `metadata`, `lastSeenAt`, timestamps.

Responses MUST NOT include credentials, raw provider payloads, provider secrets,
or sensitive customer data.

## Watch Integration

Watch records SHOULD store:

- `providerResourceId`;
- `resourceRef` as safe display/lookup metadata;
- optional `providerResourceSnapshot` in metadata for audit/debug.

Watch matching MUST prefer `providerResourceId` when available and MAY fall
back to provider-safe keys during adapter migration.

## Connector Action Integration

Connector actions MAY accept provider resource ids as parameters. The proxy or
adapter MUST verify the resource belongs to the same organization, project
boundary, provider, and provider connection before using its external ids.

Agents SHOULD pass provider resource ids instead of raw provider ids whenever
the resource was discovered by Console.

## Acceptance Criteria

- A GitHub repository can be represented as a provider resource without changing
  existing GitHub watch behavior.
- A Google OAuth grant can back resources for GA4, Ads, Merchant Center, Search
  Console, Business Profile, YouTube, Gmail, and Calendar without duplicating
  credentials.
- Watch creation can resolve legacy provider-specific resource input into a
  provider resource id.
- Resource listing is safe for CLI/UI and never returns provider credentials or
  raw provider payloads.
- Future adapters can add resources without changing watch core or connector
  proxy contracts.
