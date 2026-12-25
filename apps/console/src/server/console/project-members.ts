import { and, asc, eq, inArray } from "drizzle-orm";
import { z } from "zod";

import { findRoleByKey, loadRole, memberRole, roleAllows, type MemberRole } from "@/server/console/authorization";
import { ConsoleApiError } from "@/server/console/api-error";
import { publishUserRevoked } from "@/server/console/pages/live-events";
import { revokePagesSessionsForUser } from "@/server/console/pages/live-revoke";
import { db, schema } from "@/server/db";

import {
  assertProjectAccess,
  canAccessProject,
  findAccessibleProjectRecord,
  loadProjectMembershipRole,
  type ProjectAccessWorkspace,
} from "./project-access";
import { isUuidRef } from "./ref";

// Membership of one project: who, besides the organization roles that reach every project, works in it.
// An organization member whose organization role reaches no project (viewer, billing) sees exactly the projects
// listed here. Adding someone needs `project.admin` on that project; the person must already be an active member
// of the organization (inviting people into the organization is the invites flow).

type ProjectMembersWorkspace = ProjectAccessWorkspace & { mode?: string };

const SOURCE = "console.projects.members";

// `add` brings someone into the project and never touches an active membership; `change` sets the role of someone
// already active and never adds anyone. The caller names which one it means, so a stale "add" cannot become a role change.
const upsertBodySchema = z.object({
  userRef: z.string().trim().min(1).max(320),
  role: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
  intent: z.enum(["add", "change"]),
}).strict();

const removeBodySchema = z.object({
  userRef: z.string().trim().min(1).max(320),
});

export type ProjectMember = {
  userId: string;
  email: string;
  displayName: string | null;
  /** Key of the project role. */
  role: string;
  roleLabel: string;
  /** Key of the organization role. */
  organizationRole: string;
  organizationRoleLabel: string;
};

/** A project role the screen can offer: `assignable` says whether the caller may give it on this project. */
export type ProjectRoleOption = { id: string; version: number; key: string; label: string; description: string; assignable: boolean };

/** The organization's project roles, for choosing someone's role in this project. Needs read access to the project. */
export async function listProjectRoles(workspace: ProjectMembersWorkspace, projectRef: string): Promise<{ roles: ProjectRoleOption[]; linkedTeamIds: string[] | null }> {
  const project = await resolveProject(workspace, projectRef, "read");
  const callerActions = await callerProjectActions(workspace, project.id);
  const rows = await db
    .select()
    .from(schema.organizationRoles)
    .where(and(eq(schema.organizationRoles.organizationId, project.organizationId), eq(schema.organizationRoles.scope, "project")))
    .orderBy(asc(schema.organizationRoles.label));
  const canLink = project.status === "active" && project.id === projectRef &&
    roleAllows(workspace.membership.role, "console.settings.access") &&
    roleAllows(workspace.membership.role, "organization.members.manage") && callerActions.has("project.admin");
  const linked = canLink ? await db.select({ id: schema.projectTeams.teamId }).from(schema.projectTeams)
    .where(and(eq(schema.projectTeams.projectId, project.id), eq(schema.projectTeams.organizationId, project.organizationId))) : null;
  return {
    linkedTeamIds: linked?.map(({ id }) => id) ?? null,
    roles: rows.map((row) => {
      const role = memberRole(row);
      return {
        id: row.id,
        version: row.version,
        key: row.key,
        label: row.label,
        description: row.description,
        assignable: [...role.actions].every((action) => callerActions.has(action)),
      };
    }),
  };
}

async function resolveProject(workspace: ProjectMembersWorkspace, projectRef: string, action: "read" | "admin") {
  const project = await findAccessibleProjectRecord(workspace, projectRef, "read");
  if (!project) throw new ConsoleApiError(404, { error: "project_not_found" });
  if (action === "admin") await assertProjectAccess(workspace, project.id, "admin");
  return project;
}

/** Active members of the organization, resolved by user id or email. Someone outside the organization is not found. */
async function resolveOrganizationMember(organizationId: string, userRef: string) {
  const ref = userRef.trim();
  const userPredicate = isUuidRef(ref) ? eq(schema.users.id, ref) : eq(schema.users.primaryEmail, ref.toLowerCase());
  const [row] = await db
    .select({ user: schema.users, membership: schema.organizationMemberships })
    .from(schema.users)
    .innerJoin(
      schema.organizationMemberships,
      and(
        eq(schema.organizationMemberships.userId, schema.users.id),
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.status, "active"),
      ),
    )
    .where(userPredicate)
    .limit(1);
  if (!row) {
    throw new ConsoleApiError(404, {
      error: "member_not_found",
      reason: "Add the person to the organization first, then to the project.",
    });
  }
  return row;
}

/** A person active in this project and still an active member of its organization, by user id or email; null otherwise. */
async function findProjectMemberByRef(projectId: string, organizationId: string, userRef: string) {
  const ref = userRef.trim();
  const userPredicate = isUuidRef(ref) ? eq(schema.users.id, ref) : eq(schema.users.primaryEmail, ref.toLowerCase());
  const [row] = await db
    .select({ user: schema.users })
    .from(schema.projectMemberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.projectMemberships.userId))
    .innerJoin(
      schema.organizationMemberships,
      and(
        eq(schema.organizationMemberships.userId, schema.projectMemberships.userId),
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.status, "active"),
      ),
    )
    .where(and(eq(schema.projectMemberships.projectId, projectId), eq(schema.projectMemberships.status, "active"), userPredicate))
    .limit(1);
  return row?.user ?? null;
}

export async function listProjectMembers(workspace: ProjectMembersWorkspace, projectRef: string): Promise<ProjectMember[]> {
  const project = await resolveProject(workspace, projectRef, "read");
  const rows = await db
    .select({
      userId: schema.users.id,
      email: schema.users.primaryEmail,
      displayName: schema.users.displayName,
      projectRoleId: schema.projectMemberships.roleId,
      organizationRoleId: schema.organizationMemberships.roleId,
    })
    .from(schema.projectMemberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.projectMemberships.userId))
    .innerJoin(
      schema.organizationMemberships,
      and(
        eq(schema.organizationMemberships.userId, schema.projectMemberships.userId),
        eq(schema.organizationMemberships.organizationId, project.organizationId),
        eq(schema.organizationMemberships.status, "active"),
      ),
    )
    .where(and(eq(schema.projectMemberships.projectId, project.id), eq(schema.projectMemberships.status, "active")))
    .orderBy(asc(schema.users.primaryEmail));
  const roles = await rolesById([...rows.map((row) => row.projectRoleId), ...rows.map((row) => row.organizationRoleId)]);
  return rows.map(({ projectRoleId, organizationRoleId, ...row }) => ({
    ...row,
    role: roles.get(projectRoleId)?.key ?? "",
    roleLabel: roles.get(projectRoleId)?.label ?? "",
    organizationRole: roles.get(organizationRoleId)?.key ?? "",
    organizationRoleLabel: roles.get(organizationRoleId)?.label ?? "",
  }));
}

export async function upsertProjectMember({
  body,
  projectRef,
  requestId,
  workspace,
}: {
  body: unknown;
  projectRef: string;
  requestId: string;
  workspace: ProjectMembersWorkspace;
}): Promise<ProjectMember[]> {
  const parsed = upsertBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { userRef: "Choose a member.", role: "Choose a valid project role." } });
  }
  const { intent } = parsed.data;
  const project = await resolveProject(workspace, projectRef, "admin");
  const nextRole = await findRoleByKey(project.organizationId, "project", parsed.data.role);
  if (!nextRole) throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { role: "Choose a valid project role." } });
  const callerActions = await callerProjectActions(workspace, project.id);
  // Bringing someone new into the project means looking them up in the whole organization. Only who manages the
  // organization's members may do that; a project-only admin (organization viewer) changes the role of people already
  // in the project and gets the same refusal for any other email, so the call is no oracle of who is in the org.
  const canAddNew = roleAllows(workspace.membership.role, "organization.members.manage");
  const forbidden = () =>
    new ConsoleApiError(403, { error: "forbidden", reason: "Only owners and admins add new people to a project." });
  const existing = await findProjectMemberByRef(project.id, project.organizationId, parsed.data.userRef);
  if (!existing && !canAddNew) throw forbidden();
  const { user } = existing ? { user: existing } : await resolveOrganizationMember(project.organizationId, parsed.data.userRef);
  let roleChangedFor: string | null = null;

  await db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(schema.projectMemberships)
      .where(and(eq(schema.projectMemberships.projectId, project.id), eq(schema.projectMemberships.userId, user.id)))
      .limit(1)
      .for("update");
    // A removal that committed after the lookup above turns this into an add: only who may add new people goes on.
    if (before?.status !== "active" && !canAddNew) throw forbidden();
    // Decided on the row locked here, never on the lookup above, which may be stale. Already in the project (a team
    // link, another person, a second click): an add would be a role change nobody confirmed. No longer in it: a change
    // has nobody to apply to.
    if (intent === "add" && before?.status === "active") throw new ConsoleApiError(409, { error: "project_member_exists" });
    if (intent === "change" && before?.status !== "active") throw new ConsoleApiError(409, { error: "project_member_changed" });
    if (before?.status === "active" && before.roleId === nextRole.id) return;
    const beforeRole = before?.status === "active" ? await loadRole(before.roleId, tx) : null;
    assertCallerCovers(callerActions, nextRole);
    if (beforeRole) assertCallerCovers(callerActions, beforeRole);

    const now = new Date();
    // Write only over the row read above. FOR UPDATE locks a row that exists; it does not reserve a missing one, so a
    // team link may create the membership after the read. Then nothing is written and the caller reviews it again:
    // a role is never replaced, and an addition never recorded twice, on a state the caller did not see.
    const [after] = before
      ? await tx
          .update(schema.projectMemberships)
          .set({ roleId: nextRole.id, status: "active", updatedAt: now })
          .where(and(eq(schema.projectMemberships.id, before.id), eq(schema.projectMemberships.status, before.status),
            eq(schema.projectMemberships.roleId, before.roleId)))
          .returning()
      : await tx
          .insert(schema.projectMemberships)
          .values({ projectId: project.id, userId: user.id, roleId: nextRole.id, status: "active", createdAt: now, updatedAt: now })
          .onConflictDoNothing({ target: [schema.projectMemberships.projectId, schema.projectMemberships.userId] })
          .returning();
    if (!after) throw new ConsoleApiError(409, { error: "project_member_changed" });

    // A role change can take away what a Pages session (and a live socket on it) was opened for: the person signs in again.
    if (before?.status === "active") {
      await revokePagesSessionsForUser(tx, { organizationId: project.organizationId, projectId: project.id, userId: user.id, now });
      roleChangedFor = user.id;
    }

    await tx.insert(schema.auditEvents).values({
      organizationId: project.organizationId,
      projectId: project.id,
      actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
      actorId: workspace.user.id,
      targetType: "project_membership",
      targetId: after.id,
      action: before && before.status === "active" ? "project_member.updated" : "project_member.added",
      requestId,
      beforeJson: before ? { roleId: before.roleId, role: beforeRole?.key ?? null, status: before.status } : null,
      afterJson: { roleId: after.roleId, role: nextRole.key, status: after.status },
      metadataJson: { source: SOURCE, userId: user.id },
    });
  });
  if (roleChangedFor) await publishUserRevoked(roleChangedFor);

  return listProjectMembers(workspace, project.id);
}

export async function removeProjectMember({
  body,
  projectRef,
  requestId,
  workspace,
}: {
  body: unknown;
  projectRef: string;
  requestId: string;
  workspace: ProjectMembersWorkspace;
}): Promise<ProjectMember[]> {
  const parsed = removeBodySchema.safeParse(body);
  if (!parsed.success) {
    throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { userRef: "Choose a member." } });
  }
  const project = await resolveProject(workspace, projectRef, "admin");
  const callerActions = await callerProjectActions(workspace, project.id);
  const ref = parsed.data.userRef;
  // Look the person up among this project's memberships only: an email or id that is not a member of this project
  // gets the same answer whether or not an account exists elsewhere in the Console.
  const userPredicate = isUuidRef(ref) ? eq(schema.users.id, ref) : eq(schema.users.primaryEmail, ref.toLowerCase());
  let removedUserId: string | null = null;

  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ membership: schema.projectMemberships })
      .from(schema.projectMemberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.projectMemberships.userId))
      .where(and(eq(schema.projectMemberships.projectId, project.id), userPredicate))
      .limit(1);
    const before = row?.membership;
    if (!before || before.status !== "active") return;
    const beforeRole = await loadRole(before.roleId, tx);
    if (beforeRole) assertCallerCovers(callerActions, beforeRole);

    const now = new Date();
    await tx
      .update(schema.projectMemberships)
      .set({ status: "removed", updatedAt: now })
      .where(eq(schema.projectMemberships.id, before.id));
    // Their Pages sessions on this project go with the membership, so a live socket on one is closed too.
    const pagesSessions = await revokePagesSessionsForUser(tx, { organizationId: project.organizationId, projectId: project.id, userId: before.userId, now });
    removedUserId = before.userId;

    await tx.insert(schema.auditEvents).values({
      organizationId: project.organizationId,
      projectId: project.id,
      actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
      actorId: workspace.user.id,
      targetType: "project_membership",
      targetId: before.id,
      action: "project_member.removed",
      requestId,
      beforeJson: { roleId: before.roleId, role: beforeRole?.key ?? null, status: before.status },
      afterJson: { roleId: before.roleId, role: beforeRole?.key ?? null, status: "removed" },
      metadataJson: { pagesSessions, source: SOURCE, userId: before.userId },
    });
  });
  if (removedUserId) await publishUserRevoked(removedUserId);

  // Removing oneself can take away the read access the roster needs: answer with an empty roster then.
  if (!(await canAccessProject(workspace, project.id, "read"))) return [];
  return listProjectMembers(workspace, project.id);
}

/**
 * What the caller may do on this project: their organization role's actions plus their project role's. Whoever
 * assigns or takes away a project role must hold all of its actions here, so a custom project role is no way up.
 */
async function callerProjectActions(workspace: ProjectMembersWorkspace, projectId: string): Promise<ReadonlySet<string>> {
  const projectRole = await loadProjectMembershipRole(projectId, workspace.user.id);
  return new Set<string>([...workspace.membership.role.actions, ...(projectRole?.actions ?? [])]);
}

export function assertCallerCovers(callerActions: ReadonlySet<string>, role: MemberRole) {
  for (const action of role.actions) {
    if (!callerActions.has(action)) throw new ConsoleApiError(403, { error: "role_exceeds_caller" });
  }
}

async function rolesById(ids: string[]): Promise<Map<string, { key: string; label: string }>> {
  if (!ids.length) return new Map();
  const rows = await db
    .select({ id: schema.organizationRoles.id, key: schema.organizationRoles.key, label: schema.organizationRoles.label })
    .from(schema.organizationRoles)
    .where(inArray(schema.organizationRoles.id, [...new Set(ids)]));
  return new Map(rows.map((row) => [row.id, { key: row.key, label: row.label }]));
}
