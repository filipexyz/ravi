---
id: console/provider-registry
title: "Console Provider Registry"
kind: capability
domain: console
capability: provider-registry
tags:
  - providers
  - integrations
  - watches
  - connectors
  - core
owners:
  - ravi-console
status: draft
normative: true
---

# Console Provider Registry

## Intent

The provider registry is the core catalog for Ravi Console integrations.

It standardizes two faces of each external system:

- events Ravi receives from the system and publishes through watches/inbox;
- actions Ravi can execute against the system through Ravi Link connectors.

Provider adapters implement the registry contract. They MUST NOT become the
place where core product semantics, event names, action names, or capability
classes are invented ad hoc.

## Boundary

The provider registry MUST define:

- provider id and display name;
- provider class/category;
- connection provider when OAuth/API credentials are shared across products;
- event namespace used by watch event types;
- supported auth modes;
- resource types;
- watch event definitions;
- connector action definitions;
- delivery modes for events;
- implementation status for each event/action;
- required Ravi capabilities and provider scopes/permissions.

Provider-specific adapters MAY own:

- OAuth URL construction and token exchange;
- provider API request details;
- webhook signature validation;
- provider payload parsing;
- polling cursor mechanics;
- safe provider response projection.

Adapters MUST use registry event/action ids. Adapters MUST NOT expose raw
provider scopes or raw provider event names as Ravi public contract names.

Provider resource persistence MUST follow `console/provider-resources`. Watch
runtime cursors, runs, and dispatch MUST follow `console/watches/runtime`.
Connector action discovery and execution preflight MUST follow
`console/connectors/catalog`.

## See also: Pages platform actions

This registry catalogs **external** systems (events + OAuth actions).

`providerId: ravi` on a Pages catalog entry is **not** a provider in this
registry. Do not add a `ravi` OAuth/watch provider, a fake "Connect Ravi"
grant, or watch event types under `watch.ravi.*` for Pages host-bridge
calls.

Platform actions such as `ravi.pages.sites.list` are defined in
`console/pages/connectors`. They use Pages session + Console membership,
not `connectionProviderId` or provider scopes. Oauth actions in the same
Pages catalog MUST still take their ids, safety classes, and scopes from
this registry.

## Provider Identity

`provider.id` is the Console product/provider id.

`provider.eventNamespace` is the namespace used in inbox event types:

```text
watch.<eventNamespace>.<event>
```

`provider.connectionProviderId` MAY differ from `provider.id` when one grant
authorizes multiple product surfaces. For example, a Google OAuth grant MAY back
Google Ads, GA4, Merchant Center, Search Console, Business Profile, YouTube, and
Gmail capabilities.

Provider ids and event namespaces MUST be stable once exposed to the CLI or
local Ravi triggers.

## Event Definitions

Every watch event definition MUST include:

- canonical `eventType`;
- resource types it can target;
- delivery modes: `webhook`, `provider_push`, `poll`, `scheduled_report`, or
  `manual_sync`;
- fidelity: `full`, `derived`, `best_effort`, or `report`;
- category;
- required Ravi capabilities;
- required provider scopes/permissions;
- implementation status.

`eventType` MUST be provider-neutral Ravi vocabulary. Raw provider events MAY be
stored in safe payload provenance, but they MUST NOT be the user-facing event
contract unless they already match Ravi semantics.

## Action Definitions

Every connector action definition MUST include:

- canonical capability id;
- resource types it can target;
- safety class: `read`, `write`, or `destructive`;
- required provider scopes/permissions;
- implementation status.

Connector proxy code MUST validate and execute only registered actions.

Agents and automations MUST request Ravi capability ids, not provider-specific
scopes.

## Watch Source Modes

The registry MUST distinguish event source mode from provider identity:

- `webhook`: provider sends signed HTTP webhook directly to Console;
- `provider_push`: provider uses a managed push substrate such as Google
  Pub/Sub or PubSubHubbub/WebSub;
- `poll`: Console or a worker queries a provider change feed with cursor;
- `scheduled_report`: Console computes report/anomaly events from periodic
  reads;
- `manual_sync`: user or agent explicitly requests a sync/run.

Adding a polling provider MUST introduce cursor/watermark storage before it is
marked implemented.

## Resource Model

Provider resource records SHOULD be materialized for resources that users choose
or watches target, including repositories, merchant accounts, GA4 properties,
Google Ads customers, Search Console sites, Business Profile locations, YouTube
channels, Tiny companies, products, and order streams.

Storing large selected resource lists only in connection metadata is acceptable
for an early adapter, but it MUST NOT be treated as the long-term core model.

## Initial Providers

The registry SHOULD include these initial provider families:

- `github`;
- `google` for shared OAuth and generic Google Workspace actions;
- `google-merchant`;
- `ga4`;
- `google-ads`;
- `google-search-console`;
- `google-business-profile`;
- `youtube`;
- `tiny`;
- `whatsapp`;
- `telegram`;
- `mercado-livre`.

Providers MAY be registered as `planned` before their adapters are implemented.
Planned providers MUST NOT be exposed as available in create/update flows.

## Public Contract

Watch event types continue to use:

```text
watch.<provider-event-namespace>.<event>
```

Local trigger subjects continue to use:

```text
ravi.watch.<provider-event-namespace>.<event>
```

Connector actions continue to use concise capability ids such as:

```text
gmail.message.send
ga4.report.run
tiny.order.get
google_ads.change_status.list
```

## Acceptance Criteria

- GitHub watch behavior remains backward compatible while its event catalog is
  read from the provider registry.
- Existing Google connector actions remain backward compatible while their
  provider id and safety class are checked against the provider registry.
- New providers can be added as registry entries without changing watch core
  routing, connector proxy authorization, or inbox delivery contracts.
- Planned providers are visible to product/development code but cannot be used
  as implemented watches/actions until their adapters exist.
