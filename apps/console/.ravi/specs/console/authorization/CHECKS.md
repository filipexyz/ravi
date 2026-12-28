# Checks: console/authorization

- [ ] Migration 0074 with any `authorization_policy_revisions` row raises before changing anything and leaves the rows and the tables of #174 in place; without rows it applies, seeds 5 organization roles and 3 project roles per organization and drops the tables of #174.
- [ ] Every seeded default role holds exactly the actions of the fixture generated from #174 (`roles-parity.db.test.ts`), and every decision over the catalog equals the old one for every default role; the owner role holds every action of the catalog.
- [ ] A new organization gets the default roles from the trigger, with no application code involved.
- [ ] A role's actions cannot be changed through the loaded role (`add`, `delete` and `clear` throw); delegated and system roles are never the owner role.
- [ ] Role admin (`role-admin.db.test.ts`): only owners create, edit and delete; admins list; the owner role is fixed; an action change needs the exact confirmation and the confirmation covers a member who joined after the preview; a stale version answers `version_conflict`; a role of another organization is not found; a project role holds project actions only; a custom role in use cannot be deleted; a default role cannot be deleted.
- [ ] Members, invites and project members refuse a manager who would hand out or take away a role holding actions the manager lacks, and refuse the owner role to non-owners; last-owner protection holds.
- [ ] An individual project add (`intent: add`) on someone already active, including one a team link brought in or back meanwhile, is `409 project_member_exists`: no role change, no audit, no Pages revocation; a role change (`intent: change`) on someone not active is `409 project_member_changed` and adds nobody (`teams.db.test.ts`, `project-isolation.db.test.ts`).
- [ ] `project.read/write/admin` for default roles are what they were before (`project-access.test.ts`, `project-isolation.db.test.ts`); a role only counts in its own scope.
- [ ] Bases admission and management for a single default role are what they were before (`bases/access.test.ts`, `bases/workflow.test.ts`). An organization role plus a project membership now add up in Bases as they already did in project access (organization developer + project admin membership = project admin); before, Bases took the organization role alone.
- [ ] Delegation acts with the intersection of the person's and the installation owner's actions (`cli/actor.test.ts`).
- [ ] The connectors Worker decides admin from the role row, and refuses when the role key the Console sends differs from the row (`workers/connectors/src/exec-policy.db.test.ts`).
- [ ] No server module, API route or `src/lib` file compares role names, except WorkOS slug parsing, the bootstrap manifest and Bases view principals (`single-decision-point.test.ts`).
- [ ] `bun test src/server/console/authorization/` passes.
