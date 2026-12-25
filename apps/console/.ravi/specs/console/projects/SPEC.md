---
id: console/projects
title: "Console Projects"
kind: capability
domain: console
capability: projects
tags:
  - projects
owners:
  - ravi-console
status: draft
normative: true
---

# Console Projects

## Intent

Projects are the primary customer workspace for artifacts, source metadata, permissions, and audit.

## Ownership

- A project MUST belong to exactly one organization.
- A project MUST have a stable internal `project_id`.
- A project SHOULD have a human-readable `slug` unique within its organization.
- Cross-organization project transfer is an admin-only repair operation. It MUST
  preserve `project_id`, preserve the project slug when no target conflict
  exists, update project-owned denormalized organization rows transactionally,
  and write audit in both source and target organizations.

## Hosting Topology

Projects MUST NOT assume fixed stages such as `development`, `preview`, and `production`.

Runtime rollout modeling is deferred until Ravi Cloud has a concrete hosting, source, promotion, and URL policy model.

Runtime-specific aliases, stages, placement, variables, and secrets MUST NOT be pre-created by project creation.

Projects MAY own one Ravi-hosted Pages host plus many published Pages routes.

A default Pages host MAY be created for a project to preserve a simple
project-to-web-endpoint experience. That host MUST be derived from the
organization and project slugs as `<organizationSlug>-<projectSlug>.ravi.page`.
It remains the project's hosted surface, not the project's internal identity.

## Project Memberships

Project access MUST inherit from organization roles before checking explicit
project memberships:

- organization `owner` and `admin` roles can read, write, and administer every
  project in the organization;
- organization `developer` role can read and write every project in the
  organization, but cannot administer project settings unless it also has an
  explicit project-admin grant;
- organization `viewer` and `billing` roles do not inherit project access and
  MUST rely on explicit project memberships.

Project-level overrides SHOULD be supported.

Project-level roles SHOULD start with:

- `project_admin`
- `developer`
- `viewer`

## Project Settings

Projects SHOULD own:

- display name;
- slug;
- default visibility;
- secrets;
- tokens;
- webhook settings.

## Console Overview IA

The project overview MUST act as the operational home for a project, not as a
raw inventory of child tables.

The first screen SHOULD help the user answer:

- which project is currently selected;
- which URLs, routes, or hosted surfaces are live now;
- whether runtime work has active errors or warnings;
- which recent artifacts matter without replacing the full artifact inventory;
- which integrations need attention;
- where to go next for Pages, Runs, Artifacts, Mail, GitHub, Connectors,
  Bridges, Audit, or Settings.

The overview SHOULD prioritize:

- a compact project header with direct links to high-value project surfaces;
- operational metrics such as live published URLs, attention items, artifact
  count, and last activity;
- a flat list of live Pages URLs derived from active release routes;
- a current-work panel sourced from runtime runs when the feature is enabled;
- an operations summary that links to detailed product surfaces;
- recent artifacts and recent audit activity as secondary context.

The overview SHOULD NOT:

- present Pages sites as the primary user-facing concept;
- show full artifact inventory when the Artifacts screen already owns it;
- rely on explicit project membership count as a primary signal while
  organization-role inheritance exists;
- expose disabled feature routes as primary actions;
- fetch optional feature data unless the active feature matrix says the feature
  is available to the current actor.

Future implementations MAY replace multiple client queries with a dedicated
`/api/console/projects/:id/overview` read model. That read model SHOULD keep
authorization checks server-side and return only sanitized, user-relevant
overview summaries.

## Project Creation

Project creation rules live in `console/projects/create`.

The New Project action MUST be backed by persisted Postgres state. It MUST NOT
insert, display, or fall back to mock projects.

## Project Import

Repository-backed project import rules live in `console/projects/import`.

Projects MAY be created from source repositories that contain `.ravi/` metadata, but the repository MUST remain a linked source, not the project identity itself.

## Acceptance Criteria

- A user can list projects for the active organization.
- A permitted user can create a project in the active organization.
- A permitted user can import or link a GitHub repository as a project when provider permissions allow it.
- A project can contain multiple artifacts.
- Access can be checked at organization and project boundaries.
- Future hosting behavior can be added without changing project identity.

## Organization teams in Members

- A team groups active members of one organization. Listing and creating teams require
  `organization.members.manage`. Creating a team grants no access. Names are unique
  within the organization after trimming and case folding.
- Linking a team also requires read and admin on that project and an explicit,
  assignable project role for any new members. The caller confirms the exact set
  of additions and of members who keep their role. Reject stale selections.
  Existing active project roles stay intact. When two assignable roles share a
  label, the choice and the confirmation show each role's key; if a label already
  reads like another role's label and key, every name shows its key.
- Adding one person to a project (`intent: add`) never changes an active
  membership. If a team link made that person active first, whether it committed
  before the add read the row or while the add waited on it, the add writes
  nothing, revokes nothing and returns `409 project_member_exists` or `409
  project_member_changed`; repeating the same add returns `409
  project_member_exists`. The form then clears the person chosen and reloads the
  members. Changing a role is a separate `intent: change`, which needs the person
  to be active. A team link that meets an individual addition returns `409
  team_preview_changed`. Neither path replaces a role or records a second
  addition.
- A team link that brings back someone removed or suspended in the project audits
  their previous role and status.
- Save the link, ordinary project memberships and audit together. A link records
  a one-time action. It never participates in authorization or restores someone
  later removed. A duplicate link cannot repeat grants. A project transfer drops
  source team links and retains the existing individual membership transfer rules.
