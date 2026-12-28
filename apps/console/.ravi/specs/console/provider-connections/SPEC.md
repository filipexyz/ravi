---
id: console/provider-connections
title: "Console Provider Connections"
kind: capability
domain: console
capability: provider-connections
tags:
  - providers
  - oauth
owners:
  - ravi-console
status: draft
normative: true
---

# Console Provider Connections

## Intent

Provider connections are the Ravi-owned model for linking external services to a Ravi organization, project, user, or automation.

They exist so users can connect GitHub and future providers, then let Ravi agents and automations operate through explicit, scoped, revocable grants.

The OAuth runtime, encrypted token vault, Console proxy execution, and CLI
surface that operate on top of this model live in
`console/connectors/SPEC.md`. That spec MUST be read together with this one
whenever a connector is implemented end-to-end.

## Boundary

Provider connections are not authentication sessions.

Provider connections MUST NOT be stored only as WorkOS social login data.

Provider connections MUST NOT use provider IDs as Ravi business identity.

Provider connections MUST be explicit, auditable, scoped, revocable, and mapped to Ravi-owned subjects.

## Supported Provider Classes

The model SHOULD support these provider classes:

- source control: GitHub first, later GitLab or Bitbucket;
- communication: Slack, Discord, WhatsApp-compatible surfaces when appropriate;
- productivity: Google Workspace, Microsoft 365, Notion, Linear;
- storage: Google Drive, Dropbox, S3-compatible stores;
- payment and CRM systems when product needs require them;
- customer-provided HTTP APIs through a later custom connector model.

Every provider class MUST expose capabilities through a Ravi abstraction before agents can use it.

## Connection Scopes

A connection MAY be scoped to:

- a user;
- an organization;
- a project;
- a resource;
- a single automation.

The Console MUST distinguish user-level grants from organization-level grants.

A user-level connection MUST NOT be used as if it grants organization ownership unless the provider and Ravi permission model prove that relationship.

Organization-level provider connections SHOULD require `owner` or `admin` permission in the Ravi organization.

Project-level provider connections SHOULD require project admin permission.

Connector connections (OAuth accounts used through `console/connectors`, such
as Google) MUST be scoped to a user or, in phase 4, to the organization. They
MUST NOT be scoped to a project, and deleting a project MUST NOT revoke or
delete them. Project scope is reserved for project installations such as the
GitHub App, which stay outside connector lists. Ownership and use rules live
in `console/connectors/personal-connections`.

## Data Model

The provider connection domain SHOULD support:

```text
provider_connections
  id
  organization_id
  project_id nullable
  user_id nullable
  provider
  connection_type
  external_account_id
  external_account_login
  display_name
  status
  scopes_json
  permissions_json
  resource_selection_json
  token_vault_ref
  granted_by_user_id
  granted_at
  last_verified_at
  expires_at nullable
  revoked_at nullable
  created_at
  updated_at

provider_installations
  id
  provider_connection_id
  provider
  external_installation_id
  external_owner_id
  external_owner_login
  external_owner_type
  permissions_json
  events_json
  selected_resources_json
  status
  created_at
  updated_at

provider_resources
  id
  provider_connection_id
  provider
  resource_type
  external_resource_id
  external_resource_key
  display_name
  visibility
  metadata_json
  last_seen_at
  created_at
  updated_at

provider_connection_checks
  id
  provider_connection_id
  status
  checked_at
  error_code nullable
  safe_message nullable
  operator_message nullable
```

Product tables MUST store `token_vault_ref`, never raw secrets.

Proposed: the current `provider_connections` table (`src/server/db/schema.ts`)
has no `token_vault_ref` column yet. This SPEC does not describe where today's
provider tokens are kept; adding the column is part of the proposed model.

## Token Storage

Provider access tokens, refresh tokens, app private keys, webhook secrets, API keys, and installation tokens MUST live in a secret store or token vault.

Relational tables MAY store:

- vault reference;
- provider;
- token type;
- scopes or permissions;
- expiry;
- refresh availability;
- revocation status;
- last verified timestamp.

Relational tables MUST NOT store:

- raw access tokens;
- raw refresh tokens;
- raw private keys;
- webhook shared secrets;
- OAuth client secrets;
- provider API keys.

## Capability Mapping

Raw provider scopes MUST be mapped into Ravi capabilities before agents or automations can use them.

Examples:

- `source.repo.read`
- `source.repo.write`
- `source.pull_request.read`
- `source.pull_request.write`
- `calendar.event.read`
- `calendar.event.write`
- `drive.file.read`
- `drive.file.write`
- `chat.message.send`
- `crm.record.read`
- `crm.record.write`

Agents MUST request capabilities, not provider-specific scopes.

The provider adapter decides how a Ravi capability maps to provider permissions for a concrete connection.

## Consent UX

Before creating a connection, the Console MUST show:

- provider name;
- account or organization being connected;
- requested scopes or permissions;
- selected resources when applicable;
- Ravi organization that will receive access, and the project only for
  project installations such as GitHub (personal connections show no
  project);
- whether agents or automations may use the connection;
- revocation path.

The user-facing UI MAY simplify provider errors, but it MUST NOT hide what class of access is being requested.

## Resource Selection

Providers that support selected resources SHOULD be connected with selected resources instead of full account access.

For GitHub, GitHub App installations SHOULD prefer selected repositories.

For storage providers, selected folders or drives SHOULD be preferred when the provider supports them.

For communication providers, selected workspaces/channels SHOULD be preferred when the provider supports them.

## Lifecycle

Connections MUST support:

- create;
- verify;
- refresh;
- suspend;
- revoke;
- delete local mapping after revocation;
- rotate credentials;
- rescope resources or permissions;
- detect provider-side revocation.

Provider-side revocation MUST eventually mark the connection as unavailable and prevent new automation runs from using it.

## Agent Access

Agents MUST NOT receive raw provider credentials.

Agents MAY request a provider action through a Ravi broker/service when:

- the agent has permission in the Ravi organization (and project, for
  project installations), and, for connector connections, the use is allowed
  by the connection's mode, tool policy and approvals
  (`console/connectors/personal-connections`);
- the target connection is active;
- the connection grants the requested Ravi capability;
- the action is allowed by automation policy;
- rate limits and safety checks pass.

Provider action results returned to agents SHOULD be minimized to the data needed for the task.

## Error Model

User-facing provider connection errors SHOULD be coarse:

- `provider_connection_failed`
- `provider_connection_unavailable`
- `provider_permission_required`
- `provider_resource_unavailable`
- `provider_rate_limited`

Detailed provider errors SHOULD be available only through operator logs, internal audit metadata, or secure diagnostics.

## Audit

The Console MUST audit:

- connection created;
- connection verified;
- connection failed verification;
- connection scopes changed;
- selected resources changed;
- connection suspended;
- connection revoked;
- provider-side revocation detected;
- provider action executed through a connection;
- provider action denied by policy.

Audit metadata MUST include safe provider provenance, Ravi actor, Ravi organization, project when available, requested capability, target resource, and request id.

Audit metadata MUST NOT include raw credentials.

## Acceptance Criteria

- GitHub can be connected for repository discovery without making GitHub the source of Ravi project identity.
- A future Slack or Google connection can reuse the same lifecycle, token-vault, capability, and audit model.
- Agents can operate provider actions without ever seeing raw tokens.
- Revoking a connection stops future automation runs from using it.
- User-level provider grants cannot silently become organization-level automation authority.
