---
id: console/projects/create
title: "Console Project Creation"
kind: feature
domain: console
capability: projects
feature: create
tags:
  - projects
  - creation
owners:
  - ravi-console
status: draft
normative: true
---

# Console Project Creation

## Intent

The New Project flow creates the tenant-scoped container where Ravi Cloud will later attach artifacts, source metadata, tokens, quotas, and audit events.

Project creation MUST be a real database mutation. It MUST NOT create local-only UI state, sample data, fake artifacts, fake activity, or hosting/publish state.

## Entry Point

- The Projects page `New project` action MUST open a creation flow.
- The flow SHOULD be route-addressable at `/projects/new` so refresh, back/forward navigation, and deep links behave predictably.
- A modal or drawer MAY be used as the visual treatment, but the URL MUST still represent that the user is creating a project.
- The empty Projects state SHOULD expose the same New Project action.

## Authorization

- The active organization MUST come from the authenticated Console workspace, not from client input.
- The server MUST reject project creation when the user has only `viewer` or `billing` organization access.
- `owner`, `admin`, and `developer` organization roles MAY create projects.
- The initial project membership SHOULD be created for the actor:
  - `owner` or `admin` organization role -> `project_admin`;
  - `developer` organization role -> `developer`.

## Form Fields

The MVP creation form MUST include:

- `name` required, display name;
- `slug` required, URL-safe identifier, auto-suggested from name and editable;
- `description` optional;
- `defaultVisibility` optional, defaulting to `private`.

The MVP creation form MUST NOT ask for:

- provider-specific organization ids;
- WorkOS ids;
- billing plan;
- custom domain;
- region;
- framework;
- API key material;
- runtime secrets.

Those values are separate concerns and MUST be configured after project creation.

## Validation

- `name` MUST be trimmed and non-empty.
- `slug` MUST follow the global Console slug policy in `console/slugs`.
- `slug` MUST be unique within the active organization.
- Server validation MUST be authoritative even when the client validates optimistically.
- Any server-side slug rejection MUST use the public `slug_unavailable` contract from `console/slugs`.
- Internal slug rejection reasons MUST be audited without being exposed to the client.
- The UI MAY propose an alternate slug after `slug_unavailable`.

## Persistence

Project creation MUST run in a single transaction that creates:

- one `projects` row;
- one `project_memberships` row for the creator;
- one `audit_events` row with action `project.created`.

The transaction MUST roll back all writes if any required row fails.

Project creation MUST NOT create:

- artifacts;
- artifact versions;
- domains;
- billing accounts;
- quota usage rows;
- API keys.

Project creation MAY create one default Pages host when the Console Pages
feature is enabled. If it does, the default host MUST:

- belong to the new project;
- use `<organizationSlug>-<projectSlug>` as the hosted subdomain;
- enforce global hosted subdomain availability;
- contain no published artifact, route release, or uploaded assets;
- emit its own audit event.

If default site creation is requested but the hosted subdomain is unavailable,
the API MAY reject the whole project creation with the coarse
`slug_unavailable` contract. It MUST NOT ask the caller for an arbitrary
alternate site slug as a normal product path.

## API Contract

The initial API SHOULD be:

```http
POST /api/console/projects
Content-Type: application/json
```

Request body:

```json
{
  "name": "Ravi Web",
  "slug": "ravi-web",
  "description": "Public web surface",
  "defaultVisibility": "private"
}
```

Success response MUST return the persisted project read-model used by the Projects table.

Suggested response:

```json
{
  "project": {
    "id": "uuid",
    "slug": "ravi-web",
    "name": "Ravi Web"
  },
  "redirectTo": "/p/uuid"
}
```

Errors:

- `400` for validation errors;
- `401` when unauthenticated;
- `403` when authenticated but not allowed to create projects;
- `409` when the requested slug is unavailable for any server-side reason.

Error responses SHOULD include stable field errors:

```json
{
  "error": "slug_unavailable",
  "fieldErrors": {
    "slug": "This slug is unavailable."
  }
}
```

## UI Behavior

- The form SHOULD use TanStack Form.
- The mutation SHOULD use TanStack Query.
- Submit MUST disable the primary button while pending.
- Success MUST invalidate organization/project query keys and navigate to the new project overview.
- Failure MUST keep form state intact and show field-level errors when possible.
- The UI MUST not optimistically show the project as created before the server confirms persistence.

## Defaults

- `defaultVisibility` SHOULD default to `private`.

## Deferred Scope

Region selection is intentionally deferred.

Project creation MUST NOT expose or persist a user-selected region until Ravi Cloud has a region model, placement policy, and migration story. If operational code needs a temporary runtime placement later, it MUST live outside project creation UX.

Framework selection is intentionally deferred.

Framework SHOULD be inferred later from GitHub, `.ravi/` metadata, source scans, or artifact/build configuration. Project creation MUST NOT ask the user to classify the framework.

Runtime rollout and stage modeling are intentionally deferred.

Project creation MUST NOT pre-create `development`, `preview`, or `production` stages, and MUST NOT create runtime rollout records. Ravi Pages publishing is configured after project creation through artifacts, sites, routes, and active site releases.

## Audit

Project creation MUST emit `audit_events` with:

- `organization_id`;
- `project_id`;
- `actor_type`;
- `actor_id`;
- `target_type = "project"`;
- `target_id = project.id`;
- `action = "project.created"`;
- safe metadata containing at least `slug`, `name`, and `source`.

Audit metadata MUST NOT include secrets, tokens, raw WorkOS session payloads, or provider access tokens.

Failed project creation caused by slug rejection MUST emit the internal slug rejection event defined by `console/slugs`, including the internal reason code but exposing only `slug_unavailable` to the client.

## Acceptance Criteria

- Clicking New Project opens a real creation flow.
- Submitting valid data creates a project in Postgres.
- The created project appears in the Projects table after query invalidation or refresh.
- The creator has project-level access.
- Duplicate, reserved, invalid, or sensitive slugs fail with the same clear `slug_unavailable` field error.
- Internal slug rejection reason is audit/event visible to operators.
- A viewer or billing-only member cannot create a project.
- No mock project data appears in the Console.
