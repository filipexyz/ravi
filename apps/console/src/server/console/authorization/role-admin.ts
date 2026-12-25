// Managing an organization's roles (rows of `organization_roles`, migration 0074).
//
// - Who: listing needs `organization.members.manage` (to hand roles out); creating, editing and deleting need
//   `organization.owners.manage`, since a role edit changes what everyone holding it may do.
// - Isolation: every read and write is bound to the caller's organization; a role id of another organization is
//   "not found".
// - Compare-and-set: an edit or a deletion names the `version` it was made against; a newer version answers 409.
// - Confirmation: an edit that changes the actions answers 409 `confirmation_required` with the actions gained and
//   lost and the members holding the role, until the body confirms exactly those two lists. The confirmation is about
//   the role, so it covers whoever holds it when the edit commits, including someone who joined after the preview.
// - The owner role is fixed: it holds every action, and it is neither edited nor deleted. Other default roles can be
//   edited but not deleted; a custom role is deleted only when nothing points at it.
// - One lock per organization serializes role changes.

import { and, count, countDistinct, eq, sql } from "drizzle-orm";
import { z } from "zod";

import { ConsoleApiError } from "@/server/console/api-error";
import { db, schema } from "@/server/db";

import { ALL_ACTIONS, isAuthorizationAction, isProjectAction, type AuthorizationAction } from "./catalog";
import { isOwnerRole, memberRole, roleAllows, roleCovers, type MemberRole, type RoleScope } from "./roles";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type RoleRow = typeof schema.organizationRoles.$inferSelect;

export type RoleAdminWorkspace = {
  mode?: string;
  user: { id: string };
  organization: { id: string };
  membership: { role: MemberRole };
};

export type RoleSummary = {
  id: string;
  scope: RoleScope;
  key: string;
  label: string;
  description: string;
  actions: AuthorizationAction[];
  system: boolean;
  /** The owner role: holds every action, cannot be edited or deleted. */
  fixed: boolean;
  version: number;
  /** People holding the role, each counted once (a project role given on several projects is still one person). */
  members: number;
  /** Projects the role is given on (distinct); always 0 for an organization role. */
  projects: number;
  /** Whether the caller may give this role to someone (same rule as inviting and changing a member's role). */
  assignable: boolean;
};

/**
 * Whether `caller` may hand `role` out: with `organization.owners.manage`, any role; otherwise never the owner role
 * and only a role the caller holds entirely, so assigning is no way up. Mirrors `assertCanInvite` and the member
 * routes, which decide; this only tells the screen which choices to offer.
 */
export function callerMayAssign(caller: MemberRole, role: MemberRole): boolean {
  if (roleAllows(caller, "organization.owners.manage")) return true;
  return !isOwnerRole(role) && roleCovers(caller, role);
}

const SOURCE = "console.settings.roles";
const keySchema = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
const actionsSchema = z.array(z.string().trim().min(1).max(120)).max(ALL_ACTIONS.length);

const createSchema = z.object({
  scope: z.enum(["organization", "project"]),
  key: keySchema,
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().max(500).optional().default(""),
  actions: actionsSchema,
});

const updateSchema = z.object({
  roleId: z.string().uuid(),
  expectedVersion: z.number().int().positive(),
  label: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(500).optional(),
  actions: actionsSchema.optional(),
  confirm: z.object({ gained: z.array(z.string()), lost: z.array(z.string()) }).optional(),
});

const deleteSchema = z.object({
  roleId: z.string().uuid(),
  expectedVersion: z.number().int().positive(),
});

export async function listOrganizationRoles(workspace: RoleAdminWorkspace): Promise<{ roles: RoleSummary[] }> {
  if (!roleAllows(workspace.membership.role, "organization.members.manage")) {
    throw new ConsoleApiError(403, { error: "forbidden" });
  }
  const rows = await db.select().from(schema.organizationRoles).where(eq(schema.organizationRoles.organizationId, workspace.organization.id));
  const counts = await memberCounts(db, workspace.organization.id);
  return {
    roles: rows
      .map((row) => summary(row, counts.get(row.id), workspace.membership.role))
      .sort((a, b) => (a.scope === b.scope ? a.label.localeCompare(b.label) : a.scope === "organization" ? -1 : 1)),
  };
}

export async function createOrganizationRole({
  body,
  requestId,
  workspace,
}: {
  body: unknown;
  requestId: string;
  workspace: RoleAdminWorkspace;
}): Promise<{ role: RoleSummary }> {
  assertCanEditRoles(workspace);
  const input = parse(createSchema, body);
  const actions = validActions(input.scope, input.actions);

  return db.transaction(async (tx) => {
    await lockOrganizationRoles(tx, workspace.organization.id);
    const [created] = await tx
      .insert(schema.organizationRoles)
      .values({
        organizationId: workspace.organization.id,
        scope: input.scope,
        key: input.key,
        label: input.label,
        description: input.description,
        actions,
        system: false,
      })
      .onConflictDoNothing()
      .returning();
    if (!created) throw new ConsoleApiError(409, { error: "role_key_taken" });
    await audit(tx, workspace, requestId, "organization_role.created", created.id, null, created);
    return { role: summary(created, undefined, workspace.membership.role) };
  });
}

export async function updateOrganizationRole({
  body,
  requestId,
  workspace,
}: {
  body: unknown;
  requestId: string;
  workspace: RoleAdminWorkspace;
}): Promise<{ role: RoleSummary }> {
  assertCanEditRoles(workspace);
  const input = parse(updateSchema, body);

  return db.transaction(async (tx) => {
    await lockOrganizationRoles(tx, workspace.organization.id);
    const before = await findRole(tx, workspace.organization.id, input.roleId);
    if (isOwnerRole(before)) throw new ConsoleApiError(403, { error: "owner_role_fixed" });
    if (before.version !== input.expectedVersion) {
      throw new ConsoleApiError(409, { error: "version_conflict", details: { currentVersion: before.version } });
    }

    const nextActions = input.actions ? validActions(before.scope, input.actions) : [...before.actions];
    const previous = new Set(before.actions);
    const next = new Set(nextActions);
    const gained = nextActions.filter((action) => !previous.has(action)).sort();
    const lost = before.actions.filter((action) => !next.has(action)).sort();
    if (gained.length || lost.length) {
      const confirmed =
        input.confirm !== undefined &&
        sameList(input.confirm.gained, gained) &&
        sameList(input.confirm.lost, lost);
      if (!confirmed) {
        const members = (await memberCounts(tx, workspace.organization.id)).get(before.id)?.people ?? 0;
        throw new ConsoleApiError(409, { error: "confirmation_required", details: { gained, lost, members, version: before.version } });
      }
    }

    const [after] = await tx
      .update(schema.organizationRoles)
      .set({
        label: input.label ?? before.label,
        description: input.description ?? before.description,
        actions: nextActions,
        version: sql`${schema.organizationRoles.version} + 1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.organizationRoles.id, before.id),
          eq(schema.organizationRoles.organizationId, workspace.organization.id),
          eq(schema.organizationRoles.version, input.expectedVersion),
        ),
      )
      .returning();
    if (!after) throw new ConsoleApiError(409, { error: "version_conflict" });
    await audit(tx, workspace, requestId, "organization_role.updated", after.id, before, after, { gained, lost });
    const use = (await memberCounts(tx, workspace.organization.id)).get(after.id);
    return { role: summary(after, use, workspace.membership.role) };
  });
}

export async function deleteOrganizationRole({
  body,
  requestId,
  workspace,
}: {
  body: unknown;
  requestId: string;
  workspace: RoleAdminWorkspace;
}): Promise<{ deleted: true }> {
  assertCanEditRoles(workspace);
  const input = parse(deleteSchema, body);

  return db.transaction(async (tx) => {
    await lockOrganizationRoles(tx, workspace.organization.id);
    const before = await findRole(tx, workspace.organization.id, input.roleId);
    if (isOwnerRole(before)) throw new ConsoleApiError(403, { error: "owner_role_fixed" });
    if (before.system) throw new ConsoleApiError(403, { error: "default_role_not_deletable" });
    if (before.version !== input.expectedVersion) {
      throw new ConsoleApiError(409, { error: "version_conflict", details: { currentVersion: before.version } });
    }
    if (await roleInUse(tx, before.id)) throw new ConsoleApiError(409, { error: "role_in_use" });

    const deleted = await tx
      .delete(schema.organizationRoles)
      .where(
        and(
          eq(schema.organizationRoles.id, before.id),
          eq(schema.organizationRoles.organizationId, workspace.organization.id),
          eq(schema.organizationRoles.version, input.expectedVersion),
        ),
      )
      .returning({ id: schema.organizationRoles.id });
    if (!deleted.length) throw new ConsoleApiError(409, { error: "version_conflict" });
    await audit(tx, workspace, requestId, "organization_role.deleted", before.id, before, null);
    return { deleted: true as const };
  });
}

function assertCanEditRoles(workspace: RoleAdminWorkspace) {
  if (!roleAllows(workspace.membership.role, "organization.owners.manage")) {
    throw new ConsoleApiError(403, { error: "owner_required" });
  }
}

/** Known actions only; a project role holds project actions only (it applies inside one project). */
function validActions(scope: RoleScope, actions: readonly string[]): AuthorizationAction[] {
  const unknown = actions.filter((action) => !isAuthorizationAction(action));
  if (unknown.length) throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { actions: `Unknown actions: ${unknown.join(", ")}` } });
  if (scope === "project") {
    const outside = actions.filter((action) => !isProjectAction(action));
    if (outside.length) {
      throw new ConsoleApiError(400, { error: "validation_failed", fieldErrors: { actions: `A project role holds project actions only: ${outside.join(", ")}` } });
    }
  }
  return [...new Set(actions as AuthorizationAction[])].sort();
}

async function findRole(tx: Transaction, organizationId: string, roleId: string): Promise<RoleRow & { system: boolean }> {
  const [row] = await tx
    .select()
    .from(schema.organizationRoles)
    .where(and(eq(schema.organizationRoles.id, roleId), eq(schema.organizationRoles.organizationId, organizationId)))
    .limit(1);
  if (!row) throw new ConsoleApiError(404, { error: "role_not_found" });
  return row;
}

async function roleInUse(tx: Transaction, roleId: string): Promise<boolean> {
  const [orgMembers] = await tx.select({ n: count() }).from(schema.organizationMemberships).where(eq(schema.organizationMemberships.roleId, roleId));
  const [projectMembers] = await tx.select({ n: count() }).from(schema.projectMemberships).where(eq(schema.projectMemberships.roleId, roleId));
  const [invites] = await tx.select({ n: count() }).from(schema.organizationInvites).where(eq(schema.organizationInvites.roleId, roleId));
  return (orgMembers?.n ?? 0) + (projectMembers?.n ?? 0) + (invites?.n ?? 0) > 0;
}

type RoleUse = { people: number; projects: number };

/**
 * Active use per role id. People are distinct users: a project membership is one row per person and project, so
 * counting rows made "Project admin" read "15 people" on an organization of 4 (the same person on many projects).
 */
async function memberCounts(executor: Pick<typeof db, "select">, organizationId: string): Promise<Map<string, RoleUse>> {
  const org = await executor
    .select({ roleId: schema.organizationMemberships.roleId, people: countDistinct(schema.organizationMemberships.userId) })
    .from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, organizationId), eq(schema.organizationMemberships.status, "active")))
    .groupBy(schema.organizationMemberships.roleId);
  const project = await executor
    .select({
      roleId: schema.projectMemberships.roleId,
      people: countDistinct(schema.projectMemberships.userId),
      projects: countDistinct(schema.projectMemberships.projectId),
    })
    .from(schema.projectMemberships)
    .innerJoin(schema.organizationRoles, eq(schema.organizationRoles.id, schema.projectMemberships.roleId))
    .where(and(eq(schema.organizationRoles.organizationId, organizationId), eq(schema.projectMemberships.status, "active")))
    .groupBy(schema.projectMemberships.roleId);
  const out = new Map<string, RoleUse>();
  // A role id is either an organization role or a project role, never both, so the two lists do not overlap.
  for (const row of org) out.set(row.roleId, { people: Number(row.people), projects: 0 });
  for (const row of project) out.set(row.roleId, { people: Number(row.people), projects: Number(row.projects) });
  return out;
}

export async function lockOrganizationRoles(tx: Transaction, organizationId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`organization-roles:${organizationId}`}))`);
}

async function audit(
  tx: Transaction,
  workspace: RoleAdminWorkspace,
  requestId: string,
  action: string,
  roleId: string,
  before: RoleRow | null,
  after: RoleRow | null,
  extra: Record<string, unknown> = {},
) {
  await tx.insert(schema.auditEvents).values({
    organizationId: workspace.organization.id,
    actorType: workspace.mode === "anonymous" ? "anonymous" : "user",
    actorId: workspace.user.id,
    targetType: "organization_role",
    targetId: roleId,
    action,
    requestId,
    beforeJson: before ? { role: auditView(before) } : null,
    afterJson: after ? { role: auditView(after) } : null,
    metadataJson: { source: SOURCE, ...extra },
  });
}

function auditView(row: RoleRow) {
  return { id: row.id, scope: row.scope, key: row.key, label: row.label, actions: row.actions, system: row.system, version: row.version };
}

function summary(row: RoleRow, use: RoleUse | undefined, caller: MemberRole): RoleSummary {
  const role = memberRole(row);
  return {
    id: row.id,
    scope: row.scope,
    key: row.key,
    label: row.label,
    description: row.description,
    actions: [...role.actions].sort(),
    system: row.system,
    fixed: isOwnerRole(role),
    version: row.version,
    members: use?.people ?? 0,
    projects: use?.projects ?? 0,
    assignable: callerMayAssign(caller, role),
  };
}

function sameList(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && [...a].sort().every((value, index) => value === [...b].sort()[index]);
}

function parse<T extends z.ZodTypeAny>(zodSchema: T, body: unknown): z.infer<T> {
  const result = zodSchema.safeParse(body);
  if (!result.success) throw new ConsoleApiError(400, { error: "validation_failed" });
  return result.data;
}
