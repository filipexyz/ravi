---
id: console/settings
title: "Console Settings"
kind: capability
domain: console
capability: settings
tags:
  - settings
  - organizations
  - projects
owners:
  - ravi-console
status: draft
normative: true
---

# Console Settings

## Intent

Console settings let authorized users update Ravi-owned organization and project metadata without depending on provider-specific identifiers.

Settings MUST persist through the Console API. The UI MUST NOT expose a save button that only mutates local form state.

## Scope

The initial settings surface covers:

- organization display name;
- organization slug;
- organization member list;
- organization member role;
- organization member removal;
- project display name;
- project slug;
- project default visibility.

Organization settings do not own project default visibility. If the UI is scoped to an organization, it MUST NOT imply that organization visibility is editable.

## Authorization

- Organization settings MAY be updated by `owner` and `admin` organization roles.
- Organization `developer`, `viewer`, and `billing` roles MUST NOT update organization settings.
- Organization members MAY be added, reactivated, updated, and removed by `owner` and `admin` organization roles.
- Only `owner` roles MAY grant `owner`, remove an `owner`, or demote an `owner`.
- Member mutations MUST refuse any action that would leave the organization without an active `owner`.
- Member mutations MUST operate only on the current Ravi organization resolved by the session, never an organization id supplied by the client body.
- Project settings MAY be updated by organization `owner` or `admin` roles.
- Project settings MAY be updated by project `project_admin` role.
- Project `developer`, project `viewer`, organization `viewer`, and organization `billing` roles MUST NOT update project settings.

## Validation

- `name` MUST be trimmed and non-empty.
- `slug` MUST follow `console/slugs`.
- Organization slugs MUST be globally unique across organizations.
- Project slugs MUST be unique inside the active organization.
- Server validation MUST be authoritative.
- Slug failures MUST expose only the public `slug_unavailable` response, while the internal reason is recorded in audit metadata.

## API

The settings mutation SHOULD use:

```http
POST /api/console/settings
Content-Type: application/json
```

Organization request:

```json
{
  "scope": "org",
  "name": "Filipe Labs",
  "slug": "filipe-labs"
}
```

Project request:

```json
{
  "scope": "project",
  "projectId": "uuid-or-slug",
  "name": "Ravi Console",
  "slug": "ravi-console-app",
  "visibility": "private"
}
```

Success MUST return the persisted settings read model.

Organization member mutations SHOULD use:

```http
POST /api/console/settings/members/upsert
Content-Type: application/json
```

```json
{
  "email": "person@company.com",
  "role": "developer"
}
```

and:

```http
POST /api/console/settings/members/remove
Content-Type: application/json
```

```json
{
  "userRef": "uuid-or-email"
}
```

Adding by email MAY create a Ravi user stub when the email has not authenticated yet. Stub creation MUST NOT create provider identities or credentials.

## Audit

Successful updates MUST emit `audit_events`:

- `organization.updated` for organization settings;
- `project.updated` for project settings.
- `organization_member.added`, `organization_member.updated`, or `organization_member.removed` for organization member changes;
- `user.created_stub` when adding a member by email creates a Ravi user stub.

Audit events MUST include safe before/after metadata for changed editable fields only.

Removing an organization member MUST revoke, in the same transaction, the person's Console browser sessions, CLI sessions and approved CLI device logins that were not exchanged, in that organization only. A membership that is not active and becomes active again (from the member settings or by accepting an invite) MUST revoke the same credentials in the same transaction, so a re-admission never restores a credential issued before it; a role change of an active member revokes none of them. `organization_member.removed`, and `organization_member.added` when it re-admits someone, carry `signInSessions: { browser, cli, deviceAuthorizations }` with the counts. Browser sessions in this table exist only in single-tenant OIDC mode; with WorkOS the browser session belongs to WorkOS and access falls by the active-membership check on every request. MCP OAuth tokens are not revoked here.

Failed slug validation MUST emit `slug.rejected` with the namespace:

- `organization` for organization slugs;
- `project` for project slugs.

Audit metadata MUST NOT include WorkOS session payloads, raw provider credentials, secrets, tokens, or request cookies.

## Auth Sync

WorkOS and anonymous auth sync MUST map back to the existing Ravi organization before editable settings are read or mutated.

WorkOS sessions without an explicit provider organization MUST NOT create any fallback organization. Console MUST resolve a real Ravi organization through the authenticated user's active membership when exactly one organization is available; otherwise it MUST require explicit organization selection.

Explicit organization selection MUST be persisted in a Ravi-owned, http-only Console cookie and verified against active Ravi memberships on every request. A stale or unauthorized selection MUST fall back to the organization selection screen or return the stable `organization_selection_required` API error.

When a WorkOS session carries a provider organization and the user explicitly selects an existing Ravi organization, Console MUST bind that provider organization to the selected Ravi organization through `auth_organization_links`. Subsequent requests MUST resolve through the Ravi-owned mapping, not recreate or prefer a provider-named workspace.

A user-edited organization slug MUST NOT cause the next authenticated request to create a second organization.

## UI

- Settings forms SHOULD use TanStack Form.
- Mutations SHOULD use TanStack Query.
- Submit MUST disable the save button while pending.
- Success MUST invalidate affected organization, project, settings, and list queries.
- Server field errors MUST be rendered next to the relevant field.
- A failed save MUST keep the user input intact.

## Acceptance Criteria

- Changing organization name persists after refresh.
- Changing organization slug persists after refresh and does not fork the workspace.
- Duplicate, reserved, invalid, or unsafe organization slugs return `slug_unavailable`.
- An organization whose current slug became reserved after it was chosen (`credential`) keeps working at its id URL; saving settings with that slug returns `slug_unavailable` until another slug is chosen, even when only the name changed.
- Changing project name, slug, or default visibility persists after refresh.
- Duplicate, reserved, invalid, or unsafe project slugs return `slug_unavailable`.
- Unauthorized roles receive a stable forbidden response.
- Successful and rejected updates are visible in audit events.
