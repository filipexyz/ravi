import { testRole } from "@/server/console/authorization/test-helpers";
import { describe, expect, test } from "bun:test";
import { GetSkillResultSchema, ListSkillsResultSchema } from "@modelcontextprotocol/core/ext/skills";
import { skillEntry } from "@modelcontextprotocol/server/ext/skills";

import { ConsoleApiError } from "@/server/console/api-error";
import { prepareLibraryFiles } from "@/server/console/library/files";
import type { LibrarySkillFileMeta, LibrarySkillProject, LibrarySkillRecord } from "@/server/console/library/mcp-skills";

import {
  buildSkillEntry,
  decodeSkillsCursor,
  encodeSkillsCursor,
  LIBRARY_SKILL_META_KEY,
  LIBRARY_SKILLS_GET_OPERATION_ID,
  LIBRARY_SKILLS_LIST_OPERATION_ID,
  LIBRARY_SKILLS_PAGE_SIZE,
  LIBRARY_SKILLS_READ_OPERATION_ID,
  librarySkillsOperations,
  parseSkillFileUri,
  parseSkillUri,
  type LibrarySkillsOperationDeps,
  type LibrarySkillsStore,
  type McpSkillGetOutput,
  type McpSkillReadOutput,
  type McpSkillsListOutput,
} from "./library-skills";
import { getOperationDefinition, listOperationsForActor, runOperation } from "./registry";
import type { OperationActor } from "./types";

// Skills over MCP in the operation layer (`ravi.library.skills.list|get|read`): the entries the SDK's `skillEntry` builds over the
// stored `SKILL.md`, the stored manifest, name and slug, paging, the switch and the Library feature, and the surface no tool list
// reaches. Real SQL (visibility, archived and unpublished items) is in `library-skills.db.test.ts`. See
// `.ravi/specs/console/library/CHECKS.md` (Skills over MCP).

const ORG = "org-1";

function actor(overrides: Partial<OperationActor> = {}): OperationActor {
  return {
    kind: "member",
    organizationId: ORG,
    userId: "user-1",
    email: "ana@acme.test",
    orgRole: testRole("developer"),
    surface: "mcp_skills",
    requestId: "req-1",
    site: null,
    pagesSessionId: null,
    ...overrides,
  };
}

function skillMd(name: string, description = `What ${name} does.`, body = `# ${name}\n`) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;
}

type StoredSkill = { record: LibrarySkillRecord; files: Array<LibrarySkillFileMeta & { content: string }> };

let versionSeq = 0;

/** A stored skill, its files prepared as the Library stores them (`prepareLibraryFiles`: UTF-8 bytes and sha256 of the text). */
function stored(input: { slug: string; projectId?: string | null; projectSlug?: string | null; files: Record<string, string> }): StoredSkill {
  versionSeq += 1;
  const { files, contentHash } = prepareLibraryFiles(Object.entries(input.files).map(([path, content]) => ({ path, content })));
  return {
    record: {
      itemId: `item-${versionSeq}`,
      versionId: `version-${versionSeq}`,
      slug: input.slug,
      projectId: input.projectId ?? null,
      projectSlug: input.projectSlug ?? null,
      version: 3,
      contentHash,
    },
    files,
  };
}

const PROJECTS: Record<string, LibrarySkillProject> = { prs: { id: "project-prs", slug: "prs" }, ops: { id: "project-ops", slug: "ops" } };

/** A store over `skills` in the serving order, where the person reads `readable` project slugs. */
function fakeStore(skills: StoredSkill[], readable: string[] = ["prs"]) {
  const calls: Record<string, unknown[]> = {};
  const record = (name: string, value: unknown) => (calls[name] ??= []).push(value);
  const key = (skill: StoredSkill) =>
    [skill.record.projectSlug === null ? 0 : 1, skill.record.projectSlug ?? "", skill.record.slug] as [number, string, string];
  const compare = (left: [number, string, string], right: [number, string, string]) =>
    left[0] - right[0] || (left[1] < right[1] ? -1 : left[1] > right[1] ? 1 : 0) || (left[2] < right[2] ? -1 : left[2] > right[2] ? 1 : 0);
  const byVersion = new Map(skills.map((skill) => [skill.record.versionId, skill]));
  const store: LibrarySkillsStore = {
    async readableProjects() {
      return readable.map((slug) => PROJECTS[slug]!);
    },
    async findReadableProject(_workspace, slug) {
      record("findReadableProject", slug);
      return readable.includes(slug) ? PROJECTS[slug]! : null;
    },
    async list(input) {
      record("list", input);
      return skills
        .filter((skill) => skill.record.projectId === null || input.projectIds.includes(skill.record.projectId))
        .sort((a, b) => compare(key(a), key(b)))
        .filter((skill) => !input.after || compare(key(skill), [input.after.rank, input.after.projectSlug, input.after.slug]) > 0)
        .slice(0, input.limit)
        .map((skill) => skill.record);
    },
    async find(input) {
      record("find", input);
      return skills.find((skill) => skill.record.slug === input.slug && skill.record.projectId === input.projectId)?.record ?? null;
    },
    async manifests(versionIds) {
      record("manifests", versionIds);
      return new Map(versionIds.map((id) => [id, (byVersion.get(id)?.files ?? []).map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))]));
    },
    async entryTexts(versionIds) {
      record("entryTexts", versionIds);
      const texts = new Map<string, string>();
      for (const id of versionIds) {
        const entry = byVersion.get(id)?.files.find((file) => file.path === "SKILL.md");
        if (entry) texts.set(id, entry.content);
      }
      return texts;
    },
    async fileText(versionId, path) {
      record("fileText", { versionId, path });
      return byVersion.get(versionId)?.files.find((file) => file.path === path)?.content ?? null;
    },
  };
  return { store, calls };
}

function operations(deps: LibrarySkillsOperationDeps) {
  const [list, get, read] = librarySkillsOperations({ featureEnabled: async () => true, skillsEnabled: async () => true, ...deps });
  return {
    list: async (input: Record<string, unknown> = {}, who = actor()) => (await list!.run({ actor: who, input })) as McpSkillsListOutput,
    get: async (uri: string, who = actor()) => (await get!.run({ actor: who, input: { uri } })) as McpSkillGetOutput,
    read: async (uri: string, who = actor()) => (await read!.run({ actor: who, input: { uri } })) as McpSkillReadOutput,
  };
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConsoleApiError) return { status: error.status, ...error.payload };
    throw error;
  }
  throw new Error("expected a refusal");
}

const CRLF_TEXT = "---\r\nname: deploy\r\ndescription: Ship a release — café ☕, 日本語\r\n---\r\n# Deploy\r\nÇà et là.\r\n";

describe("the operations", () => {
  test("are registered on surface mcp_skills only: never a tool of mcp or page_chat", () => {
    for (const id of [LIBRARY_SKILLS_LIST_OPERATION_ID, LIBRARY_SKILLS_GET_OPERATION_ID, LIBRARY_SKILLS_READ_OPERATION_ID]) {
      const definition = getOperationDefinition(id);
      expect(definition).toMatchObject({ id, class: "read", needsConfirmation: false, surfaces: ["mcp_skills"], guests: false });
    }
    const ids = (surface: OperationActor["surface"]) => listOperationsForActor({ kind: "member", surface, site: null }).map((d) => d.id);
    for (const surface of ["mcp", "page_chat"] as const) expect(ids(surface).filter((id) => id.startsWith("ravi.library.skills."))).toEqual([]);
    expect(ids("mcp_skills").sort()).toEqual([LIBRARY_SKILLS_GET_OPERATION_ID, LIBRARY_SKILLS_LIST_OPERATION_ID, LIBRARY_SKILLS_READ_OPERATION_ID]);
  });

  test("a tool call on surface mcp cannot reach them, and a guest is refused on mcp_skills; both are audited", async () => {
    const audits: Array<{ action: string; metadataJson: Record<string, unknown> }> = [];
    const deps = { insertAudit: async (input: { action: string; metadataJson: Record<string, unknown> }) => void audits.push(input), isRateLimited: () => false };
    expect(await refusal(runOperation({ id: LIBRARY_SKILLS_LIST_OPERATION_ID, actor: actor({ surface: "mcp" }), input: {} }, deps))).toMatchObject({
      status: 404,
      error: "operation_not_found",
    });
    expect(
      await refusal(runOperation({ id: LIBRARY_SKILLS_LIST_OPERATION_ID, actor: actor({ kind: "guest", orgRole: null }), input: {} }, deps)),
    ).toMatchObject({ status: 403, error: "operation_forbidden" });
    expect(audits.map((audit) => audit.action)).toEqual(["operations.run.denied", "operations.run.denied"]);
  });

  test("runOperation runs them as the person on mcp_skills, rate limited per actor and audited", async () => {
    const { store } = fakeStore([stored({ slug: "deploy", files: { "SKILL.md": skillMd("deploy") } })]);
    const audits: string[] = [];
    const keys: string[] = [];
    const result = await runOperation(
      { id: LIBRARY_SKILLS_LIST_OPERATION_ID, actor: actor(), input: {} },
      {
        handlers: librarySkillsOperations({ store, featureEnabled: async () => true, skillsEnabled: async () => true }),
        insertAudit: async (input) => void audits.push(`${input.action}:${String(input.metadataJson.outcome ?? "")}`),
        isRateLimited: (input) => {
          keys.push(input.key);
          return false;
        },
      },
    );
    expect((result.output as McpSkillsListOutput).skills.map((skill) => skill.uri)).toEqual(["skill://org/deploy/SKILL.md"]);
    expect(keys).toEqual([`operations:mcp_skills:${ORG}:user-1`]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toStartWith("operations.run.allowed");
  });
});

describe("entries", () => {
  test("frontmatter from skillEntry over SKILL.md, the manifest from the stored digests and sizes, sorted by path", async () => {
    const skill = stored({
      slug: "deploy",
      projectId: "project-prs",
      projectSlug: "prs",
      files: { "SKILL.md": skillMd("deploy", "Ship a release"), "references/GUIDE.md": "Guide ✓\n", "scripts/run.sh": "echo ok\n" },
    });
    const entry = await buildSkillEntry(skill.record, skill.files, skill.files[0]!.content);
    expect(entry).not.toBeNull();
    expect(entry!.uri).toBe("skill://project/prs/deploy/SKILL.md");
    expect(entry!.frontmatter).toEqual({ name: "deploy", description: "Ship a release" });
    expect(entry!.resources).toEqual(
      skill.files.map((file) => ({ uri: `skill://project/prs/deploy/${file.path}`, digest: `sha256:${file.sha256}`, size: file.bytes })),
    );
    expect(entry!._meta).toEqual({ [LIBRARY_SKILL_META_KEY]: { ref: "prs/deploy", version: 3, contentHash: skill.record.contentHash } });
    // The resource sizes are UTF-8 bytes, not characters.
    expect(entry!.resources.find((resource) => resource.uri.endsWith("GUIDE.md"))!.size).toBe(Buffer.byteLength("Guide ✓\n", "utf8"));
  });

  test("the stored SKILL.md digest and size are the ones skillEntry computes over the stored text, CRLF and non-ASCII included", async () => {
    for (const text of [skillMd("deploy"), CRLF_TEXT, skillMd("deploy", "Déploiement — 日本語 ☕", "Ünïcödé\r\nmixed\nendings\r\n")]) {
      const skill = stored({ slug: "deploy", files: { "SKILL.md": text } });
      const computed = await skillEntry("org/deploy", { "SKILL.md": text });
      expect(computed.resources[0]).toEqual({ uri: "skill://org/deploy/SKILL.md", digest: `sha256:${skill.files[0]!.sha256}`, size: skill.files[0]!.bytes });
      const entry = await buildSkillEntry(skill.record, skill.files, text);
      expect(entry!.resources[0] as unknown).toEqual(computed.resources[0]);
    }
  });

  test("validate against the extension's ListSkillsResult and GetSkillResult schemas", async () => {
    const { store } = fakeStore([
      stored({ slug: "deploy", files: { "SKILL.md": CRLF_TEXT, "references/a.md": "a\r\n" } }),
      stored({ slug: "review", projectId: "project-prs", projectSlug: "prs", files: { "SKILL.md": skillMd("review") } }),
    ]);
    const ops = operations({ store });
    const page = await ops.list();
    expect(page.skills).toHaveLength(2);
    const { skipped: _skipped, ...wire } = page;
    expect(ListSkillsResultSchema.safeParse({ ...wire, resultType: "complete", ttlMs: 60_000, cacheScope: "private" }).success).toBe(true);
    const got = await ops.get("skill://project/prs/review/SKILL.md");
    expect(GetSkillResultSchema.safeParse({ ...got, resultType: "complete", ttlMs: 60_000, cacheScope: "private" }).success).toBe(true);
    expect(got.skill).toEqual(page.skills[1]!);
  });

  test("a skill whose frontmatter name is not its slug is left out and counted, on list, get and read", async () => {
    const wrong = stored({ slug: "deploy", files: { "SKILL.md": skillMd("deploy-v2") } });
    const missing = stored({ slug: "nofront", files: { "SKILL.md": "# no frontmatter\n" } });
    const fine = stored({ slug: "fine", files: { "SKILL.md": skillMd("fine") } });
    const { store } = fakeStore([wrong, missing, fine]);
    const ops = operations({ store });
    const page = await ops.list();
    expect(page.skills.map((skill) => skill.uri)).toEqual(["skill://org/fine/SKILL.md"]);
    expect(page.skipped).toBe(2);
    expect(await refusal(ops.get("skill://org/deploy/SKILL.md"))).toEqual({ status: 404, error: "skill_not_found" });
    expect(await refusal(ops.read("skill://org/deploy/SKILL.md"))).toEqual({ status: 404, error: "skill_not_found" });
  });

  test("a stored digest or size that disagrees with the stored text leaves the skill out", async () => {
    const skill = stored({ slug: "deploy", files: { "SKILL.md": skillMd("deploy") } });
    const text = skill.files[0]!.content;
    expect(await buildSkillEntry(skill.record, [{ ...skill.files[0]!, sha256: "0".repeat(64) }], text)).toBeNull();
    expect(await buildSkillEntry(skill.record, [{ ...skill.files[0]!, bytes: skill.files[0]!.bytes + 1 }], text)).toBeNull();
    expect(await buildSkillEntry(skill.record, [{ ...skill.files[0]!, path: "../SKILL.md" }, skill.files[0]!], text)).toBeNull();
    expect(await buildSkillEntry(skill.record, [], text)).toBeNull();
    expect(await buildSkillEntry(skill.record, skill.files, null)).toBeNull();
  });
});

describe("list", () => {
  test("org skills first, then by project slug, then by slug; only readable projects", async () => {
    const { store, calls } = fakeStore(
      [
        stored({ slug: "zeta", files: { "SKILL.md": skillMd("zeta") } }),
        stored({ slug: "alpha", projectId: "project-prs", projectSlug: "prs", files: { "SKILL.md": skillMd("alpha") } }),
        stored({ slug: "beta", files: { "SKILL.md": skillMd("beta") } }),
        stored({ slug: "secret", projectId: "project-ops", projectSlug: "ops", files: { "SKILL.md": skillMd("secret") } }),
      ],
      ["prs"],
    );
    const page = await operations({ store }).list();
    expect(page.skills.map((skill) => skill.uri)).toEqual([
      "skill://org/beta/SKILL.md",
      "skill://org/zeta/SKILL.md",
      "skill://project/prs/alpha/SKILL.md",
    ]);
    expect(page.nextCursor).toBeUndefined();
    expect(page.skipped).toBe(0);
    expect((calls.list![0] as { projectIds: string[] }).projectIds).toEqual(["project-prs"]);
  });

  test("pages of 50 with an opaque cursor; the cursor names the last skill looked at, served or left out", async () => {
    const skills = Array.from({ length: LIBRARY_SKILLS_PAGE_SIZE + 3 }, (_, index) => {
      const slug = `s${String(index).padStart(3, "0")}`;
      // The 50th of the first page is left out: the next page still starts after it.
      return stored({ slug, files: { "SKILL.md": skillMd(index === LIBRARY_SKILLS_PAGE_SIZE - 1 ? "other" : slug) } });
    });
    const { store } = fakeStore(skills);
    const ops = operations({ store });
    const first = await ops.list();
    expect(first.skills).toHaveLength(LIBRARY_SKILLS_PAGE_SIZE - 1);
    expect(first.skipped).toBe(1);
    expect(first.nextCursor).toStartWith("rsk1.");
    expect(decodeSkillsCursor(first.nextCursor!)).toEqual({ rank: 0, projectSlug: "", slug: "s049" });
    const second = await ops.list({ cursor: first.nextCursor });
    expect(second.skills.map((skill) => skill.uri)).toEqual(["s050", "s051", "s052"].map((slug) => `skill://org/${slug}/SKILL.md`));
    expect(second.nextCursor).toBeUndefined();
  });

  test("a cursor this server did not give is refused as a bad payload", async () => {
    const { store } = fakeStore([]);
    const ops = operations({ store });
    for (const cursor of ["nope", "rsk1.!!!", `rsk1.${Buffer.from("[2,\"\",\"a\"]").toString("base64url")}`, `rsk1.${Buffer.from("[0,\"prs\",\"a\"]").toString("base64url")}`]) {
      expect(await refusal(ops.list({ cursor }))).toMatchObject({ status: 400, error: "payload_invalid" });
    }
    const key = { rank: 1 as const, projectSlug: "prs", slug: "deploy" };
    expect(decodeSkillsCursor(encodeSkillsCursor(key))).toEqual(key);
  });

  test("empty, with no store read, when the switch is off, the Library is off for the role, or the actor is not a person on mcp_skills", async () => {
    const skills = [stored({ slug: "deploy", files: { "SKILL.md": skillMd("deploy") } })];
    const cases: Array<[LibrarySkillsOperationDeps, OperationActor]> = [
      [{ skillsEnabled: async () => false }, actor()],
      [{ featureEnabled: async () => false }, actor()],
      [{}, actor({ surface: "mcp" })],
      [{}, actor({ boundProjectId: "project-prs" })],
      [{}, actor({ kind: "guest", orgRole: null })],
    ];
    for (const [deps, who] of cases) {
      const { store, calls } = fakeStore(skills);
      const ops = operations({ store, ...deps });
      expect(await ops.list({}, who)).toEqual({ skills: [], skipped: 0 });
      expect(await refusal(ops.get("skill://org/deploy/SKILL.md", who))).toEqual({ status: 404, error: "skill_not_found" });
      expect(await refusal(ops.read("skill://org/deploy/SKILL.md", who))).toEqual({ status: 404, error: "skill_not_found" });
      expect(calls).toEqual({});
    }
  });

  test("the switch is read for the actor's organization, and the feature is console.library", async () => {
    const seen: string[] = [];
    const { store } = fakeStore([]);
    const ops = operations({
      store,
      skillsEnabled: async (organizationId) => {
        seen.push(`switch:${organizationId}`);
        return true;
      },
      featureEnabled: async (_actor, key) => {
        seen.push(`feature:${key}`);
        return true;
      },
    });
    await ops.list();
    expect(seen).toEqual(["feature:console.library", `switch:${ORG}`]);
  });
});

describe("get and read", () => {
  const skills = () => [
    stored({ slug: "deploy", files: { "SKILL.md": CRLF_TEXT, "references/GUIDE.md": "Guía — ✓\r\n", "data.json": "{}\n" } }),
    stored({ slug: "review", projectId: "project-prs", projectSlug: "prs", files: { "SKILL.md": skillMd("review") } }),
    stored({ slug: "secret", projectId: "project-ops", projectSlug: "ops", files: { "SKILL.md": skillMd("secret"), "notes.md": "hidden" } }),
  ];

  test("get answers the entry; read answers a manifest file as stored, with its mime type", async () => {
    const all = skills();
    const ops = operations({ store: fakeStore(all).store });
    const got = await ops.get("skill://org/deploy/SKILL.md");
    expect(got.skill.uri).toBe("skill://org/deploy/SKILL.md");
    expect(got.skill.resources.map((resource) => resource.uri)).toEqual([
      "skill://org/deploy/SKILL.md",
      "skill://org/deploy/data.json",
      "skill://org/deploy/references/GUIDE.md",
    ]);
    for (const file of all[0]!.files) {
      const uri = `skill://org/deploy/${file.path}`;
      const read = await ops.read(uri);
      expect(read).toEqual({ contents: [{ uri, mimeType: file.path.endsWith(".md") ? "text/markdown" : "text/plain", text: file.content }] });
      expect(Buffer.byteLength(read.contents[0]!.text, "utf8")).toBe(file.bytes);
    }
  });

  test("a project the person does not read is the same answer as no skill, and nothing of it is loaded", async () => {
    const { store, calls } = fakeStore(skills(), ["prs"]);
    const ops = operations({ store });
    expect(await refusal(ops.get("skill://project/ops/secret/SKILL.md"))).toEqual({ status: 404, error: "skill_not_found" });
    expect(await refusal(ops.read("skill://project/ops/secret/notes.md"))).toEqual({ status: 404, error: "skill_not_found" });
    expect(await refusal(ops.get("skill://project/nope/secret/SKILL.md"))).toEqual({ status: 404, error: "skill_not_found" });
    expect(calls.find).toBeUndefined();
    expect(calls.fileText).toBeUndefined();
    // An org address never reaches a project skill of the same slug.
    expect(await refusal(ops.get("skill://org/review/SKILL.md"))).toEqual({ status: 404, error: "skill_not_found" });
  });

  test("read refuses anything outside the current manifest without reading a file", async () => {
    const { store, calls } = fakeStore(skills());
    const ops = operations({ store });
    for (const uri of [
      "skill://org/deploy/missing.md",
      "skill://org/deploy/references/../SKILL.md",
      "skill://org/deploy/./SKILL.md",
      "skill://org/deploy/",
      "skill://org/deploy",
      "skill://org/DEPLOY/SKILL.md",
      "https://example.test/SKILL.md",
    ]) {
      expect(await refusal(ops.read(uri))).toEqual({ status: 404, error: "skill_not_found" });
    }
    expect(calls.fileText).toBeUndefined();
  });

  test("get takes only a SKILL.md address", async () => {
    const ops = operations({ store: fakeStore(skills()).store });
    for (const uri of ["skill://org/deploy/data.json", "skill://org/deploy", "skill://project/prs/review", "file:///etc/passwd"]) {
      expect(await refusal(ops.get(uri))).toEqual({ status: 404, error: "skill_not_found" });
    }
  });
});

describe("addresses", () => {
  test("parse the org and project forms, and nothing else", () => {
    expect(parseSkillUri("skill://org/deploy/SKILL.md")).toEqual({ projectSlug: null, slug: "deploy" });
    expect(parseSkillUri("skill://project/prs/deploy/SKILL.md")).toEqual({ projectSlug: "prs", slug: "deploy" });
    for (const uri of ["skill://org/deploy/skill.md", "skill://org/-x/SKILL.md", "skill://project/p%2Fq/deploy/SKILL.md", "skill://other/deploy/SKILL.md"]) {
      expect(parseSkillUri(uri)).toBeNull();
    }
    expect(parseSkillFileUri("skill://project/prs/deploy/references/GUIDE.md")).toEqual({
      projectSlug: "prs",
      slug: "deploy",
      path: "references/GUIDE.md",
    });
    expect(parseSkillFileUri("skill://org/deploy/a//b.md")).toBeNull();
    expect(parseSkillFileUri(`skill://org/deploy/${"a".repeat(2100)}`)).toBeNull();
  });
});
