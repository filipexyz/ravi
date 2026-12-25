import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { moveAdminProject } from "./projects";

// A unique violation raised while the rows of a project move to the other organization is the admin's conflict
// (400 `target_unique_conflict`), not a server error. The violation reaches this code wrapped by Drizzle (the driver
// error is the `cause`, the wrapper's own `code` is null), so the check has to read the chain. Runs only with
// PROJECTS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.PROJECTS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = { id: randomUUID(), slug: `uniq-move-a-${suffix}` };
const orgB = { id: randomUUID(), slug: `uniq-move-b-${suffix}` };
const project = randomUUID();
const indexKey = `uniq-${suffix}`;

describeDb("moving a project onto a unique key of the target organization", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA.id, slug: orgA.slug, name: "Org A" },
      { id: orgB.id, slug: orgB.slug, name: "Org B" },
    ]);
    await db.insert(schema.projects).values({ id: project, organizationId: orgA.id, slug: `moving-${suffix}`, name: "Moving" });
    // `knowledge_indexes` is unique per (organization, key): the project's index takes the key of one the target already has.
    await db.insert(schema.knowledgeIndexes).values([
      { organizationId: orgA.id, projectId: project, key: indexKey, label: "Mine", backend: "pgvector" },
      { organizationId: orgB.id, projectId: null, key: indexKey, label: "Theirs", backend: "pgvector" },
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.targetId, project));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgA.id, orgB.id]));
  });

  test("answers target_unique_conflict, and the project stays where it was", async () => {
    const outcome = await moveAdminProject({
      body: { projectRef: project, reason: "test move", sourceOrganizationRef: orgA.id, targetOrganizationRef: orgB.id },
      requestId: `req-${randomUUID()}`,
    }).then(
      () => "moved" as const,
      (error: unknown) => error,
    );

    expect(outcome).toMatchObject({ name: "AdminProjectsError", message: "target_unique_conflict" });
    const [row] = await db.select().from(schema.projects).where(eq(schema.projects.id, project));
    expect(row?.organizationId).toBe(orgA.id);
  });
});
