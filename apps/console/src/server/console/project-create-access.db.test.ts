import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { ConsoleApiError } from "./api-error";
import { loadRole } from "./authorization/roles";
import { roleIdFor } from "./authorization/test-helpers";
import { createProject } from "./projects";

// With roles as rows an owner can take `project.read` away from the roles a creator holds. Creating a project the
// creator could not open is refused before anything is written: no project, no taken slug.
// Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) on a migrated database.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `create-access-${suffix}` };
const user = { id: randomUUID(), primaryEmail: `creator-${suffix}@example.test` };

describeDb("project creation and the creator's read access", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: "Create access" });
    await db.insert(schema.users).values(user);
    // An organization role that creates projects but reads none, and a developer project role that reads nothing.
    const [creator] = await db
      .insert(schema.organizationRoles)
      .values({ organizationId: org.id, scope: "organization", key: "creator", label: "Creator", actions: ["organization.projects.create"] })
      .returning();
    await db
      .update(schema.organizationRoles)
      .set({ actions: ["project.write"] })
      .where(eq(schema.organizationRoles.id, await roleIdFor(org.id, "developer", "project")));
    await db.insert(schema.organizationMemberships).values({ organizationId: org.id, userId: user.id, roleId: creator!.id, status: "active" });
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
  });

  test("refused before anything is written when neither role would read the project", async () => {
    const [membership] = await db.select().from(schema.organizationMemberships).where(eq(schema.organizationMemberships.userId, user.id));
    const role = (await loadRole(membership!.roleId))!;
    const slug = `unread-${suffix}`;
    const error = await createProject({
      body: { name: "Unread", slug, defaultVisibility: "private", createDefaultPageSite: false },
      requestId: `req-${suffix}`,
      workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id, slug: org.slug }, membership: { role } },
    }).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(ConsoleApiError);
    expect((error as ConsoleApiError).payload.error).toBe("creator_cannot_read_project");
    const rows = await db.select().from(schema.projects).where(and(eq(schema.projects.organizationId, org.id), eq(schema.projects.slug, slug)));
    expect(rows).toEqual([]);
  });
});
