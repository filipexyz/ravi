import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { ConsoleApiError } from "./api-error";
import { canAccessProject, listAccessibleProjectRecords } from "./project-access";
import { cliMailAccessController } from "@/server/cli/mail-access";
import { consoleMailAccessController } from "./mail/console-management";
import { mailboxProjectReadable } from "./mail/project-scope";
import { mailServiceRepositoryForDb } from "./mail/service";
import { listProjectMembers, listProjectRoles, removeProjectMember, upsertProjectMember } from "./project-members";
import { getSettingsData } from "./read-model";
import { upsertConsoleOrganizationMember } from "./members";
import { withRoleIds, testRole, roleIdFor } from "@/server/console/authorization/test-helpers";
import { memberRole } from "@/server/console/authorization";

// Proof for the question "can I put a person in project A only, without them seeing project B?" (Luís, 27/11).
// The decision layer already isolates: an organization viewer with a membership in A reaches A and not B.
// What is missing is a way to create that membership: the only product code that inserts into
// project_memberships is project creation (the creator). Developer and above reach every project.
// Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `iso-${suffix}` };
const projectA = { id: randomUUID(), slug: `a-${suffix}` };
const projectB = { id: randomUUID(), slug: `b-${suffix}` };
const viewerInA = { id: randomUUID(), primaryEmail: `viewer-a-${suffix}@example.test` };
const developerInA = { id: randomUUID(), primaryEmail: `dev-a-${suffix}@example.test` };
const viewerNowhere = { id: randomUUID(), primaryEmail: `viewer-none-${suffix}@example.test` };
const owner = { id: randomUUID(), primaryEmail: `owner-${suffix}@example.test` };
const newcomer = { id: randomUUID(), primaryEmail: `newcomer-${suffix}@example.test` };
const outsider = { id: randomUUID(), primaryEmail: `outsider-${suffix}@example.test` };

function workspace(userId: string, role: string) {
  return { user: { id: userId }, organization: { id: org.id }, membership: { role: testRole(role) } };
}

describeDb("isolating a person to one project", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: "Iso" });
    await db.insert(schema.users).values([viewerInA, developerInA, viewerNowhere, owner, newcomer, outsider]);
    await db.insert(schema.projects).values([
      { id: projectA.id, organizationId: org.id, slug: projectA.slug, name: "A" },
      { id: projectB.id, organizationId: org.id, slug: projectB.slug, name: "B" },
    ]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org.id, userId: viewerInA.id, role: "viewer" },
      { organizationId: org.id, userId: developerInA.id, role: "developer" },
      { organizationId: org.id, userId: viewerNowhere.id, role: "viewer" },
      { organizationId: org.id, userId: owner.id, role: "owner" },
      { organizationId: org.id, userId: newcomer.id, role: "viewer" },
    ]));
    await db.insert(schema.projectMemberships).values(await withRoleIds([
      { projectId: projectA.id, userId: viewerInA.id, role: "developer" },
      { projectId: projectA.id, userId: developerInA.id, role: "developer" },
    ]));
  });

  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.organizationId, org.id));
    await db.delete(schema.projectMemberships).where(inArray(schema.projectMemberships.projectId, [projectA.id, projectB.id]));
    await db.delete(schema.projects).where(eq(schema.projects.organizationId, org.id));
    await db.delete(schema.organizationMemberships).where(eq(schema.organizationMemberships.organizationId, org.id));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.users).where(inArray(schema.users.id, [viewerInA.id, developerInA.id, viewerNowhere.id, owner.id, newcomer.id, outsider.id]));
  });

  test("an organization viewer with a membership in A lists A only, works in A and is refused B", async () => {
    const ws = workspace(viewerInA.id, "viewer");
    const listed = (await listAccessibleProjectRecords(ws)).map((project) => project.slug);
    expect(listed).toEqual([projectA.slug]);
    expect(await canAccessProject(ws, projectA.id, "write")).toBe(true);
    expect(await canAccessProject(ws, projectB.id, "read")).toBe(false);
  });

  test("an organization developer reaches B even with a membership only in A", async () => {
    const ws = workspace(developerInA.id, "developer");
    const listed = (await listAccessibleProjectRecords(ws)).map((project) => project.slug).sort();
    expect(listed).toEqual([projectA.slug, projectB.slug].sort());
    expect(await canAccessProject(ws, projectB.id, "write")).toBe(true);
  });

  test("an organization viewer without memberships reaches no project", async () => {
    const ws = workspace(viewerNowhere.id, "viewer");
    expect(await listAccessibleProjectRecords(ws)).toEqual([]);
    expect(await canAccessProject(ws, projectA.id, "read")).toBe(false);
  });

  test("an owner adds a member to A only: the newcomer then lists A and is refused B; removing takes A away", async () => {
    const ownerWs = workspace(owner.id, "owner");
    const newcomerWs = workspace(newcomer.id, "viewer");
    expect(await listAccessibleProjectRecords(newcomerWs)).toEqual([]);

    const members = await upsertProjectMember({ body: { userRef: newcomer.primaryEmail, role: "developer", intent: "add" }, projectRef: projectA.slug, requestId: `r-${suffix}-1`, workspace: ownerWs });
    expect(members.find((m) => m.userId === newcomer.id)?.role).toBe("developer");
    expect((await listAccessibleProjectRecords(newcomerWs)).map((p) => p.slug)).toEqual([projectA.slug]);
    expect(await canAccessProject(newcomerWs, projectA.id, "write")).toBe(true);
    expect(await canAccessProject(newcomerWs, projectB.id, "read")).toBe(false);

    const audits = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.requestId, `r-${suffix}-1`));
    expect(audits.map((a) => a.action)).toEqual(["project_member.added"]);

    await removeProjectMember({ body: { userRef: newcomer.id }, projectRef: projectA.id, requestId: `r-${suffix}-2`, workspace: ownerWs });
    expect(await listAccessibleProjectRecords(newcomerWs)).toEqual([]);
    expect((await listProjectMembers(ownerWs, projectA.id)).some((m) => m.userId === newcomer.id)).toBe(false);
  });

  test("the members screen sees each person's projects with the role label; the project offers its roles", async () => {
    const ownerWs = workspace(owner.id, "owner");
    const settings = await getSettingsData(
      { ...ownerWs, organization: { id: org.id, name: "Iso", slug: org.slug } } as unknown as Parameters<typeof getSettingsData>[0],
      "org",
    );
    const viewer = settings!.members.find((member) => member.id === viewerInA.id)!;
    expect(viewer.roleLabel).toBe("Viewer");
    expect(viewer.projects).toEqual([{ projectId: projectA.id, projectName: "A", projectSlug: projectA.slug, role: "developer", roleLabel: "Developer" }]);
    expect(settings!.members.find((member) => member.id === viewerNowhere.id)!.projects).toEqual([]);

    const roster = await listProjectMembers(ownerWs, projectA.id);
    expect(roster.find((member) => member.userId === viewerInA.id)).toMatchObject({ roleLabel: "Developer", organizationRoleLabel: "Viewer" });

    const offered = (await listProjectRoles(ownerWs, projectA.id)).roles.map((role) => [role.key, role.assignable]);
    expect(offered.sort()).toEqual([["developer", true], ["project_admin", true], ["viewer", true]]);
    // A project developer may only offer what its own actions cover.
    const devOffered = Object.fromEntries((await listProjectRoles(workspace(viewerInA.id, "viewer"), projectA.id)).roles.map((role) => [role.key, role.assignable]));
    expect(devOffered).toEqual({ developer: true, project_admin: false, viewer: true });
  });

  test("managing members without opening projects shows only the projects the manager reaches", async () => {
    // A custom role that manages members but opens no project: it must not learn who is in B.
    const [row] = await db
      .insert(schema.organizationRoles)
      .values({ organizationId: org.id, scope: "organization", key: `people-${suffix}`, label: "People", actions: ["organization.members.manage"], system: false })
      .returning();
    const [inB] = await db
      .insert(schema.projectMemberships)
      .values(await withRoleIds([{ projectId: projectB.id, userId: viewerNowhere.id, role: "viewer" }]))
      .returning();
    try {
      const asManager = (userId: string) =>
        getSettingsData(
          { user: { id: userId }, organization: { id: org.id, name: "Iso", slug: org.slug }, membership: { role: memberRole(row!) } } as unknown as Parameters<typeof getSettingsData>[0],
          "org",
        );
      // Not in any project: sees every member, and no project of anyone.
      const outsideAll = await asManager(newcomer.id);
      expect(outsideAll!.members.every((member) => member.projects !== undefined && member.projects.length === 0)).toBe(true);
      // In A only: sees the memberships in A, not the one in B.
      const inA = await asManager(viewerInA.id);
      expect(inA!.members.find((member) => member.id === viewerInA.id)!.projects!.map((p) => p.projectId)).toEqual([projectA.id]);
      expect(inA!.members.find((member) => member.id === viewerNowhere.id)!.projects).toEqual([]);
      // The owner reaches B and sees it.
      const owners = await getSettingsData(
        { ...workspace(owner.id, "owner"), organization: { id: org.id, name: "Iso", slug: org.slug } } as unknown as Parameters<typeof getSettingsData>[0],
        "org",
      );
      expect(owners!.members.find((member) => member.id === viewerNowhere.id)!.projects!.map((p) => p.projectId)).toEqual([projectB.id]);
    } finally {
      await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.id, inB!.id));
      await db.delete(schema.organizationRoles).where(eq(schema.organizationRoles.id, row!.id));
    }
  });

  test("Whole organization -> Selected projects: the member then opens only the projects they were added to", async () => {
    // What the Access screen does: one upsert of the organization role to the viewer role, projects kept.
    const ownerWs = { ...workspace(owner.id, "owner"), mode: "workos", organization: { id: org.id, name: "Iso", slug: org.slug } };
    const asOrg = (role: string) => workspace(developerInA.id, role);
    expect((await listAccessibleProjectRecords(asOrg("developer"))).map((p) => p.slug).sort()).toEqual([projectA.slug, projectB.slug].sort());
    await upsertConsoleOrganizationMember({
      body: { email: developerInA.primaryEmail, role: "viewer" },
      requestId: `r-${suffix}-sel`,
      workspace: ownerWs as unknown as Parameters<typeof upsertConsoleOrganizationMember>[0]["workspace"],
    });
    try {
      const [membership] = await db
        .select({ key: schema.organizationRoles.key })
        .from(schema.organizationMemberships)
        .innerJoin(schema.organizationRoles, eq(schema.organizationRoles.id, schema.organizationMemberships.roleId))
        .where(and(eq(schema.organizationMemberships.organizationId, org.id), eq(schema.organizationMemberships.userId, developerInA.id)));
      expect(membership!.key).toBe("viewer");
      const now = asOrg("viewer");
      expect((await listAccessibleProjectRecords(now)).map((p) => p.slug)).toEqual([projectA.slug]);
      expect(await canAccessProject(now, projectB.id, "read")).toBe(false);
    } finally {
      await upsertConsoleOrganizationMember({
        body: { email: developerInA.primaryEmail, role: "developer" },
        requestId: `r-${suffix}-sel-back`,
        workspace: ownerWs as unknown as Parameters<typeof upsertConsoleOrganizationMember>[0]["workspace"],
      });
    }
  });

  test("a viewer of the organization without the members right does not get the project lists", async () => {
    const settings = await getSettingsData(
      { ...workspace(viewerInA.id, "viewer"), organization: { id: org.id, name: "Iso", slug: org.slug } } as unknown as Parameters<typeof getSettingsData>[0],
      "org",
    );
    expect(settings!.members.every((member) => member.projects === undefined)).toBe(true);
  });

  test("a project developer cannot add people; only project admin or the organization roles above can", async () => {
    const devWs = workspace(viewerInA.id, "viewer");
    const error = await upsertProjectMember({ body: { userRef: newcomer.id, role: "viewer", intent: "add" }, projectRef: projectA.id, requestId: `r-${suffix}-3`, workspace: devWs }).catch((e) => e);
    expect(error).toBeInstanceOf(ConsoleApiError);
    expect((error as ConsoleApiError).status).toBe(403);
    expect((await listAccessibleProjectRecords(workspace(newcomer.id, "viewer")))).toEqual([]);
  });

  test("a member of A cannot reach B through the members API", async () => {
    const devWs = workspace(viewerInA.id, "viewer");
    const error = await listProjectMembers(devWs, projectB.id).catch((e) => e);
    expect((error as ConsoleApiError).status).toBe(404);
  });

  test("someone outside the organization is not added", async () => {
    const error = await upsertProjectMember({ body: { userRef: outsider.primaryEmail, role: "viewer", intent: "add" }, projectRef: projectA.id, requestId: `r-${suffix}-4`, workspace: workspace(owner.id, "owner") }).catch((e) => e);
    expect((error as ConsoleApiError).payload).toMatchObject({ error: "member_not_found" });
    const rows = await db.select().from(schema.projectMemberships).where(eq(schema.projectMemberships.userId, outsider.id));
    expect(rows).toEqual([]);
  });

  test("a project-only admin who removes themselves gets an empty roster, not an error", async () => {
    const selfAdmin = { id: randomUUID(), primaryEmail: `self-admin-${suffix}@example.test` };
    await db.insert(schema.users).values(selfAdmin);
    await db.insert(schema.organizationMemberships).values(await withRoleIds({ organizationId: org.id, userId: selfAdmin.id, role: "viewer" }));
    await db.insert(schema.projectMemberships).values(await withRoleIds({ projectId: projectA.id, userId: selfAdmin.id, role: "project_admin" }));
    const ws = workspace(selfAdmin.id, "viewer");
    const roster = await removeProjectMember({ body: { userRef: selfAdmin.id }, projectRef: projectA.id, requestId: `r-${suffix}-5`, workspace: ws });
    expect(roster).toEqual([]);
    expect(await canAccessProject(ws, projectA.id, "read")).toBe(false);
    await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.userId, selfAdmin.id));
    await db.delete(schema.organizationMemberships).where(eq(schema.organizationMemberships.userId, selfAdmin.id));
    await db.delete(schema.users).where(eq(schema.users.id, selfAdmin.id));
  });

  test("removing an email that is not a member of the project answers the same whether the account exists or not", async () => {
    const ownerWs = workspace(owner.id, "owner");
    const existing = await removeProjectMember({ body: { userRef: outsider.primaryEmail }, projectRef: projectA.id, requestId: `r-${suffix}-6`, workspace: ownerWs });
    const unknown = await removeProjectMember({ body: { userRef: `nobody-${suffix}@example.test` }, projectRef: projectA.id, requestId: `r-${suffix}-7`, workspace: ownerWs });
    expect(existing).toEqual(unknown);
  });

  test("a project-only admin changes roles in the project but cannot probe who is in the organization", async () => {
    const projectAdmin = { id: randomUUID(), primaryEmail: `pa-${suffix}@example.test` };
    await db.insert(schema.users).values(projectAdmin);
    await db.insert(schema.organizationMemberships).values(await withRoleIds({ organizationId: org.id, userId: projectAdmin.id, role: "viewer" }));
    await db.insert(schema.projectMemberships).values(await withRoleIds({ projectId: projectA.id, userId: projectAdmin.id, role: "project_admin" }));
    const ws = workspace(projectAdmin.id, "viewer");
    try {
      // someone already in A: role change allowed
      const roster = await upsertProjectMember({ body: { userRef: viewerInA.id, role: "viewer", intent: "change" }, projectRef: projectA.id, requestId: `r-${suffix}-8`, workspace: ws });
      expect(roster.find((m) => m.userId === viewerInA.id)?.role).toBe("viewer");
      // an org member not in A and an unknown email answer the same 403
      const orgMember = await upsertProjectMember({ body: { userRef: newcomer.primaryEmail, role: "viewer", intent: "add" }, projectRef: projectA.id, requestId: `r-${suffix}-9`, workspace: ws }).catch((e) => e);
      const unknown = await upsertProjectMember({ body: { userRef: `ghost-${suffix}@example.test`, role: "viewer", intent: "add" }, projectRef: projectA.id, requestId: `r-${suffix}-10`, workspace: ws }).catch((e) => e);
      expect((orgMember as ConsoleApiError).status).toBe(403);
      expect((unknown as ConsoleApiError).status).toBe(403);
      expect((orgMember as ConsoleApiError).payload).toEqual((unknown as ConsoleApiError).payload);
    } finally {
      await upsertProjectMember({ body: { userRef: viewerInA.id, role: "developer", intent: "change" }, projectRef: projectA.id, requestId: `r-${suffix}-11`, workspace: workspace(owner.id, "owner") });
      await db.delete(schema.projectMemberships).where(eq(schema.projectMemberships.userId, projectAdmin.id));
      await db.delete(schema.organizationMemberships).where(eq(schema.organizationMemberships.userId, projectAdmin.id));
      await db.delete(schema.users).where(eq(schema.users.id, projectAdmin.id));
    }
  });

  test("an organization viewer in A reads A's mailboxes, not B's nor the organization's", async () => {
    const viewer = { userId: viewerInA.id, organizationId: org.id, role: testRole("viewer") };
    expect(await mailboxProjectReadable(viewer, { organizationId: org.id, projectId: null })).toBe(false);
    expect(await mailboxProjectReadable(viewer, { organizationId: org.id, projectId: projectA.id })).toBe(true);
    expect(await mailboxProjectReadable(viewer, { organizationId: org.id, projectId: projectB.id })).toBe(false);
    expect(await mailboxProjectReadable(viewer, { organizationId: randomUUID(), projectId: null })).toBe(false);
    const developer = { userId: developerInA.id, organizationId: org.id, role: testRole("developer") };
    expect(await mailboxProjectReadable(developer, { organizationId: org.id, projectId: projectB.id })).toBe(true);
    expect(await mailboxProjectReadable(developer, { organizationId: org.id, projectId: null })).toBe(true);
  });

  test("someone who left the organization keeps no editable project role", async () => {
    const leaver = { id: randomUUID(), primaryEmail: `leaver-${suffix}@example.test` };
    const projectAdmin = { id: randomUUID(), primaryEmail: `pa2-${suffix}@example.test` };
    await db.insert(schema.users).values([leaver, projectAdmin]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org.id, userId: leaver.id, role: "viewer", status: "removed" },
      { organizationId: org.id, userId: projectAdmin.id, role: "viewer" },
    ]));
    await db.insert(schema.projectMemberships).values(await withRoleIds([
      { projectId: projectA.id, userId: leaver.id, role: "viewer" },
      { projectId: projectA.id, userId: projectAdmin.id, role: "project_admin" },
    ]));
    try {
      const byProjectAdmin = await upsertProjectMember({ body: { userRef: leaver.id, role: "project_admin", intent: "change" }, projectRef: projectA.id, requestId: `r-${suffix}-12`, workspace: workspace(projectAdmin.id, "viewer") }).catch((e) => e);
      expect((byProjectAdmin as ConsoleApiError).status).toBe(403);
      const byOwner = await upsertProjectMember({ body: { userRef: leaver.id, role: "project_admin", intent: "change" }, projectRef: projectA.id, requestId: `r-${suffix}-13`, workspace: workspace(owner.id, "owner") }).catch((e) => e);
      expect((byOwner as ConsoleApiError).payload).toMatchObject({ error: "member_not_found" });
      const [row] = await db.select().from(schema.projectMemberships).where(eq(schema.projectMemberships.userId, leaver.id));
      expect(row?.roleId).toBe(await roleIdFor(org.id, "viewer", "project"));
    } finally {
      await db.delete(schema.projectMemberships).where(inArray(schema.projectMemberships.userId, [leaver.id, projectAdmin.id]));
      await db.delete(schema.organizationMemberships).where(inArray(schema.organizationMemberships.userId, [leaver.id, projectAdmin.id]));
      await db.delete(schema.users).where(inArray(schema.users.id, [leaver.id, projectAdmin.id]));
    }
  });

  test("the Console and CLI mail access controllers refuse a viewer in A the mailboxes of B and of the organization", async () => {
    const subject = { user: { id: viewerInA.id }, organization: { id: org.id }, membership: { role: testRole("viewer") } } as never;
    const actor = { actorId: viewerInA.id, organizationId: org.id };
    const mailbox = (projectId: string | null) => ({ id: randomUUID(), organizationId: org.id, projectId, status: "active" }) as never;
    for (const controller of [consoleMailAccessController(subject), cliMailAccessController(subject, mailServiceRepositoryForDb())]) {
      expect(await controller.canReadMailbox({ actor, mailbox: mailbox(projectA.id) })).toBe(true);
      expect(await controller.canReadMailbox({ actor, mailbox: mailbox(projectB.id) })).toBe(false);
      expect(await controller.canReadMailbox({ actor, mailbox: mailbox(null) })).toBe(false);
    }
  });

  test("a removal that commits while a project-only admin edits a role turns the edit into a refused add", async () => {
    const projectAdmin = { id: randomUUID(), primaryEmail: `pa3-${suffix}@example.test` };
    const target = { id: randomUUID(), primaryEmail: `target-${suffix}@example.test` };
    await db.insert(schema.users).values([projectAdmin, target]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org.id, userId: projectAdmin.id, role: "viewer" },
      { organizationId: org.id, userId: target.id, role: "viewer" },
    ]));
    await db.insert(schema.projectMemberships).values(await withRoleIds([
      { projectId: projectA.id, userId: projectAdmin.id, role: "project_admin" },
      { projectId: projectA.id, userId: target.id, role: "viewer" },
    ]));
    try {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => (locked = resolve));
      const removal = db.transaction(async (tx) => {
        await tx
          .update(schema.projectMemberships)
          .set({ status: "removed" })
          .where(and(eq(schema.projectMemberships.projectId, projectA.id), eq(schema.projectMemberships.userId, target.id)));
        locked();
        await held;
      });
      await isLocked;
      // The edit sees the committed (still active) row outside its transaction, then waits on the row lock.
      const edit = upsertProjectMember({ body: { userRef: target.id, role: "developer", intent: "change" }, projectRef: projectA.id, requestId: `r-${suffix}-14`, workspace: workspace(projectAdmin.id, "viewer") }).catch((e) => e);
      await new Promise((resolve) => setTimeout(resolve, 200));
      release();
      await removal;
      const result = await edit;
      expect((result as ConsoleApiError).status).toBe(403);
      const [row] = await db.select().from(schema.projectMemberships).where(and(eq(schema.projectMemberships.projectId, projectA.id), eq(schema.projectMemberships.userId, target.id)));
      expect(row?.status).toBe("removed");
    } finally {
      await db.delete(schema.projectMemberships).where(inArray(schema.projectMemberships.userId, [projectAdmin.id, target.id]));
      await db.delete(schema.organizationMemberships).where(inArray(schema.organizationMemberships.userId, [projectAdmin.id, target.id]));
      await db.delete(schema.users).where(inArray(schema.users.id, [projectAdmin.id, target.id]));
    }
  });
});
