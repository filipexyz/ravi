import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { setConsoleEventConsumersForTests } from "@/server/console/events";
import { roleIdFor } from "@/server/console/authorization/test-helpers";
import { db, schema } from "@/server/db";

import { moveAdminProject, projectMoveProjectScopedTables } from "./projects";

// Moving a project to another organization emits `project.moved` inside the move's own transaction, so each module
// that keeps rows for the project moves them with it and adds its counts to the report. Runs only with
// PROJECTS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database, with fake consumers: what the
// real ones move is tested in their modules. It creates and deletes its own fixtures.
const url = process.env.PROJECTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = { id: randomUUID(), slug: `move-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `move-b-${suffix}` };
const projectIds: string[] = [];

async function newProject(label: string) {
  const id = randomUUID();
  projectIds.push(id);
  await db.insert(schema.projects).values({ id, organizationId: orgA.id, slug: `${label}-${suffix}`, name: label });
  return id;
}

const move = (projectId: string, target = orgB.id) =>
  moveAdminProject({
    body: { projectRef: projectId, reason: "test move", sourceOrganizationRef: orgA.id, targetOrganizationRef: target },
    requestId: `req-${randomUUID()}`,
  });

async function moved(projectId: string) {
  const result = await move(projectId);
  if (result.status !== "moved") throw new Error(`the move did not happen: ${JSON.stringify(result)}`);
  return result;
}

const projectRow = async (id: string) => (await db.select().from(schema.projects).where(eq(schema.projects.id, id)))[0]!;

describeDb("moving a project", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA.id, slug: orgA.slug, name: "Org A" },
      { id: orgB.id, slug: orgB.slug, name: "Org B" },
    ]);
  });

  afterEach(() => setConsoleEventConsumersForTests(null));

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, projectIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA.id, orgB.id]));
  });

  test("leaves organization teams behind on transfer", async () => {
    const projectId = await newProject("teams");
    const [team] = await db.insert(schema.organizationTeams).values({ organizationId: orgA.id, name: "Source" }).returning();
    await db.insert(schema.projectTeams).values({ projectId, teamId: team!.id, organizationId: orgA.id });
    await moved(projectId);
    expect(await db.select().from(schema.projectTeams).where(eq(schema.projectTeams.projectId, projectId))).toEqual([]);
    expect(await db.select().from(schema.organizationTeams).where(eq(schema.organizationTeams.id, team!.id))).toHaveLength(1);
  });

  test("tells the modules which project moved and between which organizations, and reports the counts they add", async () => {
    const projectId = await newProject("report");
    const seen: unknown[] = [];
    setConsoleEventConsumersForTests({
      "project.moved": [
        async (event) => {
          seen.push({ projectId: event.projectId, source: event.sourceOrganizationId, target: event.targetOrganizationId });
          event.rowCounts["module_table"] = 3;
        },
      ],
    });
    const result = await moved(projectId);
    expect(seen).toEqual([{ projectId, source: orgA.id, target: orgB.id }]);
    expect(result.rowCounts["module_table"]).toBe(3);
    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, projectId), eq(schema.auditEvents.action, "admin.project.transferred_out")));
    expect(audit?.metadataJson).toMatchObject({ rowCounts: { module_table: 3 } });
  });

  test("a consumer that throws undoes the move, and what an earlier consumer wrote through the executor", async () => {
    const projectId = await newProject("rollback");
    // A row the move itself does not lock: written through the transaction, it is undone; written outside it, it stays.
    const witnessId = await newProject("witness");
    setConsoleEventConsumersForTests({
      "project.moved": [
        async (event) => {
          await event.executor.update(schema.projects).set({ description: "written by a consumer" }).where(eq(schema.projects.id, witnessId));
        },
        async () => {
          throw new Error("consumer failed");
        },
      ],
    });
    await expect(move(projectId)).rejects.toThrow("consumer failed");
    expect((await projectRow(projectId)).organizationId).toBe(orgA.id);
    expect((await projectRow(witnessId)).description).toBeNull();
  });

  test("with no consumer, the distribution without the cloud modules, the move succeeds and reports the core's tables only", async () => {
    const projectId = await newProject("open");
    setConsoleEventConsumersForTests({});
    const result = await moved(projectId);
    expect(Object.keys(result.rowCounts).sort()).toEqual([...projectMoveProjectScopedTables].sort());
    expect((await projectRow(projectId)).organizationId).toBe(orgB.id);
  });

  test("project memberships move to the target organization's project role of the same key", async () => {
    const projectId = await newProject("roles");
    const member = { id: randomUUID(), primaryEmail: `move-member-${suffix}@example.test` };
    await db.insert(schema.users).values(member);
    try {
      await db.insert(schema.projectMemberships).values({ projectId, userId: member.id, roleId: await roleIdFor(orgA.id, "project_admin", "project") });
      setConsoleEventConsumersForTests({});
      await moved(projectId);
      const [row] = await db.select().from(schema.projectMemberships).where(eq(schema.projectMemberships.projectId, projectId));
      expect(row?.roleId).toBe(await roleIdFor(orgB.id, "project_admin", "project"));
    } finally {
      await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.userId, member.id));
      await db.delete(schema.users).where(eq(schema.users.id, member.id));
    }
  });

  test("a project role the target organization lacks blocks the move; nothing changes", async () => {
    const projectId = await newProject("custom");
    const member = { id: randomUUID(), primaryEmail: `move-custom-${suffix}@example.test` };
    await db.insert(schema.users).values(member);
    const [custom] = await db
      .insert(schema.organizationRoles)
      .values({ organizationId: orgA.id, scope: "project", key: `ops-${suffix}`, label: "Ops", actions: ["project.read"] })
      .returning();
    try {
      await db.insert(schema.projectMemberships).values({ projectId, userId: member.id, roleId: custom!.id });
      setConsoleEventConsumersForTests({});
      const result = await move(projectId);
      expect(result).toMatchObject({ status: "blocked", code: "project_role_missing_in_target" });
      expect((await projectRow(projectId)).organizationId).toBe(orgA.id);
    } finally {
      await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.userId, member.id));
      await db.delete(schema.users).where(eq(schema.users.id, member.id));
    }
  });

  test("the database refuses a moved project that keeps roles of the old organization", async () => {
    const projectId = await newProject("raw");
    const member = { id: randomUUID(), primaryEmail: `move-raw-${suffix}@example.test` };
    await db.insert(schema.users).values(member);
    try {
      await db.insert(schema.projectMemberships).values({ projectId, userId: member.id, roleId: await roleIdFor(orgA.id, "viewer", "project") });
      const error = await db
        .transaction(async (tx) => {
          await tx.update(schema.projects).set({ organizationId: orgB.id }).where(eq(schema.projects.id, projectId));
        })
        .then(() => null, (caught: unknown) => caught);
      expect(error).toBeTruthy();
      expect((await projectRow(projectId)).organizationId).toBe(orgA.id);
    } finally {
      await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.userId, member.id));
      await db.delete(schema.users).where(eq(schema.users.id, member.id));
    }
  });

  test("a move that does not happen sends no event", async () => {
    const projectId = await newProject("same");
    let calls = 0;
    setConsoleEventConsumersForTests({
      "project.moved": [
        async () => {
          calls += 1;
        },
      ],
    });
    const result = await move(projectId, orgA.id);
    expect(result.status).toBe("unchanged");
    expect(calls).toBe(0);
  });
});
