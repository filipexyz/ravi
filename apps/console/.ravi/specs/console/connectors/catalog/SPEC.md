---
id: console/connectors/catalog
title: "Console Connector Catalog"
kind: feature
domain: console
capability: connectors
feature: catalog
tags:
  - connectors
  - cli
  - agents
  - actions
  - core
owners:
  - ravi-console
status: draft
normative: true
---

# Console Connector Catalog

## Intent

The connector catalog is the provider-neutral discovery surface for actions Ravi
can execute through Ravi Link.

It lets CLI, UI, agents, and automation templates know:

- which providers can be connected;
- which actions exist;
- which actions are implemented;
- which scopes/capabilities are required;
- which connection/resource is needed to execute an action;
- which actions are read/write/destructive.

## Boundary

Oauth catalog rows MUST be derived from `console/provider-registry` plus
runtime connection/resource state. Platform rows MUST be derived from
`console/pages/connectors` plus viewer session/membership state.

The catalog MUST NOT invent oauth action ids, safety classes, provider ids,
resource types, or provider scopes outside the provider registry.

Platform actions (`auth: platform`, `providerId: ravi`) are the exception:
they are defined in `console/pages/connectors`, not as an OAuth provider
in `console/provider-registry`. They MUST still use the unified entry
shape below. `ravi` MUST NOT be registered as an OAuth/watch provider.

The catalog MUST NOT expose provider tokens, OAuth codes, refresh tokens,
secrets, HMAC keys, raw provider responses, or sensitive payload examples.

The catalog MUST NOT dump the full `console/action-registry` surface into
agent or Pages tool lists. Pages agents consume a curated, versioned
slice. See `console/pages/connectors`.

## Catalog Data

Provider catalog entries SHOULD include:

- `provider`;
- `displayName`;
- `connectionProviderId`;
- `status`: `implemented` or `planned`;
- `authModes`;
- `resourceTypes`;
- `implementedActionsCount`;
- `plannedActionsCount`;
- `connectionState` for the current user when requested (oauth connections
  belong to the person, never to a project; see
  `console/connectors/personal-connections`);
- `requiredSetup` when not executable.

Action catalog entries SHOULD include:

- `capability`;
- `provider`;
- `connectionProviderId`;
- `title`;
- `class`: `read`, `write`, or `destructive`;
- `status`: `implemented` or `planned`;
- `resourceTypes`;
- `requiredCapabilities`;
- `requiredProviderScopes`;
- `inputSchemaRef` or safe JSON schema;
- `outputSchemaRef` or safe JSON schema;
- `requiresStepUp`;
- `executable` boolean for the current principal/context;
- `missingScopes`;
- `missingCapabilities`;
- `missingConnection`;
- `missingResource`.

## Unified Action Entry (platform + oauth)

CLI catalog rows above remain valid for oauth discovery. Pages and new
agent surfaces MUST expose the unified entry defined in
`console/pages/connectors`:

Required: `id`, `title`, `description`, `auth` (`platform` | `oauth`),
`providerId`, `class`, `inputSchema`, `outputSchema`, `requiredRoles`,
`requiredScopes`. Also: `revision`, `status`, `requiresStepUp`. Oauth
entries MAY add `connect`. Platform entries MUST omit `connect`.

`id` for platform actions uses `ravi.<domain>.<entity>.<verb>` (example:
`ravi.pages.sites.list`). `id` for oauth actions stays the existing
capability id (`gmail.message.send`). These MUST NOT be replaced by
`console/action-registry` ids such as `console.pages.sites.list`.

When this section and `console/pages/connectors` conflict, the more
restrictive rule wins.

## Public API

Console/Link SHOULD expose catalog endpoints for CLI/UI/agents:

```text
GET /api/cli/connectors/catalog
GET /api/cli/connectors/catalog/providers
GET /api/cli/connectors/catalog/actions
GET /api/cli/connectors/catalog/actions/:capability
```

Useful filters:

- `provider`;
- `connectionProviderId`;
- `status=implemented|planned|all`;
- `class=read|write|destructive`;
- `projectRef` (platform actions only; ignored for oauth connection state);
- `providerConnectionId`;
- `resourceType`;
- `executable=true|false`.

The catalog MAY be served by Console or the connectors Worker, but the public
contract MUST remain the same.

## Execution Preflight

Before executing an **oauth** action, the connector proxy MUST verify:

1. action exists in the registry;
2. action status is `implemented`;
3. provider connection exists and is active;
4. action provider matches the connection provider;
5. actor owns or may use the connection under its mode, and the exec
   context, org policy, tool policy, write-after-read and approval rules of
   `console/connectors/personal-connections` pass;
6. granted provider scopes cover `requiredProviderScopes`;
7. Ravi capabilities allow the action;
8. referenced provider resources belong to the same organization and
   provider connection boundary (and, for GitHub project installations, the
   same project);
9. step-up token is valid when required;
10. input validates against the action input schema.

Platform actions skip steps 3–6 and 8. They authenticate the viewer Pages
session, current membership, and the project of the current site instead.
See `console/pages/connectors`. When both preflight lists apply, the more
restrictive overlapping checks still run (exists, implemented, schema,
step-up, capabilities).

If scopes are missing, the proxy MUST fail before calling the provider with
`connector_permission_required`.

If the action is planned but not implemented, the proxy MUST fail with
`connector_capability_unsupported`.

## CLI Usage

The CLI SHOULD use the catalog before presenting setup or execution choices.

Examples:

```text
ravi connectors catalog
ravi connectors actions --provider google --implemented
ravi connectors action gmail.message.send
ravi connect google --for gmail.message.send
ravi tiny order get <orderId> --connector <id>
```

High-level domain commands MAY hide the catalog lookup, but they SHOULD still
use it to produce actionable setup errors.

## Agent Usage

Agents MUST request catalog action ids, not provider raw scopes.

Agents SHOULD prefer executable actions for the current principal and context.
When an action is unavailable, agents SHOULD report the missing connection,
missing scope, missing resource, or planned status instead of attempting the
provider API directly. A refusal for policy (group blocked, speaker not owner,
approval required) is not a missing setup and MUST NOT be worked around.

## Reauthorization

When an action is unavailable only because provider scopes are missing, the
catalog SHOULD return an upgrade path:

- provider to reconnect;
- required scopes;
- affected actions;
- whether existing connection can be updated or a new connection is required.

An upgrade path for the same account is a reconnect of that connection
(same Google account only; incremental scopes). A different account always
becomes a new connection.

The UI/CLI copy MAY be product-specific, but the machine fields MUST remain
stable.

## Acceptance Criteria

- Existing Gmail and Google Calendar actions appear as implemented.
- Planned actions for Tiny, YouTube, Merchant Center, GA4, Ads, Search Console,
  GBP, WhatsApp, Telegram, and Mercado Livre can appear without being
  executable.
- The connector proxy rejects missing scopes before touching a provider API.
- CLI and agents can discover action setup requirements without hardcoding
  provider-specific scopes.
- Adding a new **oauth** action requires updating the provider registry and
  adapter, not inventing a separate public action contract.
- Adding a new **platform** action requires a `console/pages/connectors`
  catalog entry (`ravi.*`) and a backing Console helper, not an OAuth
  adapter and not a full action-registry dump.
