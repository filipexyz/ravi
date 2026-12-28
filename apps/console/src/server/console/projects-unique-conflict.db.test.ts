import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { createProject } from "./projects";
import { projectOwnedPagesSlug } from "./pages/project-owned";
import { testRole } from "@/server/console/authorization/test-helpers";

// Two requests that create a project with the same slug both pass the "is it taken?" read; the loser's INSERT meets the
// unique index. That is `409 slug_unavailable` (and an audit line), not a server error. The violation reaches this code
// wrapped by Drizzle (the driver error is the `cause`, the wrapper's own `code` is null), so the check has to read the
// chain. The test stops the race at the INSERT: another transaction holds the same slug, uncommitted. Runs only with
// CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `uniq-proj-${suffix}` };
const user = { id: randomUUID(), email: `uniq-proj-${suffix}@example.test` };

describeDb("creating a project with a slug a concurrent request just took", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: "Org" });
    await db.insert(schema.users).values({ id: user.id, primaryEmail: user.email });
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
  });

  test("answers 409 slug_unavailable, audits the rejection and leaves no project of its own", async () => {
    const slug = `race-${suffix}`;
    const requestId = `req-${randomUUID()}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.projects).values({ organizationId: org.id, slug, name: "Taken first" });
      },
      () =>
        createProject({
          body: { name: "Race", slug, defaultVisibility: "private", createDefaultPageSite: false },
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id, slug: org.slug }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
    const projects = await db.select().from(schema.projects).where(and(eq(schema.projects.organizationId, org.id), eq(schema.projects.slug, slug)));
    expect(projects.map((project) => project.name)).toEqual(["Taken first"]);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "slug.rejected"), eq(schema.auditEvents.requestId, requestId)));
    expect(audits).toHaveLength(1);
  });

  test("the Pages slug of the project taken by a concurrent request is audited as a Pages rejection, with its own slug", async () => {
    // `createDefaultPageSite` gives the project a Pages site whose slug derives from the project's. The loser's project slug is
    // free; what it meets is the slug of the Pages site. The check made before the INSERT audits that case in the `page_site`
    // namespace with the Pages slug; so does this one, not the `project` namespace with a slug nobody took.
    const projectSlug = `pg-${suffix}`;
    const pagesSlug = projectOwnedPagesSlug({ organizationSlug: org.slug, projectSlug });
    const requestId = `req-${randomUUID()}`;
    const holderProject = randomUUID();
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.projects).values({ id: holderProject, organizationId: org.id, slug: `holder-${suffix}`, name: "Holder" });
        await tx.insert(schema.pageSites).values({
          organizationId: org.id,
          projectId: holderProject,
          slug: pagesSlug,
          defaultHostname: `${pagesSlug}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: false,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createProject({
          body: { name: "Pages race", slug: projectSlug, defaultVisibility: "private", createDefaultPageSite: true },
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id, slug: org.slug }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
    expect(await db.select().from(schema.projects).where(and(eq(schema.projects.organizationId, org.id), eq(schema.projects.slug, projectSlug)))).toEqual([]);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "slug.rejected"), eq(schema.auditEvents.requestId, requestId)));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadataJson).toMatchObject({ namespace: "page_site", attemptedNormalizedSlug: pagesSlug });
  });
});
