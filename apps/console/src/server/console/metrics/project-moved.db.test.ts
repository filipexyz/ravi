import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { moveAdminProject } from "@/server/admin/projects";
import { db, schema } from "@/server/db";

// The usage rollups of a project follow it when an admin moves it to another organization (`project.moved`, consumed
// by the metrics module through the cloud composition root). Runs only with METRICS_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.METRICS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = { id: randomUUID(), slug: `rollups-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `rollups-b-${suffix}` };
const moving = randomUUID();
const staying = randomUUID();

const rollup = (organizationId: string, projectId: string | null, dimensionHash: string) => ({
  organizationId,
  projectId,
  metricKey: "pages.requests.public",
  interval: "day",
  windowStart: new Date("2001-01-05T00:00:00Z"),
  windowEnd: new Date("2001-01-06T00:00:00Z"),
  dimensionHash,
});

const move = () =>
  moveAdminProject({
    body: { projectRef: moving, reason: "test move", sourceOrganizationRef: orgA.id, targetOrganizationRef: orgB.id },
    requestId: `req-${randomUUID()}`,
  });

const rollupOrg = async (dimensionHash: string, projectId: string | null) =>
  (
    await db
      .select({ organizationId: schema.usageRollups.organizationId })
      .from(schema.usageRollups)
      .where(and(eq(schema.usageRollups.dimensionHash, dimensionHash), projectId ? eq(schema.usageRollups.projectId, projectId) : undefined))
  )[0]?.organizationId;

describeDb("the usage rollups of a moved project", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA.id, slug: orgA.slug, name: "Org A" },
      { id: orgB.id, slug: orgB.slug, name: "Org B" },
    ]);
    await db.insert(schema.projects).values([
      { id: moving, organizationId: orgA.id, slug: `moving-${suffix}`, name: "Moving" },
      { id: staying, organizationId: orgA.id, slug: `staying-${suffix}`, name: "Staying" },
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, [moving, staying]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA.id, orgB.id]));
  });

  test("move with the project, the rollups of other projects stay, and the move reports the count", async () => {
    await db.insert(schema.usageRollups).values([
      rollup(orgA.id, moving, `moving-${suffix}`),
      rollup(orgA.id, staying, `staying-${suffix}`),
      // A row of the project that is already in the target organization is not the move's to count.
      rollup(orgB.id, moving, `preowned-${suffix}`),
    ]);
    const result = await move();
    if (result.status !== "moved") throw new Error("the move did not happen");
    expect(await rollupOrg(`moving-${suffix}`, moving)).toBe(orgB.id);
    expect(await rollupOrg(`staying-${suffix}`, staying)).toBe(orgA.id);
    expect(await rollupOrg(`preowned-${suffix}`, moving)).toBe(orgB.id);
    expect(result.rowCounts["usage_rollups"]).toBe(1);
    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, moving), eq(schema.auditEvents.action, "admin.project.transferred_out")));
    expect(audit?.metadataJson).toMatchObject({ rowCounts: { usage_rollups: 1 } });
  });

  test("a rollup of the target organization with the same window stops the move, and nothing moves", async () => {
    // The unique violation arrives wrapped by Drizzle (the driver error is the `cause`, the wrapper's own `code` is null),
    // for the core's tables as for these. The move answers it as the admin's conflict, `target_unique_conflict` (400 at
    // the endpoint), not a server error, and the move is all or nothing.
    const other = randomUUID();
    const orgC = { id: randomUUID(), slug: `rollups-c-${suffix}` };
    const projectC = randomUUID();
    try {
      await db.insert(schema.organizations).values({ id: orgC.id, slug: orgC.slug, name: "Org C" });
      await db.insert(schema.projects).values({ id: projectC, organizationId: orgC.id, slug: `clash-${suffix}`, name: "Clash" });
      await db.insert(schema.usageRollups).values([rollup(orgC.id, projectC, `clash-${suffix}`), rollup(orgB.id, null, `clash-${suffix}`)]);
      await expect(
        moveAdminProject({
          body: { projectRef: projectC, reason: "test move", sourceOrganizationRef: orgC.id, targetOrganizationRef: orgB.id },
          requestId: `req-${other}`,
        }),
      ).rejects.toMatchObject({ name: "AdminProjectsError", message: "target_unique_conflict" });
      const [project] = await db.select().from(schema.projects).where(eq(schema.projects.id, projectC));
      expect(project?.organizationId).toBe(orgC.id);
      expect(await rollupOrg(`clash-${suffix}`, projectC)).toBe(orgC.id);
    } finally {
      await db.delete(schema.auditEvents).where(eq(schema.auditEvents.targetId, projectC));
      await db.delete(schema.organizations).where(eq(schema.organizations.id, orgC.id));
    }
  });
});
