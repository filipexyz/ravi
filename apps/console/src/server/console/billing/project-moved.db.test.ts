import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { moveAdminProject } from "@/server/admin/projects";
import { db, schema } from "@/server/db";

// The quota usage of a project follows it when an admin moves it to another organization (`project.moved`, consumed
// by the billing module through the cloud composition root). Runs only with BILLING_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.BILLING_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = { id: randomUUID(), slug: `quota-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `quota-b-${suffix}` };
const moving = randomUUID();
const staying = randomUUID();

const usage = (projectId: string, key: string, organizationId = orgA.id) => ({
  organizationId,
  projectId,
  key,
  windowStart: new Date("2001-01-01T00:00:00Z"),
  windowEnd: new Date("2001-02-01T00:00:00Z"),
});

const keyOrg = async (key: string) =>
  (await db.select({ organizationId: schema.quotaUsage.organizationId }).from(schema.quotaUsage).where(eq(schema.quotaUsage.key, key)))[0]?.organizationId;

describeDb("the quota usage of a moved project", () => {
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

  test("moves with the project, the quota of other projects stays, and the move reports the count", async () => {
    await db.insert(schema.quotaUsage).values([
      usage(moving, `moving-${suffix}`),
      usage(staying, `staying-${suffix}`),
      // A row of the project that is already in the target organization is not the move's to count.
      usage(moving, `preowned-${suffix}`, orgB.id),
    ]);
    const result = await moveAdminProject({
      body: { projectRef: moving, reason: "test move", sourceOrganizationRef: orgA.id, targetOrganizationRef: orgB.id },
      requestId: `req-${randomUUID()}`,
    });
    if (result.status !== "moved") throw new Error("the move did not happen");
    expect(await keyOrg(`moving-${suffix}`)).toBe(orgB.id);
    expect(await keyOrg(`staying-${suffix}`)).toBe(orgA.id);
    expect(await keyOrg(`preowned-${suffix}`)).toBe(orgB.id);
    expect(result.rowCounts["quota_usage"]).toBe(1);
    const [audit] = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.targetId, moving), eq(schema.auditEvents.action, "admin.project.transferred_out")));
    expect(audit?.metadataJson).toMatchObject({ rowCounts: { quota_usage: 1 } });
  });
});
