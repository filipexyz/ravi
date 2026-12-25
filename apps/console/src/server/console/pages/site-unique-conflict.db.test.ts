import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import { runAgainstHeldConflict } from "@/server/db/unique-conflict.test-helpers";

import { createPageSite } from "../pages";
import { testRole } from "@/server/console/authorization/test-helpers";

// Two requests that create a Pages site with the same slug both pass the "is it taken?" read; the loser's INSERT meets the
// unique index. That is `409 slug_unavailable` (and an audit line), not a server error. The violation reaches this code
// wrapped by Drizzle (the driver error is the `cause`, the wrapper's own `code` is null), so the check has to read the
// chain. The test stops the race at the INSERT: another transaction holds the same slug, uncommitted. Runs only with
// PAGES_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.PAGES_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `uniq-site-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `uniq-site-other-${suffix}` };
const project = { id: randomUUID(), slug: `site-${suffix}` };
const defaultProject = { id: randomUUID(), slug: `site-default-${suffix}` };
const shipProject = { id: randomUUID(), slug: `site-ship-${suffix}` };
const plainProject = { id: randomUUID(), slug: `site-plain-${suffix}` };
const otherProject = { id: randomUUID(), slug: `site-other-${suffix}` };
const user = { id: randomUUID(), email: `uniq-site-${suffix}@example.test` };

describeDb("creating a Pages site with a slug a concurrent request just took", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Org" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Other org" },
    ]);
    await db.insert(schema.users).values({ id: user.id, primaryEmail: user.email });
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: org.id, slug: project.slug, name: "Project" },
      { id: defaultProject.id, organizationId: org.id, slug: defaultProject.slug, name: "Default project" },
      { id: shipProject.id, organizationId: org.id, slug: shipProject.slug, name: "Ship project" },
      { id: plainProject.id, organizationId: org.id, slug: plainProject.slug, name: "Plain project" },
      { id: otherProject.id, organizationId: otherOrg.id, slug: otherProject.slug, name: "Other project" },
    ]);
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, otherOrg.id));
    await db.delete(schema.users).where(eq(schema.users.id, user.id));
  });

  test("answers 409 slug_unavailable, audits the rejection and creates no site of its own", async () => {
    const slug = `race-${suffix}`;
    const requestId = `req-${randomUUID()}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values({
          organizationId: otherOrg.id,
          projectId: otherProject.id,
          slug,
          defaultHostname: `${slug}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: false,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createPageSite({
          input: { slug },
          projectRef: project.id,
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
    expect(await db.select().from(schema.pageSites).where(eq(schema.pageSites.projectId, project.id))).toEqual([]);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "slug.rejected"), eq(schema.auditEvents.requestId, requestId)));
    expect(audits).toHaveLength(1);
  });

  test("a default site taken by a concurrent request is returned, not answered as a taken slug", async () => {
    // Two first `pages ship` of one project both ask for its default site. The loser's INSERT meets the index of the default
    // site (one per project), not the index of the slug: its slug is free. The sequential path of the same request returns the
    // default site that exists; so does this one, and it audits no rejection for a slug nobody took.
    const winner = randomUUID();
    const slug = `free-${suffix}`;
    const requestId = `req-${randomUUID()}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values({
          id: winner,
          organizationId: org.id,
          projectId: defaultProject.id,
          slug: `winner-${suffix}`,
          defaultHostname: `winner-${suffix}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: true,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createPageSite({
          input: { slug, isDefault: true },
          projectRef: defaultProject.id,
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { id: winner } });
    expect(await db.select().from(schema.pageSites).where(eq(schema.pageSites.slug, slug))).toEqual([]);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "slug.rejected"), eq(schema.auditEvents.requestId, requestId)));
    expect(audits).toEqual([]);
  });

  test("two first ships of a project with the same slug: the loser gets the default site of the winner, not a taken slug", async () => {
    // `pages ship` asks for the default site of the project with the slug derived from the project's. Two of them at once
    // ask for the same slug AND the same default site, so the loser's INSERT can meet either index: the slug's or the
    // default site's. Both mean the winner just created what the loser asked for, and the sequential path of the same request
    // returns the default site that exists, whatever the slug: so does this one, with no rejection audited.
    const winner = randomUUID();
    const slug = `ship-${suffix}`;
    const requestId = `req-${randomUUID()}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values({
          id: winner,
          organizationId: org.id,
          projectId: shipProject.id,
          slug,
          defaultHostname: `${slug}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: true,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createPageSite({
          input: { slug, isDefault: true },
          projectRef: shipProject.id,
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "fulfilled", value: { id: winner, slug } });
    expect(await db.select().from(schema.pageSites).where(eq(schema.pageSites.slug, slug))).toHaveLength(1);
    const audits = await db
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "slug.rejected"), eq(schema.auditEvents.requestId, requestId)));
    expect(audits).toEqual([]);
  });

  test("with no default site yet, a taken slug asked for as the default site is still a taken slug", async () => {
    // The default-site answer must not swallow the real slug conflict: a slug held by a site of another project, asked for
    // as the default site of a project that has none yet, is still rejected as taken.
    const slug = `taken-${suffix}`;
    const requestId = `req-${randomUUID()}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values({
          organizationId: otherOrg.id,
          projectId: otherProject.id,
          slug,
          defaultHostname: `${slug}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: false,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createPageSite({
          input: { slug, isDefault: true },
          projectRef: project.id,
          requestId,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
  });

  test("a request that is not for the default site gets a taken slug, even when the project already has a default site", async () => {
    // The shortcut to the default site belongs to the request that asked for it. A request for any other site of the project
    // that meets a taken slug is rejected as before, whatever the project already has.
    await db.insert(schema.pageSites).values({
      organizationId: org.id,
      projectId: plainProject.id,
      slug: `plain-default-${suffix}`,
      defaultHostname: `plain-default-${suffix}.servico.example.test`,
      defaultVisibility: "private",
      isDefault: true,
      status: "active",
      createdByActorType: "system",
      createdByActorId: null,
      metadataJson: {},
    });
    const slug = `taken-plain-${suffix}`;
    const settled = await runAgainstHeldConflict(
      async (tx) => {
        await tx.insert(schema.pageSites).values({
          organizationId: otherOrg.id,
          projectId: otherProject.id,
          slug,
          defaultHostname: `${slug}.servico.example.test`,
          defaultVisibility: "private",
          isDefault: false,
          status: "active",
          createdByActorType: "system",
          createdByActorId: null,
          metadataJson: {},
        });
      },
      () =>
        createPageSite({
          input: { slug, isDefault: false },
          projectRef: plainProject.id,
          requestId: `req-${randomUUID()}`,
          workspace: { mode: "oidc", user: { id: user.id }, organization: { id: org.id }, membership: { role: testRole("owner") } },
        }),
    );

    expect(settled).toMatchObject({ status: "rejected", reason: { status: 409, payload: { error: "slug_unavailable" } } });
  });
});
