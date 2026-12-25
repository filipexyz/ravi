import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { ConsoleApiError } from "../api-error";
import { createOrganizationRole, deleteOrganizationRole, listOrganizationRoles, updateOrganizationRole } from "./role-admin";
import { loadRole, memberRole } from "./roles";
import { roleIdFor } from "./test-helpers";
import { withRoleIds } from "@/server/console/authorization/test-helpers";

// Role admin routes: compare-and-set, gain/loss confirmation, fixed owner role, isolation between organizations.
// Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) on a migrated database.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `role-admin-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `role-admin-other-${suffix}` };
const owner = { id: randomUUID(), primaryEmail: `owner-${suffix}@example.test` };
const admin = { id: randomUUID(), primaryEmail: `admin-${suffix}@example.test` };
const late = { id: randomUUID(), primaryEmail: `late-${suffix}@example.test` };
const people = [owner, admin, late];

async function workspaceOf(userId: string, organizationId = org.id) {
  const [membership] = await db.select().from(schema.organizationMemberships).where(eq(schema.organizationMemberships.userId, userId));
  const role = await loadRole(membership!.roleId);
  return { mode: "workos", user: { id: userId }, organization: { id: organizationId }, membership: { role: role! } };
}

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(() => null).catch((e) => e);
  expect(error).toBeInstanceOf(ConsoleApiError);
  return { status: (error as ConsoleApiError).status, payload: (error as ConsoleApiError).payload as Record<string, unknown> };
}

describeDb("role admin", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Role admin" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Role admin other" },
    ]);
    await db.insert(schema.users).values(people.map((person) => ({ id: person.id, primaryEmail: person.primaryEmail })));
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org.id, userId: owner.id, roleId: await roleIdFor(org.id, "owner"), status: "active" },
      { organizationId: org.id, userId: admin.id, roleId: await roleIdFor(org.id, "admin"), status: "active" },
    ]));
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.organizationId, [org.id, otherOrg.id]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [org.id, otherOrg.id]));
    await db.delete(schema.users).where(inArray(schema.users.id, people.map((person) => person.id)));
  });

  test("only owners create, edit and delete roles; admins list them", async () => {
    const adminWs = await workspaceOf(admin.id);
    expect((await listOrganizationRoles(adminWs)).roles.length).toBe(8);
    const refused = await failure(
      createOrganizationRole({ body: { scope: "organization", key: "support", label: "Support", actions: ["project.read"] }, requestId: "r", workspace: adminWs }),
    );
    expect(refused).toMatchObject({ status: 403, payload: { error: "owner_required" } });
  });

  test("the list says which roles the caller may give: an owner any, an admin never owner nor beyond its own", async () => {
    const assignable = async (userId: string) =>
      Object.fromEntries((await listOrganizationRoles(await workspaceOf(userId))).roles.map((role) => [`${role.scope}:${role.key}`, role.assignable]));
    const byOwner = await assignable(owner.id);
    expect(Object.values(byOwner).every(Boolean)).toBe(true);
    const byAdmin = await assignable(admin.id);
    expect(byAdmin["organization:owner"]).toBe(false);
    expect(byAdmin["organization:admin"]).toBe(true);
    expect(byAdmin["organization:viewer"]).toBe(true);
  });

  test("a custom manager may give only the custom roles it covers", async () => {
    const managerActions = ["organization.members.manage", "project.read"];
    const [manager, smaller, larger] = await db
      .insert(schema.organizationRoles)
      .values([
        { organizationId: org.id, scope: "organization", key: `mgr-${suffix}`, label: "Mgr", actions: managerActions, system: false },
        { organizationId: org.id, scope: "organization", key: `small-${suffix}`, label: "Small", actions: ["project.read"], system: false },
        { organizationId: org.id, scope: "organization", key: `large-${suffix}`, label: "Large", actions: [...managerActions, "organization.mail.read"], system: false },
      ])
      .returning();
    try {
      const ws = { mode: "workos", user: { id: admin.id }, organization: { id: org.id }, membership: { role: memberRole(manager!) } };
      const byKey = Object.fromEntries((await listOrganizationRoles(ws)).roles.map((role) => [role.key, role.assignable]));
      expect(byKey[manager!.key]).toBe(true);
      expect(byKey[smaller!.key]).toBe(true);
      expect(byKey[larger!.key]).toBe(false);
      expect(byKey["owner"]).toBe(false);
      expect(byKey["admin"]).toBe(false);
    } finally {
      await db.delete(schema.organizationRoles).where(inArray(schema.organizationRoles.id, [manager!.id, smaller!.id, larger!.id]));
    }
  });

  test("a project role counts people once, however many projects they hold it on, and says on how many projects", async () => {
    const projectAdminId = await roleIdFor(org.id, "project_admin", "project");
    const projectIds = [randomUUID(), randomUUID(), randomUUID()];
    await db.insert(schema.projects).values(projectIds.map((id, index) => ({ id, organizationId: org.id, slug: `count-${index}-${suffix}`, name: `Count ${index}` })));
    try {
      // admin on three projects, late on two: five (person, project) rows, two people, three projects.
      await db.insert(schema.projectMemberships).values([
        ...projectIds.map((projectId) => ({ projectId, userId: admin.id, roleId: projectAdminId })),
        ...projectIds.slice(0, 2).map((projectId) => ({ projectId, userId: late.id, roleId: projectAdminId })),
      ]);
      const roles = (await listOrganizationRoles(await workspaceOf(owner.id))).roles;
      const projectAdmin = roles.find((role) => role.id === projectAdminId);
      expect(projectAdmin).toMatchObject({ members: 2, projects: 3 });
      // Organization roles are unchanged: one admin, no project count.
      expect(roles.find((role) => role.scope === "organization" && role.key === "admin")).toMatchObject({ members: 1, projects: 0 });
      // A suspended membership does not count.
      await db.update(schema.projectMemberships).set({ status: "suspended" }).where(eq(schema.projectMemberships.userId, late.id));
      const after = (await listOrganizationRoles(await workspaceOf(owner.id))).roles.find((role) => role.id === projectAdminId);
      expect(after).toMatchObject({ members: 1, projects: 3 });
    } finally {
      await db.delete(schema.projectMemberships).where(inArray(schema.projectMemberships.projectId, projectIds));
      await db.delete(schema.projects).where(inArray(schema.projects.id, projectIds));
    }
  });

  test("the owner role is fixed", async () => {
    const ownerWs = await workspaceOf(owner.id);
    const ownerRoleId = await roleIdFor(org.id, "owner");
    const edit = await failure(updateOrganizationRole({ body: { roleId: ownerRoleId, expectedVersion: 1, label: "Boss" }, requestId: "r", workspace: ownerWs }));
    expect(edit).toMatchObject({ status: 403, payload: { error: "owner_role_fixed" } });
    const remove = await failure(deleteOrganizationRole({ body: { roleId: ownerRoleId, expectedVersion: 1 }, requestId: "r", workspace: ownerWs }));
    expect(remove).toMatchObject({ status: 403, payload: { error: "owner_role_fixed" } });
  });

  test("an action change needs the exact confirmation, and the confirmation covers who joined after the preview", async () => {
    const ownerWs = await workspaceOf(owner.id);
    const developerRoleId = await roleIdFor(org.id, "developer");
    const before = (await loadRole(developerRoleId))!;
    const actions = [...before.actions].filter((action) => action !== "organization.mail.write");

    const preview = await failure(
      updateOrganizationRole({ body: { roleId: developerRoleId, expectedVersion: 1, actions }, requestId: "r", workspace: ownerWs }),
    );
    expect(preview).toMatchObject({ status: 409, payload: { error: "confirmation_required", details: { gained: [], lost: ["organization.mail.write"], members: 0 } } });

    // N8: someone joins with this role between the preview and the confirmation.
    await db.insert(schema.organizationMemberships).values(await withRoleIds({ organizationId: org.id, userId: late.id, roleId: developerRoleId, status: "active" }));

    const wrong = await failure(
      updateOrganizationRole({
        body: { roleId: developerRoleId, expectedVersion: 1, actions, confirm: { gained: [], lost: [] } },
        requestId: "r",
        workspace: ownerWs,
      }),
    );
    expect(wrong.payload.error).toBe("confirmation_required");

    const done = await updateOrganizationRole({
      body: { roleId: developerRoleId, expectedVersion: 1, actions, confirm: { gained: [], lost: ["organization.mail.write"] } },
      requestId: "r",
      workspace: ownerWs,
    });
    expect(done.role.version).toBe(2);
    expect(done.role.members).toBe(1);
    const lateWs = await workspaceOf(late.id);
    expect(lateWs.membership.role.actions.has("organization.mail.write")).toBe(false);
  });

  test("a stale version is refused", async () => {
    const ownerWs = await workspaceOf(owner.id);
    const viewerRoleId = await roleIdFor(org.id, "viewer");
    const stale = await failure(updateOrganizationRole({ body: { roleId: viewerRoleId, expectedVersion: 7, label: "Reader" }, requestId: "r", workspace: ownerWs }));
    expect(stale).toMatchObject({ status: 409, payload: { error: "version_conflict", details: { currentVersion: 1 } } });
    const ok = await updateOrganizationRole({ body: { roleId: viewerRoleId, expectedVersion: 1, label: "Reader" }, requestId: "r", workspace: ownerWs });
    expect(ok.role).toMatchObject({ label: "Reader", version: 2 });
  });

  test("a role of another organization is not found", async () => {
    const ownerWs = await workspaceOf(owner.id);
    const foreign = await roleIdFor(otherOrg.id, "viewer");
    const refused = await failure(updateOrganizationRole({ body: { roleId: foreign, expectedVersion: 1, label: "Mine" }, requestId: "r", workspace: ownerWs }));
    expect(refused).toMatchObject({ status: 404, payload: { error: "role_not_found" } });
  });

  test("a project role holds project actions only; custom roles are deleted only when unused", async () => {
    const ownerWs = await workspaceOf(owner.id);
    const bad = await failure(
      createOrganizationRole({ body: { scope: "project", key: "ops", label: "Ops", actions: ["organization.billing.manage"] }, requestId: "r", workspace: ownerWs }),
    );
    expect(bad.status).toBe(400);
    const { role } = await createOrganizationRole({
      body: { scope: "organization", key: "support", label: "Support", actions: ["project.read"] },
      requestId: "r",
      workspace: ownerWs,
    });
    const taken = await failure(
      createOrganizationRole({ body: { scope: "organization", key: "support", label: "Support 2", actions: [] }, requestId: "r", workspace: ownerWs }),
    );
    expect(taken).toMatchObject({ status: 409, payload: { error: "role_key_taken" } });
    await db.update(schema.organizationMemberships).set({ roleId: role.id }).where(eq(schema.organizationMemberships.userId, late.id));
    const inUse = await failure(deleteOrganizationRole({ body: { roleId: role.id, expectedVersion: 1 }, requestId: "r", workspace: ownerWs }));
    expect(inUse).toMatchObject({ status: 409, payload: { error: "role_in_use" } });
    await db.update(schema.organizationMemberships).set({ roleId: await roleIdFor(org.id, "viewer") }).where(eq(schema.organizationMemberships.userId, late.id));
    expect(await deleteOrganizationRole({ body: { roleId: role.id, expectedVersion: 1 }, requestId: "r", workspace: ownerWs })).toEqual({ deleted: true });
    const defaultRole = await failure(
      deleteOrganizationRole({ body: { roleId: await roleIdFor(org.id, "billing"), expectedVersion: 1 }, requestId: "r", workspace: ownerWs }),
    );
    expect(defaultRole).toMatchObject({ status: 403, payload: { error: "default_role_not_deletable" } });
  });
});
