import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { ALL_ACTIONS } from "./catalog";
import { DEFAULT_RAVI_ACTIONS_0075 } from "./default-ravi-actions";
import legacy from "./legacy-role-grants.fixture.json";
import { isOwnerRole, listRoles, memberRole } from "./roles";

// Parity of the cut (roles become rows, migration 0074): the default roles every organization gets hold exactly the
// actions the fixed roles held before. The fixture is generated from the code of #174 (commit 08d84ce4): the old
// action catalog and the old feature catalog, run as they were, so it is the old behavior and not a copy by hand.
// The only later change to the defaults is the Ravi actions of migration 0075 (`DEFAULT_RAVI_ACTIONS_0075`), added on
// top of the fixture here so any other drift still fails.
// Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) on a migrated database.

function expectedActions(scope: string, key: string): string[] {
  const old = ((scope === "organization" ? legacy.organization : legacy.project) as Record<string, string[]>)[key];
  if (!old) return ["<unexpected role>"];
  const added = scope === "organization" ? (DEFAULT_RAVI_ACTIONS_0075[key] ?? []) : [];
  return [...new Set([...old, ...added])];
}
/**
 * Actions the catalog gained after the cut. No migration seeds them (`catalog.ts`: "Adding an action needs no
 * migration"): the owner role holds them because it holds the whole catalog, and every other role holds them only
 * once an organization adds them to it. They are named here one by one, so the catalog cannot grow without this file.
 */
const ACTIONS_ADDED_AFTER_THE_CUT = ["console.salas.access", "organization.installations.control"] as const;

function known(action: string) {
  return (ALL_ACTIONS as readonly string[]).includes(action);
}

const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `roles-parity-${suffix}` };

describeDb("default roles keep the old grants", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: `Roles parity ${suffix}` });
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
  });

  test("a new organization gets the five organization roles and the three project roles", async () => {
    const roles = await listRoles(org.id);
    const keys = (scope: string) => roles.filter((role) => role.scope === scope).map((role) => role.key).sort();
    expect(keys("organization")).toEqual(Object.keys(legacy.organization).sort());
    expect(keys("project")).toEqual(Object.keys(legacy.project).sort());
    expect(roles.every((role) => role.system)).toBe(true);
  });

  test("each seeded row lists exactly the old actions of its role", async () => {
    const rows = await db.select().from(schema.organizationRoles).where(eq(schema.organizationRoles.organizationId, org.id));
    for (const row of rows) {
      expect({ role: `${row.scope}:${row.key}`, actions: [...row.actions].sort() }).toEqual({
        role: `${row.scope}:${row.key}`,
        actions: expectedActions(row.scope, row.key).sort(),
      });
    }
  });

  test("decisions match the old ones for every role and every action of the catalog", async () => {
    const rows = await db.select().from(schema.organizationRoles).where(eq(schema.organizationRoles.organizationId, org.id));
    const mismatches: string[] = [];
    for (const row of rows) {
      const role = memberRole(row);
      const old = new Set(expectedActions(row.scope, row.key));
      for (const action of ALL_ACTIONS) {
        // The owner holds every action, including any added after this cut: the old owner held every action too.
        const before = isOwnerRole(role) ? true : old.has(action);
        if (role.actions.has(action) !== before) mismatches.push(`${row.scope}:${row.key} ${action} old=${before}`);
      }
    }
    expect(mismatches).toEqual([]);
  });

  test("the fixture names only actions of the catalog, and the old owner held all of them", () => {
    const known = new Set<string>(ALL_ACTIONS);
    const all = [...Object.values(legacy.organization), ...Object.values(legacy.project)].flat();
    expect(all.filter((action) => !known.has(action))).toEqual([]);
    expect(
      [...new Set([...legacy.organization.owner, ...(DEFAULT_RAVI_ACTIONS_0075.owner ?? []), ...ACTIONS_ADDED_AFTER_THE_CUT])].sort(),
    ).toEqual([...ALL_ACTIONS].sort());
  });

  test("an action added after the cut is in no seeded row: the owner reads it from the catalog, nobody else holds it", async () => {
    const rows = await db.select().from(schema.organizationRoles).where(eq(schema.organizationRoles.organizationId, org.id));
    for (const action of ACTIONS_ADDED_AFTER_THE_CUT) {
      expect(known(action)).toBe(true);
      expect(rows.filter((row) => row.actions.includes(action)).map((row) => `${row.scope}:${row.key}`)).toEqual([]);
      expect(rows.filter((row) => memberRole(row).actions.has(action)).map((row) => `${row.scope}:${row.key}`)).toEqual(["organization:owner"]);
    }
  });
});
