import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray, sql } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import { routeLibraryRequest } from "@/server/console/library/cli";
import { db, schema } from "@/server/db";

import {
  LIBRARY_SKILLS_GET_OPERATION_ID,
  LIBRARY_SKILLS_LIST_OPERATION_ID,
  LIBRARY_SKILLS_PAGE_SIZE,
  LIBRARY_SKILLS_READ_OPERATION_ID,
  librarySkillsOperations,
  type McpSkillGetOutput,
  type McpSkillReadOutput,
  type McpSkillsListOutput,
} from "./library-skills";
import { runOperation } from "./registry";
import type { OperationActor } from "./types";

// Skills over MCP against Postgres: the Library's own selection (current, published, non-archived skills of the organization and
// of the projects the person reads), with the real store, the real feature check and the real `mcp_org_settings` switch. No
// leak of an unreadable project's skill in list, get, read, counts or paging. Runs only with LIBRARY_TEST_DATABASE_URL (and
// DATABASE_URL) pointing at a migrated Console database. See `.ravi/specs/console/library/CHECKS.md` (Skills over MCP).
const url = process.env.LIBRARY_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

type TestUser = { id: string; email: string; orgRole: "owner" | "admin" | "developer" | "viewer" };

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const projectA = { id: randomUUID(), slug: `mcp-a-${suffix}` };
const projectB = { id: randomUUID(), slug: `mcp-b-${suffix}` };

function makeUser(label: string, orgRole: TestUser["orgRole"]): TestUser {
  return { id: randomUUID(), email: `library-mcp-${suffix}-${label}@example.test`, orgRole };
}

const owner = makeUser("owner", "owner");
const viewerA = makeUser("viewer-a", "viewer"); // reads project A only
const USERS = [owner, viewerA];

const CRLF_BODY = "# Deploy\r\nÇà et là — 日本語 ☕\r\n";

function actor(user: TestUser, overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: orgId,
    userId: user.id,
    email: user.email,
    orgRole: testRole(user.orgRole),
    surface: "mcp_skills",
    requestId: randomUUID(),
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

/** The operations as the registry runs them, with the database store, feature check and switch. */
async function run<T>(id: string, user: TestUser, input: Record<string, unknown> = {}) {
  const result = await runOperation(
    { id, actor: actor(user), input },
    { handlers: librarySkillsOperations(), insertAudit: async () => {}, isRateLimited: () => false },
  );
  return result.output as T;
}

async function refused(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConsoleApiError) return { status: error.status, ...error.payload };
    throw error;
  }
  throw new Error("expected a refusal");
}

async function publish(slug: string, input: { project?: string; name?: string; files?: Array<{ path: string; content: string }> } = {}) {
  const result = await routeLibraryRequest({
    workspace: { user: { id: owner.id }, organization: { id: orgId }, membership: { role: testRole("owner") } },
    actor: { surface: "cli", requestId: randomUUID(), localInstallationId: null, origin: "https://console.test" },
    method: "POST",
    segments: ["skills"],
    body: {
      scope: input.project ? "project" : "org",
      ...(input.project ? { project: input.project } : {}),
      slug,
      description: "A skill",
      files: [
        { path: "SKILL.md", content: `---\nname: ${input.name ?? slug}\ndescription: A skill\n---\n${slug === "crlf" ? CRLF_BODY : "Steps."}` },
        ...(input.files ?? []),
      ],
    },
    searchParams: new URLSearchParams(),
  });
  if (result.status !== 201) throw new Error(`publish ${slug}: ${result.status}`);
}

async function itemOf(slug: string, projectId: string | null) {
  const [item] = await db
    .select()
    .from(schema.libraryItems)
    .where(
      and(
        eq(schema.libraryItems.organizationId, orgId),
        eq(schema.libraryItems.slug, slug),
        projectId ? eq(schema.libraryItems.projectId, projectId) : sql`${schema.libraryItems.projectId} is null`,
      ),
    );
  return item!;
}

describeDb("skills over MCP (db)", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values(USERS.map((user) => ({ id: user.id, primaryEmail: user.email, displayName: user.email.split("@")[0] })));
    await db.insert(schema.organizations).values([{ id: orgId, slug: `library-mcp-${suffix}`, name: "Skills over MCP test" }]);
    await db.insert(schema.organizationMemberships).values(await withRoleIds(USERS.map((user) => ({ organizationId: orgId, userId: user.id, role: user.orgRole }))));
    await db.insert(schema.projects).values([
      { id: projectA.id, organizationId: orgId, slug: projectA.slug, name: "Project A" },
      { id: projectB.id, organizationId: orgId, slug: projectB.slug, name: "Project B" },
    ]);
    await db.insert(schema.projectMemberships).values(await withRoleIds([{ projectId: projectA.id, userId: viewerA.id, role: "viewer" }]));

    await publish("tom", { files: [{ path: "references/GUIDE.md", content: "Guía ✓\r\n" }] });
    await publish("crlf");
    await publish("misnamed", { name: "other-name" });
    await publish("gone");
    await publish("hidden-draft");
    await publish("agenda", { project: projectA.slug });
    await publish("secret", { project: projectB.slug, files: [{ path: "notes.md", content: "do not leak" }] });
    // Archived, and unpublished (the current version not published): neither is served.
    await db.update(schema.libraryItems).set({ archivedAt: new Date() }).where(eq(schema.libraryItems.id, (await itemOf("gone", null)).id));
    const draft = await itemOf("hidden-draft", null);
    await db.update(schema.libraryVersions).set({ status: "proposed" }).where(eq(schema.libraryVersions.id, draft.currentVersionId!));
  });

  afterAll(async () => {
    // Project memberships point at the organization's roles (restrict), so the projects go first.
    await db.execute(sql`DELETE FROM projects WHERE organization_id = ${orgId}::uuid`);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}::uuid`);
    await db.delete(schema.users).where(inArray(schema.users.id, USERS.map((user) => user.id)));
  });

  test("list: org skills, then the readable projects' skills; never archived, unpublished or misnamed ones", async () => {
    const ownerList = await run<McpSkillsListOutput>(LIBRARY_SKILLS_LIST_OPERATION_ID, owner);
    expect(ownerList.skills.map((skill) => skill.uri)).toEqual([
      "skill://org/crlf/SKILL.md",
      "skill://org/tom/SKILL.md",
      `skill://project/${projectA.slug}/agenda/SKILL.md`,
      `skill://project/${projectB.slug}/secret/SKILL.md`,
    ]);
    expect(ownerList.skipped).toBe(1);
    expect(ownerList.nextCursor).toBeUndefined();

    const viewerList = await run<McpSkillsListOutput>(LIBRARY_SKILLS_LIST_OPERATION_ID, viewerA);
    expect(viewerList.skills.map((skill) => skill.uri)).toEqual([
      "skill://org/crlf/SKILL.md",
      "skill://org/tom/SKILL.md",
      `skill://project/${projectA.slug}/agenda/SKILL.md`,
    ]);
    // The count of left-out skills is of the person's own page: project B's skills are not in it.
    expect(viewerList.skipped).toBe(1);
    expect(JSON.stringify(viewerList)).not.toContain(projectB.slug);
    expect(JSON.stringify(viewerList)).not.toContain("secret");
  });

  test("the manifest is the stored one; get answers the same entry; read answers the stored text", async () => {
    const list = await run<McpSkillsListOutput>(LIBRARY_SKILLS_LIST_OPERATION_ID, viewerA);
    const tom = list.skills.find((skill) => skill.uri === "skill://org/tom/SKILL.md")!;
    const files = await db
      .select()
      .from(schema.libraryFiles)
      .where(eq(schema.libraryFiles.versionId, (await itemOf("tom", null)).currentVersionId!));
    expect(tom.resources).toEqual(
      files
        .map((file) => ({ uri: `skill://org/tom/${file.path}`, digest: `sha256:${file.sha256}`, size: file.bytes }))
        .sort((a, b) => (a.uri < b.uri ? -1 : 1)),
    );
    const got = await run<McpSkillGetOutput>(LIBRARY_SKILLS_GET_OPERATION_ID, viewerA, { uri: tom.uri });
    expect(got.skill).toEqual(tom);
    const read = await run<McpSkillReadOutput>(LIBRARY_SKILLS_READ_OPERATION_ID, viewerA, { uri: "skill://org/tom/references/GUIDE.md" });
    expect(read.contents).toEqual([{ uri: "skill://org/tom/references/GUIDE.md", mimeType: "text/markdown", text: "Guía ✓\r\n" }]);

    const crlf = list.skills.find((skill) => skill.uri === "skill://org/crlf/SKILL.md")!;
    const crlfRead = await run<McpSkillReadOutput>(LIBRARY_SKILLS_READ_OPERATION_ID, viewerA, { uri: crlf.uri });
    const text = crlfRead.contents[0]!.text;
    expect(text).toContain(CRLF_BODY);
    const { createHash } = await import("node:crypto");
    expect(crlf.resources[0]).toEqual({ uri: crlf.uri, digest: `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`, size: Buffer.byteLength(text, "utf8") });
  });

  test("an unreadable project's skill is the same 404 as no skill, on get and read", async () => {
    for (const [id, uri] of [
      [LIBRARY_SKILLS_GET_OPERATION_ID, `skill://project/${projectB.slug}/secret/SKILL.md`],
      [LIBRARY_SKILLS_READ_OPERATION_ID, `skill://project/${projectB.slug}/secret/SKILL.md`],
      [LIBRARY_SKILLS_READ_OPERATION_ID, `skill://project/${projectB.slug}/secret/notes.md`],
      [LIBRARY_SKILLS_GET_OPERATION_ID, `skill://project/${projectB.id}/secret/SKILL.md`],
      [LIBRARY_SKILLS_GET_OPERATION_ID, `skill://project/mcp-none-${suffix}/secret/SKILL.md`],
      [LIBRARY_SKILLS_GET_OPERATION_ID, "skill://org/gone/SKILL.md"],
      [LIBRARY_SKILLS_GET_OPERATION_ID, "skill://org/hidden-draft/SKILL.md"],
      [LIBRARY_SKILLS_GET_OPERATION_ID, "skill://org/misnamed/SKILL.md"],
      [LIBRARY_SKILLS_GET_OPERATION_ID, "skill://org/secret/SKILL.md"],
    ] as const) {
      expect(await refused(run(id, viewerA, { uri }))).toEqual({ status: 404, error: "skill_not_found" });
    }
    // The owner reads project B.
    const secret = await run<McpSkillReadOutput>(LIBRARY_SKILLS_READ_OPERATION_ID, owner, { uri: `skill://project/${projectB.slug}/secret/notes.md` });
    expect(secret.contents[0]!.text).toBe("do not leak");
  });

  test("paging: 50 per page, every skill once, and no unreadable skill on any page", async () => {
    const extra = Array.from({ length: LIBRARY_SKILLS_PAGE_SIZE + 2 }, (_, index) => `bulk-${String(index).padStart(3, "0")}`);
    for (const slug of extra) await publish(slug, { project: projectB.slug });
    try {
      const pages = async (user: TestUser) => {
        const uris: string[] = [];
        let cursor: string | undefined;
        let count = 0;
        do {
          const page: McpSkillsListOutput = await run(LIBRARY_SKILLS_LIST_OPERATION_ID, user, cursor ? { cursor } : {});
          uris.push(...page.skills.map((skill) => skill.uri));
          cursor = page.nextCursor;
          count += 1;
        } while (cursor && count < 10);
        return { uris, count };
      };
      const ownerPages = await pages(owner);
      expect(ownerPages.count).toBe(2);
      expect(new Set(ownerPages.uris).size).toBe(ownerPages.uris.length);
      expect(ownerPages.uris).toHaveLength(4 + extra.length);
      const viewerPages = await pages(viewerA);
      expect(viewerPages.count).toBe(1);
      expect(viewerPages.uris.some((uri) => uri.includes(projectB.slug))).toBe(false);
    } finally {
      await db
        .delete(schema.libraryItems)
        .where(and(eq(schema.libraryItems.organizationId, orgId), inArray(schema.libraryItems.slug, extra)));
    }
  });

  test("the organization's switch: on without a row, off in mcp_org_settings empties list, get and read", async () => {
    await db.delete(schema.mcpOrgSettings).where(eq(schema.mcpOrgSettings.organizationId, orgId));
    expect((await run<McpSkillsListOutput>(LIBRARY_SKILLS_LIST_OPERATION_ID, viewerA)).skills.length).toBeGreaterThan(0);
    await db.insert(schema.mcpOrgSettings).values({ organizationId: orgId, skillsEnabled: false });
    try {
      expect(await run<McpSkillsListOutput>(LIBRARY_SKILLS_LIST_OPERATION_ID, viewerA)).toEqual({ skills: [], skipped: 0 });
      expect(await refused(run(LIBRARY_SKILLS_GET_OPERATION_ID, viewerA, { uri: "skill://org/tom/SKILL.md" }))).toEqual({ status: 404, error: "skill_not_found" });
      expect(await refused(run(LIBRARY_SKILLS_READ_OPERATION_ID, viewerA, { uri: "skill://org/tom/SKILL.md" }))).toEqual({ status: 404, error: "skill_not_found" });
    } finally {
      await db.delete(schema.mcpOrgSettings).where(eq(schema.mcpOrgSettings.organizationId, orgId));
    }
  });
});
