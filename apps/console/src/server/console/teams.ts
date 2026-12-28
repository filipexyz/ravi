import { and, asc, eq, inArray, ne } from "drizzle-orm";
import { z } from "zod";

import { db, schema } from "@/server/db";
import { ConsoleApiError } from "./api-error";
import { lockOrganizationMembers, memberRole, roleAllows } from "./authorization";
import { decideProjectAccess, type ProjectAccessWorkspace } from "./project-access";
import { assertCallerCovers } from "./project-members";

type Workspace = ProjectAccessWorkspace & { mode?: string };
type Write = { workspace: Workspace; body: unknown; requestId: string };
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const ids = z.array(z.string().uuid()).refine((values) => new Set(values).size === values.length);
const createBody = z.object({
  name: z.string().trim().min(1).max(80).regex(/^[^\p{Cc}]+$/u),
  userIds: ids.refine((values) => values.length > 0),
}).strict();
const linkBody = z.object({
  teamId: z.string().uuid(),
  additions: ids,
  kept: ids,
  role: z.object({ id: z.string().uuid(), version: z.number().int().positive() }).strict().nullable(),
}).strict();

const { organizationMemberships: orgMembers, organizationRoles: roles, organizationTeams: teams,
  organizationTeamMembers: roster, projectMemberships: members, projectTeams: links, projects } = schema;

function requireManager(workspace: Workspace) {
  if (!roleAllows(workspace.membership.role, "organization.members.manage")) {
    throw new ConsoleApiError(403, { error: "forbidden" });
  }
}

function audit({ workspace, requestId }: Write) {
  return { organizationId: workspace.organization.id, requestId,
    actorType: workspace.mode === "anonymous" ? "anonymous" as const : "user" as const, actorId: workspace.user.id };
}

export async function listTeams(workspace: Workspace) {
  requireManager(workspace);
  const rows = await db.select({ id: teams.id, name: teams.name, userId: orgMembers.userId })
    .from(teams)
    .leftJoin(roster, eq(roster.teamId, teams.id))
    .leftJoin(orgMembers, and(eq(orgMembers.organizationId, teams.organizationId),
      eq(orgMembers.userId, roster.userId), eq(orgMembers.status, "active")))
    .where(eq(teams.organizationId, workspace.organization.id))
    .orderBy(asc(teams.name), asc(orgMembers.userId));
  const result = new Map<string, { id: string; name: string; userIds: string[] }>();
  for (const { id, name, userId } of rows) {
    const team = result.get(id) ?? { id, name, userIds: [] as string[] };
    if (userId) team.userIds.push(userId);
    result.set(id, team);
  }
  return [...result.values()];
}

// Recheck under the same lock as membership changes. Never elevate the workspace's request-time rights.
async function lockManager(tx: Tx, workspace: Workspace) {
  const organizationId = workspace.organization.id;
  await lockOrganizationMembers(tx, organizationId);
  const [row] = await tx.select({ role: roles }).from(orgMembers)
    .innerJoin(roles, eq(roles.id, orgMembers.roleId))
    .where(and(eq(orgMembers.organizationId, organizationId), eq(orgMembers.userId, workspace.user.id),
      eq(orgMembers.status, "active"))).for("share");
  if (!row || !roleAllows(memberRole(row.role), "organization.members.manage")) {
    throw new ConsoleApiError(403, { error: "forbidden" });
  }
  return memberRole(row.role);
}

export async function createTeam(input: Write) {
  const { workspace } = input;
  requireManager(workspace);
  const parsed = createBody.safeParse(input.body);
  if (!parsed.success) throw new ConsoleApiError(400, { error: "validation_failed" });
  const { name, userIds } = parsed.data;
  const organizationId = workspace.organization.id;
  return db.transaction(async (tx) => {
    await lockManager(tx, workspace);
    const active = await tx.select({ id: orgMembers.userId }).from(orgMembers)
      .where(and(eq(orgMembers.organizationId, organizationId), eq(orgMembers.status, "active"),
        inArray(orgMembers.userId, userIds))).for("share");
    if (active.length !== userIds.length) throw new ConsoleApiError(404, { error: "member_not_found" });
    const [team] = await tx.insert(teams).values({ organizationId, name }).onConflictDoNothing().returning();
    if (!team) throw new ConsoleApiError(409, { error: "team_name_taken" });
    await tx.insert(roster).values(userIds.map((userId) => ({ organizationId, teamId: team.id, userId })));
    await tx.insert(schema.auditEvents).values({
      ...audit(input), targetType: "team", targetId: team.id, action: "team.created", afterJson: { name, userIds },
    });
    return { id: team.id, name, userIds };
  });
}

const changed = () => new ConsoleApiError(409, { error: "team_preview_changed" });

export async function linkTeam(input: Write & { projectId: string }) {
  const { workspace, projectId } = input;
  requireManager(workspace);
  const parsed = linkBody.safeParse(input.body);
  if (!parsed.success || !z.string().uuid().safeParse(projectId).success) {
    throw new ConsoleApiError(400, { error: "validation_failed" });
  }
  const { teamId, additions, kept, role } = parsed.data;
  const organizationId = workspace.organization.id;
  return db.transaction(async (tx) => {
    const current = await lockManager(tx, workspace);
    const [project] = await tx.select({ id: projects.id }).from(projects)
      .where(and(eq(projects.id, projectId), eq(projects.organizationId, organizationId),
        eq(projects.status, "active"))).for("share");
    const missing = () => new ConsoleApiError(404, { error: "project_not_found" });
    if (!project) throw missing();
    const [own] = await tx.select({ role: roles }).from(members).innerJoin(roles, eq(roles.id, members.roleId))
      .where(and(eq(members.projectId, projectId), eq(members.userId, workspace.user.id),
        eq(members.status, "active"), eq(roles.organizationId, organizationId), eq(roles.scope, "project"))).for("share");
    const projectRole = own ? memberRole(own.role) : null;
    for (const organizationRole of [workspace.membership.role, current]) {
      if (!decideProjectAccess({ organizationRole, projectRole }, "read")) throw missing();
      if (!decideProjectAccess({ organizationRole, projectRole }, "admin")) {
        throw new ConsoleApiError(403, { error: "project_forbidden" });
      }
    }

    const [team] = await tx.select({ id: teams.id }).from(teams)
      .where(and(eq(teams.organizationId, organizationId), eq(teams.id, teamId))).for("share");
    if (!team) throw new ConsoleApiError(404, { error: "team_not_found" });
    const [link] = await tx.insert(links).values({ organizationId, projectId, teamId }).onConflictDoNothing().returning();
    if (!link) throw new ConsoleApiError(409, { error: "team_already_linked" });

    const active = await tx.select({ id: roster.userId }).from(roster).innerJoin(orgMembers,
      and(eq(orgMembers.organizationId, organizationId), eq(orgMembers.userId, roster.userId),
        eq(orgMembers.status, "active"))).where(eq(roster.teamId, teamId)).for("share");
    if (!active.length) throw changed();
    const existing = await tx.select({ id: members.userId }).from(members)
      .where(and(eq(members.projectId, projectId), eq(members.status, "active"),
        inArray(members.userId, active.map(({ id }) => id)))).for("share");
    const keep = new Set(existing.map(({ id }) => id));
    const add = active.map(({ id }) => id).filter((id) => !keep.has(id)).sort();
    // Both lists the preview showed must still hold: who is added and who keeps their role.
    const same = (actual: string[], shown: string[]) => {
      const expected = new Set(shown);
      return actual.length === expected.size && actual.every((id) => expected.has(id));
    };
    if (!same(add, additions) || !same([...keep], kept)) throw changed();

    if (add.length) {
      if (!role) throw new ConsoleApiError(400, { error: "validation_failed" });
      const [row] = await tx.select().from(roles).where(and(eq(roles.organizationId, organizationId),
        eq(roles.scope, "project"), eq(roles.id, role.id), eq(roles.version, role.version))).for("share");
      if (!row) throw changed();
      const next = memberRole(row);
      for (const organizationRole of [workspace.membership.role, current]) {
        assertCallerCovers(new Set([...organizationRole.actions, ...(projectRole?.actions ?? [])]), next);
      }
      // What each person had in this project before, for the audit: a reactivation is not a new addition.
      const previous = new Map((await tx.select().from(members)
        .where(and(eq(members.projectId, projectId), inArray(members.userId, add))).for("update"))
        .map((row) => [row.userId, row]));
      const roleIds = [...new Set([...previous.values()].map(({ roleId }) => roleId))];
      const previousRoles = new Map(roleIds.length ? (await tx.select({ id: roles.id, key: roles.key }).from(roles)
        .where(inArray(roles.id, roleIds))).map(({ id, key }) => [id, key] as const) : []);
      const before = (userId: string) => {
        const row = previous.get(userId);
        return row ? { roleId: row.roleId, role: previousRoles.get(row.roleId) ?? null, status: row.status } : null;
      };
      // A concurrent individual addition must never turn a batch into a role change.
      const inserted = await tx.insert(members)
        .values(add.map((userId) => ({ projectId, userId, roleId: next.id })))
        .onConflictDoUpdate({
          target: [members.projectId, members.userId],
          set: { status: "active", roleId: next.id, updatedAt: new Date() },
          setWhere: ne(members.status, "active"),
        }).returning();
      if (inserted.length !== add.length) throw changed();
      await tx.insert(schema.auditEvents).values(inserted.map((member) => ({
        ...audit(input), projectId, targetType: "project_membership", targetId: member.id,
        action: "project_member.added", afterJson: { roleId: next.id, role: next.key, status: member.status },
        beforeJson: before(member.userId),
        metadataJson: { source: "console.projects.teams", teamId, userId: member.userId },
      })));
    }
    await tx.insert(schema.auditEvents).values({
      ...audit(input), projectId, targetType: "team", targetId: teamId, action: "team.linked",
      afterJson: { added: add, kept: [...keep] },
    });
    return { teamId, added: add.length };
  });
}
