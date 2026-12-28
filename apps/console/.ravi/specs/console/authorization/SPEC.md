---
id: console/authorization
title: "Authorization Decision Point"
kind: capability
domain: console
capability: authorization
tags:
  - authorization
  - access
  - roles
  - projects
  - bases
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - src/server/console/authorization
  - src/server/console/project-access.ts
  - src/server/console/bases/access.ts
---


# Authorization Decision Point

## Why

The Console decided who may do what by comparing role names in many places, and the fixed roles (owner, admin,
developer, viewer, billing; project_admin, developer, viewer per project) could not fit what organizations ask:
a support person who reads projects but not mail, a finance person who sees billing and the audit log. Roles are
now rows each organization owns, every role is a list of catalog actions, and every decision asks the role whether
it holds the action. There is one model: no policy document, no mode, no legacy path.

## Rules

- A role is a row of `organization_roles`: `organization_id`, `scope` (`organization` | `project`), `key`
  (`^[a-z0-9][a-z0-9_-]{0,39}$`, unique per organization and scope), `label`, `description`, `actions` (catalog
  actions), `system` (seeded default) and `version` (compare-and-set).
- An organization membership and an invite point at an organization role (`role_id`); a project membership points at
  a project role of the project's organization. The database enforces both (composite foreign key on organization,
  id and scope for organization memberships and invites; a trigger for project memberships).
- Deciding is `roleAllows(role, action)` on the loaded role (`MemberRole`). Server code MUST NOT compare role names;
  `single-decision-point.test.ts` scans for it. SQL filters use `roleHoldsActionSql(roleIdColumn, action)`.
- An organization role's project actions apply to every project of the organization; a project role's apply to its
  project only (`projectActionAllowed`, `project-access.ts`).
- Feature gates are actions: `<feature key>.access` (`console.billing.access`, ...). A feature is enabled when the
  organization has it (plan, entitlement) and the role holds its action.
- Ravi actions (`ravi.*`, `RAVI_ACTIONS`) say what a person may make a Ravi installation do through a turn they wrote
  (`ravi link`). The Console holds them in roles like any action but does not decide them: it writes them in each
  installation's signed authority document and the daemon decides (spec console/authority). They are organization
  actions only: a project role never holds them. Migration 0075 added them to the default roles: owner and admin all,
  developer `ravi.exec`, `ravi.sessions.manage`, `ravi.automation.manage` and `ravi.apps.use`, viewer and billing none
  (`DEFAULT_RAVI_ACTIONS_0075`, checked by `roles-parity.db.test.ts`).
- The role is loaded on every request (workspace, CLI session, operations actor, Bases caller, Pages chat), so a role
  edit takes effect on the next request.
- The owner role (`scope = organization`, `key = owner`, `system`) is fixed: it holds every action of the catalog,
  including actions added later, and it is neither edited nor deleted. Last-owner protection counts memberships that
  hold it; member changes of one organization run one at a time (advisory lock).
- Every organization gets the default roles when it is created (trigger of migration 0074), with exactly the actions
  the fixed roles had. Default roles other than owner may be edited, not deleted.
- No way up: a member manager without `organization.owners.manage` only hands out, changes or removes a role whose
  actions they hold entirely (`roleCovers`), never the owner role. The same holds for invites, and for project roles
  against the caller's organization plus project actions.
- Work the system does on its own (a FAQ page, an edge repair) runs with `systemRole`: every action, never the owner
  role. A person without a membership acts with `noRole` (holds nothing). A member whose role holds no action is
  refused at the door of every operation.
- Delegation (`ravi link`, `cli/actor.ts`): the acting role is the person's role holding only the actions the
  installation owner's role also holds (`intersectRoles`); it is never the owner role. An installation owner whose
  role reaches no project does not delegate (`executor_project_scoped`).

## Managing roles

`role-admin.ts`, routes under `/api/console/settings/roles`:

- `GET` lists the organization's roles with their actions and the number of active members holding each. Needs
  `organization.members.manage`.
- `POST create` (`scope`, `key`, `label`, `description`, `actions`), `POST update` (`roleId`, `expectedVersion`,
  `label`, `description`, `actions`, `confirm`), `POST delete` (`roleId`, `expectedVersion`). Need
  `organization.owners.manage`.
- Every read and write is bound to the caller's organization: a role id of another organization answers
  `404 role_not_found`.
- Compare-and-set: a stale `expectedVersion` answers `409 version_conflict` with `details.currentVersion`.
- An update that changes the actions answers `409 confirmation_required` with `details.gained`, `details.lost` and
  `details.members` until `confirm` names exactly those two lists. The confirmation is about the role, so it covers
  whoever holds it when the edit commits.
- Unknown actions are refused; a project role holds project actions only. A key already used answers
  `409 role_key_taken`; a custom role in use (membership or invite) answers `409 role_in_use`.
- Role changes of one organization run one at a time (advisory lock). Every change writes an audit event
  (`organization_role.created`, `.updated` with gained and lost, `.deleted`).

## Migration 0074

- Creates `organization_roles`, seeds the default roles of every existing organization, adds the trigger that seeds
  new ones, moves memberships and invites to `role_id`, and drops the fixed role enums and the policy store of #174
  (`authorization_policy_revisions`, `authorization_policy_heads`).
- It starts by counting `authorization_policy_revisions`: if any exists, it raises and the whole migration rolls
  back, so the deploy fails and nothing is dropped. Such revisions are converted by hand.
- Parity: `roles-parity.db.test.ts` compares every seeded role, action by action, with a fixture generated by running
  the authorization and feature catalogs of #174 (`legacy-role-grants.fixture.json`).

## Workers

The Workers read the database directly and decide from the member's role row, never its name:

- Connectors: a member manages the organization's connectors when their role row holds
  `organization.connectors.manage` or is the owner role; on admin routes the role key the Console sends must also be
  the key of that row.
- Channels: a member administers channels when their role row holds `organization.channels.manage` or is the owner
  role.

Both are deployed by hand (`bun run connectors:worker:deploy`, `bun run channels:worker:deploy`) right after the
migration reaches production; until then the old Workers' queries fail, which refuses (fails closed).

## Known limits

- A delegated decision (`ravi link`) intersects the organization role only. The person's own project role still
  counts as is: an installation owner who is `developer` (no `project.admin`) delegating to a person who is
  `project_admin` of a project lets the turn administer that project. Same as before roles became rows; closing it
  needs the project decision to intersect too.
- The screens still read capabilities from role keys and offer only the default roles. The server decides; a custom
  role, or a default role whose actions were edited, can show controls that do not match what the server allows. The
  role screens come next.

## Bases

A view principal's `minRole` is view policy vocabulary: it admits who holds the matching project action
(`viewer` -> `project.read`, `developer` -> `project.write`, `project_admin` -> `project.admin`). Managers hold
`base.manage` on the project.

## Project members

A person who should work in some projects only is an organization member whose
organization role reaches no project (`viewer`) plus one active
`project_memberships` row per project. Developer, admin and owner reach every
project of the organization, so a project-only member MUST NOT hold them.

- `project-members.ts` lists, adds (or changes the role of) and removes the
  members of one project: `GET /api/console/projects/<ref>/members`,
  `POST .../members/upsert` (`userRef`, `role`, `intent`), `POST .../members/remove`
  (`userRef`). `intent` is `add` or `change`, decided on the membership row
  locked in the write: `add` on someone already active is `409
  project_member_exists` and changes nothing; `change` on someone not active is
  `409 project_member_changed` and adds nobody.
- Adding or removing needs `project.admin` on that project (project admin, or
  an organization role that holds it on every project). Listing needs
  `project.read`; a project the caller cannot read answers `404`.
- The person MUST already be an active member of the same organization
  (`member_not_found` otherwise). Inviting into the organization stays in the
  invites flow.
- Bringing someone new into a project (not yet an active member of it) also
  needs `organization.members.manage`, checked before any lookup: a project
  admin whose organization role is viewer changes roles of people already in
  the project and gets the same `403` for any other email, so the call does
  not reveal who is in the organization.
- A project admin may demote or remove other project admins of the same
  project, including its creator; owners and admins of the organization keep
  reaching it.
- Any reader of the project sees its roster (email and organization role of
  each member). That is intended: people who work in a project see who else
  does.
- Every change writes an audit event (`project_member.added`, `.updated`,
  `.removed`) with the project.
- `project-isolation.db.test.ts` proves the case end to end: a viewer added to
  A lists A only, works in A and is refused B; removing takes A away.
- Mail follows the same line: a mailbox of a project is readable only by who
  can read that project, and an organization mailbox (no project) only by the
  organization roles that reach every project, the line the Console mail
  overview already drew (`mail/project-scope.ts`, used by the Console and CLI
  mail access controllers; one membership read per project per request).
  Mailbox lists keep only readable mailboxes, and in the CLI a mailbox or
  message the caller cannot read answers exactly like one that does not exist
  (mailbox, message, its attachments and its decrypted read). The access
  controllers live in `cli/mail-access.ts` and `mail/console-management.ts`;
  `project-isolation.db.test.ts` builds both for a project-only viewer.
- A project role is only edited for someone who is still an active member of
  the organization; the row is locked while it changes, and if a removal
  committed in between, the change counts as an add.
- Not isolated by design: `organization.domains.read` (the organization's
  domains) and the organization members list stay organization-wide.
- Assigning or removing a project role also needs the caller to hold, between their organization role and their
  project role in that project, every action of the role assigned and of the role taken away (`role_exceeds_caller`).
- The Members screen asks one question per person, Access (`src/features/org/member-access.tsx`): "Whole
  organization" gives an organization role that holds `project.read`; "Selected projects" gives the default
  `viewer` role plus the project memberships listed there. It is UI only: saving is the member upsert above, and
  the server decides. The choice relies on `viewer` opening no project, so the screen MUST NOT offer "Selected
  projects" while that role holds `project.read` (an owner may edit it); it says why instead. "Selected projects"
  limits projects only: what `viewer` holds at organization level (organization domains, mail and the Console
  screens it opens, filtered per project where the data is per project) stays as the role says.
- Each member's projects in the members list (`getSettingsData`, for callers with `organization.members.manage`)
  are only the projects the caller can read: managing members does not open projects.

## Checks

See `CHECKS.md`.
