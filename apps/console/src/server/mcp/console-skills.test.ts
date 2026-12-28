import { createHash, createHmac } from "node:crypto";
import { testRole } from "@/server/console/authorization/test-helpers";
import { describe, expect, test } from "bun:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";

import { ConsoleApiError } from "@/server/console/api-error";
import { prepareLibraryFiles } from "@/server/console/library/files";
import type { LibrarySkillRecord } from "@/server/console/library/mcp-skills";
import { librarySkillsOperations, type LibrarySkillsOperationDeps, type LibrarySkillsStore } from "@/server/console/operations/library-skills";
import { runOperation } from "@/server/console/operations/registry";
import type { OperationRunResult } from "@/server/console/operations/types";

import { handleMcpRequest } from "../../../workers/mcp/src/index";
import { BRIDGE_TOKEN, makeAccessToken, makeBridge, makeEnv, makeFakeDb } from "../../../workers/mcp/src/test-support";
import type { AgentBridge } from "./agent-bridges";
import {
  getConsoleMcpSkill,
  handleConsoleSkillsGetRequest,
  handleConsoleSkillsListRequest,
  handleConsoleSkillsReadRequest,
  listConsoleMcpSkills,
  readConsoleMcpSkillFile,
  type ConsoleMcpSkillsDeps,
} from "./console-skills";
import { CONSOLE_MCP_SCOPES, type ConsoleMcpCaller } from "./console-tools";

// Skills over MCP on the Console endpoint: the adapter that serves people's bridges only (an agent run's bridge gets nothing), the
// skills scope (an empty list without it, the scope challenge on get and read), the HMAC routes, and the official SDK client's
// SkillsClient end to end through the Worker (`handleMcpRequest`), verifying digest, size and frontmatter of CRLF and non-ASCII
// files. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Skills).

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const BRIDGE = "33333333-3333-4333-8333-333333333333";
const KIND = "fake_agents";
const ALL_SCOPES = [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.skills];

const CRLF_SKILL = "---\r\nname: deploy\r\ndescription: Ship a release — café ☕, 日本語\r\n---\r\n# Deploy\r\nÇà et là.\r\n";
const GUIDE = "Guía — ✓\r\nZeile zwei: ü\n";

function caller(scopes: string[] = ALL_SCOPES): ConsoleMcpCaller {
  return { organizationId: ORG, userId: USER, bridgeId: BRIDGE, scopes, requestId: "req_1" };
}

/** One org skill (CRLF and non-ASCII text) and one project skill, stored as the Library stores them. */
function fakeStore(): LibrarySkillsStore {
  const prepare = (files: Record<string, string>) => prepareLibraryFiles(Object.entries(files).map(([path, content]) => ({ path, content })));
  const deploy = prepare({ "SKILL.md": CRLF_SKILL, "references/GUIDE.md": GUIDE });
  const review = prepare({ "SKILL.md": "---\nname: review\ndescription: Review a change\n---\nLook closely.\n" });
  const skills: Array<{ record: LibrarySkillRecord; files: typeof deploy.files }> = [
    {
      record: { itemId: "i1", versionId: "v1", slug: "deploy", projectId: null, projectSlug: null, version: 4, contentHash: deploy.contentHash },
      files: deploy.files,
    },
    {
      record: { itemId: "i2", versionId: "v2", slug: "review", projectId: "p1", projectSlug: "prs", version: 1, contentHash: review.contentHash },
      files: review.files,
    },
  ];
  const byVersion = (id: string) => skills.find((skill) => skill.record.versionId === id);
  return {
    readableProjects: async () => [{ id: "p1", slug: "prs" }],
    findReadableProject: async (_workspace, slug) => (slug === "prs" ? { id: "p1", slug: "prs" } : null),
    list: async (input) => skills.map((skill) => skill.record).filter((record) => !record.projectId || input.projectIds.includes(record.projectId)),
    find: async (input) => skills.find((skill) => skill.record.slug === input.slug && skill.record.projectId === input.projectId)?.record ?? null,
    manifests: async (ids) => new Map(ids.map((id) => [id, (byVersion(id)?.files ?? []).map(({ path, bytes, sha256 }) => ({ path, bytes, sha256 }))])),
    entryTexts: async (ids) => new Map(ids.flatMap((id) => byVersion(id)?.files.filter((file) => file.path === "SKILL.md").map((file) => [id, file.content] as [string, string]) ?? [])),
    fileText: async (id, path) => byVersion(id)?.files.find((file) => file.path === path)?.content ?? null,
  };
}

/** The adapter's dependencies: the person a member of an organization with the Library, the operations on a fake store. */
function makeDeps(input: { bridgeKind?: string; operations?: LibrarySkillsOperationDeps } = {}) {
  const runs: Array<{ id: string; surface: string; input: unknown }> = [];
  const audits: string[] = [];
  const bridge: AgentBridge = {
    kind: KIND,
    deniedOperations: [],
    alwaysAsk: () => false,
    resolve: async () => null,
    consumeApproval: async () => null,
  } as unknown as AgentBridge;
  const deps: ConsoleMcpSkillsDeps = {
    loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: ["read"], bridgeKind: input.bridgeKind ?? null }),
    bridges: () => new Map([[KIND, bridge]]),
    runOperation: async (args): Promise<OperationRunResult> => {
      runs.push({ id: args.id, surface: args.actor.surface, input: args.input });
      return runOperation(args, {
        handlers: librarySkillsOperations({ store: fakeStore(), featureEnabled: async () => true, skillsEnabled: async () => true, ...input.operations }),
        insertAudit: async (audit) => void audits.push(`${audit.action}:${String(audit.metadataJson.outcome ?? "")}`),
        isRateLimited: () => false,
      });
    },
  };
  return { deps, runs, audits };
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

describe("the Console adapter", () => {
  test("runs the operations as the person, on surface mcp_skills", async () => {
    const { deps, runs } = makeDeps();
    const list = await listConsoleMcpSkills(caller(), {}, deps);
    expect(list.skills.map((skill) => skill.uri)).toEqual(["skill://org/deploy/SKILL.md", "skill://project/prs/review/SKILL.md"]);
    expect(list).not.toHaveProperty("skipped");
    const got = await getConsoleMcpSkill(caller(), { uri: "skill://org/deploy/SKILL.md" }, deps);
    expect(got.skill).toEqual(list.skills[0]!);
    const read = await readConsoleMcpSkillFile(caller(), { uri: "skill://org/deploy/references/GUIDE.md" }, deps);
    expect(read.contents).toEqual([{ uri: "skill://org/deploy/references/GUIDE.md", mimeType: "text/markdown", text: GUIDE }]);
    expect(runs.map((run) => [run.id, run.surface])).toEqual([
      ["ravi.library.skills.list", "mcp_skills"],
      ["ravi.library.skills.get", "mcp_skills"],
      ["ravi.library.skills.read", "mcp_skills"],
    ]);
  });

  test("an agent run's bridge gets an empty list and skill_not_found, and no operation runs", async () => {
    const { deps, runs } = makeDeps({ bridgeKind: KIND });
    expect(await listConsoleMcpSkills(caller(), {}, deps)).toEqual({ skills: [] });
    expect(await refusal(getConsoleMcpSkill(caller(), { uri: "skill://org/deploy/SKILL.md" }, deps))).toEqual({ status: 404, error: "skill_not_found" });
    expect(await refusal(readConsoleMcpSkillFile(caller(), { uri: "skill://org/deploy/SKILL.md" }, deps))).toEqual({ status: 404, error: "skill_not_found" });
    expect(runs).toEqual([]);
  });

  test("without the skills scope: an empty list, and the scope challenge on get and read; no operation runs", async () => {
    const { deps, runs } = makeDeps();
    const readOnly = caller([CONSOLE_MCP_SCOPES.read]);
    expect(await listConsoleMcpSkills(readOnly, {}, deps)).toEqual({ skills: [] });
    for (const call of [getConsoleMcpSkill, readConsoleMcpSkillFile]) {
      expect(await refusal(call(readOnly, { uri: "skill://org/deploy/SKILL.md" }, deps))).toMatchObject({
        status: 403,
        error: "scope_required",
        reason: CONSOLE_MCP_SCOPES.skills,
      });
    }
    expect(runs).toEqual([]);
  });

  test("the base read scope and the membership are required first", async () => {
    const { deps } = makeDeps();
    expect(await refusal(listConsoleMcpSkills(caller([CONSOLE_MCP_SCOPES.skills]), {}, deps))).toMatchObject({ status: 403, error: "scope_required" });
    const revoked = { ...deps, loadMember: async () => null };
    expect(await refusal(listConsoleMcpSkills(caller(), {}, revoked))).toEqual({ status: 403, error: "mcp_access_revoked" });
    expect(await refusal(getConsoleMcpSkill(caller(), { uri: "skill://org/deploy/SKILL.md" }, revoked))).toEqual({ status: 403, error: "mcp_access_revoked" });
  });

  test("the organization's switch off: an empty list, and skill_not_found on get and read", async () => {
    const { deps } = makeDeps({ operations: { skillsEnabled: async () => false } });
    expect(await listConsoleMcpSkills(caller(), {}, deps)).toEqual({ skills: [] });
    expect(await refusal(getConsoleMcpSkill(caller(), { uri: "skill://org/deploy/SKILL.md" }, deps))).toEqual({ status: 404, error: "skill_not_found" });
    expect(await refusal(readConsoleMcpSkillFile(caller(), { uri: "skill://org/deploy/SKILL.md" }, deps))).toEqual({ status: 404, error: "skill_not_found" });
  });
});

describe("the HMAC routes", () => {
  const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };

  function signedRequest(path: string, body: unknown, key = hmacConfig.currentKey) {
    const bodyText = JSON.stringify(body);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(bodyText).digest("hex")].join("\n");
    return new Request(`https://console.plataforma.example.test${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-request-id": "req_route",
        "x-ravi-hmac-timestamp": timestamp,
        "x-ravi-hmac-key-id": hmacConfig.currentId,
        "x-ravi-hmac-signature": createHmac("sha256", key).update(signingString).digest("base64"),
      },
      body: bodyText,
    });
  }

  const body = { organizationId: ORG, userId: USER, bridgeId: BRIDGE, scopes: ALL_SCOPES };

  test("answer a signed Worker request, and refuse a bad signature, a bad body and a long address", async () => {
    const { deps, runs } = makeDeps();
    const list = await handleConsoleSkillsListRequest(signedRequest("/api/internal/mcp/console/skills/list", body), { ...deps, hmacConfig });
    expect(list.status).toBe(200);
    expect(((await list.json()) as { skills: unknown[] }).skills).toHaveLength(2);

    const get = await handleConsoleSkillsGetRequest(
      signedRequest("/api/internal/mcp/console/skills/get", { ...body, uri: "skill://org/nope/SKILL.md" }),
      { ...deps, hmacConfig },
    );
    expect(get.status).toBe(404);
    expect(await get.json()).toMatchObject({ error: "skill_not_found" });

    const forged = await handleConsoleSkillsReadRequest(
      signedRequest("/api/internal/mcp/console/skills/read", { ...body, uri: "skill://org/deploy/SKILL.md" }, "wrong-key"),
      { ...deps, hmacConfig },
    );
    expect(forged.status).toBe(401);

    // Signed for one route, sent to another.
    const moved = signedRequest("/api/internal/mcp/console/skills/list", { ...body, uri: "skill://org/deploy/SKILL.md" });
    expect((await handleConsoleSkillsReadRequest(new Request("https://console.plataforma.example.test/api/internal/mcp/console/skills/read", moved), { ...deps, hmacConfig })).status).toBe(401);

    for (const bad of [{ ...body, uri: "" }, { ...body, uri: "x".repeat(2049) }, { ...body }]) {
      const response = await handleConsoleSkillsGetRequest(signedRequest("/api/internal/mcp/console/skills/get", bad), { ...deps, hmacConfig });
      expect(response.status).toBe(400);
    }
    const longCursor = await handleConsoleSkillsListRequest(
      signedRequest("/api/internal/mcp/console/skills/list", { ...body, cursor: "c".repeat(513) }),
      { ...deps, hmacConfig },
    );
    expect(longCursor.status).toBe(400);
    expect(runs.map((run) => run.id)).toEqual(["ravi.library.skills.list", "ravi.library.skills.get"]);
  });
});

describe("the official SDK client, through the Worker", () => {
  const CONSOLE_URL = `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`;

  /** The Worker (`handleMcpRequest`) in front of the Console skills routes, as a fetch an SDK client can be given. */
  function harness(scopes: string[] = ["mcp.console.tools.read", "mcp.console.skills.read"]) {
    const { deps, audits } = makeDeps();
    const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };
    const routes: Record<string, (request: Request, routeDeps: typeof deps & { hmacConfig: typeof hmacConfig }) => Promise<Response>> = {
      "/api/internal/mcp/console/skills/list": handleConsoleSkillsListRequest,
      "/api/internal/mcp/console/skills/get": handleConsoleSkillsGetRequest,
      "/api/internal/mcp/console/skills/read": handleConsoleSkillsReadRequest,
    };
    const consolePaths: string[] = [];
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      const request = url instanceof Request ? url : new Request(String(url), init);
      const path = new URL(request.url).pathname;
      consolePaths.push(path);
      const route = routes[path];
      if (!route) return Response.json({ error: "not_found" }, { status: 404 });
      return route(request, { ...deps, hmacConfig });
    }) as typeof fetch;
    const db = makeFakeDb([
      { match: "from mcp_bridges", rows: [makeBridge()] },
      { match: "from mcp_oauth_tokens token", rows: [makeAccessToken({ scopesJson: scopes })] },
    ]);
    const env = makeEnv();
    const workerFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      const request = url instanceof Request ? url : new Request(String(url), init);
      const headers = new Headers(request.headers);
      headers.set("authorization", "Bearer mcp_at_secret");
      return handleMcpRequest({
        request: new Request(request.url, {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "DELETE" ? undefined : await request.text(),
        }),
        env,
        db,
        requestId: "req_sdk",
        fetchImpl,
      });
    }) as typeof fetch;
    return { workerFetch, consolePaths, audits, db };
  }

  async function connect(scopes?: string[]) {
    const h = harness(scopes);
    const client = new Client({ name: "skills-client", version: "1.0.0" }, { capabilities: {}, versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(CONSOLE_URL), { fetch: h.workerFetch }));
    return { client, skills: new SkillsClient(client), ...h };
  }

  test("lists, gets and reads with verified: true, CRLF and non-ASCII text included", async () => {
    const { client, skills, consolePaths, audits, db } = await connect();
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      expect(skills.supported).toBe(true);
      const listing = await skills.list();
      expect(listing.invalid).toEqual([]);
      expect(listing.skills.map((skill) => skill.uri)).toEqual(["skill://org/deploy/SKILL.md", "skill://project/prs/review/SKILL.md"]);
      expect(listing.ttlMs).toBe(300000);
      expect(listing.cacheScope).toBe("private");

      const deploy = listing.skills[0]!;
      const { skill } = await skills.get(deploy.uri);
      expect(skill).toEqual(deploy);

      const entry = await skills.read(skill);
      expect(entry.verified).toBe(true);
      expect(entry.text).toBe(CRLF_SKILL);
      expect(entry.frontmatter).toMatchObject({ name: "deploy", description: "Ship a release — café ☕, 日本語" });

      const guide = await skills.read(skill, "references/GUIDE.md");
      expect(guide.verified).toBe(true);
      expect(guide.text).toBe(GUIDE);
      expect(guide.bytes.byteLength).toBe(Buffer.byteLength(GUIDE, "utf8"));

      const review = await skills.read(listing.skills[1]!);
      expect(review.verified).toBe(true);

      expect(consolePaths.filter((path) => path.includes("/skills/"))).toEqual([
        "/api/internal/mcp/console/skills/list",
        "/api/internal/mcp/console/skills/get",
        "/api/internal/mcp/console/skills/read",
        "/api/internal/mcp/console/skills/read",
        "/api/internal/mcp/console/skills/read",
      ]);
      expect(audits.every((audit) => audit.startsWith("operations.run.allowed"))).toBe(true);
      const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events")).map((event) => event.values[3]);
      expect(events).toEqual(expect.arrayContaining(["skills_list", "skills_get", "resources_read"]));
    } finally {
      await client.close();
    }
  });

  test("a token without the skills scope lists nothing and cannot read", async () => {
    const { client, skills } = await connect(["mcp.console.tools.read"]);
    try {
      const listing = await skills.list();
      expect(listing.skills).toEqual([]);
      await expect(skills.get("skill://org/deploy/SKILL.md")).rejects.toThrow();
    } finally {
      await client.close();
    }
  });
});
