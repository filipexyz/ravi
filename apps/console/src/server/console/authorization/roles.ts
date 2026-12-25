// Roles are rows (`organization_roles`, migration 0074): each organization keeps its own roles, each role is a list of
// catalog actions. A membership points at one role; deciding is "does the member's role hold this action".
//
// - An `organization` role is held through an organization membership: its organization actions apply to the
//   organization, its project actions to every project of the organization.
// - A `project` role is held through a project membership: its project actions apply to that project only.
//
// There is no role name with meaning in the code: `owner` is only special as the key of the fixed default role that
// holds every action (see `isOwnerRole`). See `.ravi/specs/console/authorization/SPEC.md`.

import { and, eq, inArray, sql, type AnyColumn, type SQL } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { ALL_ACTIONS, isAuthorizationAction, type AuthorizationAction } from "./catalog";

export type RoleScope = "organization" | "project";

/** A role as loaded with a membership: what it is and the actions it holds. */
export type MemberRole = {
  id: string;
  organizationId: string;
  scope: RoleScope;
  key: string;
  label: string;
  system: boolean;
  actions: ReadonlySet<AuthorizationAction>;
};

type Executor = Pick<typeof db, "select">;

/** Key of the fixed default role that holds every action and decides who else is an owner. */
export const OWNER_ROLE_KEY = "owner";

type RoleRow = typeof schema.organizationRoles.$inferSelect;

/**
 * Builds the decision view of a stored role. Unknown action strings (an action removed from the catalog) hold
 * nothing. The owner role holds every action of the catalog whatever its row lists, so an action added later reaches
 * it without a migration.
 */
export function memberRole(row: RoleRow): MemberRole {
  const actions = isOwnerRole(row) ? ALL_ACTIONS : row.actions.filter(isAuthorizationAction);
  return Object.freeze({
    id: row.id,
    organizationId: row.organizationId,
    scope: row.scope,
    key: row.key,
    label: row.label,
    system: row.system,
    actions: frozenActionSet(actions),
  });
}

/**
 * A project action: allowed by the member's organization role (on every project) or by the role of their active
 * membership in this project (this project only).
 */
export function projectActionAllowed(
  facts: { organizationRole: MemberRole | null | undefined; projectRole: MemberRole | null | undefined },
  action: AuthorizationAction,
): boolean {
  if (roleAllows(facts.organizationRole, action)) return true;
  return facts.projectRole?.scope === "project" && roleAllows(facts.projectRole, action);
}

/** Whether the role holds the action. No role (no active membership) holds nothing. */
export function roleAllows(role: MemberRole | null | undefined, action: AuthorizationAction): boolean {
  return Boolean(role?.actions.has(action));
}

/**
 * SQL predicate: the role referenced by `roleIdColumn` holds `action` (the owner role holds every action, as in
 * `memberRole`). For filters that list rows by what their member may do, e.g. "projects the user may read".
 */
export function roleHoldsActionSql(roleIdColumn: AnyColumn, action: AuthorizationAction): SQL {
  return sql`exists (select 1 from "organization_roles" "held_role" where "held_role"."id" = ${roleIdColumn} and (${action} = any("held_role"."actions") or ("held_role"."system" and "held_role"."scope" = 'organization' and "held_role"."key" = ${OWNER_ROLE_KEY})))`;
}

/** The fixed owner role: an organization role with the owner key that the system seeded. */
export function isOwnerRole(role: Pick<MemberRole, "scope" | "key" | "system"> | null | undefined): boolean {
  return role?.scope === "organization" && role.key === OWNER_ROLE_KEY && role.system === true;
}

/** A role holding nothing, for a person acting without a membership (e.g. a non-member asking for access). */
export function noRole(organizationId: string): MemberRole {
  return Object.freeze({
    id: "",
    organizationId,
    scope: "organization" as const,
    key: "none",
    label: "No access",
    system: false,
    actions: frozenActionSet([]),
  });
}

/**
 * The role of work the system does on its own for an organization (a FAQ page it publishes, an edge repair): every
 * action, never the owner role. Never derived from a person.
 */
export function systemRole(organizationId: string): MemberRole {
  return Object.freeze({
    id: "",
    organizationId,
    scope: "organization" as const,
    key: "system",
    label: "System",
    system: false,
    actions: frozenActionSet(ALL_ACTIONS),
  });
}

/**
 * Whether `holder` holds every action of `other`. A member manager who is not an owner may only hand out, or take
 * away, a role they could exercise themselves: no escalation through a custom role.
 */
export function roleCovers(holder: MemberRole | null | undefined, other: MemberRole): boolean {
  if (!holder) return false;
  for (const action of other.actions) if (!holder.actions.has(action)) return false;
  return true;
}

/**
 * The role of a delegated request: the person's role holding only the actions the executor's role also holds. It is
 * never the owner role (`system` is false), so owner-only rules never see a delegated caller as an owner.
 */
export function intersectRoles(person: MemberRole, executor: MemberRole): MemberRole {
  const actions = [...person.actions].filter((action) => executor.actions.has(action));
  return Object.freeze({ ...person, system: false, actions: frozenActionSet(actions) });
}

/** Every action of the catalog: what the owner role always holds. */
export function ownerActions(): readonly AuthorizationAction[] {
  return ALL_ACTIONS;
}

/**
 * Serializes the membership changes that can lower an organization's owners: Console member changes (`members.ts`)
 * and operator control (`admin/organizations.ts`), so two demotions cannot both pass the last-owner check. Accepting
 * an invite only adds a member and does not take it. Transaction-scoped advisory lock.
 */
export async function lockOrganizationMembers(tx: Pick<typeof db, "execute">, organizationId: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`organization-members:${organizationId}`}))`);
}

/** Up to `limit` active memberships of the organization that hold the owner role (for last-owner protection). */
export async function activeOwnerMemberships(organizationId: string, executor: Executor = db, limit = 2) {
  return executor
    .select({ id: schema.organizationMemberships.id })
    .from(schema.organizationMemberships)
    .innerJoin(schema.organizationRoles, eq(schema.organizationRoles.id, schema.organizationMemberships.roleId))
    .where(
      and(
        eq(schema.organizationMemberships.organizationId, organizationId),
        eq(schema.organizationMemberships.status, "active"),
        eq(schema.organizationRoles.scope, "organization"),
        eq(schema.organizationRoles.key, OWNER_ROLE_KEY),
        eq(schema.organizationRoles.system, true),
      ),
    )
    .limit(limit);
}

export async function loadRole(roleId: string, executor: Executor = db): Promise<MemberRole | null> {
  const [row] = await executor.select().from(schema.organizationRoles).where(eq(schema.organizationRoles.id, roleId)).limit(1);
  return row ? memberRole(row) : null;
}

export async function loadRoles(roleIds: readonly string[], executor: Executor = db): Promise<Map<string, MemberRole>> {
  if (!roleIds.length) return new Map();
  const rows = await executor
    .select()
    .from(schema.organizationRoles)
    .where(inArray(schema.organizationRoles.id, [...new Set(roleIds)]));
  return new Map(rows.map((row) => [row.id, memberRole(row)]));
}

/** A role of the organization by scope and key (the default roles keep the keys of the old catalog). */
export async function findRoleByKey(
  organizationId: string,
  scope: RoleScope,
  key: string,
  executor: Executor = db,
): Promise<MemberRole | null> {
  const [row] = await executor
    .select()
    .from(schema.organizationRoles)
    .where(
      and(
        eq(schema.organizationRoles.organizationId, organizationId),
        eq(schema.organizationRoles.scope, scope),
        eq(schema.organizationRoles.key, key),
      ),
    )
    .limit(1);
  return row ? memberRole(row) : null;
}

/** Same as `findRoleByKey` but the role must exist (default roles are seeded for every organization). */
export async function requireRoleByKey(organizationId: string, scope: RoleScope, key: string, executor: Executor = db) {
  const role = await findRoleByKey(organizationId, scope, key, executor);
  if (!role) throw new Error(`Organization ${organizationId} has no ${scope} role "${key}".`);
  return role;
}

export async function listRoles(organizationId: string, executor: Executor = db): Promise<MemberRole[]> {
  const rows = await executor
    .select()
    .from(schema.organizationRoles)
    .where(eq(schema.organizationRoles.organizationId, organizationId));
  return rows.map(memberRole).sort((a, b) => (a.scope === b.scope ? a.label.localeCompare(b.label) : a.scope === "organization" ? -1 : 1));
}

/** A membership row with its role loaded. */
export type WithRole<T extends { roleId: string }> = T & { role: MemberRole };

export async function withRole<T extends { roleId: string }>(membership: T, executor: Executor = db): Promise<WithRole<T>> {
  const role = await loadRole(membership.roleId, executor);
  if (!role) throw new Error(`Membership role ${membership.roleId} does not exist.`);
  return { ...membership, role };
}

export async function withRoles<T extends { roleId: string }>(memberships: readonly T[], executor: Executor = db): Promise<WithRole<T>[]> {
  const roles = await loadRoles(memberships.map((m) => m.roleId), executor);
  return memberships.map((membership) => {
    const role = roles.get(membership.roleId);
    if (!role) throw new Error(`Membership role ${membership.roleId} does not exist.`);
    return { ...membership, role };
  });
}

/** Sets that refuse changes once built: the action set of a role is shared by every check of the request. */
const SEALED = new WeakSet<Set<unknown>>();

/**
 * A role's actions: a Set that throws on `add`, `delete` and `clear` once built (`Object.freeze` does not stop
 * `Set.add`), so a cast and an `add` anywhere cannot grant an action. Being a real Set, two roles with the same
 * actions compare equal.
 */
class ReadonlyActionSet extends Set<AuthorizationAction> {
  constructor(values: Iterable<AuthorizationAction>) {
    super(values);
    SEALED.add(this);
  }

  override add(value: AuthorizationAction): this {
    if (SEALED.has(this)) throw new TypeError("A role's actions are read-only.");
    return super.add(value);
  }

  override delete(): boolean {
    throw new TypeError("A role's actions are read-only.");
  }

  override clear(): void {
    throw new TypeError("A role's actions are read-only.");
  }
}

function frozenActionSet(values: readonly AuthorizationAction[]): ReadonlySet<AuthorizationAction> {
  return Object.freeze(new ReadonlyActionSet(values));
}
