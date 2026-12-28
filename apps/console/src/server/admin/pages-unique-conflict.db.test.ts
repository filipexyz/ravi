import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { createAdminPageSite, moveAdminPageSite } from "./pages";

// A unique violation raised while an admin creates or moves a Pages site is the admin's conflict, not a server error.
// The violation reaches this code wrapped by Drizzle (the driver error is the `cause`, the wrapper's own `code` is
// null), so the check has to read the chain. Each test stops the race of two requests at the INSERT/UPDATE: another
// transaction holds the conflicting row, uncommitted, so the code's own checks do not see it. Runs only with
// PAGES_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.PAGES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `uniq-pages-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `uniq-pages-other-${suffix}` };
const targetProject = { id: randomUUID(), slug: `target-${suffix}` };
const otherProject = { id: randomUUID(), slug: `other-${suffix}` };
const freshProject = { id: randomUUID(), slug: `fresh-${suffix}` };
const movingSite = randomUUID();

const siteRow = (id: string, organizationId: string, projectId: string, slug: string, isDefault = false) => ({
  id,
  organizationId,
  projectId,
  slug,
  defaultHostname: `${slug}.servico.example.test`,
  defaultVisibility: "private" as const,
  isDefault,
  status: "active" as const,
  createdByActorType: "system" as const,
  createdByActorId: null,
  metadataJson: {},
});

describeDb("admin Pages site create and move onto a unique key", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Org" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Other org" },
    ]);
    await db.insert(schema.projects).values([
      { id: targetProject.id, organizationId: org.id, slug: targetProject.slug, name: "Target" },
      { id: otherProject.id, organizationId: otherOrg.id, slug: otherProject.slug, name: "Other" },
      { id: freshProject.id, organizationId: org.id, slug: freshProject.slug, name: "Fresh" },
    ]);
    await db.insert(schema.pageSites).values(siteRow(movingSite, otherOrg.id, otherProject.id, `moving-${suffix}`));
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.organizationId, [org.id, otherOrg.id]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [org.id, otherOrg.id]));
  });

  test("create: a slug taken by a concurrent request is answered page_site_slug_taken", async () => {
    const slug = `race-${suffix}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values(siteRow(randomUUID(), otherOrg.id, otherProject.id, slug));
      },
      () =>
        createAdminPageSite({
          body: { organizationRef: org.id, projectRef: targetProject.id, slug, reason: "test create" },
          requestId: `req-${randomUUID()}`,
        }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { status: "conflict", code: "page_site_slug_taken" } });
    const mine = await db.select().from(schema.pageSites).where(eq(schema.pageSites.projectId, targetProject.id));
    expect(mine).toEqual([]);
  });

  test("create as default: a default site taken by a concurrent request is answered target_default_site_exists, not a taken slug", async () => {
    // The loser's slug is free; what it meets is the index of the default site of the project, which is the answer the
    // check made before the INSERT gives.
    const slug = `free-default-${suffix}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values(siteRow(randomUUID(), org.id, freshProject.id, `winner-${suffix}`, true));
      },
      () =>
        createAdminPageSite({
          body: { organizationRef: org.id, projectRef: freshProject.id, slug, makeDefault: true, reason: "test create" },
          requestId: `req-${randomUUID()}`,
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { name: "AdminPagesError", message: "target_default_site_exists" } });
    expect(await db.select().from(schema.pageSites).where(eq(schema.pageSites.slug, slug))).toEqual([]);
  });

  test("move: a default site taken by a concurrent request is answered target_unique_conflict", async () => {
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values(siteRow(randomUUID(), org.id, targetProject.id, `default-${suffix}`, true));
      },
      () =>
        moveAdminPageSite({
          body: {
            siteRef: `moving-${suffix}`,
            targetOrganizationRef: org.id,
            targetProjectRef: targetProject.id,
            makeDefault: true,
            reason: "test move",
          },
          requestId: `req-${randomUUID()}`,
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { name: "AdminPagesError", message: "target_unique_conflict" } });
    const [site] = await db.select().from(schema.pageSites).where(eq(schema.pageSites.id, movingSite));
    expect(site?.organizationId).toBe(otherOrg.id);
  });
});
