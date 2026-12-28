import { createHash, createHmac } from "node:crypto";
import { testRole } from "@/server/console/authorization/test-helpers";
import { describe, expect, test } from "bun:test";

import { ConsoleApiError } from "@/server/console/api-error";
import {
  listOperationDefinitions,
  PAGES_SHIP_OPERATION_ID,
  type OperationDefinition,
  type OperationRunResult,
} from "@/server/console/operations";
import {
  checkPagesShipFiles,
  openPagesShipFileUpload,
  pagesShipFilesIn,
  pagesShipFromFileInputs,
  pagesShipNeedsUpload,
  preparePagesShipUpload,
  runPagesShip,
  type PagesShipDeps,
} from "@/server/console/operations/pages-ship";
import { validateManifestFilePath } from "@/server/console/pages/policy";

import type { AgentBridge } from "./agent-bridges";
import { CONFIRMATION_STAGE_TTL_MS, UPLOAD_SESSION_TTL_MS, type ConsumeConfirmationInput } from "./confirmations";
import { BACKGROUND_POLL_INTERVAL_MS, cancelConsoleMcpTask, readConsoleMcpTask, type McpTaskRow, type McpTaskStore } from "./console-tasks";
import {
  callConsoleMcpTool,
  CONSOLE_MCP_SCOPES,
  handleConsoleToolsCallRequest,
  listConsoleMcpTools,
  type ConsoleMcpCallResult,
  type ConsoleMcpCaller,
  type ConsoleMcpProtocol,
  type ConsoleMcpToolsDeps,
} from "./console-tools";

// The files extension (`io.modelcontextprotocol/files`) on `ravi_pages_ship`, through the Console mode with the real ship
// operation and its storage faked: the variant in tools/list, the confirmation, `upload_required`, the retry (inline or as a
// background task), and every refusal. See `.ravi/specs/console/mcp-bridges/SPEC.md` (Files) and CHECKS.md (Files).

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const OTHER_USER = "44444444-4444-4444-8444-444444444444";
const BRIDGE = "33333333-3333-4333-8333-333333333333";
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN_X = "aaaaaaaa-0000-4000-8000-000000000001";
const TOKEN_Y = "aaaaaaaa-0000-4000-8000-000000000003";
const CLIENT_X = "cccccccc-0000-4000-8000-00000000000a";
const CLIENT_Y = "cccccccc-0000-4000-8000-00000000000b";
const CLIENT_OF_TOKEN: Record<string, string> = { [TOKEN_X]: CLIENT_X, [TOKEN_Y]: CLIENT_Y };
const NOW = Date.parse("2026-11-25T12:00:00Z");
const KEYS = { current: { id: "k2", key: "current-secret-key" } };
const SITE = { id: "site-1", slug: "acme-prs", defaultHostname: "acme-prs.servico.example.test", defaultVisibility: "private" };
const TASK_ID = `mct_${"C".repeat(43)}`;
const FILES_EXTENSION = "io.modelcontextprotocol/files";

const HTML = Buffer.from("<!doctype html><h1>Oi</h1>");
const SCRIPT = Buffer.from("console.log('oi')");
const digest = (bytes: Buffer) => ({ algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("base64url") });
const hex = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const FILE_INPUTS = [
  { id: "f1", name: "index.html", mimeType: "text/html", size: HTML.byteLength, digest: digest(HTML) },
  { id: "f2", name: "app.js", mimeType: "text/javascript", size: SCRIPT.byteLength, digest: digest(SCRIPT) },
];
const ARGS = { project: "prs", title: "App", route: "/app", files: FILE_INPUTS, paths: ["index.html", "assets/app.js"] };
const STAGED = { project: PROJECT, title: "App", route: "/app", visibility: "private", staged: true, upload: "files_extension" };

function protocol(client: Partial<ConsoleMcpProtocol["client"]> = {}): ConsoleMcpProtocol {
  return {
    era: "modern",
    version: "2026-07-28",
    client: { elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false, ...client },
  };
}

const FILES = protocol({ filesUpload: true });
const FILES_FORM = protocol({ filesUpload: true, elicitationForm: true });
const FILES_TASKS = protocol({ filesUpload: true, tasks: true });

function caller(input: Partial<ConsoleMcpCaller> = {}): ConsoleMcpCaller {
  return {
    organizationId: ORG,
    userId: USER,
    bridgeId: BRIDGE,
    scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
    requestId: "req_1",
    tokenId: TOKEN_X,
    protocol: FILES,
    ...input,
  };
}

/** `mcp_tasks` in memory: a terminal row never changes, an expired row is never found. */
function memoryTaskStore(): { store: McpTaskStore; rows: McpTaskRow[] } {
  const rows: McpTaskRow[] = [];
  const store: McpTaskStore = {
    async insert(row) {
      const full = { id: crypto.randomUUID(), refId: null, statusMessage: null, resultJson: null, errorJson: null, cancelRequestedAt: null, leaseExpiresAt: null, commitStartedAt: null, ...row } as McpTaskRow;
      rows.push(full);
      return { ...full };
    },
    async findBound(binding, hash, now) {
      const row = rows.find(
        (candidate) =>
          candidate.taskIdHash === hash &&
          candidate.organizationId === binding.organizationId &&
          candidate.bridgeId === binding.bridgeId &&
          candidate.oauthClientId === binding.oauthClientId &&
          candidate.subjectUserId === binding.userId &&
          candidate.expiresAt.getTime() > now.getTime(),
      );
      return row ? { ...row } : null;
    },
    async findById(id) {
      const row = rows.find((candidate) => candidate.id === id);
      return row ? { ...row } : null;
    },
    async updateWorking(id, patch, condition = {}) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row || row.status !== "working") return null;
      if (condition.uncommitted && row.commitStartedAt) return null;
      if (condition.leaseExpiredBy && !(row.leaseExpiresAt && row.leaseExpiresAt.getTime() <= condition.leaseExpiredBy.getTime())) return null;
      Object.assign(row, patch);
      return { ...row };
    },
    async claimCommit(id, now, leaseExpiresAt) {
      const row = rows.find((candidate) => candidate.id === id);
      if (!row || row.status !== "working" || row.commitStartedAt || row.cancelRequestedAt) return null;
      if (row.leaseExpiresAt && row.leaseExpiresAt.getTime() <= now.getTime()) return null;
      Object.assign(row, { commitStartedAt: now, leaseExpiresAt });
      return { ...row };
    },
    async clearExpiredResults() {},
  };
  return { store, rows };
}

/** The path an upload session keeps for a submitted manifest path: the real session's normalization. */
function normalizedPath(path: string): string {
  const result = validateManifestFilePath(path);
  if (!result.ok) throw new Error(`the session would refuse ${path}`);
  return result.path;
}

/**
 * The Console mode with the registry's ship definition, whose hooks run the real ship code against a fake storage: upload
 * sessions are recorded by idempotency key, and the finalize publishes (or fails, as told).
 */
function harness(input: { finalizeFails?: string; operations?: (ship: OperationDefinition) => OperationDefinition[]; bridgeKind?: unknown; bridges?: () => ReadonlyMap<string, AgentBridge> } = {}) {
  const sessions: Array<{ key: string; ttlSeconds?: number; manifest: Record<string, unknown> }> = [];
  const finalizes: Array<Record<string, unknown>> = [];
  const links: unknown[] = [];
  const pagesDeps: PagesShipDeps = {
    basesCaller: () => ({}) as never,
    now: () => NOW,
    findProject: (async () => ({ id: PROJECT, slug: "prs", status: "active" })) as unknown as PagesShipDeps["findProject"],
    findDefaultSite: async () => SITE,
    // As the real session does, the manifest it keeps and the targets it lists carry each path as validateManifestFilePath
    // normalizes it (percent-encoding decoded), not as the call submitted it.
    createUploadSession: (async (call: { input: { idempotencyKey: string; packageManifest: { entrypoint?: string; files: Array<{ path: string; contentType?: string }> } }; ttlSeconds?: number }) => {
      const manifest = {
        ...call.input.packageManifest,
        ...(call.input.packageManifest.entrypoint ? { entrypoint: normalizedPath(call.input.packageManifest.entrypoint) } : {}),
        files: call.input.packageManifest.files.map((file) => ({ ...file, path: normalizedPath(file.path) })),
      };
      sessions.push({ key: call.input.idempotencyKey, ttlSeconds: call.ttlSeconds, manifest });
      return {
        uploadSession: { id: `upload-${sessions.length}` },
        uploadPolicy: {
          driver: "object_storage",
          expiresAt: new Date(NOW + (call.ttlSeconds ?? 900) * 1000).toISOString(),
          files: manifest.files.map((file) => ({
            path: file.path,
            method: "PUT",
            url: `https://r2.test/staging/${encodeURI(file.path)}?X-Amz-Signature=secret-signature`,
            headers: { "content-type": file.contentType ?? "text/plain", "x-amz-meta-ravi-path": file.path },
          })),
        },
      };
    }) as unknown as PagesShipDeps["createUploadSession"],
    findUploadSessionId: async (lookup) => {
      const index = sessions.findIndex((session) => session.key === lookup.idempotencyKey);
      return index < 0 ? null : { id: `upload-${index + 1}`, status: "created", fileManifestJson: sessions[index]!.manifest };
    },
    finalize: (async (call: { input: Record<string, unknown> }) => {
      if (input.finalizeFails) throw new ConsoleApiError(502, { error: input.finalizeFails });
      finalizes.push(call.input);
      const publish = call.input.publish as { route: { path: string; visibility: string } };
      return {
        artifact: { id: "artifact-1" },
        release: { id: "release-1" },
        routes: [{ path: publish.route.path, visibility: publish.route.visibility }],
        url: `https://${SITE.defaultHostname}${publish.route.path}`,
      };
    }) as unknown as PagesShipDeps["finalize"],
    uploadLink: (link) => {
      links.push(link);
      return "https://console.test/api/public/pages/mcp-uploads/rpu1.x.y";
    },
    storage: {} as PagesShipDeps["storage"],
  };
  const registered = listOperationDefinitions().find((definition) => definition.id === PAGES_SHIP_OPERATION_ID)!;
  const ship: OperationDefinition = {
    ...registered,
    prepareConfirmation: (call) => preparePagesShipUpload(call, pagesDeps),
    mcpFiles: {
      ...registered.mcpFiles!,
      precheck: (actor, shipInput) => checkPagesShipFiles(actor, shipInput, pagesDeps),
      openUpload: (call) => openPagesShipFileUpload(call, pagesDeps),
    },
  };
  const runs: Array<Parameters<NonNullable<ConsoleMcpToolsDeps["runOperation"]>>[0]> = [];
  const consumed: ConsumeConfirmationInput[] = [];
  const scheduled: Array<() => Promise<void>> = [];
  const tasks = memoryTaskStore();
  let nextId = 0;
  const deps: ConsoleMcpToolsDeps = {
    loadMember: async () => ({ orgRole: testRole("developer"), email: "ana@example.com", capabilityClasses: ["read", "write"], bridgeKind: input.bridgeKind }),
    listOperations: () => (input.operations ? input.operations(ship) : [ship]),
    // The registry's run of the ship, with its storage faked: `beforeDispatch` spends the token, `beforeCommit` is the ship's.
    runOperation: async (call): Promise<OperationRunResult> => {
      await call.beforeDispatch?.();
      runs.push(call);
      const output = await runPagesShip(call.actor, call.input as Record<string, unknown>, call.idempotencySeed, {
        ...pagesDeps,
        ...(call.beforeCommit ? { beforeCommit: call.beforeCommit } : {}),
      });
      return { id: call.id, class: "write", output };
    },
    confirmationKeys: () => KEYS,
    oauthClientId: async (who) => (who.tokenId ? (CLIENT_OF_TOKEN[who.tokenId] ?? null) : null),
    consumeConfirmation: async (row) => {
      if (consumed.some((candidate) => candidate.jti === row.jti)) return false;
      consumed.push(row);
      return true;
    },
    now: () => NOW,
    randomId: () => `99999999-9999-4999-8999-${String((nextId += 1)).padStart(12, "0")}`,
    newTaskId: () => TASK_ID,
    taskStore: tasks.store,
    scheduleBackground: (work) => {
      scheduled.push(work);
    },
    bridges: input.bridges,
  };
  return { deps, sessions, finalizes, links, runs, consumed, scheduled, tasks, ship };
}

const call = (h: ReturnType<typeof harness>, who: ConsoleMcpCaller, extra: { arguments?: Record<string, unknown>; requestState?: string; inputResponses?: Record<string, { action: "accept" | "decline" | "cancel"; content?: Record<string, unknown> }> } = {}) =>
  callConsoleMcpTool(who, { operationId: PAGES_SHIP_OPERATION_ID, arguments: extra.arguments ?? ARGS, requestState: extra.requestState, inputResponses: extra.inputResponses }, h.deps);

function expectStatus<S extends ConsoleMcpCallResult["status"]>(result: ConsoleMcpCallResult, status: S): Extract<ConsoleMcpCallResult, { status: S }> {
  if (result.status !== status) throw new Error(`expected ${status}, got ${result.status}`);
  return result as Extract<ConsoleMcpCallResult, { status: S }>;
}

function tokenPayload(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
}

/** Route 1 to `upload_required`: the preview, then the same arguments plus its token. */
async function toUpload(h: ReturnType<typeof harness>, who: ConsoleMcpCaller = caller()) {
  const preview = expectStatus(await call(h, who), "confirmation_required");
  return expectStatus(await call(h, who, { arguments: { ...ARGS, confirmationToken: preview.confirmationToken } }), "upload_required");
}

describe("tools/list: the x-mcp-file variant of ravi_pages_ship", () => {
  test("listed only to a person's 2026-07-28 client that declared uploads, never with the marker on the schema root", async () => {
    const h = harness();
    const shipOf = async (who: ConsoleMcpCaller) => (await listConsoleMcpTools(who, h.deps)).tools.find((tool) => tool.operationId === PAGES_SHIP_OPERATION_ID)!;

    const variant = await shipOf(caller());
    const files = (variant.inputSchema.properties as Record<string, any>).files;
    expect(files.items["x-mcp-file"]).toBeDefined();
    expect(variant.inputSchema).not.toHaveProperty("x-mcp-file");
    expect(variant.inputSchema.properties).toHaveProperty("paths");
    // A token client still confirms with a token.
    expect(variant.inputSchema.properties).toHaveProperty("confirmationToken");
    expect(variant.description).not.toContain("upload link");

    for (const who of [caller({ protocol: null }), caller({ protocol: protocol() }), caller({ protocol: protocol({ elicitationForm: true }) })]) {
      const plain = await shipOf(who);
      expect(JSON.stringify(plain.inputSchema)).not.toContain("x-mcp-file");
      expect(plain.inputSchema.properties).not.toHaveProperty("paths");
    }

    // A form client with uploads has no step for the model: no token property, as for every other write of a form client.
    const form = await shipOf(caller({ protocol: FILES_FORM }));
    expect(form.inputSchema.properties).not.toHaveProperty("confirmationToken");
    expect(form.description).not.toContain("confirmationToken");
    expect((form.inputSchema.properties as Record<string, any>).files.items["x-mcp-file"]).toBeDefined();
  });

  test("an agent run's bridge never gets the variant, whatever its client declares", async () => {
    const KIND = "fake_agents";
    const bridge: AgentBridge = {
      kind: KIND,
      deniedOperations: [],
      alwaysAsk: () => true,
      resolve: async () => ({ bridgeId: BRIDGE, project: { id: PROJECT, slug: "prs" }, runs: [{ id: "r1", writes: "ask" }] }),
      consumeApproval: async () => null,
    };
    const h = harness({ bridgeKind: KIND, bridges: () => new Map([[KIND, bridge]]) });
    const { tools } = await listConsoleMcpTools(caller({ protocol: FILES_FORM }), h.deps);
    const ship = tools.find((tool) => tool.operationId === PAGES_SHIP_OPERATION_ID)!;
    expect(JSON.stringify(ship.inputSchema)).not.toContain("x-mcp-file");
    await expect(call(h, caller())).rejects.toMatchObject({ status: 400, payload: { error: "payload_invalid" } });
    expect(h.sessions).toHaveLength(0);
  });

  test("the registry's ravi.pages.ship takes the extension's files with the ship's own conversion", () => {
    const registered = listOperationDefinitions().find((definition) => definition.id === PAGES_SHIP_OPERATION_ID)!;
    expect(registered.mcpTask).toBe("background");
    expect(registered.mcpFiles?.filesIn).toBe(pagesShipFilesIn);
    expect(registered.mcpFiles?.needsUpload).toBe(pagesShipNeedsUpload);
    expect(registered.mcpFiles?.toOperationInput).toBe(pagesShipFromFileInputs);
    expect(listOperationDefinitions().filter((definition) => definition.mcpFiles).map((definition) => definition.id)).toEqual([PAGES_SHIP_OPERATION_ID]);
  });
});

describe("tools/call: confirm, then upload_required, then the retry publishes", () => {
  test("the preview names the files and has no upload link; nothing is staged before the person agrees", async () => {
    const h = harness();
    const preview = expectStatus(await call(h, caller()), "confirmation_required");
    expect(preview.summary).toContain("Show this preview to the person");
    expect(preview.changes).toContainEqual({ label: "arquivos", value: "2 arquivos, 43 B, entrada index.html, publicados como enviados (sem tema)" });
    expect(preview.changes.some((line) => line.label === "envio")).toBe(false);
    expect(JSON.stringify(preview)).not.toContain("r2.test");
    expect(JSON.stringify(preview)).not.toContain("mcp-uploads");
    expect(h.sessions).toHaveLength(0);
    expect(h.links).toHaveLength(0);
    expect(h.runs).toHaveLength(0);
    // The token never carries the arguments: the retry after the upload sends them again anyway.
    expect(tokenPayload(preview.confirmationToken)).not.toHaveProperty("in");
  });

  test("the confirmed call spends the token and answers one target per file; the state is a 60-minute upload token", async () => {
    const h = harness();
    const upload = await toUpload(h);
    expect(upload.uploads.map((target) => target.fileId)).toEqual(["f1", "f2"]);
    for (const target of upload.uploads) {
      expect(target).toMatchObject({ method: "PUT", credentials: "omit", expiresAt: new Date(NOW + UPLOAD_SESSION_TTL_MS).toISOString() });
      expect(target.url.startsWith("https://r2.test/staging/")).toBe(true);
    }
    expect(h.consumed).toEqual([expect.objectContaining({ stage: "confirm", outcome: "used", operationId: PAGES_SHIP_OPERATION_ID })]);
    expect(h.runs).toHaveLength(0);
    expect(h.finalizes).toHaveLength(0);

    const state = tokenPayload(upload.requestState);
    expect(state).toMatchObject({ st: "upload", cid: CLIENT_X, uid: USER, bid: BRIDGE, op: PAGES_SHIP_OPERATION_ID, cv: "token", in: STAGED });
    expect(state.exp).toBe(Math.floor((NOW + CONFIRMATION_STAGE_TTL_MS.upload) / 1000));
    expect(CONFIRMATION_STAGE_TTL_MS.upload).toBe(60 * 60_000);
    expect(upload.requestState).not.toContain("secret-signature");
    // The session (and its targets) lives 75 minutes, 15 past the state, and is keyed by the state's own id: a retry the
    // state still accepts always finds the session alive at the finalize.
    expect(h.sessions).toHaveLength(1);
    expect(h.sessions[0]!.ttlSeconds).toBe(UPLOAD_SESSION_TTL_MS / 1000);
    expect(UPLOAD_SESSION_TTL_MS - CONFIRMATION_STAGE_TTL_MS.upload).toBe(15 * 60_000);
    expect(h.sessions[0]!.manifest).toMatchObject({ files: [{ path: "index.html", sha256: hex(HTML) }, { path: "assets/app.js", sha256: hex(SCRIPT) }] });
  });

  test("the retry with the same arguments and the state publishes once, seeded by the upload token; a second retry is request_state_invalid", async () => {
    const h = harness();
    const upload = await toUpload(h);
    const retry = () => call(h, caller(), { requestState: upload.requestState });
    const done = expectStatus(await retry(), "ok");
    expect(done.output).toMatchObject({ url: "https://acme-prs.servico.example.test/app", route: "/app", artifactId: "artifact-1" });
    const jti = tokenPayload(upload.requestState).jti;
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ input: STAGED, confirmed: true, idempotencySeed: jti, confirmation: { via: "token", jti, oauthClientId: CLIENT_X } });
    expect(h.finalizes).toHaveLength(1);
    expect(h.finalizes[0]).toMatchObject({ uploadSessionId: "upload-1", publish: { siteRef: SITE.id, route: { path: "/app" } } });
    expect(h.consumed.map((row) => [row.stage, row.outcome])).toEqual([["confirm", "used"], ["upload", "used"]]);

    await expect(retry()).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
    expect(h.runs).toHaveLength(1);
    expect(h.finalizes).toHaveLength(1);
  });

  test("a percent-encoded path, a literal space and a non-ASCII name get their targets, paired by the path the session keeps", async () => {
    const h = harness();
    const files = [
      FILE_INPUTS[0]!,
      { ...FILE_INPUTS[1]!, id: "f2", name: "dark mode.css", mimeType: "text/css" },
      { ...FILE_INPUTS[1]!, id: "f3", name: "two words.css", mimeType: "text/css" },
      { ...FILE_INPUTS[1]!, id: "f4", name: "café.css", mimeType: "text/css" },
    ];
    const args = { ...ARGS, files, paths: ["index.html", "assets/dark%20mode.css", "assets/two words.css", "assets/café.css"] };
    const preview = expectStatus(await call(h, caller(), { arguments: args }), "confirmation_required");
    const upload = expectStatus(await call(h, caller(), { arguments: { ...args, confirmationToken: preview.confirmationToken } }), "upload_required");
    expect(h.consumed).toEqual([expect.objectContaining({ stage: "confirm", outcome: "used" })]);
    // Each file id keeps its own file's target: the session lists the decoded path, so f2's target is "assets/dark mode.css".
    expect(upload.uploads.map((target) => [target.fileId, target.headers["x-amz-meta-ravi-path"]])).toEqual([
      ["f1", "index.html"],
      ["f2", "assets/dark mode.css"],
      ["f3", "assets/two words.css"],
      ["f4", "assets/café.css"],
    ]);
    expect(upload.uploads[1]!.url).toBe("https://r2.test/staging/assets/dark%20mode.css?X-Amz-Signature=secret-signature");
    expect(upload.uploads[3]!.url).toBe("https://r2.test/staging/assets/caf%C3%A9.css?X-Amz-Signature=secret-signature");

    // The retry publishes the session's manifest, with the paths as the session keeps them.
    const done = expectStatus(await call(h, caller(), { arguments: args, requestState: upload.requestState }), "ok");
    expect(done.output).toMatchObject({ url: "https://acme-prs.servico.example.test/app", artifactId: "artifact-1", releaseId: "release-1" });
    expect(h.finalizes).toHaveLength(1);
    const published = (h.finalizes[0]!.packageManifest as { files: Array<{ path: string }> }).files.map((file) => file.path);
    expect(published).toEqual(["index.html", "assets/dark mode.css", "assets/two words.css", "assets/café.css"]);
    expect(h.consumed.map((row) => [row.stage, row.outcome])).toEqual([["confirm", "used"], ["upload", "used"]]);
  });

  test("the retry may repeat the call that got upload_required, token included: only that very token, and once", async () => {
    const h = harness();
    const preview = expectStatus(await call(h, caller()), "confirmation_required");
    const confirmedWith = { ...ARGS, confirmationToken: preview.confirmationToken };
    const upload = expectStatus(await call(h, caller(), { arguments: confirmedWith }), "upload_required");
    // The state names the token that confirmed by its digest, never the token itself.
    expect(tokenPayload(upload.requestState).ot).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(upload.requestState).not.toContain(preview.confirmationToken.split(".")[2]!);

    // Another preview's token of the same call, a string that is no token, or no string: request_state_invalid, nothing spent.
    const other = expectStatus(await call(h, caller()), "confirmation_required");
    for (const token of [other.confirmationToken, "rmc2.x.y", 7]) {
      await expect(call(h, caller(), { arguments: { ...ARGS, confirmationToken: token }, requestState: upload.requestState })).rejects.toMatchObject({
        status: 400,
        payload: { error: "request_state_invalid" },
      });
    }
    expect(h.consumed.map((row) => row.stage)).toEqual(["confirm"]);
    expect(h.runs).toHaveLength(0);

    expectStatus(await call(h, caller(), { arguments: confirmedWith, requestState: upload.requestState }), "ok");
    expect(h.runs).toHaveLength(1);
    expect(h.runs[0]).toMatchObject({ confirmation: { via: "token" } });
    // A replay, with or without the token, runs nothing.
    for (const args of [confirmedWith, ARGS]) {
      await expect(call(h, caller(), { arguments: args, requestState: upload.requestState })).rejects.toMatchObject({
        status: 400,
        payload: { error: "request_state_invalid" },
      });
    }
    expect(h.runs).toHaveLength(1);
    expect(h.finalizes).toHaveLength(1);
  });

  test("an upload the person confirmed in a form takes no token next to its retry", async () => {
    const h = harness();
    const who = caller({ protocol: FILES_FORM });
    const form = expectStatus(await call(h, who), "input_required");
    const confirmed = { requestState: form.requestState, inputResponses: { confirm: { action: "accept" as const, content: { confirm: true } } } };
    const upload = expectStatus(await call(h, who, confirmed), "upload_required");
    expect(tokenPayload(upload.requestState)).not.toHaveProperty("ot");
    for (const token of [form.requestState, upload.requestState]) {
      await expect(call(h, who, { arguments: { ...ARGS, confirmationToken: token }, requestState: upload.requestState })).rejects.toMatchObject({
        status: 400,
        payload: { error: "request_state_invalid" },
      });
    }
    expect(h.runs).toHaveLength(0);
    expectStatus(await call(h, who, { requestState: upload.requestState }), "ok");
  });

  test("a form client confirms in the form, then gets the targets; the run records the form", async () => {
    const h = harness();
    const who = caller({ protocol: FILES_FORM });
    const form = expectStatus(await call(h, who), "input_required");
    expect(JSON.stringify(form.inputRequests)).not.toContain("envio");
    expect(form.inputRequests.confirm!.params.message).toContain("arquivos: 2 arquivos");
    expect(h.sessions).toHaveLength(0);

    const upload = expectStatus(
      await call(h, who, { requestState: form.requestState, inputResponses: { confirm: { action: "accept", content: { confirm: true } } } }),
      "upload_required",
    );
    expect(tokenPayload(upload.requestState)).toMatchObject({ st: "upload", cv: "elicitation" });
    expectStatus(await call(h, who, { requestState: upload.requestState }), "ok");
    expect(h.runs[0]).toMatchObject({ confirmation: { via: "elicitation" } });

    // A decline stages nothing.
    const declined = harness();
    const second = expectStatus(await call(declined, who), "input_required");
    expect((await call(declined, who, { requestState: second.requestState, inputResponses: { confirm: { action: "decline" } } })).status).toBe("declined");
    expect(declined.sessions).toHaveLength(0);
  });

  test("a form client's token is refused: the model never confirms, and nothing is staged", async () => {
    const h = harness();
    const token = expectStatus(await call(h, caller()), "confirmation_required").confirmationToken;
    await expect(call(h, caller({ protocol: FILES_FORM }), { arguments: { ...ARGS, confirmationToken: token } })).rejects.toMatchObject({
      status: 409,
      payload: { error: "confirmation_invalid" },
    });
    expect(h.sessions).toHaveLength(0);
    expect(h.consumed).toHaveLength(0);
  });

  test("altered arguments, another person, another OAuth client, a token next to it or an expired state: request_state_invalid, nothing spent; a client without uploads: capability_required", async () => {
    const h = harness();
    const upload = await toUpload(h);
    const refusals: Array<[ConsoleMcpCaller, Record<string, unknown>]> = [
      [caller(), { ...ARGS, route: "/other" }],
      [caller(), { ...ARGS, paths: ["index.html", "assets/other.js"] }],
      [caller(), { ...ARGS, files: [FILE_INPUTS[0], { ...FILE_INPUTS[1], digest: digest(HTML) }] }],
      [caller({ userId: OTHER_USER }), ARGS],
      [caller({ tokenId: TOKEN_Y }), ARGS],
      [caller(), { ...ARGS, confirmationToken: upload.requestState }],
    ];
    for (const [who, args] of refusals) {
      await expect(call(h, who, { arguments: args, requestState: upload.requestState })).rejects.toMatchObject({
        status: 400,
        payload: { error: "request_state_invalid" },
      });
    }
    // A state for the upload sent by a client that no longer declares uploads: its file inputs need them first.
    await expect(call(h, caller({ protocol: protocol({ elicitationForm: true }) }), { requestState: upload.requestState })).rejects.toMatchObject({
      status: 400,
      payload: { error: "capability_required" },
    });
    // The same with no capability at all: still told which one is missing, never that its state is invalid.
    await expect(call(h, caller({ protocol: protocol({}) }), { requestState: upload.requestState })).rejects.toMatchObject({
      status: 400,
      payload: { error: "capability_required", requiredCapabilities: { extensions: { "io.modelcontextprotocol/files": { upload: {} } } } },
    });
    const late = { ...h.deps, now: () => NOW + CONFIRMATION_STAGE_TTL_MS.upload };
    await expect(
      callConsoleMcpTool(caller(), { operationId: PAGES_SHIP_OPERATION_ID, arguments: ARGS, requestState: upload.requestState }, late),
    ).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
    // A tampered state.
    const [prefix, payload, signature] = upload.requestState.split(".");
    const tampered = `${prefix}.${payload}.${signature!.slice(0, -2)}AA`;
    await expect(call(h, caller(), { requestState: tampered })).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });

    expect(h.consumed.map((row) => row.stage)).toEqual(["confirm"]);
    expect(h.runs).toHaveLength(0);
    // The untouched retry still publishes.
    expectStatus(await call(h, caller(), { requestState: upload.requestState }), "ok");
  });

  test("a confirm stage token is no upload state, and an upload state no confirmation", async () => {
    const h = harness();
    const preview = expectStatus(await call(h, caller()), "confirmation_required");
    // The preview's token sent as the retry's state: not an upload state, and a token client has no form to answer.
    await expect(call(h, caller(), { requestState: preview.confirmationToken })).rejects.toMatchObject({
      status: 409,
      payload: { error: "confirmation_invalid" },
    });
    const upload = expectStatus(await call(h, caller(), { arguments: { ...ARGS, confirmationToken: preview.confirmationToken } }), "upload_required");
    await expect(call(h, caller(), { arguments: { ...ARGS, confirmationToken: upload.requestState } })).rejects.toMatchObject({
      status: 409,
      payload: { error: "confirmation_invalid" },
    });
    expect(h.runs).toHaveLength(0);
  });

  test("missing or altered bytes are a tool error and nothing is published; the upload is used up", async () => {
    const h = harness({ finalizeFails: "publish_storage_failed" });
    const upload = await toUpload(h);
    const refused = await call(h, caller(), { requestState: upload.requestState }).then(
      () => null,
      (error: unknown) => error as ConsoleApiError,
    );
    expect(refused).toBeInstanceOf(ConsoleApiError);
    expect(refused!.payload).toMatchObject({ error: "payload_invalid", fieldErrors: { files: expect.stringContaining("Nothing was published") } });
    expect(h.finalizes).toHaveLength(0);
    await expect(call(h, caller(), { requestState: upload.requestState })).rejects.toMatchObject({ status: 400, payload: { error: "request_state_invalid" } });
  });
});

describe("tools/call: the publish after the upload as a background task", () => {
  test("with tasks declared the retry answers a task and publishes after the answer", async () => {
    const h = harness();
    const who = caller({ protocol: FILES_TASKS });
    const upload = await toUpload(h, who);
    const task = expectStatus(await call(h, who, { requestState: upload.requestState }), "task");
    expect(task.task).toMatchObject({ taskId: TASK_ID, status: "working", pollIntervalMs: BACKGROUND_POLL_INTERVAL_MS });
    expect(h.consumed.map((row) => row.stage)).toEqual(["confirm", "upload"]);
    expect(h.finalizes).toHaveLength(0);

    await h.scheduled[0]!();
    expect(h.finalizes).toHaveLength(1);
    const binding = { organizationId: ORG, bridgeId: BRIDGE, oauthClientId: CLIENT_X, userId: USER };
    const actor = { kind: "member" as const, organizationId: ORG, userId: USER, email: null, orgRole: testRole("developer"), surface: "mcp" as const, requestId: "r", site: null, pagesSessionId: null };
    expect(await readConsoleMcpTask(binding, actor, TASK_ID, h.deps)).toMatchObject({
      status: "completed",
      outcome: { type: "output", isError: false, output: { url: "https://acme-prs.servico.example.test/app" } },
    });
  });

  test("the preview and the confirmed call are never tasks; nor a page without files", async () => {
    const h = harness();
    const who = caller({ protocol: FILES_TASKS });
    expect((await call(h, who)).status).toBe("confirmation_required");
    expect((await toUpload(h, who)).status).toBe("upload_required");
    expect(h.tasks.rows).toHaveLength(0);

    const inline = { project: "prs", title: "App", body: "<h1>Oi</h1>" };
    const preview = expectStatus(await call(h, who, { arguments: inline }), "confirmation_required");
    h.deps.runOperation = async (run) => {
      await run.beforeDispatch?.();
      return { id: run.id, class: "write", output: { url: "https://acme-prs.servico.example.test/" } };
    };
    expect((await call(h, who, { arguments: { ...inline, confirmationToken: preview.confirmationToken } })).status).toBe("ok");
    expect(h.tasks.rows).toHaveLength(0);
  });

  test("a cancel before the finalize publishes nothing: before the work starts, or while it runs", async () => {
    const binding = { organizationId: ORG, bridgeId: BRIDGE, oauthClientId: CLIENT_X, userId: USER };
    const who = caller({ protocol: FILES_TASKS });

    const early = harness();
    const first = await toUpload(early, who);
    expectStatus(await call(early, who, { requestState: first.requestState }), "task");
    await cancelConsoleMcpTask(binding, TASK_ID, early.deps);
    await early.scheduled[0]!();
    expect(early.runs).toHaveLength(0);
    expect(early.finalizes).toHaveLength(0);

    // The cancel lands after the work dispatched, before the finalize: the ship's last check refuses.
    const during = harness();
    const second = await toUpload(during, who);
    // The run is bound when the task starts, so the cancelling run goes in before the retry.
    const run = during.deps.runOperation!;
    during.deps.runOperation = async (input) => {
      const beforeDispatch = input.beforeDispatch;
      return run({
        ...input,
        beforeDispatch: async () => {
          await beforeDispatch?.();
          await cancelConsoleMcpTask(binding, TASK_ID, during.deps);
        },
      });
    };
    expectStatus(await call(during, who, { requestState: second.requestState }), "task");
    await during.scheduled[0]!();
    expect(during.runs).toHaveLength(1);
    expect(during.finalizes).toHaveLength(0);
    expect(during.tasks.rows[0]).toMatchObject({ status: "cancelled", resultJson: null, commitStartedAt: null });
  });

  test("a cancel or a poll past the first lease once the publish claimed its commit leaves the task to finish with the page", async () => {
    const binding = { organizationId: ORG, bridgeId: BRIDGE, oauthClientId: CLIENT_X, userId: USER };
    const actor = { kind: "member" as const, organizationId: ORG, userId: USER, email: null, orgRole: testRole("developer"), surface: "mcp" as const, requestId: "r", site: null, pagesSessionId: null };
    const who = caller({ protocol: FILES_TASKS });
    const h = harness();
    const clock = { now: NOW };
    h.deps.now = () => clock.now;
    const upload = await toUpload(h, who);
    // The finalize is under way (the commit was claimed near the end of the first lease) when the person stops the turn, and
    // a poll comes past the lease the task started with: neither changes the row. The run is bound when the task starts, so
    // it is wrapped before the retry.
    const run = h.deps.runOperation!;
    const during: Array<Record<string, unknown>> = [];
    h.deps.runOperation = async (input) =>
      run({
        ...input,
        beforeCommit: async () => {
          clock.now = NOW + 290_000;
          await input.beforeCommit!();
          await cancelConsoleMcpTask(binding, TASK_ID, h.deps);
          clock.now = NOW + 300_000;
          during.push(await readConsoleMcpTask(binding, actor, TASK_ID, h.deps));
        },
      });
    expectStatus(await call(h, who, { requestState: upload.requestState }), "task");
    await h.scheduled[0]!();

    expect(during).toEqual([expect.objectContaining({ status: "working" })]);
    expect(h.finalizes).toHaveLength(1);
    expect(h.tasks.rows[0]).toMatchObject({ status: "completed", cancelRequestedAt: null, commitStartedAt: new Date(NOW + 290_000) });
    expect(await readConsoleMcpTask(binding, actor, TASK_ID, h.deps)).toMatchObject({
      status: "completed",
      outcome: { type: "output", isError: false, output: { url: "https://acme-prs.servico.example.test/app" } },
    });
  });
});

describe("tools/call: file inputs a client cannot upload, and the files these clients never send", () => {
  test("a 2026-07-28 client that did not declare uploads and sends a file input without bytes: capability_required", async () => {
    for (const who of [caller({ protocol: protocol() }), caller({ protocol: protocol({ elicitationForm: true, tasks: true }) })]) {
      const h = harness();
      await expect(call(h, who)).rejects.toMatchObject({
        status: 400,
        payload: { error: "capability_required", requiredCapabilities: { extensions: { [FILES_EXTENSION]: { upload: {} } } } },
      });
      expect(h.sessions).toHaveLength(0);
    }
  });

  test("inline data is a tool error, declared or not; the legacy generation refuses file inputs as invalid arguments", async () => {
    const inline = { ...ARGS, files: FILE_INPUTS.map((file) => ({ ...file, data: "eA==" })) };
    for (const who of [caller(), caller({ protocol: protocol() })]) {
      const h = harness();
      await expect(call(h, who, { arguments: inline })).rejects.toMatchObject({
        status: 400,
        payload: { error: "payload_invalid", fieldErrors: { "files.0": expect.stringContaining("Inline file data") } },
      });
    }
    const legacy = harness();
    await expect(call(legacy, caller({ protocol: null }))).rejects.toMatchObject({ status: 400, payload: { error: "payload_invalid" } });
    expect(legacy.sessions).toHaveLength(0);
  });

  test("a manifest the upload session would refuse is payload_invalid before the person is asked: no token, form or session", async () => {
    const refusals: Array<[Record<string, unknown>, string]> = [
      [{ ...ARGS, paths: ["index.html", "index.html"] }, "paths"],
      [{ ...ARGS, paths: ["index.html", "../etc/passwd"] }, "paths"],
      // A path whose decoded form would decode again: the session would keep it and the retry could never publish it.
      [{ ...ARGS, paths: ["index.html", "assets/100%25.css"] }, "paths"],
      [{ ...ARGS, paths: ["index.html", "assets/a%2520.css"] }, "paths"],
      [{ ...ARGS, files: [FILE_INPUTS[0], { ...FILE_INPUTS[1], size: 50 * 1024 * 1024 + 1 }] }, "files"],
    ];
    for (const who of [caller(), caller({ protocol: FILES_FORM })]) {
      for (const [args, field] of refusals) {
        const h = harness();
        await expect(call(h, who, { arguments: args })).rejects.toMatchObject({
          status: 400,
          payload: { error: "payload_invalid", fieldErrors: { [field]: expect.any(String) } },
        });
        expect(h.sessions).toHaveLength(0);
        expect(h.consumed).toHaveLength(0);
      }
    }
  });

  test("files or paths sent as JSON text are payload_invalid before the person is asked, so no confirmed call is left without targets", async () => {
    for (const args of [{ ...ARGS, files: JSON.stringify(FILE_INPUTS) }, { ...ARGS, paths: JSON.stringify(ARGS.paths) }]) {
      for (const who of [caller(), caller({ protocol: FILES_FORM })]) {
        const h = harness();
        await expect(call(h, who, { arguments: args })).rejects.toMatchObject({
          status: 400,
          payload: { error: "payload_invalid", fieldErrors: expect.any(Object) },
        });
        expect(h.sessions).toHaveLength(0);
        expect(h.consumed).toHaveLength(0);
      }
    }
  });

  test("a client that declared uploads never gets an upload link: the manifest form is refused", async () => {
    const h = harness();
    const manifest = { project: "prs", title: "App", files: [{ path: "index.html", sha256: hex(HTML), sizeBytes: HTML.byteLength }] };
    for (const who of [caller(), caller({ protocol: FILES_FORM })]) {
      await expect(call(h, who, { arguments: manifest })).rejects.toMatchObject({
        status: 400,
        payload: { error: "payload_invalid", fieldErrors: { files: expect.stringContaining("file input") } },
      });
    }
    expect(h.links).toHaveLength(0);
    expect(h.sessions).toHaveLength(0);
  });

  test("checks that need no bytes come before the person is asked", async () => {
    const h = harness();
    h.deps.loadMember = async () => ({ orgRole: testRole("viewer"), email: null, capabilityClasses: ["read", "write"] });
    await expect(call(h, caller())).rejects.toMatchObject({ status: 403, payload: { error: "operation_forbidden" } });
    await expect(call(harness(), caller(), { arguments: { ...ARGS, paths: ["index.html"] } })).rejects.toMatchObject({
      status: 400,
      payload: { error: "payload_invalid", fieldErrors: { paths: expect.any(String) } },
    });
    expect(h.sessions).toHaveLength(0);
  });
});

describe("Clients without the extension keep the upload link", () => {
  test("the legacy preview of a files-mode ship is unchanged, link and card", async () => {
    const h = harness();
    const files = [{ path: "index.html", sha256: hex(HTML), sizeBytes: HTML.byteLength, contentType: "text/html" }];
    const preview = expectStatus(
      await call(h, caller({ protocol: null }), { arguments: { project: "prs", title: "App", route: "/app", files } }),
      "confirmation_required",
    );
    expect({ summary: preview.summary, changes: preview.changes }).toEqual({
      summary:
        'Publish a page. Nothing has changed yet. Show this preview to the person and call again with only "confirmationToken" (the token carries these arguments), or with the same arguments plus it, only after they agree.',
      changes: [
        { label: "ação", value: "publicar uma página no Ravi Pages" },
        { label: "projeto", value: "prs" },
        { label: "título", value: "App" },
        { label: "rota", value: "/app (substitui o que essa rota mostra hoje)" },
        { label: "visibilidade", value: "privada (só membros com acesso)" },
        { label: "arquivos", value: "1 arquivo, 26 B, entrada index.html, publicados como enviados (sem tema)" },
        {
          label: "envio",
          value:
            "antes de confirmar, GET https://console.test/api/public/pages/mcp-uploads/rpu1.x.y devolve um PUT (url e headers) por arquivo; envie cada arquivo com esses headers (curl -T). Sem acesso ao armazenamento, faça PUT dos bytes em https://console.test/api/public/pages/mcp-uploads/rpu1.x.y/<path> (relayUrl, até 4 MB por arquivo). Os arquivos só ficam guardados; nada é publicado sem a confirmação.",
        },
      ],
    });
    expect(h.links).toHaveLength(1);
  });
});

describe("The tools/call route", () => {
  test("answers capability_required with its required capabilities for the Worker's -32021", async () => {
    const h = harness();
    const body = JSON.stringify({
      organizationId: ORG,
      userId: USER,
      bridgeId: BRIDGE,
      scopes: [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write],
      tokenId: TOKEN_X,
      protocol: protocol(),
      operationId: PAGES_SHIP_OPERATION_ID,
      arguments: ARGS,
    });
    const path = "/api/internal/mcp/console/tools/call";
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signingString = [timestamp, "POST", path, createHash("sha256").update(body).digest("hex")].join("\n");
    const hmacConfig = { currentId: "worker-k1", currentKey: "worker-hmac-secret" };
    const response = await handleConsoleToolsCallRequest(
      new Request(`https://console.plataforma.example.test${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-ravi-hmac-timestamp": timestamp,
          "x-ravi-hmac-key-id": hmacConfig.currentId,
          "x-ravi-hmac-signature": createHmac("sha256", hmacConfig.currentKey).update(signingString).digest("base64"),
        },
        body,
      }),
      { ...h.deps, hmacConfig },
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "capability_required",
      requiredCapabilities: { extensions: { [FILES_EXTENSION]: { upload: {} } } },
    });
  });
});
