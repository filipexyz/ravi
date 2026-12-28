import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { createAdminOrganization, removeAdminOrganizationMembership, upsertAdminOrganizationMembership } from "@/server/admin/organizations";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { db, schema } from "@/server/db";

// `console/pages/live-views`: the platform admin's removal and role change revoke the person's Pages sessions in
// the same transaction and tell the Pages Worker afterwards, like the organization's own member routes do
// (`console/pages/live-revoke.db.test.ts`). It lives with the platform module because that module owns
// `admin/organizations.ts`; the open distribution does not carry either. Runs only with PLATFORM_TEST_DATABASE_URL.
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `adm-live-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `adm-live-other-${suffix}` };
const project = { id: randomUUID(), slug: `adm-live-p-${suffix}` };
const otherProject = { id: randomUUID(), slug: `adm-live-o-${suffix}` };
const site = randomUUID();
const otherSite = randomUUID();
const leaver = { id: randomUUID(), email: `adm-live-leaver-${suffix}@example.test` };

const live = (userId: string) => ({ type: "user.revoked", userId });

describeDb("platform admin takes access away: sessions revoked and the Worker told (db)", () => {
  const realFetch = globalThis.fetch;
  const savedEnv = { origin: process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN, token: process.env.RAVI_PAGES_CONTROL_TOKEN };
  let posted: Array<Record<string, unknown>> = [];

  const fakeFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    posted.push(JSON.parse(String(init?.body ?? "{}")));
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  async function seedSessions() {
    await db.delete(schema.pagesSessions).where(eq(schema.pagesSessions.userId, leaver.id));
    const session = (organizationId: string, projectId: string, siteId: string) => ({
      sessionTokenHash: `hash-${randomUUID()}`,
      organizationId,
      projectId,
      siteId,
      userId: leaver.id,
      status: "active" as const,
      issuedForHost: `${siteId}.pages.example.test`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(schema.pagesSessions).values([session(org.id, project.id, site), session(otherOrg.id, otherProject.id, otherSite)]);
  }

  const statuses = async (organizationId: string) =>
    (await db.select({ status: schema.pagesSessions.status }).from(schema.pagesSessions).where(and(eq(schema.pagesSessions.userId, leaver.id), eq(schema.pagesSessions.organizationId, organizationId)))).map((row) => row.status);

  beforeAll(async () => {
    process.env.RAVI_PAGES_CONTROL_TOKEN = "adm-live-token";
    await db.insert(schema.users).values({ id: leaver.id, primaryEmail: leaver.email, displayName: "adm-live-leaver" });
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Admin live" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Admin live other" },
    ]);
    await db.insert(schema.projects).values([
      { id: project.id, organizationId: org.id, slug: project.slug, name: "P" },
      { id: otherProject.id, organizationId: otherOrg.id, slug: otherProject.slug, name: "O" },
    ]);
    await db.insert(schema.pageSites).values([
      { id: site, organizationId: org.id, projectId: project.id, slug: `al-a-${suffix}`, defaultHostname: `${site}.pages.example.test` },
      { id: otherSite, organizationId: otherOrg.id, projectId: otherProject.id, slug: `al-o-${suffix}`, defaultHostname: `${otherSite}.pages.example.test` },
    ]);
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: org.id, userId: leaver.id, role: "viewer" },
        { organizationId: otherOrg.id, userId: leaver.id, role: "viewer" },
      ]),
    );
  });

  beforeEach(async () => {
    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
    globalThis.fetch = fakeFetch;
    posted = [];
    await seedSessions();
    // The membership each case starts from: an active viewer.
    await db
      .update(schema.organizationMemberships)
      .set({ status: "active", roleId: (await withRoleIds([{ organizationId: org.id, userId: leaver.id, role: "viewer" }]))[0]!.roleId })
      .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, leaver.id)));
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    if (savedEnv.origin === undefined) delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    else process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = savedEnv.origin;
    if (savedEnv.token === undefined) delete process.env.RAVI_PAGES_CONTROL_TOKEN;
    else process.env.RAVI_PAGES_CONTROL_TOKEN = savedEnv.token;
    await db.delete(schema.projects).where(inArray(schema.projects.id, [project.id, otherProject.id]));
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${org.id}::uuid, ${otherOrg.id}::uuid)`);
    await db.delete(schema.users).where(eq(schema.users.id, leaver.id));
  });

  test("the platform admin removes or re-roles a member with the same effect", async () => {
    const changed = await upsertAdminOrganizationMembership({
      body: { organizationRef: org.id, userRef: leaver.id, role: "developer", reason: "live revoke test" },
      requestId: randomUUID(),
    });
    expect(changed.status).toBe("updated");
    expect(await statuses(org.id)).toEqual(["revoked"]);
    expect(posted).toEqual([live(leaver.id)]);

    await seedSessions();
    posted = [];
    const removed = await removeAdminOrganizationMembership({
      body: { organizationRef: org.id, userRef: leaver.id, reason: "live revoke test" },
      requestId: randomUUID(),
    });
    expect(removed.status).toBe("removed");
    expect(await statuses(org.id)).toEqual(["revoked"]);
    expect(await statuses(otherOrg.id)).toEqual(["active"]);
    expect(posted).toEqual([live(leaver.id)]);
  });

  test("the same role again ends nothing: sessions stay, nobody is told, with the Worker on or off", async () => {
    const same = () =>
      upsertAdminOrganizationMembership({ body: { organizationRef: org.id, userRef: leaver.id, role: "viewer", reason: "live revoke test" }, requestId: randomUUID() });
    expect((await same()).status).toBe("updated");
    expect(await statuses(org.id)).toEqual(["active"]);
    expect(posted).toEqual([]);

    delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    expect((await same()).status).toBe("updated");
    expect(await statuses(org.id)).toEqual(["active"]);
    expect(posted).toEqual([]);
    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
  });

  test("a real role change through the admin ends the sessions even with the Worker off (the database is the line)", async () => {
    delete process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN;
    await upsertAdminOrganizationMembership({ body: { organizationRef: org.id, userRef: leaver.id, role: "developer", reason: "live revoke test" }, requestId: randomUUID() });
    expect(await statuses(org.id)).toEqual(["revoked"]);
    expect(posted).toEqual([]);
    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
  });

  test("ensuring an owner of an existing organization changes an active member's role: sessions end and the Worker is told once", async () => {
    const ensure = () => createAdminOrganization({ body: { slug: org.slug, ownerUserRef: leaver.id, reason: "live revoke test", allowReservedSlug: true }, requestId: randomUUID() });
    const promoted = await ensure();
    expect(promoted.status).toBe("exists");
    expect(await statuses(org.id)).toEqual(["revoked"]);
    expect(await statuses(otherOrg.id)).toEqual(["active"]);
    expect(posted).toEqual([live(leaver.id)]);

    // The same owner again changes nothing for them.
    await seedSessions();
    posted = [];
    await ensure();
    expect(await statuses(org.id)).toEqual(["active"]);
    expect(posted).toEqual([]);
  });

  test("ensuring an owner on a new organization ends nothing", async () => {
    const slug = `adm-live-new-${suffix}`;
    try {
      const created = await createAdminOrganization({ body: { slug, ownerUserRef: leaver.id, reason: "live revoke test", allowReservedSlug: true }, requestId: randomUUID() });
      expect(created.status).toBe("created");
      expect(await statuses(org.id)).toEqual(["active"]);
      expect(await statuses(otherOrg.id)).toEqual(["active"]);
      expect(posted).toEqual([]);
    } finally {
      await db.execute(sql`DELETE FROM organizations WHERE slug = ${slug}`);
    }
  });
});
