import { and, desc, eq, or } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import {
  loadRole,
  projectActionAllowed,
  roleAllows,
  roleHoldsActionSql,
  type MemberRole,
  type ProjectAction,
} from "@/server/console/authorization";
import { db, schema } from "@/server/db";
import { isUuidRef } from "./ref";

export type ProjectAccessAction = "read" | "write" | "admin";

export type ProjectAccessWorkspace = {
  user: { id: string };
  organization: { id: string };
  membership: { role: MemberRole };
};

export type ProjectAccessRecord = typeof schema.projects.$inferSelect;

type Executor = Pick<typeof db, "select">;

// Grants live in the roles (`organization_roles`); this module loads the facts (project memberships) and keeps the
// SQL that lists and finds projects.
const PROJECT_ACTION_BY_ACCESS: Record<ProjectAccessAction, ProjectAction> = {
  read: "project.read",
  write: "project.write",
  admin: "project.admin",
};

export function projectActionFor(access: ProjectAccessAction): ProjectAction {
  return PROJECT_ACTION_BY_ACCESS[access];
}

/** Whether the organization role opens every project of the organization for reading. */
export function organizationRoleCanAccessAllProjects(role: MemberRole | null | undefined) {
  return organizationRoleCanAccessProject(role, "read");
}

/** An organization role's project actions apply to every project of the organization. */
export function organizationRoleCanAccessProject(role: MemberRole | null | undefined, action: ProjectAccessAction) {
  return role?.scope === "organization" && roleAllows(role, PROJECT_ACTION_BY_ACCESS[action]);
}

/** A project role (from an active project membership) and the access on that project. */
export function projectRoleCan(role: MemberRole | null | undefined, action: ProjectAccessAction) {
  return role?.scope === "project" && roleAllows(role, PROJECT_ACTION_BY_ACCESS[action]);
}

/** The decision for a project action from already loaded facts (see `canAccessProject`). */
export function decideProjectAccess(
  facts: { organizationRole: MemberRole | null | undefined; projectRole: MemberRole | null | undefined },
  action: ProjectAccessAction,
) {
  return projectActionAllowed(facts, PROJECT_ACTION_BY_ACCESS[action]);
}

/** The role of the user's active membership in the project, or null. */
export async function loadProjectMembershipRole(
  projectId: string,
  userId: string,
  executor: Executor = db,
): Promise<MemberRole | null> {
  const [membership] = await executor
    .select({ roleId: schema.projectMemberships.roleId })
    .from(schema.projectMemberships)
    .where(
      and(
        eq(schema.projectMemberships.projectId, projectId),
        eq(schema.projectMemberships.userId, userId),
        eq(schema.projectMemberships.status, "active"),
      ),
    )
    .limit(1);
  return membership ? loadRole(membership.roleId, executor) : null;
}

export async function assertProjectAccess(
  workspace: ProjectAccessWorkspace,
  projectId: string,
  action: ProjectAccessAction,
) {
  if (await canAccessProject(workspace, projectId, action)) return;
  throw new ConsoleApiError(403, { error: "project_forbidden" });
}

export async function canAccessProject(
  workspace: ProjectAccessWorkspace,
  projectId: string,
  action: ProjectAccessAction,
) {
  if (organizationRoleCanAccessProject(workspace.membership.role, action)) return true;
  const projectRole = await loadProjectMembershipRole(projectId, workspace.user.id);
  return decideProjectAccess({ organizationRole: workspace.membership.role, projectRole }, action);
}

export async function listAccessibleProjectRecords(workspace: ProjectAccessWorkspace): Promise<ProjectAccessRecord[]> {
  if (organizationRoleCanAccessProject(workspace.membership.role, "read")) {
    return db
      .select()
      .from(schema.projects)
      .where(eq(schema.projects.organizationId, workspace.organization.id))
      .orderBy(desc(schema.projects.updatedAt));
  }

  return db
    .select({
      project: schema.projects,
    })
    .from(schema.projectMemberships)
    .innerJoin(schema.projects, eq(schema.projectMemberships.projectId, schema.projects.id))
    .where(
      and(
        eq(schema.projects.organizationId, workspace.organization.id),
        eq(schema.projectMemberships.userId, workspace.user.id),
        eq(schema.projectMemberships.status, "active"),
        roleHoldsActionSql(schema.projectMemberships.roleId, "project.read"),
      ),
    )
    .orderBy(desc(schema.projects.updatedAt))
    .then((rows) => rows.map(({ project }) => project));
}

export async function findAccessibleProjectRecord(
  workspace: ProjectAccessWorkspace,
  projectRef: string,
  action: ProjectAccessAction = "read",
): Promise<ProjectAccessRecord | null> {
  const refPredicate = isUuidRef(projectRef)
    ? or(eq(schema.projects.id, projectRef), eq(schema.projects.slug, projectRef))
    : eq(schema.projects.slug, projectRef);

  if (organizationRoleCanAccessProject(workspace.membership.role, action)) {
    const [project] = await db
      .select()
      .from(schema.projects)
      .where(and(eq(schema.projects.organizationId, workspace.organization.id), refPredicate))
      .limit(1);
    return project ?? null;
  }

  const [row] = await db
    .select({
      project: schema.projects,
    })
    .from(schema.projectMemberships)
    .innerJoin(schema.projects, eq(schema.projectMemberships.projectId, schema.projects.id))
    .where(
      and(
        eq(schema.projects.organizationId, workspace.organization.id),
        refPredicate,
        eq(schema.projectMemberships.userId, workspace.user.id),
        eq(schema.projectMemberships.status, "active"),
        roleHoldsActionSql(schema.projectMemberships.roleId, PROJECT_ACTION_BY_ACCESS[action]),
      ),
    )
    .limit(1);

  return row?.project ?? null;
}
