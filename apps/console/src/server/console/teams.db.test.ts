import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/server/db";
import { testRole, withRoleIds } from "./authorization/test-helpers";
import { listProjectMembers, listProjectRoles, removeProjectMember, upsertProjectMember } from "./project-members";
import { createTeam, linkTeam, listTeams } from "./teams";

const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;
const org = randomUUID(), other = randomUUID(), projectId = randomUUID(), outsideProject = randomUUID();
const owner = randomUUID(), person = randomUUID(), existing = randomUUID(), outsider = randomUUID(), inactive = randomUUID();
const racer = randomUUID(), rival = randomUUID(), late = randomUUID(), siteId = randomUUID();
const requestId = randomUUID();
const workspace = { organization: { id: org }, user: { id: owner }, membership: { role: testRole("owner") } };
const create = (name: string, userIds: string[]) => createTeam({ workspace, requestId, body: { name, userIds } });
// Every team in these tests that holds `existing` shows them as kept: they are a project admin from the start.
const link = (teamId: string, additions: string[], role: unknown, kept: string[] = [existing]) =>
  linkTeam({ projectId, workspace, requestId, body: { teamId, additions, kept, role } });

describeDb("teams are organization-scoped, one-time additions to a project", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([org, other].map((id) => ({ id, name: "Test", slug: id })));
    await db.insert(schema.users).values([owner, person, existing, outsider, inactive, racer, rival, late]
      .map((id) => ({ id, primaryEmail: id + "@example.test" })));
    await db.insert(schema.projects).values([
      { id: projectId, organizationId: org, name: "A", slug: "a" },
      { id: outsideProject, organizationId: other, name: "B", slug: "b" },
    ]);
    await db.insert(schema.pageSites).values({ id: siteId, organizationId: org, projectId, slug: "teams-" + siteId,
      defaultHostname: siteId + ".pages.example.test" });
    await db.insert(schema.organizationMemberships).values(await withRoleIds([
      { organizationId: org, userId: owner, role: "owner" },
      { organizationId: org, userId: person, role: "viewer" },
      { organizationId: org, userId: existing, role: "viewer" },
      { organizationId: org, userId: inactive, role: "viewer", status: "suspended" },
      { organizationId: org, userId: racer, role: "viewer" },
      { organizationId: org, userId: rival, role: "viewer" },
      { organizationId: org, userId: late, role: "viewer" },
      { organizationId: other, userId: outsider, role: "owner" },
    ]));
    await db.insert(schema.projectMemberships).values(await withRoleIds([
      { projectId, userId: existing, role: "project_admin" },
    ]));
  });
  afterAll(async () => {
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.requestId, requestId));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [org, other]));
    await db.delete(schema.users).where(inArray(schema.users.id, [owner, person, existing, outsider, inactive, racer, rival, late]));
  });

  test("no foreign, suspended, duplicate or empty selection and no directory for project-only admins", async () => {
    const viewer = { ...workspace, user: { id: existing }, membership: { role: testRole("viewer") } };
    await expect(listTeams(viewer)).rejects.toMatchObject({ status: 403 });
    await expect(createTeam({ workspace: viewer, body: {}, requestId })).rejects.toMatchObject({ status: 403 });
    await expect(linkTeam({ workspace: viewer, projectId, body: {}, requestId })).rejects.toMatchObject({ status: 403 });
    expect((await listProjectRoles(viewer, projectId)).linkedTeamIds).toBeNull();
    for (const ids of [[person, outsider], [inactive]]) {
      await expect(create("Invalid", ids)).rejects.toMatchObject({ status: 404 });
    }
    for (const ids of [[person, person], []]) {
      await expect(create("Invalid", ids)).rejects.toMatchObject({ status: 400 });
    }
    expect((await listTeams(workspace)).some((team) => team.name === "Invalid")).toBe(false);
  });

  test("name uniqueness, organization and project boundaries, stale preview and role checks roll back the link", async () => {
    const team = await create("  Studio ", [person, existing]);
    await expect(create("studio", [person])).rejects.toMatchObject({ status: 409 });
    const foreign = await createTeam({ workspace: { ...workspace, organization: { id: other }, user: { id: outsider } },
      requestId, body: { name: "Studio", userIds: [outsider] } });
    expect((await listTeams(workspace)).filter((item) => item.name === "Studio")).toEqual([{ ...team, userIds: [person, existing].sort() }]);
    await expect(link(foreign.id, [], null)).rejects.toMatchObject({ status: 404 });
    await expect(linkTeam({ projectId: outsideProject, workspace, requestId, body: { teamId: team.id, additions: [], kept: [existing], role: null } }))
      .rejects.toMatchObject({ status: 404 });
    await expect(link(team.id, [], null)).rejects.toMatchObject({ status: 409 });
    await expect(link(team.id, [person], null)).rejects.toMatchObject({ status: 400 });
    await expect(link(team.id, [person], { id: randomUUID(), version: 1 })).rejects.toMatchObject({ status: 409 });
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).not.toContain(team.id);
    expect(await listProjectMembers(workspace, projectId)).toHaveLength(1);
  });

  test("managing the directory alone cannot grant project access, and custom admins can only assign what they hold", async () => {
    const team = await create("Limited", [person]);
    const role = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "developer")!;
    const submit = (actions: string[]) => linkTeam({
      workspace: { ...workspace, membership: { role: { ...workspace.membership.role,
        actions: new Set([...workspace.membership.role.actions].filter((a) => actions.includes(a))) } } },
      projectId, requestId, body: { teamId: team.id, additions: [person], kept: [], role: { id: role.id, version: role.version } },
    });
    const directory = ["organization.members.manage"];
    await expect(submit(directory)).rejects.toMatchObject({ status: 404 });
    await expect(submit([...directory, "project.read"])).rejects.toMatchObject({ status: 403 });
    await expect(submit([...directory, "project.read", "project.admin"])).rejects.toMatchObject({
      status: 403, payload: { error: "role_exceeds_caller" },
    });
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).not.toContain(team.id);
  });

  test("a team already on the project links without granting or changing any role", async () => {
    const team = await create("Already here", [existing]);
    // A preview that did not show who keeps their role is stale: nothing is linked.
    await expect(link(team.id, [], null, [])).rejects.toMatchObject({ status: 409, payload: { error: "team_preview_changed" } });
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).not.toContain(team.id);
    expect(await link(team.id, [], null)).toEqual({ teamId: team.id, added: 0 });
    const rows = await listProjectMembers(workspace, projectId);
    expect(rows.find((row) => row.userId === existing)?.role).toBe("project_admin");
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).toContain(team.id);
  });

  test("concurrent links grant once, keep existing roles, audit, and cannot restore removed people", async () => {
    const team = await create("Workshop", [existing, person]);
    const role = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "viewer")!;
    const submit = () => link(team.id, [person], { id: role.id, version: role.version });
    const results = await Promise.allSettled([submit(), submit()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).toContain(team.id);
    const rows = await listProjectMembers(workspace, projectId);
    expect(Object.fromEntries(rows.map((m) => [m.userId, m.role]))).toEqual({ [person]: "viewer", [existing]: "project_admin" });
    const events = await db.select().from(schema.auditEvents).where(eq(schema.auditEvents.requestId, requestId));
    expect(events.filter((e) => e.action === "project_member.added")).toHaveLength(1);
    expect(events.filter((e) => e.action === "team.linked" && e.targetId === team.id)).toHaveLength(1);
    await removeProjectMember({ workspace, requestId, projectRef: projectId, body: { userRef: person } });
    await expect(submit()).rejects.toMatchObject({ status: 409 });
    expect(await listProjectMembers(workspace, projectId)).toHaveLength(1);

    // Another team that lists them as an addition, with a role, brings them back; the audit keeps what they had.
    const returning = await create("Returning", [person]);
    const developer = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "developer")!;
    await link(returning.id, [person], { id: developer.id, version: developer.version }, []);
    const [back] = await db.select().from(schema.auditEvents).where(and(eq(schema.auditEvents.requestId, requestId),
      eq(schema.auditEvents.action, "project_member.added"), sql`${schema.auditEvents.metadataJson}->>'teamId' = ${returning.id}`));
    expect(back?.beforeJson).toMatchObject({ role: "viewer", status: "removed" });
    expect(back?.afterJson).toMatchObject({ role: "developer", status: "active" });
    // An individual add that read them as removed, arriving after the team brought them back, changes nothing.
    await expect(upsertProjectMember({ workspace, requestId, projectRef: projectId,
      body: { userRef: person, role: "viewer", intent: "add" } }))
      .rejects.toMatchObject({ status: 409, payload: { error: "project_member_exists" } });
    expect((await listProjectMembers(workspace, projectId)).find((row) => row.userId === person)?.role).toBe("developer");
  });

  // Holds a transaction that wrote `userId` into the project with `role`, until `write` waits on its row lock, then commits.
  async function racing(userId: string, role: string, write: () => Promise<unknown>) {
    const [row] = await withRoleIds([{ projectId, userId, role }]);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let inserted!: (pid: number) => void;
    const holder = new Promise<number>((resolve) => { inserted = resolve; });
    const first = db.transaction(async (tx) => {
      await tx.insert(schema.projectMemberships).values(row!);
      const [me] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
      inserted(Number(me!.pid));
      await held;
    });
    // The first writer's insert is in and its connection known: start the second and wait until that connection
    // blocks the second one, not any other statement on the server.
    const pid = await holder;
    const second = write().then((value) => ({ value }), (error: unknown) => ({ error }));
    let blocked = false;
    for (const deadline = Date.now() + 10_000; !blocked && Date.now() < deadline;) {
      const [waiting] = await db.execute<{ count: number }>(sql`select count(*)::int as count from pg_stat_activity
        where ${pid} = any(pg_blocking_pids(pid))`);
      blocked = Number(waiting?.count) > 0;
      if (!blocked) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    release();
    await first;
    // Without the wait the second writer ran after the commit: that is not the race this proves.
    expect(blocked).toBe(true);
    return second;
  }

  const individual = (userId: string, role: string, intent: string) =>
    upsertProjectMember({ workspace, requestId, projectRef: projectId, body: { userRef: userId, role, intent } });
  const roleOf = async (userId: string) =>
    (await listProjectMembers(workspace, projectId)).find((row) => row.userId === userId)?.role;
  // The membership audits written for this person, in order.
  const written = async (userId: string) => (await db.select().from(schema.auditEvents).where(and(
    eq(schema.auditEvents.requestId, requestId), eq(schema.auditEvents.targetType, "project_membership"),
    sql`${schema.auditEvents.metadataJson}->>'userId' = ${userId}`)).orderBy(schema.auditEvents.createdAt))
    .map((row) => row.action);
  // An active Pages session for this person on the project's site, to see whether a write revoked it.
  const session = (userId: string) => db.insert(schema.pagesSessions).values({ sessionTokenHash: "hash-" + randomUUID(),
    organizationId: org, projectId, siteId, userId, issuedForHost: siteId + ".pages.example.test",
    expiresAt: new Date(Date.now() + 3_600_000) });
  const sessionStatus = async (userId: string) => (await db.select({ status: schema.pagesSessions.status })
    .from(schema.pagesSessions).where(eq(schema.pagesSessions.userId, userId)))[0]?.status;

  const added = async (userId: string) => (await db.select().from(schema.auditEvents).where(and(
    eq(schema.auditEvents.requestId, requestId), eq(schema.auditEvents.action, "project_member.added"),
    sql`${schema.auditEvents.metadataJson}->>'userId' = ${userId}`)));

  test("an individual addition that loses the race to a team link writes nothing and asks for a review", async () => {
    // The team side lands first with one role; the individual side read no row and asked for another.
    const outcome = await racing(racer, "viewer", () => upsertProjectMember({
      workspace, requestId, projectRef: projectId, body: { userRef: racer, role: "developer", intent: "add" },
    }));
    expect(outcome).toMatchObject({ error: { status: 409, payload: { error: "project_member_changed" } } });
    const rows = await listProjectMembers(workspace, projectId);
    expect(rows.find((row) => row.userId === racer)?.role).toBe("viewer");
    expect(await added(racer)).toHaveLength(0);

    // The same Add sent again, after the 409, is still an add: it never becomes a role change.
    await session(racer);
    await expect(individual(racer, "developer", "add")).rejects.toMatchObject({ status: 409, payload: { error: "project_member_exists" } });
    expect(await roleOf(racer)).toBe("viewer");
    expect(await written(racer)).toEqual([]);
    expect(await sessionStatus(racer)).toBe("active");

    // A deliberate change of role still works, with its audit and the revocation of their Pages sessions.
    await individual(racer, "developer", "change");
    expect(await roleOf(racer)).toBe("developer");
    expect(await written(racer)).toEqual(["project_member.updated"]);
    expect(await sessionStatus(racer)).toBe("revoked");
  });

  test("a valid role at an old version is refused and links nothing", async () => {
    const team = await create("Versioned", [late]);
    const developer = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "developer")!;
    await expect(link(team.id, [late], { id: developer.id, version: developer.version + 1 }, []))
      .rejects.toMatchObject({ status: 409 });
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).not.toContain(team.id);
    expect(await roleOf(late)).toBeUndefined();
  });

  test("an add after a team link brought the person in changes nothing, and a change never adds anyone", async () => {
    // A change for someone not in the project has nobody to apply to.
    await expect(individual(late, "developer", "change")).rejects.toMatchObject({ status: 409, payload: { error: "project_member_changed" } });
    expect(await roleOf(late)).toBeUndefined();
    const team = await create("Late", [late]);
    const viewer = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "viewer")!;
    await link(team.id, [late], { id: viewer.id, version: viewer.version }, []);
    await session(late);
    // The individual form chose this person before the link committed; its Add arrives now.
    await expect(individual(late, "developer", "add")).rejects.toMatchObject({ status: 409, payload: { error: "project_member_exists" } });
    expect(await roleOf(late)).toBe("viewer");
    expect(await written(late)).toEqual(["project_member.added"]);
    expect(await sessionStatus(late)).toBe("active");
    // An add with the role they already have is refused the same way: the form never reports an add that did not happen.
    await expect(individual(late, "viewer", "add")).rejects.toMatchObject({ status: 409, payload: { error: "project_member_exists" } });
  });

  test("a team link that loses the race to an individual addition writes nothing and asks for a review", async () => {
    const team = await create("Race", [rival]);
    const developer = (await listProjectRoles(workspace, projectId)).roles.find((r) => r.key === "developer")!;
    const outcome = await racing(rival, "viewer",
      () => link(team.id, [rival], { id: developer.id, version: developer.version }, []));
    expect(outcome).toMatchObject({ error: { status: 409, payload: { error: "team_preview_changed" } } });
    const rows = await listProjectMembers(workspace, projectId);
    expect(rows.find((row) => row.userId === rival)?.role).toBe("viewer");
    expect(await added(rival)).toHaveLength(0);
    expect((await listProjectRoles(workspace, projectId)).linkedTeamIds).not.toContain(team.id);
  });
});
