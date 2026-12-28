import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, getTableName, inArray } from "drizzle-orm";

import { moveAdminProject } from "@/server/admin/projects";
import { db, schema } from "@/server/db";

import { MANAGED_RUNTIME_PROJECT_TABLES } from "./managed-runtime-module";

// What the managed runtime keeps for a project (instances, leases, sessions, execution harnesses, their apps and tool
// projections) follows it when an admin moves it to another organization (`project.moved`, consumed by the managed runtime
// module through the cloud composition root, which these tests go through). Runs only with MANAGED_RUNTIME_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.MANAGED_RUNTIME_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = { id: randomUUID(), slug: `runtime-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `runtime-b-${suffix}` };
const orgC = { id: randomUUID(), slug: `runtime-c-${suffix}` };
const moving = randomUUID();
const staying = randomUUID();
const clashing = randomUUID();
const imageDigest = `sha256:${suffix}`;
let imageId = "";

/** One row in each of the six tables, for a project in an organization; `tag` keeps the unique columns apart. */
async function seed(organizationId: string, projectId: string, tag: string, harnessSlug = `harness-${tag}`) {
  const [instance] = await db
    .insert(schema.managedRuntimeInstances)
    .values({ organizationId, projectId, displayName: `instance-${tag}`, placementClass: "cloud" })
    .returning({ id: schema.managedRuntimeInstances.id });
  await db.insert(schema.runtimeLeases).values({
    organizationId,
    projectId,
    runtimeProvider: "codex",
    imageId,
    leaseTokenHash: `lease-${tag}-${suffix}`,
    leaseExpiresAt: new Date("2030-01-01T00:00:00Z"),
  });
  await db.insert(schema.managedRuntimeSessions).values({ organizationId, projectId, instanceId: instance!.id, runtimeProvider: "codex" });
  const [harness] = await db
    .insert(schema.managedExecutionHarnesses)
    .values({ organizationId, projectId, slug: harnessSlug, displayName: `Harness ${tag}`, harnessHash: `hash-${tag}-${suffix}` })
    .returning({ id: schema.managedExecutionHarnesses.id });
  const [app] = await db
    .insert(schema.managedExecutionHarnessApps)
    .values({ organizationId, projectId, harnessId: harness!.id, appId: `app-${tag}`, appVersion: "1", manifestHash: `manifest-${tag}-${suffix}` })
    .returning({ id: schema.managedExecutionHarnessApps.id });
  await db.insert(schema.managedExecutionToolProjections).values({
    organizationId,
    projectId,
    harnessId: harness!.id,
    harnessAppId: app!.id,
    appId: `app-${tag}`,
    operationId: "operation",
    toolId: `tool-${tag}`,
    toolName: "tool",
    interfaceName: "interface",
  });
}

/** The organizations of the rows a project has in a table. */
const organizationsOf = async (table: (typeof MANAGED_RUNTIME_PROJECT_TABLES)[number], projectId: string) =>
  (await db.select({ organizationId: table.organizationId }).from(table).where(eq(table.projectId, projectId))).map((row) => row.organizationId);

const move = (projectRef: string, source: { id: string }, target: { id: string }) =>
  moveAdminProject({
    body: { projectRef, reason: "test move", sourceOrganizationRef: source.id, targetOrganizationRef: target.id },
    requestId: `req-${randomUUID()}`,
  });

describeDb("the managed runtime rows of a moved project", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA.id, slug: orgA.slug, name: "Org A" },
      { id: orgB.id, slug: orgB.slug, name: "Org B" },
      { id: orgC.id, slug: orgC.slug, name: "Org C" },
    ]);
    await db.insert(schema.projects).values([
      { id: moving, organizationId: orgA.id, slug: `moving-${suffix}`, name: "Moving" },
      { id: staying, organizationId: orgA.id, slug: `staying-${suffix}`, name: "Staying" },
      { id: clashing, organizationId: orgC.id, slug: `clashing-${suffix}`, name: "Clashing" },
    ]);
    const [image] = await db
      .insert(schema.runtimeImages)
      .values({ name: `image-${suffix}`, version: "1", architecture: "x86_64", baseOs: "linux", kernelRef: "kernel", rootfsRef: "rootfs", digest: imageDigest })
      .returning({ id: schema.runtimeImages.id });
    imageId = image!.id;
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, [moving, staying, clashing]));
    // The rows go with their organizations (on delete cascade); the leases' image is restricted, so it goes last.
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA.id, orgB.id, orgC.id]));
    await db.delete(schema.runtimeImages).where(eq(schema.runtimeImages.digest, imageDigest));
  });

  test("the rows of the project follow it in each of the six tables, the rows of other projects stay, and the move reports each count", async () => {
    await seed(orgA.id, moving, "moving");
    await seed(orgA.id, staying, "staying");
    // A row of the project that is already in the target organization is not the move's to count.
    await seed(orgB.id, moving, "preowned");

    const result = await move(moving, orgA, orgB);
    if (result.status !== "moved") throw new Error(`the move did not happen: ${JSON.stringify(result)}`);

    expect(MANAGED_RUNTIME_PROJECT_TABLES.map((table) => getTableName(table))).toEqual([
      "managed_runtime_instances",
      "runtime_leases",
      "managed_runtime_sessions",
      "managed_execution_harnesses",
      "managed_execution_harness_apps",
      "managed_execution_tool_projections",
    ]);
    for (const table of MANAGED_RUNTIME_PROJECT_TABLES) {
      const name = getTableName(table);
      expect({ name, moved: await organizationsOf(table, moving) }).toEqual({ name, moved: [orgB.id, orgB.id] });
      expect({ name, staying: await organizationsOf(table, staying) }).toEqual({ name, staying: [orgA.id] });
      expect({ name, counted: result.rowCounts[name] }).toEqual({ name, counted: 1 });
    }
    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, moving), eq(schema.auditEvents.action, "admin.project.transferred_out")));
    expect(audit?.metadataJson).toMatchObject({
      rowCounts: {
        managed_runtime_instances: 1,
        runtime_leases: 1,
        managed_runtime_sessions: 1,
        managed_execution_harnesses: 1,
        managed_execution_harness_apps: 1,
        managed_execution_tool_projections: 1,
      },
    });
  });

  test("a harness of the target organization with the same slug stops the move, and what the module moved before it is undone", async () => {
    // The unique violation arrives wrapped by Drizzle and the move answers it as the admin's conflict, not a server error. The
    // instances, leases and sessions are updated before the harnesses, in the same transaction, so they must not stay moved.
    await seed(orgC.id, clashing, "clashing", `shared-${suffix}`);
    await db.insert(schema.managedExecutionHarnesses).values({
      organizationId: orgB.id,
      projectId: null,
      slug: `shared-${suffix}`,
      displayName: "Already in the target",
      harnessHash: `hash-shared-${suffix}`,
    });
    await expect(move(clashing, orgC, orgB)).rejects.toMatchObject({ name: "AdminProjectsError", message: "target_unique_conflict" });
    const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, clashing));
    expect(project?.organizationId).toBe(orgC.id);
    for (const table of MANAGED_RUNTIME_PROJECT_TABLES) {
      const name = getTableName(table);
      expect({ name, organizations: await organizationsOf(table, clashing) }).toEqual({ name, organizations: [orgC.id] });
    }
  });
});
