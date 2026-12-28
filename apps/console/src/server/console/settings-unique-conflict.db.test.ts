import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { updateSettings } from "./settings";
import type { ConsoleWorkspace } from "./workspace";
import { testRole } from "@/server/console/authorization/test-helpers";

// Two requests that rename to the same slug both pass the "is it taken?" read; the loser's UPDATE meets the unique index.
// That is `409 slug_unavailable`, not a server error. The violation reaches this code wrapped by Drizzle (the driver error
// is the `cause`, the wrapper's own `code` is null), so the check has to read the chain. Each test stops the race at the
// UPDATE: another transaction holds the same slug, uncommitted. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL)
// pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `uniq-set-${suffix}`, name: "Settings org" };
const project = { id: randomUUID(), slug: `proj-${suffix}`, name: "Settings project" };
const user = { id: randomUUID(), email: `uniq-set-${suffix}@example.test` };

// The part of the workspace these functions read; the rest of ConsoleWorkspace is not touched on this path.
const workspace = {
  mode: "oidc",
  user: { id: user.id },
  organization: { id: org.id, slug: org.slug, name: org.name },
  membership: { role: testRole("owner") },
} as unknown as ConsoleWorkspace;

describeDb("renaming settings to a slug a concurrent request just took", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: org.name });
    await db.insert(schema.users).values({ id: user.id, primaryEmail: user.email });
    await db.insert(schema.projects).values({ id: project.id, organizationId: org.id, slug: project.slug, name: project.name });
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
  });

  test("organization slug: answers 409 slug_unavailable and keeps the old slug", async () => {
    const slug = `neworg-${suffix}`;
    const other = { id: randomUUID() };
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.organizations).values({ id: other.id, slug, name: "Took it first" });
      },
      () => updateSettings({ body: { scope: "org", name: org.name, slug }, requestId: `req-${randomUUID()}`, workspace }),
    );

    try {
      expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
      const [row] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, org.id));
      expect(row?.slug).toBe(org.slug);
    } finally {
      await db.delete(schema.organizations).where(inArray(schema.organizations.id, [other.id]));
    }
  });

  test("project slug: answers 409 slug_unavailable and keeps the old slug", async () => {
    const slug = `renamed-${suffix}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.projects).values({ organizationId: org.id, slug, name: "Took it first" });
      },
      () => updateSettings({ body: { scope: "project", projectId: project.id, name: project.name, slug }, requestId: `req-${randomUUID()}`, workspace }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
    const [row] = await db.select().from(schema.projects).where(eq(schema.projects.id, project.id));
    expect(row?.slug).toBe(project.slug);
  });
});
