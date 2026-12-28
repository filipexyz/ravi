// Test helpers for roles as rows. `testRole("developer")` is the default role of that key as an organization gets it
// today, without a database: the actions of migration 0074 (the parity fixture) plus the Ravi actions of migration 0075
// (`DEFAULT_RAVI_ACTIONS_0075`), so a role built here and the seeded row of the same key hold the same actions.
// `roleIdFor` finds the seeded row of a real organization in database tests.

import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { DEFAULT_RAVI_ACTIONS_0075 } from "./default-ravi-actions";
import legacy from "./legacy-role-grants.fixture.json";
import { memberRole, type MemberRole, type RoleScope } from "./roles";

type LegacyKey = keyof typeof legacy.organization | keyof typeof legacy.project;

/** A default role in memory. Project keys (`project_admin`) default to the project scope. */
export function testRole(key: LegacyKey | string, scope?: RoleScope, organizationId = "00000000-0000-0000-0000-000000000000"): MemberRole {
  const resolvedScope: RoleScope = scope ?? (key in legacy.organization ? "organization" : "project");
  const table = (resolvedScope === "organization" ? legacy.organization : legacy.project) as Record<string, string[]>;
  const ravi = resolvedScope === "organization" && key in table ? (DEFAULT_RAVI_ACTIONS_0075[key] ?? []) : [];
  const now = new Date(0);
  return memberRole({
    id: `test-${resolvedScope}-${key}`,
    organizationId,
    scope: resolvedScope,
    key,
    label: key,
    description: "",
    actions: [...(table[key] ?? []), ...ravi],
    system: key in table,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
}

/** The id of the seeded role of a real organization (database tests). */
export async function roleIdFor(organizationId: string, key: string, scope?: RoleScope): Promise<string> {
  const resolvedScope: RoleScope = scope ?? (key in legacy.organization ? "organization" : "project");
  const [row] = await db
    .select({ id: schema.organizationRoles.id })
    .from(schema.organizationRoles)
    .where(
      and(
        eq(schema.organizationRoles.organizationId, organizationId),
        eq(schema.organizationRoles.scope, resolvedScope),
        eq(schema.organizationRoles.key, key),
      ),
    )
    .limit(1);
  if (!row) throw new Error(`Organization ${organizationId} has no ${resolvedScope} role "${key}".`);
  return row.id;
}

type WithRoleKey = { role?: string | null };
type Resolved<T> = Omit<T, "role"> & { roleId: string };

/**
 * Database tests write memberships and invites by role key, as before roles became rows: `role` is replaced by the
 * `roleId` of the organization's seeded role. Organization memberships and invites carry `organizationId`; a project
 * membership's organization is read from its project. A row without `role` gets the default the table used to have
 * (`developer` for organization memberships and invites, `viewer` for project memberships).
 */
export async function withRoleIds<const T extends WithRoleKey & { organizationId?: string; projectId?: string; roleId?: string }>(
  rows: T,
): Promise<Resolved<T>>;
export async function withRoleIds<const T extends WithRoleKey & { organizationId?: string; projectId?: string; roleId?: string }>(
  rows: readonly T[],
): Promise<Resolved<T>[]>;
export async function withRoleIds<const T extends WithRoleKey & { organizationId?: string; projectId?: string; roleId?: string }>(
  rows: T | readonly T[],
): Promise<Resolved<T> | Resolved<T>[]> {
  const list = Array.isArray(rows) ? (rows as readonly T[]) : [rows as T];
  const resolved = await Promise.all(
    list.map(async (row) => {
      // Already written by id: keep it.
      if (!("role" in row) && "roleId" in row) return row as unknown as Resolved<T>;
      const { role, ...rest } = row;
      if (row.projectId && !row.organizationId) {
        const [project] = await db
          .select({ organizationId: schema.projects.organizationId })
          .from(schema.projects)
          .where(eq(schema.projects.id, row.projectId))
          .limit(1);
        if (!project) throw new Error(`Test project ${row.projectId} does not exist.`);
        return { ...rest, roleId: await roleIdFor(project.organizationId, role ?? "viewer", "project") } as Resolved<T>;
      }
      if (!row.organizationId) throw new Error("withRoleIds needs organizationId or projectId.");
      return { ...rest, roleId: await roleIdFor(row.organizationId, role ?? "developer", "organization") } as Resolved<T>;
    }),
  );
  return Array.isArray(rows) ? resolved : resolved[0]!;
}

/** The project actions of a default project role (Bases access in tests); none for null. */
export function testProjectActions(key: "viewer" | "developer" | "project_admin" | null): ReadonlySet<string> {
  return new Set(key ? testRole(key, "project").actions : []);
}
