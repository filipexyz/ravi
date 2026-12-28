import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { withRole } from "@/server/console/authorization/roles";
import { withRoleIds } from "@/server/console/authorization/test-helpers";
import { removeConsoleOrganizationMember, upsertConsoleOrganizationMember } from "@/server/console/members";
import { removeProjectMember, upsertProjectMember } from "@/server/console/project-members";
import type { ConsoleWorkspace } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

// `console/pages/live-views`: taking access away from a person revokes their Pages sessions in the same transaction
// and tells the Pages Worker afterwards, so a live socket opened on such a session is closed without the person
// calling anything. Runs only with PLATFORM_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console
// database; it makes its own organizations, users, projects and sites and deletes them afterwards.
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `live-rev-${suffix}` };
const otherOrg = { id: randomUUID(), slug: `live-rev-other-${suffix}` };
const projectA = { id: randomUUID(), slug: `live-a-${suffix}` };
const projectB = { id: randomUUID(), slug: `live-b-${suffix}` };
const otherProject = { id: randomUUID(), slug: `live-o-${suffix}` };
const siteA = randomUUID();
const siteB = randomUUID();
const siteOther = randomUUID();
const owner = { id: randomUUID(), email: `live-rev-owner-${suffix}@example.test` };
const leaver = { id: randomUUID(), email: `live-rev-leaver-${suffix}@example.test` };
const bystander = { id: randomUUID(), email: `live-rev-bystander-${suffix}@example.test` };
const newcomer = { id: randomUUID(), email: `live-rev-newcomer-${suffix}@example.test` };
const USERS = [owner, leaver, bystander, newcomer];

const live = (userId: string) => ({ type: "user.revoked", userId });

async function ownerWorkspace(): Promise<ConsoleWorkspace> {
  const [user] = await db.select().from(schema.users).where(eq(schema.users.id, owner.id));
  const [organization] = await db.select().from(schema.organizations).where(eq(schema.organizations.id, org.id));
  const [row] = await db
    .select()
    .from(schema.organizationMemberships)
    .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, owner.id)));
  return { mode: "workos", user: user!, organization: organization!, membership: await withRole(row!) } as ConsoleWorkspace;
}

async function sessionStatuses(userId: string) {
  const rows = await db
    .select({ siteId: schema.pagesSessions.siteId, organizationId: schema.pagesSessions.organizationId, status: schema.pagesSessions.status, revokedAt: schema.pagesSessions.revokedAt })
    .from(schema.pagesSessions)
    .where(eq(schema.pagesSessions.userId, userId));
  return rows;
}

describeDb("access taken away revokes Pages sessions and tells the Worker (db)", () => {
  const realFetch = globalThis.fetch;
  const savedEnv = { origin: process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN, token: process.env.RAVI_PAGES_CONTROL_TOKEN };
  let posted: Array<{ url: string; authorization: string | null; body: Record<string, unknown> }> = [];
  let failPost = false;

  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    posted.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body ?? "{}")) });
    if (failPost) throw new Error("connect ECONNREFUSED");
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  async function seedSessions() {
    await db.delete(schema.pagesSessions).where(inArray(schema.pagesSessions.userId, USERS.map((user) => user.id)));
    const session = (userId: string, organizationId: string, projectId: string, siteId: string) => ({
      sessionTokenHash: `hash-${randomUUID()}`,
      organizationId,
      projectId,
      siteId,
      userId,
      status: "active" as const,
      issuedForHost: `${siteId}.pages.example.test`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await db.insert(schema.pagesSessions).values([
      session(leaver.id, org.id, projectA.id, siteA),
      session(leaver.id, org.id, projectB.id, siteB),
      session(leaver.id, otherOrg.id, otherProject.id, siteOther),
      session(bystander.id, org.id, projectA.id, siteA),
    ]);
  }

  const leaverIn = async (organizationId: string, siteId?: string) =>
    (await sessionStatuses(leaver.id)).filter((row) => row.organizationId === organizationId && (!siteId || row.siteId === siteId));

  beforeAll(async () => {
    process.env.RAVI_PAGES_CONTROL_TOKEN = "live-revoke-token";
    await db.insert(schema.users).values(USERS.map((user) => ({ id: user.id, primaryEmail: user.email, displayName: user.email.split("@")[0] })));
    await db.insert(schema.organizations).values([
      { id: org.id, slug: org.slug, name: "Live revoke" },
      { id: otherOrg.id, slug: otherOrg.slug, name: "Live revoke other" },
    ]);
    await db.insert(schema.projects).values([
      { id: projectA.id, organizationId: org.id, slug: projectA.slug, name: "A" },
      { id: projectB.id, organizationId: org.id, slug: projectB.slug, name: "B" },
      { id: otherProject.id, organizationId: otherOrg.id, slug: otherProject.slug, name: "Other" },
    ]);
    await db.insert(schema.pageSites).values([
      { id: siteA, organizationId: org.id, projectId: projectA.id, slug: `lr-a-${suffix}`, defaultHostname: `${siteA}.pages.example.test` },
      { id: siteB, organizationId: org.id, projectId: projectB.id, slug: `lr-b-${suffix}`, defaultHostname: `${siteB}.pages.example.test` },
      { id: siteOther, organizationId: otherOrg.id, projectId: otherProject.id, slug: `lr-o-${suffix}`, defaultHostname: `${siteOther}.pages.example.test` },
    ]);
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: org.id, userId: owner.id, role: "owner" },
        { organizationId: org.id, userId: leaver.id, role: "viewer" },
        { organizationId: org.id, userId: bystander.id, role: "viewer" },
        { organizationId: otherOrg.id, userId: leaver.id, role: "viewer" },
      ]),
    );
    await db.insert(schema.projectMemberships).values(
      await withRoleIds([
        { projectId: projectA.id, userId: leaver.id, role: "developer" },
        { projectId: projectB.id, userId: leaver.id, role: "developer" },
      ]),
    );
  });

  beforeEach(async () => {
    process.env.RAVI_PAGES_LIVE_EVENTS_ORIGIN = "https://pages-worker.example.test";
    globalThis.fetch = fakeFetch;
    failPost = false;
    posted = [];
    await seedSessions();
    // The membership state each case starts from.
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
    const projectIds = [projectA.id, projectB.id, otherProject.id];
    await db.delete(schema.projectMemberships).where(inArray(schema.projectMemberships.projectId, projectIds));
    await db.delete(schema.projects).where(inArray(schema.projects.id, projectIds));
    await db.execute(sql`DELETE FROM organizations WHERE id IN (${org.id}::uuid, ${otherOrg.id}::uuid)`);
    await db.delete(schema.users).where(inArray(schema.users.id, USERS.map((user) => user.id)));
  });

  test("removing a member from the organization revokes their sessions there, only there, and tells the Worker once", async () => {
    await removeConsoleOrganizationMember({ body: { userRef: leaver.id }, requestId: randomUUID(), workspace: await ownerWorkspace() });
    const inOrg = await leaverIn(org.id);
    expect(inOrg).toHaveLength(2);
    for (const row of inOrg) {
      expect(row.status).toBe("revoked");
      expect(row.revokedAt).toBeInstanceOf(Date);
    }
    // Another organization of the same person, and a colleague in this one, are untouched.
    expect((await leaverIn(otherOrg.id)).map((row) => row.status)).toEqual(["active"]);
    expect((await sessionStatuses(bystander.id)).map((row) => row.status)).toEqual(["active"]);
    expect(posted.map((entry) => entry.body)).toEqual([live(leaver.id)]);
    expect(posted[0]).toMatchObject({
      url: `https://pages-worker.example.test/_ravi/live/internal/users/${leaver.id}/revoked`,
      authorization: "Bearer live-revoke-token",
    });
    // The audit event says how many sessions went with the membership.
    const [audit] = await db
      .select({ metadataJson: schema.auditEvents.metadataJson })
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.organizationId, org.id), eq(schema.auditEvents.action, "organization_member.removed"), eq(schema.auditEvents.targetType, "organization_membership")));
    expect((audit?.metadataJson as { pagesSessions?: number } | undefined)?.pagesSessions).toBe(2);
  });

  test("adding someone new posts nothing, and a session that was already revoked keeps its revocation time", async () => {
    const workspace = await ownerWorkspace();
    await upsertConsoleOrganizationMember({ body: { email: newcomer.email, role: "viewer" }, requestId: randomUUID(), workspace });
    expect(posted).toEqual([]);

    const past = new Date("2020-01-01T00:00:00.000Z");
    await db.insert(schema.pagesSessions).values({
      sessionTokenHash: `hash-${randomUUID()}`,
      organizationId: org.id,
      projectId: projectA.id,
      siteId: siteA,
      userId: leaver.id,
      status: "revoked",
      revokedAt: past,
      issuedForHost: `${siteA}.pages.example.test`,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    await removeConsoleOrganizationMember({ body: { userRef: leaver.id }, requestId: randomUUID(), workspace });
    const revoked = (await sessionStatuses(leaver.id)).filter((row) => row.organizationId === org.id && row.status === "revoked");
    expect(revoked).toHaveLength(3);
    expect(revoked.filter((row) => row.revokedAt?.getTime() === past.getTime())).toHaveLength(1);
    await db.delete(schema.organizationMemberships).where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, newcomer.id)));
  });

  test("removing someone who is not a member changes nothing and posts nothing", async () => {
    await db
      .update(schema.organizationMemberships)
      .set({ status: "removed" })
      .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, leaver.id)));
    await removeConsoleOrganizationMember({ body: { userRef: leaver.id }, requestId: randomUUID(), workspace: await ownerWorkspace() });
    expect((await leaverIn(org.id)).map((row) => row.status)).toEqual(["active", "active"]);
    expect(posted).toEqual([]);
  });

  test("changing the role of an active member revokes their sessions; the same role is a no-op", async () => {
    const workspace = await ownerWorkspace();
    await upsertConsoleOrganizationMember({ body: { email: leaver.email, role: "viewer" }, requestId: randomUUID(), workspace });
    expect((await leaverIn(org.id)).map((row) => row.status)).toEqual(["active", "active"]);
    expect(posted).toEqual([]);

    await upsertConsoleOrganizationMember({ body: { email: leaver.email, role: "developer" }, requestId: randomUUID(), workspace });
    expect((await leaverIn(org.id)).map((row) => row.status)).toEqual(["revoked", "revoked"]);
    expect((await leaverIn(otherOrg.id)).map((row) => row.status)).toEqual(["active"]);
    expect(posted.map((entry) => entry.body)).toEqual([live(leaver.id)]);
  });

  test("a project membership change revokes the sessions of that project only", async () => {
    const workspace = await ownerWorkspace();
    await removeProjectMember({ body: { userRef: leaver.id }, projectRef: projectA.id, requestId: randomUUID(), workspace });
    expect((await leaverIn(org.id, siteA)).map((row) => row.status)).toEqual(["revoked"]);
    expect((await leaverIn(org.id, siteB)).map((row) => row.status)).toEqual(["active"]);
    expect((await sessionStatuses(bystander.id)).map((row) => row.status)).toEqual(["active"]);
    expect(posted.map((entry) => entry.body)).toEqual([live(leaver.id)]);

    await seedSessions();
    posted = [];
    await upsertProjectMember({ body: { userRef: leaver.id, role: "developer", intent: "change" }, projectRef: projectB.id, requestId: randomUUID(), workspace });
    // Same role in B: nothing changes.
    expect((await leaverIn(org.id, siteB)).map((row) => row.status)).toEqual(["active"]);
    expect(posted).toEqual([]);
    await upsertProjectMember({ body: { userRef: leaver.id, role: "project_admin", intent: "change" }, projectRef: projectB.id, requestId: randomUUID(), workspace });
    expect((await leaverIn(org.id, siteB)).map((row) => row.status)).toEqual(["revoked"]);
    expect((await leaverIn(org.id, siteA)).map((row) => row.status)).toEqual(["active"]);
    expect(posted.map((entry) => entry.body)).toEqual([live(leaver.id)]);
  });

  test("a project member removal says in its audit event how many sessions went with it, zero included", async () => {
    await db.update(schema.projectMemberships).set({ status: "active" }).where(eq(schema.projectMemberships.userId, leaver.id));
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.projectId, [projectA.id, projectB.id]));
    const workspace = await ownerWorkspace();
    const sessionsOf = async (projectId: string) =>
      (
        await db
          .select({ metadataJson: schema.auditEvents.metadataJson })
          .from(schema.auditEvents)
          .where(and(eq(schema.auditEvents.projectId, projectId), eq(schema.auditEvents.action, "project_member.removed"), eq(schema.auditEvents.targetType, "project_membership")))
      ).map((row) => (row.metadataJson as { pagesSessions?: number }).pagesSessions);

    // One session on A, one on B, one in another organization: removing from A counts exactly the one on A.
    await removeProjectMember({ body: { userRef: leaver.id }, projectRef: projectA.id, requestId: randomUUID(), workspace });
    expect(await sessionsOf(projectA.id)).toEqual([1]);

    // No session left on B: the event says zero, it does not omit the field.
    await db.delete(schema.pagesSessions).where(and(eq(schema.pagesSessions.userId, leaver.id), eq(schema.pagesSessions.projectId, projectB.id)));
    await removeProjectMember({ body: { userRef: leaver.id }, projectRef: projectB.id, requestId: randomUUID(), workspace });
    expect(await sessionsOf(projectB.id)).toEqual([0]);
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.projectId, [projectA.id, projectB.id]));
  });

  test("a notice the Worker never gets does not undo the removal: the sessions are revoked first, in the transaction", async () => {
    failPost = true;
    await removeConsoleOrganizationMember({ body: { userRef: leaver.id }, requestId: randomUUID(), workspace: await ownerWorkspace() });
    expect(posted).toHaveLength(1);
    expect((await leaverIn(org.id)).map((row) => row.status)).toEqual(["revoked", "revoked"]);
    const [membership] = await db
      .select({ status: schema.organizationMemberships.status })
      .from(schema.organizationMemberships)
      .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, leaver.id)));
    expect(membership?.status).toBe("removed");
  });
});
