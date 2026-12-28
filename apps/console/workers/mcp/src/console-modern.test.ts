import { describe, expect, it } from "bun:test";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SERVER_INFO_META_KEY as SDK_SERVER_INFO_META_KEY, specTypeSchemas } from "@modelcontextprotocol/server";

import { CONSOLE_SERVER_INFO, SERVER_INFO_META_KEY } from "./console-mode";
import {
  clientCapabilitiesFromEnvelope,
  CONSOLE_MODERN_INSTRUCTIONS,
  CONSOLE_MODERN_METHODS,
  discoverResult,
  MCP_NAME_HEADER_SOURCE,
} from "./console-modern";
import type { OAuthAccessTokenRecord } from "./db";
import type { McpWorkerEnv } from "./env";
import { AckTaskResultV2Schema, CreateTaskResultV2Schema, parseGetTaskResult } from "./ext-tasks-v2.fixture";
import { runDailyJobs } from "./daily-jobs";
import { handleMcpRequest } from "./index";
import { BRIDGE_TOKEN, fakeRateLimitNamespace, makeAccessToken, makeBridge, makeEnv, makeFakeDb, type FakeHandler } from "./test-support";

const CONSOLE_URL = `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`;
const MODERN = "2026-07-28";

type ConsoleCall = { url: string; body: Record<string, unknown>; init?: RequestInit };

const READ_TOOL = {
  operationId: "ravi.bases.views.query",
  title: "Query a view",
  description: "Reads rows",
  class: "read",
  needsConfirmation: false,
  inputSchema: { type: "object", properties: { project: { type: "string" } } },
  annotations: { title: "Query a view", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};
const WRITE_TOOL = {
  operationId: "ravi.bases.views.rows.create",
  title: "Add a row",
  description: "Adds a row",
  class: "write",
  needsConfirmation: true,
  inputSchema: { type: "object", properties: { project: { type: "string" }, confirmationToken: { type: "string" } } },
  annotations: { title: "Add a row", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

/** The Console as the Worker sees it: tools/list, a read and a write's preview. */
function defaultConsole(call: ConsoleCall): Response {
  if (call.url.endsWith("/tools/list")) return Response.json({ tools: [READ_TOOL, WRITE_TOOL] });
  if (call.body.operationId === READ_TOOL.operationId) {
    return Response.json({ status: "ok", operationId: READ_TOOL.operationId, class: "read", output: { rows: [{ name: "Ana" }] } });
  }
  return Response.json({
    status: "confirmation_required",
    operationId: WRITE_TOOL.operationId,
    class: "write",
    summary: "Add a row. Nothing has changed yet.",
    changes: [{ label: "name", value: "Ana" }],
    confirmationToken: "rmc2.payload.sig",
    expiresAt: "2026-10-18T12:05:00.000Z",
  });
}

function setup(
  input: {
    token?: OAuthAccessTokenRecord;
    console?: (call: ConsoleCall) => Response | Promise<Response>;
    eventInsert?: FakeHandler["rows"];
    env?: Partial<McpWorkerEnv>;
  } = {},
) {
  const handlers: FakeHandler[] = [
    { match: "from mcp_bridges", rows: [makeBridge()] },
    { match: "from mcp_oauth_tokens token", rows: [input.token ?? makeAccessToken()] },
  ];
  if (input.eventInsert) handlers.unshift({ match: "insert into mcp_bridge_events", rows: input.eventInsert });
  const db = makeFakeDb(handlers);
  const consoleCalls: ConsoleCall[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>, init };
    consoleCalls.push(call);
    return (input.console ?? defaultConsole)(call);
  }) as typeof fetch;
  const env = makeEnv(input.env);
  /** The Worker's fetch handler, as a fetch a client can be given. */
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
      requestId: "req_test",
      fetchImpl,
    });
  }) as typeof fetch;
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    workerFetch(CONSOLE_URL, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { db, consoleCalls, workerFetch, post };
}

const envelope = (version = MODERN, capabilities: Record<string, unknown> = {}) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "test-client", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": capabilities,
});

/** A modern request with the right headers, unless overridden. */
function modern(
  method: string,
  params: Record<string, unknown> = {},
  options: { id?: number | string; version?: string; capabilities?: Record<string, unknown>; headers?: Record<string, string | null> } = {},
) {
  const body = {
    jsonrpc: "2.0",
    id: options.id ?? 1,
    method,
    params: { ...params, _meta: envelope(options.version, options.capabilities) },
  };
  const source = MCP_NAME_HEADER_SOURCE[method];
  const headers: Record<string, string | null> = {
    "mcp-protocol-version": options.version ?? MODERN,
    "mcp-method": method,
    ...(source && typeof params[source] === "string" ? { "mcp-name": params[source] as string } : {}),
    ...options.headers,
  };
  return {
    body,
    headers: Object.fromEntries(Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== null)),
  };
}

async function send(post: ReturnType<typeof setup>["post"], request: { body: unknown; headers: Record<string, string> }) {
  const response = await post(request.body, request.headers);
  const text = await response.text();
  return { response, text, json: text ? (JSON.parse(text) as Record<string, any>) : null };
}

describe("Classification of a POST on the Console endpoint", () => {
  it("answers a header that disagrees with the body with 400 -32020", async () => {
    const { post, consoleCalls } = setup();
    const method = await send(post, modern("tools/list", {}, { headers: { "mcp-method": "server/discover" } }));
    expect(method.response.status).toBe(400);
    expect(method.json!.error.code).toBe(-32020);

    const version = await send(post, modern("tools/list", {}, { headers: { "mcp-protocol-version": "2025-11-25" } }));
    expect(version.response.status).toBe(400);
    expect(version.json!.error.code).toBe(-32020);
    expect(consoleCalls).toHaveLength(0);
  });

  it("answers an unsupported envelope version with 400 -32022, naming what is supported and what was asked", async () => {
    const { post, consoleCalls } = setup();
    const result = await send(post, modern("tools/list", {}, { version: "2027-01-01" }));
    expect(result.response.status).toBe(400);
    expect(result.json).toEqual({
      jsonrpc: "2.0",
      id: 1,
      error: {
        code: -32022,
        message: "Unsupported protocol version: 2027-01-01",
        data: { supported: ["2026-07-28"], requested: "2027-01-01" },
      },
    });
    expect(result.response.headers.get("mcp-session-id")).toBeNull();
    expect(consoleCalls).toHaveLength(0);
  });

  it("answers a modern header without an envelope with 400 -32602", async () => {
    const { post } = setup();
    const result = await send(post, {
      body: { jsonrpc: "2.0", id: 4, method: "tools/list", params: {} },
      headers: { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
    });
    expect(result.response.status).toBe(400);
    expect(result.json!.error.code).toBe(-32602);
    expect(result.json!.id).toBe(4);
  });

  it("answers an envelope that is malformed with 400 -32602", async () => {
    const { post } = setup();
    const result = await send(post, {
      body: { jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": MODERN } } },
      headers: { "mcp-protocol-version": MODERN, "mcp-method": "tools/list" },
    });
    expect(result.response.status).toBe(400);
    expect(result.json!.error.code).toBe(-32602);
  });

  it("answers an initialize sent with a modern header with 400 -32020, and one with an envelope with 404 -32601", async () => {
    const { post } = setup();
    const withHeader = await send(post, {
      body: { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } } },
      headers: { "mcp-protocol-version": MODERN },
    });
    expect(withHeader.response.status).toBe(400);
    expect(withHeader.json!.error.code).toBe(-32020);

    const withEnvelope = await send(post, modern("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "c", version: "1" } }));
    expect(withEnvelope.response.status).toBe(404);
    expect(withEnvelope.json!.error.code).toBe(-32601);
  });

  it("serves an envelope that names a legacy revision on the legacy generation", async () => {
    const { post } = setup();
    const result = await send(post, modern("tools/list", {}, { version: "2025-11-25" }));
    expect(result.response.status).toBe(200);
    expect(result.response.headers.get("mcp-session-id")).toBeTruthy();
    expect(result.json!.result).not.toHaveProperty("resultType");
    expect(result.json!.result).not.toHaveProperty("ttlMs");
  });

  it("serves only the listed legacy revisions from an envelope: any other date before 2026-07-28 is 400 -32022", async () => {
    const { post, consoleCalls } = setup();
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const served = await send(post, modern("tools/list", {}, { version }));
      expect({ version, status: served.response.status, session: Boolean(served.response.headers.get("mcp-session-id")) }).toEqual({
        version,
        status: 200,
        session: true,
      });
    }
    for (const version of ["2026-01-01", "2026-07-27", "2024-11-05"]) {
      const refused = await send(post, modern("tools/list", {}, { version }));
      expect({ version, status: refused.response.status, session: refused.response.headers.get("mcp-session-id") }).toEqual({
        version,
        status: 400,
        session: null,
      });
      expect(refused.json!.error).toEqual({
        code: -32022,
        message: `Unsupported protocol version: ${version}`,
        data: { supported: ["2026-07-28"], requested: version },
      });
    }
    expect(consoleCalls.map((call) => call.url)).toEqual(Array.from({ length: 3 }, () => "https://console.plataforma.example.test/api/internal/mcp/console/tools/list"));
  });

  it("applies the same envelope rule to initialize: a listed legacy revision is the legacy handshake, any other is 400 -32022", async () => {
    const { post, consoleCalls } = setup();
    const params = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } };
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const served = await send(post, modern("initialize", params, { version }));
      expect({ version, status: served.response.status, session: Boolean(served.response.headers.get("mcp-session-id")) }).toEqual({
        version,
        status: 200,
        session: true,
      });
      expect(served.json!.result.protocolVersion).toBe("2025-06-18");
    }
    for (const [version, header] of [
      ["2026-01-01", null],
      ["2024-11-05", null],
      ["2026-07-27", "2026-07-27"],
      ["2026-01-01", "2026-01-01"],
    ] as const) {
      const refused = await send(post, modern("initialize", params, { version, headers: { "mcp-protocol-version": header } }));
      expect({ version, header, status: refused.response.status, session: refused.response.headers.get("mcp-session-id") }).toEqual({
        version,
        header,
        status: 400,
        session: null,
      });
      expect(refused.json!.error).toEqual({
        code: -32022,
        message: `Unsupported protocol version: ${version}`,
        data: { supported: ["2026-07-28"], requested: version },
      });
    }
    expect(consoleCalls).toHaveLength(0);
  });

  it("treats an MCP-Protocol-Version header that is not a date as absent on a body without an envelope (legacy, as before)", async () => {
    const { post } = setup();
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "c", version: "1" } } };
    const cases: Array<[string, unknown]> = [
      ["initialize", initialize],
      ["ping", { jsonrpc: "2.0", id: 2, method: "ping" }],
      ["tools/list", { jsonrpc: "2.0", id: 3, method: "tools/list" }],
      ["notifications/initialized", { jsonrpc: "2.0", method: "notifications/initialized" }],
      ["{}", {}],
    ];
    const answer = async (body: unknown, headers: Record<string, string>) => {
      const response = await post(body, headers);
      return { status: response.status, session: Boolean(response.headers.get("mcp-session-id")), body: await response.text() };
    };
    for (const [name, body] of cases) {
      const without = await answer(body, {});
      expect(without.status).toBeLessThan(300);
      for (const header of ["garbage", "DRAFT-2026-v1", "latest", "draft", "2026-7-28"]) {
        expect({ name, header, ...(await answer(body, { "mcp-protocol-version": header })) }).toEqual({ name, header, ...without });
      }
    }
    // With an envelope, a header that is not a date is still checked against it.
    const withEnvelope = await send(post, modern("tools/list", {}, { headers: { "mcp-protocol-version": "garbage" } }));
    expect(withEnvelope.response.status).toBe(400);
    expect(withEnvelope.json!.error.code).toBe(-32020);
  });

  // The 2.4.0 classifier reads no Mcp-Name: these cells are the Worker's own (`standardHeaderMismatch`), which is why
  // the table is copied into console-modern.ts.
  it("needs Mcp-Name equal to params.name, params.uri or params.taskId", async () => {
    const { post, consoleCalls } = setup();
    const cases: Array<[string, Record<string, unknown>, Record<string, string | null>]> = [
      ["tools/call", { name: READ_TOOL.operationId, arguments: {} }, { "mcp-name": null }],
      ["tools/call", { name: "ravi_bases_views_query", arguments: {} }, { "mcp-name": "ravi_bases_views_rows_create" }],
      ["tools/call", { name: "ravi_bases_views_query", arguments: {} }, { "mcp-name": "=?base64?not base64?=" }],
      ["resources/read", { uri: "skill://org/a/SKILL.md" }, { "mcp-name": null }],
      ["resources/read", { uri: "skill://org/a/SKILL.md" }, { "mcp-name": "skill://org/b/SKILL.md" }],
      ["tasks/get", { taskId: "mct_one" }, { "mcp-name": null }],
      ["tasks/update", { taskId: "mct_one" }, { "mcp-name": "mct_two" }],
      ["tasks/cancel", { taskId: "mct_one" }, { "mcp-name": null }],
    ];
    for (const [method, params, headers] of cases) {
      const result = await send(post, modern(method, params, { headers }));
      expect({ method, headers, status: result.response.status, code: result.json!.error?.code }).toEqual({
        method,
        headers,
        status: 400,
        code: -32020,
      });
    }
    expect(consoleCalls).toHaveLength(0);

    // The header may carry the value in the Base64 sentinel, and optional whitespace around it.
    const encoded = `=?base64?${btoa("ravi_bases_views_query")}?=`;
    const sentinel = await send(post, modern("tools/call", { name: "ravi_bases_views_query", arguments: {} }, { headers: { "mcp-name": ` ${encoded}` } }));
    expect(sentinel.response.status).toBe(200);
    expect(sentinel.json!.result.isError).toBe(false);
  });

  it("needs MCP-Protocol-Version and Mcp-Method on a modern request", async () => {
    const { post } = setup();
    const noVersion = await send(post, modern("tools/list", {}, { headers: { "mcp-protocol-version": null } }));
    expect(noVersion.response.status).toBe(400);
    expect(noVersion.json!.error.code).toBe(-32020);
    expect(noVersion.json!.error.data.mismatch.header).toBe("(missing)");

    const noMethod = await send(post, modern("tools/list", {}, { headers: { "mcp-method": null } }));
    expect(noMethod.response.status).toBe(400);
    expect(noMethod.json!.error.code).toBe(-32020);
  });

  it("answers a modern notification with 202 and no body, without calling the Console", async () => {
    const { post, consoleCalls } = setup();
    const response = await post(
      { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1, _meta: envelope() } },
      { "mcp-protocol-version": MODERN, "mcp-method": "notifications/cancelled" },
    );
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
    expect(consoleCalls).toHaveLength(0);
  });
});

describe("2026-07-28 generation", () => {
  it("answers server/discover statically: the same body for every bridge and person, no Console call", async () => {
    const first = setup();
    const second = setup({
      token: makeAccessToken({ id: "token-2", subjectUserId: "ffffffff-ffff-4fff-8fff-ffffffffffff", scopesJson: ["mcp.console.tools.read"] }),
    });
    const a = await send(first.post, modern("server/discover"));
    const b = await send(second.post, modern("server/discover", {}, { id: 1, capabilities: { elicitation: { form: {} } } }));
    expect(a.response.status).toBe(200);
    expect(a.text).toBe(b.text);
    expect(first.consoleCalls).toHaveLength(0);
    expect(a.response.headers.get("mcp-session-id")).toBeNull();
    expect(a.response.headers.get("content-type")).toBe("application/json");

    const result = a.json!.result;
    expect(result).toEqual(discoverResult());
    expect(result).toEqual({
      resultType: "complete",
      supportedVersions: ["2026-07-28"],
      capabilities: {
        tools: { listChanged: false },
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": {},
          "io.modelcontextprotocol/tasks": {},
          "io.modelcontextprotocol/files": { upload: {} },
        },
      },
      instructions: CONSOLE_MODERN_INSTRUCTIONS,
      ttlMs: 300000,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "ravi-console", title: "Ravi Console", version: CONSOLE_SERVER_INFO.version } },
    });
    const validated = specTypeSchemas.DiscoverResult["~standard"].validate(result);
    expect(validated instanceof Promise ? await validated : validated).not.toHaveProperty("issues");
    expect(SERVER_INFO_META_KEY).toBe(SDK_SERVER_INFO_META_KEY);
  });

  it("the instructions name both confirmation routes and no person, organization or scope", () => {
    expect(CONSOLE_MODERN_INSTRUCTIONS).toContain("confirmation form");
    expect(CONSOLE_MODERN_INSTRUCTIONS).toContain("confirmationToken");
    expect(CONSOLE_MODERN_INSTRUCTIONS).not.toMatch(/mcp\.console|@|bbbbbbbb/);
    // The whole rule lives here; each write tool carries one sentence of it.
    expect(CONSOLE_MODERN_INSTRUCTIONS).toContain("Never confirm on the person's behalf");
    expect(CONSOLE_MODERN_INSTRUCTIONS.length).toBeLessThanOrEqual(2048);
  });

  it("relays tools/list with the protocol block, the cache hints and a stable order", async () => {
    const { post, consoleCalls } = setup();
    const capabilities = {
      elicitation: { form: {}, url: {} },
      extensions: { "io.modelcontextprotocol/tasks": {}, "io.modelcontextprotocol/files": { upload: {} } },
    };
    const first = await send(post, modern("tools/list", {}, { capabilities }));
    const second = await send(post, modern("tools/list", {}, { capabilities }));
    expect(first.response.status).toBe(200);
    expect(first.text).toBe(second.text);
    expect(first.response.headers.get("mcp-session-id")).toBeNull();

    const result = first.json!.result;
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual(["ravi_bases_views_query", "ravi_bases_views_rows_create"]);
    expect(Object.keys(result.tools[0])).toEqual(["name", "title", "description", "inputSchema", "annotations"]);
    expect(result).toMatchObject({ resultType: "complete", ttlMs: 300000, cacheScope: "private" });
    expect(result._meta).toEqual({ "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } });
    const validated = specTypeSchemas.ListToolsResult["~standard"].validate(result);
    expect(validated instanceof Promise ? await validated : validated).not.toHaveProperty("issues");

    expect(consoleCalls[0]!.body.protocol).toEqual({
      era: "modern",
      version: "2026-07-28",
      client: { elicitationForm: true, elicitationUrl: true, tasks: true, filesUpload: true },
    });
  });

  it("renders each tool with a fixed key order and the Console's order, whatever key order the Console answers", async () => {
    // A Console answer with its keys shuffled and fields the Worker does not pass on: the bytes depend on the tools only.
    const shuffled = (tool: typeof READ_TOOL | typeof WRITE_TOOL) => ({
      annotations: tool.annotations,
      inputSchema: tool.inputSchema,
      class: tool.class,
      description: tool.description,
      extra: "not relayed",
      title: tool.title,
      needsConfirmation: tool.needsConfirmation,
      operationId: tool.operationId,
    });
    const plain = setup();
    const reordered = setup({ console: () => Response.json({ tools: [shuffled(READ_TOOL), shuffled(WRITE_TOOL)] }) });
    const a = await send(plain.post, modern("tools/list"));
    const b = await send(reordered.post, modern("tools/list"));
    expect(b.text).toBe(a.text);
    expect(b.text).not.toContain("not relayed");
    for (const tool of b.json!.result.tools) {
      expect(Object.keys(tool)).toEqual(["name", "title", "description", "inputSchema", "annotations"]);
      expect(typeof tool.title).toBe("string");
    }
  });

  it("relays tools/call and renders ok and the preview with resultType complete", async () => {
    const { post, consoleCalls, db } = setup();
    const read = await send(post, modern("tools/call", { name: "ravi_bases_views_query", arguments: { project: "demo", viewId: "v1" } }));
    expect(read.response.status).toBe(200);
    expect(read.json!.result).toEqual({
      content: [{ type: "text", text: JSON.stringify({ rows: [{ name: "Ana" }] }) }],
      structuredContent: { rows: [{ name: "Ana" }] },
      isError: false,
      resultType: "complete",
      _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } },
    });
    expect(consoleCalls[0]!.body).toMatchObject({
      operationId: "ravi.bases.views.query",
      arguments: { project: "demo", viewId: "v1" },
      protocol: { era: "modern", version: "2026-07-28", client: { elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false } },
    });

    const preview = await send(post, modern("tools/call", { name: "ravi_bases_views_rows_create", arguments: { project: "demo" } }));
    expect(preview.json!.result).toMatchObject({
      isError: false,
      resultType: "complete",
      structuredContent: { status: "confirmation_required", confirmationToken: "rmc2.payload.sig" },
    });
    expect(preview.json!.result.content[0].text).toContain('"confirmationToken": "rmc2.payload.sig"');

    const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events"));
    expect(events.length).toBe(2);
    for (const event of events) {
      expect(event.values).toContain("tools_call");
      expect(event.values).toContain("2026-07-28");
      expect(JSON.stringify(event.values)).not.toContain("rmc2");
      expect(JSON.stringify(event.values)).not.toContain("v1");
    }
  });

  it("renders a Console tool error as an isError result, and refuses an outcome it does not render", async () => {
    const replies = [
      Response.json({ error: "capability_class_not_allowed" }, { status: 403 }),
      Response.json({ status: "input_required", inputRequests: {}, requestState: "state" }),
      Response.json({ status: "task", taskId: "mct_x" }),
    ];
    const { post } = setup({ console: () => replies.shift()! });
    const call = () => send(post, modern("tools/call", { name: "ravi_bases_views_rows_create", arguments: {} }));

    const refused = await call();
    expect(refused.json!.result).toMatchObject({ isError: true, resultType: "complete", structuredContent: { error: "capability_class_not_allowed" } });

    for (let index = 0; index < 2; index += 1) {
      const unrendered = await call();
      expect(unrendered.response.status).toBe(200);
      expect(unrendered.json!.error).toEqual({
        code: -32603,
        message: "The Ravi Console could not answer this request.",
        data: { error: "unsupported_outcome" },
      });
      expect(unrendered.text).not.toContain("state");
      expect(unrendered.text).not.toContain("mct_x");
    }
  });

  it("answers a missing write scope with the 403 challenge, as the legacy generation does", async () => {
    const { post } = setup({ console: () => Response.json({ error: "scope_required", reason: "mcp.console.tools.write" }, { status: 403 }) });
    const result = await send(post, modern("tools/call", { name: "ravi_bases_views_rows_create", arguments: {} }));
    expect(result.response.status).toBe(403);
    expect(result.response.headers.get("www-authenticate")).toContain('error="insufficient_scope", scope="mcp.console.tools.write"');
  });

  it("answers resources/list and resources/templates/list with an empty list and cache hints, without the Console", async () => {
    const { post, consoleCalls } = setup();
    const resources = await send(post, modern("resources/list"));
    expect(resources.json!.result).toEqual({
      resources: [],
      resultType: "complete",
      ttlMs: 300000,
      cacheScope: "private",
      _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } },
    });
    const templates = await send(post, modern("resources/templates/list"));
    expect(templates.json!.result).toMatchObject({ resourceTemplates: [], resultType: "complete", ttlMs: 300000, cacheScope: "private" });
    expect(consoleCalls).toHaveLength(0);
  });

  it("default deny: ping and every method outside the table answer 404 -32601", async () => {
    const { post, consoleCalls } = setup();
    for (const method of [
      "ping",
      "subscriptions/listen",
      "resources/directory/read",
      "prompts/list",
      "tasks/list",
      "logging/setLevel",
      "constructor",
      "__proto__",
      "toString",
    ]) {
      const result = await send(post, modern(method));
      expect({ method, status: result.response.status, error: result.json!.error }).toEqual({
        method,
        status: 404,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
      expect(result.response.headers.get("mcp-session-id")).toBeNull();
    }
    expect(consoleCalls).toHaveLength(0);
    expect(Object.keys(CONSOLE_MODERN_METHODS).sort()).toEqual([
      "resources/list",
      "resources/read",
      "resources/templates/list",
      "server/discover",
      "skills/get",
      "skills/list",
      "tasks/cancel",
      "tasks/get",
      "tasks/update",
      "tools/call",
      "tools/list",
    ]);
  });

  it("still needs the base read scope for every modern method, discover included", async () => {
    const { post } = setup({ token: makeAccessToken({ scopesJson: ["mcp.bridge.connect"] }) });
    const result = await send(post, modern("server/discover"));
    expect(result.response.status).toBe(403);
    expect(result.response.headers.get("www-authenticate")).toContain('scope="mcp.console.tools.read"');
  });

  it("reads what the client declared from the envelope", () => {
    const read = (capabilities: unknown) =>
      clientCapabilitiesFromEnvelope({ _meta: { "io.modelcontextprotocol/clientCapabilities": capabilities } });
    expect(read({})).toEqual({ elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false });
    expect(read({ elicitation: {} })).toEqual({ elicitationForm: true, elicitationUrl: false, tasks: false, filesUpload: false });
    expect(read({ elicitation: { url: {} } })).toEqual({ elicitationForm: false, elicitationUrl: true, tasks: false, filesUpload: false });
    expect(read({ elicitation: { form: {}, url: {} } }).elicitationForm).toBe(true);
    expect(read({ elicitation: { form: true } }).elicitationForm).toBe(false);
    expect(read({ extensions: { "io.modelcontextprotocol/files": {} } }).filesUpload).toBe(false);
    expect(read({ extensions: { "io.modelcontextprotocol/files": { upload: {} } } }).filesUpload).toBe(true);
    expect(read({ extensions: { "io.modelcontextprotocol/tasks": [] } }).tasks).toBe(false);
    expect(read("x")).toEqual({ elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false });
    expect(clientCapabilitiesFromEnvelope({})).toEqual({ elicitationForm: false, elicitationUrl: false, tasks: false, filesUpload: false });
  });
});

describe("Telemetry", () => {
  it("a telemetry write that fails does not fail the request, in either generation", async () => {
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args);
    };
    try {
      const { post } = setup({
        eventInsert: () => {
          throw Object.assign(new Error('invalid input value for enum mcp_bridge_event_type: "discover"'), { code: "22P02" });
        },
      });
      const discover = await send(post, modern("server/discover"));
      expect(discover.response.status).toBe(200);
      expect(discover.json!.result.resultType).toBe("complete");

      const legacy = await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
      expect(legacy.status).toBe(200);
    } finally {
      console.error = original;
    }
    expect(errors).toHaveLength(2);
    expect(errors[0]).toEqual([
      "mcp telemetry write failed",
      { requestId: "req_test", eventType: "discover", error: "Error", code: "22P02" },
    ]);
    expect(JSON.stringify(errors)).not.toContain("mcp_at_secret");
  });

  it("records the protocol version: the modern revision, or what a legacy request named", async () => {
    const { post, db } = setup();
    await send(post, modern("server/discover"));
    await post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    await post({ jsonrpc: "2.0", id: 2, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
    await post({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    await send(post, modern("tools/list", {}, { version: "2027-01-01" }));
    const events = db.queries
      .filter((query) => query.query.includes("insert into mcp_bridge_events"))
      .map((query) => [query.values[3], query.values.at(-1)]);
    expect(events).toEqual([
      ["discover", "2026-07-28"],
      ["initialize", "2025-03-26"],
      ["tools_list", "2025-06-18"],
      ["tools_list", null],
      ["error", "2027-01-01"],
    ]);
  });
});

describe("Conformance with the official SDK client", () => {
  async function connect(mode: "auto" | "legacy") {
    const harness = setup();
    const client = new Client(
      { name: "conformance-client", version: "1.0.0" },
      { capabilities: {}, versionNegotiation: { mode } },
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(CONSOLE_URL), { fetch: harness.workerFetch }));
    return { client, harness };
  }

  it("connects on the 2026-07-28 generation with versionNegotiation auto, lists and calls a read tool", async () => {
    const { client, harness } = await connect("auto");
    try {
      expect(client.getProtocolEra()).toBe("modern");
      expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["ravi_bases_views_query", "ravi_bases_views_rows_create"]);
      const result = await client.callTool({ name: "ravi_bases_views_query", arguments: { project: "demo" } });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ rows: [{ name: "Ana" }] });
      const relayed = harness.consoleCalls.map((call) => call.body.protocol);
      expect(relayed.length).toBe(2);
      for (const protocol of relayed) expect(protocol).toMatchObject({ era: "modern", version: "2026-07-28" });
    } finally {
      await client.close();
    }
  });

  it("connects on the legacy generation in legacy mode, lists and calls a read tool", async () => {
    const { client, harness } = await connect("legacy");
    try {
      expect(client.getProtocolEra()).toBe("legacy");
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["ravi_bases_views_query", "ravi_bases_views_rows_create"]);
      const result = await client.callTool({ name: "ravi_bases_views_query", arguments: { project: "demo" } });
      expect(result.structuredContent).toEqual({ rows: [{ name: "Ana" }] });
      for (const call of harness.consoleCalls) expect(call.body).not.toHaveProperty("protocol");
    } finally {
      await client.close();
    }
  });

  it("a cloud run's token still lists and calls on the legacy path", async () => {
    // A Managed Agents run connects with a run token on a managed bridge; the Worker sees an ordinary token and the
    // Console decides by the bridge's kind. On the legacy path nothing about it changes.
    const runToken = makeAccessToken({ id: "run-token-1", scopesJson: ["mcp.console.tools.read", "mcp.console.tools.write"] });
    const { post, consoleCalls } = setup({ token: runToken });
    const initialize = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "managed-agents", version: "1" } },
    });
    expect(initialize.status).toBe(200);
    const list = (await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()) as Record<string, any>;
    expect(list.result.tools).toHaveLength(2);
    const call = (await (
      await post({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ravi_bases_views_query", arguments: { project: "demo" } } })
    ).json()) as Record<string, any>;
    expect(call.result.isError).toBe(false);
    for (const relayed of consoleCalls) {
      expect(relayed.body.tokenId).toBe("run-token-1");
      expect(relayed.body).not.toHaveProperty("protocol");
    }
  });
});

describe("Elicitation on the 2026-07-28 generation", () => {
  const FORM_REQUEST = {
    method: "elicitation/create",
    params: {
      mode: "form",
      message: "Add a row. Nothing changes until you confirm.\nname: Ana",
      requestedSchema: {
        type: "object",
        properties: { confirm: { type: "boolean", title: "Apply this change", default: false } },
        required: ["confirm"],
      },
    },
  };
  const URL_REQUEST = {
    method: "elicitation/create",
    params: { mode: "url", message: "Cursor needs the organization's key.", url: "https://console.plataforma.example.test/acme/p/p1/cloud/secrets" },
  };
  const STATE = "rmc2.eyJzdCI6ImNvbmZpcm0ifQ.c2ln";
  const inputRequired = (inputRequests: Record<string, unknown>, requestState: unknown = STATE) =>
    Response.json({ status: "input_required", operationId: WRITE_TOOL.operationId, class: "write", inputRequests, requestState });
  const writeCall = (capabilities: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    modern("tools/call", { name: "ravi_bases_views_rows_create", arguments: { project: "demo" }, ...extra }, { capabilities });

  it("renders input_required for a declared form: the requests and the state, nothing in content", async () => {
    const { post, db } = setup({ console: () => inputRequired({ confirm: FORM_REQUEST }) });
    const result = await send(post, writeCall({ elicitation: { form: {} } }));
    expect(result.response.status).toBe(200);
    expect(result.json!.result).toEqual({
      resultType: "input_required",
      inputRequests: { confirm: FORM_REQUEST },
      requestState: STATE,
      _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } },
    });
    // 2.4.0 has no schema for the whole result; the embedded request validates as the spec's elicitation form params.
    const validated = specTypeSchemas.ElicitRequestFormParams["~standard"].validate(result.json!.result.inputRequests.confirm.params);
    expect(validated instanceof Promise ? await validated : validated).not.toHaveProperty("issues");
    const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events"));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.values)).not.toContain("rmc2");
  });

  it("renders a URL request for a declared elicitation.url, keeping only the fields of that mode", async () => {
    const { post } = setup({
      console: () => inputRequired({ secret: { ...URL_REQUEST, extra: 1, params: { ...URL_REQUEST.params, requestedSchema: {}, token: "x" } } }),
    });
    const result = await send(post, writeCall({ elicitation: { url: {} } }));
    expect(result.json!.result.inputRequests).toEqual({ secret: URL_REQUEST });
    // No elicitationId: on 2026-07-28 an embedded URL request has none (the SDK's own `inputRequired.elicitUrl` sends none,
    // and its client answers it), although the 2025 `ElicitRequestURLParams` schema still asks for one.
    expect(result.json!.result.inputRequests.secret.params).not.toHaveProperty("elicitationId");
  });

  it("refuses to emit input_required for a mode the request did not declare, or one it cannot render", async () => {
    const cases: Array<[Record<string, unknown>, Response]> = [
      [{}, inputRequired({ confirm: FORM_REQUEST })],
      [{ elicitation: { url: {} } }, inputRequired({ confirm: FORM_REQUEST })],
      [{ elicitation: { form: {} } }, inputRequired({ secret: URL_REQUEST })],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({})],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: { ...FORM_REQUEST, method: "sampling/createMessage" } })],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: { ...FORM_REQUEST, params: { ...FORM_REQUEST.params, mode: "other" } } })],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: { ...FORM_REQUEST, params: { mode: "form", message: "m" } } })],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ secret: { ...URL_REQUEST, params: { ...URL_REQUEST.params, url: "javascript:alert(1)" } } })],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: FORM_REQUEST }, "")],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: FORM_REQUEST }, "s".repeat(4097))],
      [{ elicitation: { form: {}, url: {} } }, inputRequired({ confirm: FORM_REQUEST }, { state: 1 })],
      [
        { elicitation: { form: {}, url: {} } },
        inputRequired(Object.fromEntries(Array.from({ length: 9 }, (_, index) => [`k${index}`, FORM_REQUEST]))),
      ],
    ];
    for (const [capabilities, reply] of cases) {
      const { post } = setup({ console: () => reply.clone() });
      const result = await send(post, writeCall(capabilities));
      expect(result.json!.error).toEqual({
        code: -32603,
        message: "The Ravi Console could not answer this request.",
        data: { error: "unsupported_outcome" },
      });
      expect(result.text).not.toContain("rmc2");
      expect(result.text).not.toContain("cloud/secrets");
    }
  });

  it("forwards a retry's requestState and inputResponses unchanged, and renders declined", async () => {
    const { post, consoleCalls } = setup({
      console: () => Response.json({ status: "declined", operationId: WRITE_TOOL.operationId, class: "write" }),
    });
    const inputResponses = { confirm: { action: "decline" }, other: { action: "accept", content: { confirm: true, note: "é" } } };
    const result = await send(post, writeCall({ elicitation: { form: {} } }, { requestState: STATE, inputResponses }));
    expect(result.json!.result).toEqual({
      content: [{ type: "text", text: "Nothing changed: the person did not confirm." }],
      isError: false,
      resultType: "complete",
      _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } },
    });
    expect(consoleCalls[0]!.body).toMatchObject({ operationId: WRITE_TOOL.operationId, arguments: { project: "demo" }, requestState: STATE, inputResponses });
  });

  it("answers a malformed requestState or inputResponses with -32602, without calling the Console", async () => {
    const { post, consoleCalls } = setup();
    for (const extra of [
      { requestState: 12 },
      { requestState: "" },
      { requestState: "s".repeat(4097) },
      { requestState: STATE, inputResponses: [] },
      { requestState: STATE, inputResponses: "accept" },
      { requestState: STATE, inputResponses: null },
      // Entries the Console would refuse as a whole body: the wrapped `{method, result}` form, an unknown or missing action,
      // a content that is no object, a key out of 1 to 64 characters, more than 8 answers.
      { requestState: STATE, inputResponses: { confirm: { method: "elicitation/create", result: { action: "accept", content: { confirm: true } } } } },
      { requestState: STATE, inputResponses: { confirm: { action: "approve" } } },
      { requestState: STATE, inputResponses: { confirm: {} } },
      { requestState: STATE, inputResponses: { confirm: "accept" } },
      { requestState: STATE, inputResponses: { confirm: null } },
      { requestState: STATE, inputResponses: { confirm: { action: "accept", content: [true] } } },
      { requestState: STATE, inputResponses: { confirm: { action: "accept", content: null } } },
      { requestState: STATE, inputResponses: { confirm: { action: "accept", content: "yes" } } },
      { requestState: STATE, inputResponses: { "": { action: "accept" } } },
      { requestState: STATE, inputResponses: { ["k".repeat(65)]: { action: "accept" } } },
      { requestState: STATE, inputResponses: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`r${i}`, { action: "decline" }])) },
    ]) {
      const result = await send(post, writeCall({ elicitation: { form: {} } }, extra));
      expect(result.json!.error).toEqual({ code: -32602, message: "Invalid or expired requestState", data: { reason: "invalid_request_state" } });
    }
    expect(consoleCalls).toHaveLength(0);

    // The limits themselves pass: 8 answers, a 64-character key, an object content, extra members of an answer.
    const atLimits = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`r${i}`, { action: "cancel" }]));
    atLimits["k".repeat(64)] = { action: "accept", content: { confirm: true }, note: "kept" } as never;
    await send(post, writeCall({ elicitation: { form: {} } }, { requestState: STATE, inputResponses: atLimits }));
    expect(consoleCalls).toHaveLength(1);
    expect(consoleCalls[0]!.body).toMatchObject({ inputResponses: atLimits });
  });

  it("maps the Console's request_state_invalid to -32602, and its confirmation errors to tool results", async () => {
    const replies = [
      Response.json({ error: "request_state_invalid" }, { status: 400 }),
      Response.json({ error: "confirmation_used" }, { status: 409 }),
      Response.json({ error: "confirmation_invalid" }, { status: 409 }),
    ];
    const { post } = setup({ console: () => replies.shift()! });
    const call = () => send(post, writeCall({ elicitation: { form: {} } }, { requestState: STATE, inputResponses: { confirm: { action: "accept" } } }));
    expect((await call()).json!.error).toEqual({ code: -32602, message: "Invalid or expired requestState", data: { reason: "invalid_request_state" } });
    expect((await call()).json!.result).toMatchObject({ isError: true, resultType: "complete", structuredContent: { error: "confirmation_used" } });
    expect((await call()).json!.result).toMatchObject({ isError: true, resultType: "complete", structuredContent: { error: "confirmation_invalid" } });
  });

  it("tells a form client what fits the form route after a confirmation error; other modern clients keep the token texts", async () => {
    const FORM_TEXTS = {
      confirmation_invalid:
        "This confirmation does not match this call, its arguments or this person. Nothing changed. Call the tool again only if the person still wants this change; their client asks them to confirm again.",
      confirmation_expired:
        "The confirmation expired before the change ran. Nothing changed. Call the tool again only if the person still wants this change; their client asks them to confirm again.",
      confirmation_used:
        "This confirmation was already answered; the change may already have been applied. Check with the read tools before calling the tool again, and only if the person still wants the change.",
    };
    const TOKEN_TEXTS = {
      confirmation_invalid:
        "The confirmation token does not match these arguments or this person. Nothing changed. Call again without confirmationToken to get a new preview, and ask the person again.",
      confirmation_expired:
        "The confirmation token expired. Nothing changed. Call again without confirmationToken to get a new preview, and ask the person again.",
      confirmation_used:
        "This confirmation was already used; the change may already have been applied. Check with the read tools before asking for a new preview.",
    };
    for (const code of ["confirmation_invalid", "confirmation_expired", "confirmation_used"] as const) {
      const { post } = setup({ console: () => Response.json({ error: code }, { status: 409 }) });
      // A form client's retry (route 2), and a bare `elicitation: {}`, which declares the form too.
      for (const capabilities of [{ elicitation: { form: {} } }, { elicitation: {} }, { elicitation: { form: {}, url: {} } }]) {
        const form = await send(post, writeCall(capabilities, { requestState: STATE, inputResponses: { confirm: { action: "accept" } } }));
        expect(form.json!.result).toMatchObject({ isError: true, resultType: "complete", structuredContent: { error: code } });
        expect(form.json!.result.content).toEqual([{ type: "text", text: `${FORM_TEXTS[code]} (${code})` }]);
        expect(form.text).not.toContain("confirmationToken");
        expect(form.text).not.toContain("preview");
      }
      // Route 1 on the modern generation: no form declared (none, or the URL mode only) keeps today's bytes.
      for (const capabilities of [{}, { elicitation: { url: {} } }]) {
        const token = await send(post, writeCall(capabilities, { arguments: { project: "demo", confirmationToken: "rmc2.payload.sig" } }));
        expect(token.json!.result.content).toEqual([{ type: "text", text: `${TOKEN_TEXTS[code]} (${code})` }]);
      }
    }
  });

  it("tells a form client that sent a confirmationToken (a preview with steps first) to call again without it", async () => {
    // A form client holds a token only from the preview of an operation that gives the model steps first (ravi_pages_ship
    // with files); an expired or foreign one must be dropped, or the model resends it and gets the same error again.
    const FORM_TOKEN_TEXTS = {
      confirmation_invalid:
        "The confirmation token does not match these arguments or this person. Nothing changed. Call again without confirmationToken, and only if the person still wants this change: do the steps a new preview lists, if it lists any, and their client then asks them to confirm.",
      confirmation_expired:
        "The confirmation token expired. Nothing changed. Call again without confirmationToken, and only if the person still wants this change: do the steps a new preview lists, if it lists any, and their client then asks them to confirm.",
    };
    for (const code of ["confirmation_invalid", "confirmation_expired"] as const) {
      const { post } = setup({ console: () => Response.json({ error: code }, { status: 409 }) });
      for (const capabilities of [{ elicitation: { form: {} } }, { elicitation: {} }, { elicitation: { form: {}, url: {} } }]) {
        const token = await send(post, writeCall(capabilities, { arguments: { project: "demo", confirmationToken: "rmc2.payload.sig" } }));
        expect(token.json!.result).toMatchObject({ isError: true, resultType: "complete", structuredContent: { error: code } });
        expect(token.json!.result.content).toEqual([{ type: "text", text: `${FORM_TOKEN_TEXTS[code]} (${code})` }]);
      }
    }
    // The person's answer to the form (route 2) keeps the form texts, even when the client resent a token argument with it.
    const { post } = setup({ console: () => Response.json({ error: "confirmation_expired" }, { status: 409 }) });
    const retry = await send(
      post,
      writeCall({ elicitation: { form: {} } }, {
        arguments: { project: "demo", confirmationToken: "rmc2.payload.sig" },
        requestState: STATE,
        inputResponses: { confirm: { action: "accept" } },
      }),
    );
    expect(retry.json!.result.content[0].text).toStartWith("The confirmation expired before the change ran.");
  });

  it("renders cloud_secret_missing as a tool error on the modern generation; the legacy generation keeps -32603", async () => {
    const missing = () =>
      Response.json({ error: "cloud_secret_missing", reason: "Cursor needs the organization secret CURSOR_API_KEY." }, { status: 409 });
    const { post } = setup({ console: missing });
    const modernResult = await send(post, writeCall({ elicitation: { url: {} } }));
    expect(modernResult.json!.result).toMatchObject({
      isError: true,
      resultType: "complete",
      structuredContent: { error: "cloud_secret_missing", reason: "Cursor needs the organization secret CURSOR_API_KEY." },
    });
    expect(modernResult.json!.result.content[0].text).toContain("not set. Nothing changed.");

    const legacy = (await (
      await post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ravi_bases_views_rows_create", arguments: { project: "demo" } } })
    ).json()) as Record<string, any>;
    expect(legacy).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: -32603, message: "The Ravi Console could not answer this request.", data: { error: "cloud_secret_missing" } },
    });
  });

  it("the legacy generation never forwards requestState or inputResponses and never renders input_required", async () => {
    const { post, consoleCalls } = setup({ console: () => inputRequired({ confirm: FORM_REQUEST }) });
    const legacy = (await (
      await post({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "ravi_bases_views_rows_create", arguments: { project: "demo" }, requestState: STATE, inputResponses: { confirm: { action: "accept" } } },
      })
    ).json()) as Record<string, any>;
    expect(consoleCalls[0]!.body).not.toHaveProperty("requestState");
    expect(consoleCalls[0]!.body).not.toHaveProperty("inputResponses");
    expect(consoleCalls[0]!.body).not.toHaveProperty("protocol");
    expect(legacy.result).not.toHaveProperty("resultType");
    expect(JSON.stringify(legacy)).not.toContain("input_required");
  });
});

describe("Elicitation with the official SDK client", () => {
  /**
   * A Console that behaves like the real one for a write: a form first, a link first for the launch when its key is missing,
   * and a run only for a retry that answered yes with the state it was given.
   */
  function elicitingConsole(log: Array<Record<string, unknown>>) {
    return (call: ConsoleCall): Response => {
      log.push(call.body);
      if (call.url.endsWith("/tools/list")) return Response.json({ tools: [READ_TOOL, WRITE_TOOL, LAUNCH_TOOL] });
      const { operationId, requestState, inputResponses } = call.body as {
        operationId: string;
        requestState?: string;
        inputResponses?: Record<string, { action: string; content?: Record<string, unknown> }>;
      };
      const form = (state: string) =>
        Response.json({
          status: "input_required",
          operationId,
          class: "write",
          inputRequests: {
            confirm: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Apply?",
                requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: "Apply this change", default: false } }, required: ["confirm"] },
              },
            },
          },
          requestState: state,
        });
      if (operationId === LAUNCH_TOOL.operationId && requestState === undefined) {
        return Response.json({
          status: "input_required",
          operationId,
          class: "write",
          inputRequests: { secret: { method: "elicitation/create", params: { mode: "url", message: "Set the key", url: "https://console.plataforma.example.test/acme/p/p1/cloud/secrets" } } },
          requestState: "rmc2.secret.sig",
        });
      }
      if (requestState === "rmc2.secret.sig") {
        return inputResponses?.secret?.action === "accept" ? form("rmc2.confirm-after-secret.sig") : Response.json({ status: "declined", operationId, class: "write" });
      }
      if (requestState === undefined) return form("rmc2.confirm.sig");
      if (inputResponses?.confirm?.action === "accept" && inputResponses.confirm.content?.confirm === true) {
        return Response.json({ status: "ok", operationId, class: "write", output: { done: operationId } });
      }
      return Response.json({ status: "declined", operationId, class: "write" });
    };
  }
  const LAUNCH_TOOL = { ...WRITE_TOOL, operationId: "ravi.actions.cursor.launch", title: "Launch a Cursor background agent" };

  async function connect(answer: (request: { params: Record<string, unknown> }) => Record<string, unknown>) {
    const log: Array<Record<string, unknown>> = [];
    const harness = setup({ console: elicitingConsole(log) });
    const seen: Array<Record<string, unknown>> = [];
    const client = new Client(
      { name: "conformance-client", version: "1.0.0" },
      { capabilities: { elicitation: { form: {}, url: {} } }, versionNegotiation: { mode: "auto" } },
    );
    client.setRequestHandler("elicitation/create", async (request) => {
      seen.push(request.params as Record<string, unknown>);
      return answer(request as unknown as { params: Record<string, unknown> }) as never;
    });
    await client.connect(new StreamableHTTPClientTransport(new URL(CONSOLE_URL), { fetch: harness.workerFetch }));
    return { client, log, seen };
  }

  it("auto-fulfils the confirmation form end to end and runs once", async () => {
    const { client, log, seen } = await connect(() => ({ action: "accept", content: { confirm: true } }));
    try {
      expect(client.getProtocolEra()).toBe("modern");
      const result = await client.callTool({ name: "ravi_bases_views_rows_create", arguments: { project: "demo" } });
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ done: WRITE_TOOL.operationId });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ mode: "form", message: "Apply?" });
      const calls = log.filter((body) => body.operationId === WRITE_TOOL.operationId);
      expect(calls).toHaveLength(2);
      expect(calls[0]).not.toHaveProperty("requestState");
      expect(calls[1]).toMatchObject({
        arguments: { project: "demo" },
        requestState: "rmc2.confirm.sig",
        inputResponses: { confirm: { action: "accept", content: { confirm: true } } },
        protocol: { client: { elicitationForm: true, elicitationUrl: true } },
      });
    } finally {
      await client.close();
    }
  });

  it("auto-fulfils the secret link, then the form, end to end", async () => {
    const { client, log, seen } = await connect((request) =>
      request.params.mode === "url" ? { action: "accept" } : { action: "accept", content: { confirm: true } },
    );
    try {
      const result = await client.callTool({ name: "ravi_actions_cursor_launch", arguments: { project: "demo" } });
      expect(result.structuredContent).toEqual({ done: LAUNCH_TOOL.operationId });
      expect(seen.map((params) => params.mode)).toEqual(["url", "form"]);
      expect(seen[0]).toMatchObject({ url: "https://console.plataforma.example.test/acme/p/p1/cloud/secrets" });
      const states = log.filter((body) => body.operationId === LAUNCH_TOOL.operationId).map((body) => body.requestState ?? null);
      expect(states).toEqual([null, "rmc2.secret.sig", "rmc2.confirm-after-secret.sig"]);
    } finally {
      await client.close();
    }
  });

  it("a declined form ends the call with nothing changed", async () => {
    const { client } = await connect(() => ({ action: "decline" }));
    try {
      const result = await client.callTool({ name: "ravi_bases_views_rows_create", arguments: { project: "demo" } });
      expect(result.isError).toBe(false);
      expect(result.content).toEqual([{ type: "text", text: "Nothing changed: the person did not confirm." }]);
    } finally {
      await client.close();
    }
  });
});

describe("Tasks on the 2026-07-28 generation", () => {
  const TASK_ID = `mct_${"A".repeat(43)}`;
  const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
  const BASE_TASK = {
    taskId: TASK_ID,
    status: "working",
    createdAt: "2026-11-25T12:00:00.000Z",
    lastUpdatedAt: "2026-11-25T12:00:00.000Z",
    ttlMs: 86_400_000,
    pollIntervalMs: 10_000,
  };
  const SERVER_META = { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } };
  const START_TOOL = "ravi_cloud__agents_runs_start";

  const taskConsole = (task: Record<string, unknown>) => (call: ConsoleCall) =>
    call.url.endsWith("/tools/call")
      ? Response.json({ status: "task", operationId: "ravi.cloud_agents.runs.start", class: "write", task: BASE_TASK })
      : Response.json({ task });

  /** Rate limit namespaces that record each check: its key, limit and window. */
  function recordingNamespace(checks: Array<{ key: string; limit: number; windowSeconds: number }>, allowed: (key: string) => boolean = () => true) {
    return {
      idFromName: (name: string) => ({ toString: () => name }),
      get: (id: { toString(): string }) => ({
        fetch: async (_input: RequestInfo, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as { limit: number; windowSeconds: number };
          checks.push({ key: id.toString(), limit: body.limit, windowSeconds: body.windowSeconds });
          const ok = allowed(id.toString());
          return new Response(JSON.stringify({ allowed: ok }), { status: ok ? 200 : 429 });
        },
      }),
    };
  }

  it("renders a task answer of tools/call only for a request that declared the extension", async () => {
    const { post, consoleCalls } = setup({ console: taskConsole(BASE_TASK) });
    const declared = await send(post, modern("tools/call", { name: START_TOOL, arguments: { project: "demo" } }, { capabilities: TASKS }));
    expect(declared.response.status).toBe(200);
    expect(declared.response.headers.get("mcp-session-id")).toBeNull();
    expect(declared.json!.result).toEqual({ resultType: "task", ...BASE_TASK, _meta: SERVER_META });
    expect(CreateTaskResultV2Schema.safeParse(declared.json!.result).success).toBe(true);
    expect(consoleCalls[0]!.body.protocol).toMatchObject({ era: "modern", client: { tasks: true } });

    const undeclared = await send(post, modern("tools/call", { name: START_TOOL, arguments: { project: "demo" } }));
    expect(undeclared.json!.error).toEqual({
      code: -32603,
      message: "The Ravi Console could not answer this request.",
      data: { error: "unsupported_outcome" },
    });
    expect(undeclared.text).not.toContain(TASK_ID);
  });

  it("refuses a task answer that does not fit the 2026-07-28 task shape", async () => {
    for (const task of [
      { ...BASE_TASK, status: "input_required" },
      { ...BASE_TASK, status: "paused" },
      { ...BASE_TASK, ttlMs: "1h" },
      { ...BASE_TASK, pollIntervalMs: 0 },
      { ...BASE_TASK, taskId: "" },
    ]) {
      const { post } = setup({
        console: () => Response.json({ status: "task", operationId: "ravi.cloud_agents.runs.start", class: "write", task }),
      });
      const result = await send(post, modern("tools/call", { name: START_TOOL, arguments: {} }, { capabilities: TASKS }));
      expect(result.json!.error).toMatchObject({ code: -32603, data: { error: "unsupported_outcome" } });
    }
  });

  it("relays tasks/get with the caller and the task id, and answers the DetailedTask with resultType complete", async () => {
    const { post, consoleCalls } = setup({ console: taskConsole(BASE_TASK) });
    const result = await send(post, modern("tasks/get", { taskId: TASK_ID }, { capabilities: TASKS }));
    expect(result.response.status).toBe(200);
    expect(result.json!.result).toEqual({ ...BASE_TASK, resultType: "complete", _meta: SERVER_META });
    expect(parseGetTaskResult(result.json!.result).task.status).toBe("working");
    expect(consoleCalls).toHaveLength(1);
    expect(consoleCalls[0]!.url).toBe("https://console.plataforma.example.test/api/internal/mcp/console/tasks/get");
    expect(consoleCalls[0]!.body).toMatchObject({
      taskId: TASK_ID,
      organizationId: makeBridge().organizationId,
      bridgeId: makeBridge().id,
      userId: makeAccessToken().subjectUserId,
      tokenId: makeAccessToken().id,
      protocol: { era: "modern", version: MODERN },
    });
  });

  it("renders a completed task's result as tools/call would, with its own resultType complete", async () => {
    const cases: Array<{ task: Record<string, unknown>; expected: Record<string, unknown> }> = [
      {
        task: { ...BASE_TASK, status: "completed", outcome: { type: "output", output: { run: { id: "run_1", status: "completed" } }, isError: false } },
        expected: {
          content: [{ type: "text", text: JSON.stringify({ run: { id: "run_1", status: "completed" } }) }],
          structuredContent: { run: { id: "run_1", status: "completed" } },
          isError: false,
          resultType: "complete",
        },
      },
      {
        // A failed cloud run: completed, with the run's output and isError true (2026-07-28).
        task: { ...BASE_TASK, status: "completed", outcome: { type: "output", output: { run: { id: "run_1", status: "failed" } }, isError: true } },
        expected: {
          content: [{ type: "text", text: JSON.stringify({ run: { id: "run_1", status: "failed" } }) }],
          structuredContent: { run: { id: "run_1", status: "failed" } },
          isError: true,
          resultType: "complete",
        },
      },
      {
        task: { ...BASE_TASK, status: "completed", outcome: { type: "tool_error", status: 403, error: "operation_forbidden", reason: "No access." } },
        expected: {
          content: [
            { type: "text", text: "The person does not have access to do this (project, view or feature). Nothing changed. (operation_forbidden)\nNo access." },
          ],
          structuredContent: { error: "operation_forbidden", reason: "No access." },
          isError: true,
          resultType: "complete",
        },
      },
      {
        task: { ...BASE_TASK, status: "completed", outcome: { type: "tool_error", status: 409, error: "constructor" } },
        expected: {
          content: [{ type: "text", text: "The call ended with an error. Check with the read tools what changed before trying again. (constructor)" }],
          structuredContent: { error: "constructor" },
          isError: true,
          resultType: "complete",
        },
      },
    ];
    for (const { task, expected } of cases) {
      const { post } = setup({ console: taskConsole(task) });
      const result = await send(post, modern("tasks/get", { taskId: TASK_ID }, { capabilities: TASKS }));
      const { outcome: _outcome, ...fields } = task;
      expect(result.json!.result).toEqual({ ...fields, result: expected, resultType: "complete", _meta: SERVER_META });
      expect(parseGetTaskResult(result.json!.result).task.status).toBe("completed");
    }
  });

  it("renders failed with its error and cancelled with its message; refuses a task it cannot render", async () => {
    const failed = { ...BASE_TASK, status: "failed", error: { code: -32603, message: "interrupted" } };
    const cancelled = { ...BASE_TASK, status: "cancelled", statusMessage: "Cancelled here only: the cloud run keeps going." };
    for (const task of [failed, cancelled]) {
      const { post } = setup({ console: taskConsole(task) });
      const result = await send(post, modern("tasks/get", { taskId: TASK_ID }));
      expect(result.json!.result).toEqual({ ...task, resultType: "complete", _meta: SERVER_META });
      expect(parseGetTaskResult(result.json!.result).task.status).toBe(task.status as "failed" | "cancelled");
    }
    for (const task of [
      { ...BASE_TASK, status: "completed" },
      { ...BASE_TASK, status: "completed", outcome: { type: "output" } },
      { ...BASE_TASK, status: "failed" },
      { ...BASE_TASK, status: "failed", error: { code: "x", message: "y" } },
      { ...BASE_TASK, status: "input_required", inputRequests: {} },
    ]) {
      const { post } = setup({ console: taskConsole(task) });
      const result = await send(post, modern("tasks/get", { taskId: TASK_ID }));
      expect(result.json!.error).toEqual({
        code: -32603,
        message: "The Ravi Console could not answer this request.",
        data: { error: "unsupported_outcome" },
      });
    }
  });

  it("acknowledges tasks/update and tasks/cancel with resultType complete", async () => {
    const { post, consoleCalls } = setup({ console: () => Response.json({ acknowledged: true }) });
    for (const method of ["tasks/update", "tasks/cancel"]) {
      const params = method === "tasks/update" ? { taskId: TASK_ID, inputResponses: {} } : { taskId: TASK_ID };
      const result = await send(post, modern(method, params));
      expect(result.json!.result).toEqual({ resultType: "complete", _meta: SERVER_META });
      expect(AckTaskResultV2Schema.safeParse(result.json!.result).success).toBe(true);
    }
    expect(consoleCalls.map((call) => call.url)).toEqual([
      "https://console.plataforma.example.test/api/internal/mcp/console/tasks/update",
      "https://console.plataforma.example.test/api/internal/mcp/console/tasks/cancel",
    ]);
    for (const call of consoleCalls) expect(Object.keys(call.body).sort()).toEqual(["bridgeId", "organizationId", "protocol", "scopes", "taskId", "tokenId", "userId"]);
  });

  it("answers complete for tasks/update and tasks/cancel only on the Console's explicit acknowledgement", async () => {
    // A 200 page that is not the route's answer (a sign-in page at the end of a redirect chain) is no acknowledgement.
    const { post } = setup({ console: () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } }) });
    for (const method of ["tasks/update", "tasks/cancel"]) {
      const result = await send(post, modern(method, { taskId: TASK_ID }));
      expect(result.json!.result).toBeUndefined();
      expect(result.json!.error).toEqual({
        code: -32603,
        message: "The Ravi Console could not answer this request.",
        data: { error: "unsupported_outcome" },
      });
    }
  });

  it("never follows a Console redirect: the signed call is sent once, with redirect manual, and counts as unreachable", async () => {
    const inits: RequestInit[] = [];
    const redirecting = setup({
      console: () => new Response(null, { status: 303, headers: { location: "https://api.workos.com/user_management/authorize" } }),
    });
    const { post, consoleCalls } = redirecting;
    for (const method of ["tasks/get", "tasks/cancel"]) {
      const result = await send(post, modern(method, { taskId: TASK_ID }));
      expect(result.json!.error).toEqual({
        code: -32603,
        message: "The Ravi Console is unreachable. Try again shortly.",
        data: { error: "console_unreachable" },
      });
    }
    expect(consoleCalls.every((call) => call.url.startsWith("https://console.plataforma.example.test/"))).toBe(true);
    expect(consoleCalls).toHaveLength(2);

    const recording = setup({
      console: (call) => {
        inits.push(call.init ?? {});
        return Response.json({ acknowledged: true });
      },
    });
    await send(recording.post, modern("tasks/cancel", { taskId: TASK_ID }));
    expect(inits[0]?.redirect).toBe("manual");
  });

  it("answers an unknown, foreign or expired task with the same -32602 for all three methods", async () => {
    const { post } = setup({ console: () => Response.json({ error: "task_not_found" }, { status: 404 }) });
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) {
      const result = await send(post, modern(method, { taskId: TASK_ID }));
      expect(result.response.status).toBe(200);
      expect(result.json!.error).toEqual({ code: -32602, message: "Task not found or expired" });
    }
  });

  it("answers a revoked member with -32003, a missing scope with the 403 challenge, a bad task id without a Console call", async () => {
    const revoked = setup({ console: () => Response.json({ error: "mcp_access_revoked" }, { status: 403 }) });
    const gone = await send(revoked.post, modern("tasks/get", { taskId: TASK_ID }));
    expect(gone.json!.error).toMatchObject({ code: -32003, data: { error: "mcp_access_revoked" } });

    const scoped = setup({ console: () => Response.json({ error: "scope_required", reason: "mcp.console.tools.read" }, { status: 403 }) });
    const challenged = await send(scoped.post, modern("tasks/cancel", { taskId: TASK_ID }));
    expect(challenged.response.status).toBe(403);
    expect(challenged.response.headers.get("www-authenticate")).toContain('error="insufficient_scope"');

    const { post, consoleCalls } = setup();
    for (const params of [{}, { taskId: 7 }, { taskId: "" }, { taskId: "x".repeat(201) }]) {
      const result = await send(post, modern("tasks/get", params, { headers: { "mcp-name": typeof params.taskId === "string" ? params.taskId : null } }));
      expect(result.json!.error).toEqual({ code: -32602, message: "Invalid params: taskId must be the id of a task" });
    }
    expect(consoleCalls).toHaveLength(0);
  });

  it("records tasks_get, tasks_update and tasks_cancel events without the task id", async () => {
    const { post, db } = setup({ console: taskConsole(BASE_TASK) });
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) await send(post, modern(method, { taskId: TASK_ID }));
    const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events"));
    expect(events.map((event) => event.values[3])).toEqual(["tasks_get", "tasks_update", "tasks_cancel"]);
    for (const event of events) expect(JSON.stringify(event.values)).not.toContain(TASK_ID);
  });

  it("counts task polls in their own bucket per bridge and OAuth client and minute, never in the hourly client budget", async () => {
    const bridgeChecks: Array<{ key: string; limit: number; windowSeconds: number }> = [];
    const clientChecks: Array<{ key: string; limit: number; windowSeconds: number }> = [];
    const { post } = setup({
      console: taskConsole(BASE_TASK),
      env: { RAVI_MCP_RATE_LIMIT_BRIDGE: recordingNamespace(bridgeChecks), RAVI_MCP_RATE_LIMIT_CLIENT: recordingNamespace(clientChecks) },
    });
    const bridge = makeBridge().id;
    const client = makeAccessToken().oauthClientId;
    for (const method of ["tasks/get", "tasks/update", "tasks/cancel"]) await send(post, modern(method, { taskId: TASK_ID }));
    await send(post, modern("tools/list"));
    await send(post, { body: { jsonrpc: "2.0", id: 9, method: "tools/list" }, headers: {} });

    expect(bridgeChecks).toHaveLength(5);
    for (const check of bridgeChecks) expect(check).toMatchObject({ limit: 120, windowSeconds: 60 });
    expect(clientChecks.slice(0, 3).map((check) => ({ ...check, key: check.key.replace(/\d+$/, "<minute>") }))).toEqual(
      Array.from({ length: 3 }, () => ({ key: `${bridge}:${client}:tasks:<minute>`, limit: 60, windowSeconds: 60 })),
    );
    // A modern tools/list and a legacy request spend the hourly client budget, as before.
    expect(clientChecks.slice(3).map((check) => ({ ...check, key: check.key.replace(/\d+$/, "<hour>") }))).toEqual(
      Array.from({ length: 2 }, () => ({ key: `${bridge}:${client}:<hour>`, limit: 600, windowSeconds: 3600 })),
    );
  });

  it("answers 429 when the task bucket is spent, without a Console call, while other requests still pass", async () => {
    const clientChecks: Array<{ key: string; limit: number; windowSeconds: number }> = [];
    const { post, consoleCalls, db } = setup({
      console: taskConsole(BASE_TASK),
      env: { RAVI_MCP_RATE_LIMIT_CLIENT: recordingNamespace(clientChecks, (key) => !key.includes(":tasks:")) },
    });
    const polled = await send(post, modern("tasks/get", { taskId: TASK_ID }));
    expect(polled.response.status).toBe(429);
    expect(polled.json).toMatchObject({ error: "mcp_rate_limited" });
    expect(consoleCalls).toHaveLength(0);
    expect(db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events")).map((event) => event.values[3])).toEqual(["rate_limited"]);

    const listed = await send(post, modern("tools/list"));
    expect(listed.response.status).toBe(200);
  });

  it("tells a modern request when to retry (Retry-After, to the end of the exceeded clock window) and records its revision", async () => {
    const polls = setup({
      console: taskConsole(BASE_TASK),
      env: { RAVI_MCP_RATE_LIMIT_CLIENT: recordingNamespace([], (key) => !key.includes(":tasks:")) },
    });
    const before = Date.now();
    const polled = await send(polls.post, modern("tasks/get", { taskId: TASK_ID }));
    expect(polled.response.status).toBe(429);
    const minuteWait = Number(polled.response.headers.get("retry-after"));
    expect(minuteWait).toBeGreaterThanOrEqual(1);
    expect(minuteWait).toBeLessThanOrEqual(60);
    expect(minuteWait).toBeGreaterThanOrEqual(60 - (Math.floor(before / 1000) % 60) - 1);
    const event = polls.db.queries.find((query) => query.query.includes("insert into mcp_bridge_events"));
    expect([event?.values[3], event?.values[14]]).toEqual(["rate_limited", MODERN]);

    const hourly = setup({ env: { RAVI_MCP_RATE_LIMIT_CLIENT: fakeRateLimitNamespace(false) } });
    const listed = await send(hourly.post, modern("tools/list"));
    expect(listed.response.status).toBe(429);
    const hourWait = Number(listed.response.headers.get("retry-after"));
    expect(hourWait).toBeGreaterThanOrEqual(1);
    expect(hourWait).toBeLessThanOrEqual(3600);
    expect(hourWait).toBeGreaterThanOrEqual(3600 - (Math.floor(before / 1000) % 3600) - 1);

    // The legacy generation answers its 429 as before, with no Retry-After; its event still names the revision.
    const legacy = await hourly.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "mcp-protocol-version": "2025-06-18" });
    expect(legacy.status).toBe(429);
    expect(legacy.headers.get("retry-after")).toBeNull();
    expect(Object.keys(JSON.parse(await legacy.text())).sort()).toEqual(["error", "requestId"]);
    const legacyEvent = hourly.db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events")).at(-1);
    expect([legacyEvent?.values[3], legacyEvent?.values[14]]).toEqual(["rate_limited", "2025-06-18"]);
  });

  it("counts registrations in the bridge's own OAuth bucket and answers a spent one with 429 and Retry-After", async () => {
    const checks: Array<{ key: string; limit: number; windowSeconds: number }> = [];
    const env = makeEnv({ RAVI_MCP_RATE_LIMIT_BRIDGE: recordingNamespace(checks, () => false) as never });
    const db = makeFakeDb([{ match: "from mcp_bridges", rows: [makeBridge()] }]);
    const response = await handleMcpRequest({
      request: new Request(`https://mcp.borda.example.test/oauth/mcp/register?bridge_token=${BRIDGE_TOKEN}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "App", redirect_uris: ["https://app.example.com/callback"] }),
      }),
      env,
      db,
      requestId: "req_oauth",
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "mcp_rate_limited", requestId: "req_oauth" });
    const wait = Number(response.headers.get("retry-after"));
    expect(wait >= 1 && wait <= 60).toBe(true);
    expect(checks.map((check) => ({ ...check, key: check.key.replace(/\d+$/, "<minute>") }))).toEqual([
      { key: `${makeBridge().id}:oauth:registration:<minute>`, limit: 30, windowSeconds: 60 },
    ]);
    expect(db.queries.some((query) => query.query.includes("insert into mcp_oauth_clients"))).toBe(false);

    // An empty registration is refused before the bucket, and a spent bucket never reaches a member's authorize of a
    // registered client.
    checks.length = 0;
    const register = (body: unknown) =>
      handleMcpRequest({
        request: new Request(`https://mcp.borda.example.test/oauth/mcp/register?bridge_token=${BRIDGE_TOKEN}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        env,
        db,
        requestId: "req_oauth",
      });
    expect((await register({})).status).toBe(400);
    const dcrDb = makeFakeDb([
      { match: "from mcp_bridges", rows: [makeBridge()] },
      {
        match: "and registration_kind = 'dcr'",
        rows: [
          {
            id: "client-row-dcr",
            bridgeId: makeBridge().id,
            clientId: "mcp_client_1",
            redirectUrisJson: ["https://client.example/callback"],
            registrationKind: "dcr",
            tokenEndpointAuthMethod: "none",
          },
        ],
      },
    ]);
    const authorize = await handleMcpRequest({
      request: new Request(
        "https://mcp.borda.example.test/oauth/mcp/authorize?response_type=code&client_id=mcp_client_1&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback&code_challenge=challenge-abcdefghij-abcdefghij&code_challenge_method=S256&state=s",
      ),
      env,
      db: dcrDb,
      requestId: "req_oauth",
    });
    expect(authorize.status).toBe(302);
    expect(checks).toEqual([]);
  });

  it("still applies the rate limits before refusing a body that is not JSON", async () => {
    const limited = setup({ env: { RAVI_MCP_RATE_LIMIT_CLIENT: fakeRateLimitNamespace(false) } });
    const refused = await limited.workerFetch(CONSOLE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(refused.status).toBe(429);
    const open = setup();
    const invalid = await open.workerFetch(CONSOLE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    expect(invalid.status).toBe(400);
  });
});

describe("Skills on the 2026-07-28 generation", () => {
  const SKILL_URI = "skill://org/deploy/SKILL.md";
  const ENTRY = {
    uri: SKILL_URI,
    frontmatter: { name: "deploy", description: "Ship it" },
    resources: [{ uri: SKILL_URI, digest: `sha256:${"a".repeat(64)}`, size: 42 }],
    _meta: { "bot.ravi/library": { ref: "org/deploy", version: 2, contentHash: "h" } },
  };

  /** The Console's skills routes: a page with a cursor and a skipped count, one entry, one file. */
  function skillsConsole(call: ConsoleCall): Response {
    if (call.url.endsWith("/skills/list")) {
      return Response.json(call.body.cursor ? { skills: [] } : { skills: [ENTRY], nextCursor: "rsk1.next" });
    }
    if (call.url.endsWith("/skills/get")) {
      return call.body.uri === SKILL_URI ? Response.json({ skill: ENTRY }) : Response.json({ error: "skill_not_found" }, { status: 404 });
    }
    if (call.body.uri === SKILL_URI) return Response.json({ contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: "---\r\nname: deploy\r\n" }] });
    return Response.json({ error: "skill_not_found" }, { status: 404 });
  }

  it("relays skills/list, skills/get and resources/read to their Console routes with the caller, and answers with the cache hints", async () => {
    const { post, consoleCalls } = setup({ console: skillsConsole });
    const hints = { resultType: "complete", ttlMs: 300000, cacheScope: "private", _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } } };

    const list = await send(post, modern("skills/list"));
    expect(list.response.status).toBe(200);
    expect(list.json!.result).toEqual({ skills: [ENTRY], nextCursor: "rsk1.next", ...hints });
    const next = await send(post, modern("skills/list", { cursor: "rsk1.next" }));
    expect(next.json!.result).toEqual({ skills: [], ...hints });
    const get = await send(post, modern("skills/get", { uri: SKILL_URI }));
    expect(get.json!.result).toEqual({ skill: ENTRY, ...hints });
    const read = await send(post, modern("resources/read", { uri: SKILL_URI }));
    expect(read.json!.result).toEqual({ contents: [{ uri: SKILL_URI, mimeType: "text/markdown", text: "---\r\nname: deploy\r\n" }], ...hints });

    expect(consoleCalls.map((call) => new URL(call.url).pathname)).toEqual([
      "/api/internal/mcp/console/skills/list",
      "/api/internal/mcp/console/skills/list",
      "/api/internal/mcp/console/skills/get",
      "/api/internal/mcp/console/skills/read",
    ]);
    expect(consoleCalls[0]!.body).not.toHaveProperty("cursor");
    expect(consoleCalls[1]!.body.cursor).toBe("rsk1.next");
    expect(consoleCalls[2]!.body.uri).toBe(SKILL_URI);
    for (const call of consoleCalls) {
      expect(call.body).toMatchObject({ bridgeId: makeBridge().id, protocol: { era: "modern", version: MODERN } });
      expect(call.body.scopes).toEqual(expect.arrayContaining(makeAccessToken().scopesJson));
    }
  });

  it("answers a resources/read address that is not skill:// with -32602, without a Console call", async () => {
    const { post, consoleCalls } = setup({ console: skillsConsole });
    for (const uri of ["file:///etc/passwd", "https://console.plataforma.example.test/x", "SKILL://org/deploy/SKILL.md"]) {
      const result = await send(post, modern("resources/read", { uri }));
      expect(result.response.status).toBe(200);
      expect(result.json!.error.code).toBe(-32602);
    }
    const long = await send(post, modern("resources/read", { uri: `skill://${"a".repeat(2050)}` }));
    expect(long.json!.error.code).toBe(-32602);
    // A missing or non-string address is refused by the header rung or the relay; neither reaches the Console.
    for (const params of [{}, { uri: 7 }]) expect([-32020, -32602]).toContain((await send(post, modern("resources/read", params))).json!.error.code);
    for (const cursor of [7, "", "c".repeat(513)]) {
      expect((await send(post, modern("skills/list", { cursor }))).json!.error.code).toBe(-32602);
    }
    expect(consoleCalls).toHaveLength(0);
  });

  it("maps skill_not_found and a bad cursor to -32602, scope_required to the 403 challenge, a revoked member to -32003", async () => {
    const { post } = setup({ console: skillsConsole });
    expect((await send(post, modern("skills/get", { uri: "skill://org/other/SKILL.md" }))).json!.error).toEqual({ code: -32602, message: "Skill not found" });
    expect((await send(post, modern("resources/read", { uri: "skill://org/other/x.md" }))).json!.error).toEqual({ code: -32602, message: "Resource not found" });

    const badCursor = setup({ console: () => Response.json({ error: "payload_invalid", fieldErrors: { cursor: "x" } }, { status: 400 }) });
    expect((await send(badCursor.post, modern("skills/list", { cursor: "nope" }))).json!.error.code).toBe(-32602);

    const scoped = setup({ console: () => Response.json({ error: "scope_required", reason: "mcp.console.skills.read" }, { status: 403 }) });
    for (const [method, params] of [
      ["skills/get", { uri: SKILL_URI }],
      ["resources/read", { uri: SKILL_URI }],
    ] as const) {
      const challenged = await send(scoped.post, modern(method, params));
      expect(challenged.response.status).toBe(403);
      expect(challenged.response.headers.get("www-authenticate")).toContain('error="insufficient_scope", scope="mcp.console.skills.read"');
    }

    const revoked = setup({ console: () => Response.json({ error: "mcp_access_revoked" }, { status: 403 }) });
    expect((await send(revoked.post, modern("skills/list"))).json!.error).toMatchObject({ code: -32003 });
  });

  it("refuses a Console answer without the method's shape with -32603, and never passes the skipped count on", async () => {
    const odd = setup({ console: () => Response.json({ skills: "nope" }) });
    expect((await send(odd.post, modern("skills/list"))).json!.error).toMatchObject({ code: -32603, data: { error: "unsupported_outcome" } });
    const counted = setup({ console: () => Response.json({ skills: [ENTRY], skipped: 3 }) });
    const list = await send(counted.post, modern("skills/list"));
    expect(list.json!.result).not.toHaveProperty("skipped");
  });

  it("records skills_list, skills_get and resources_read, with the address as tool_name and never the cursor", async () => {
    const { post, db } = setup({ console: skillsConsole });
    await send(post, modern("skills/list", { cursor: "rsk1.secret-cursor" }));
    await send(post, modern("skills/get", { uri: SKILL_URI }));
    await send(post, modern("resources/read", { uri: SKILL_URI }));
    await send(post, modern("resources/read", { uri: "file:///etc/passwd" }));
    const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events"));
    expect(events.map((event) => [event.values[3], event.values[4]])).toEqual([
      ["skills_list", null],
      ["skills_get", SKILL_URI],
      ["resources_read", SKILL_URI],
      ["resources_read", "file:///etc/passwd"],
    ]);
    for (const event of events) expect(JSON.stringify(event.values)).not.toContain("secret-cursor");
  });

  it("the legacy generation does not answer the skills methods", async () => {
    const { post, consoleCalls } = setup({ console: skillsConsole });
    const legacy = await post({ jsonrpc: "2.0", id: 1, method: "skills/list", params: {} });
    const body = (await legacy.json()) as Record<string, any>;
    expect(body.error?.code).toBe(-32601);
    expect(consoleCalls).toHaveLength(0);
  });
});

describe("The daily cron", () => {
  it("runs the usage rollup and purges expired tasks and confirmations", async () => {
    const db = makeFakeDb([]);
    await runDailyJobs(db, new Date("2026-11-25T03:00:00Z"));
    const queries = db.queries.map((query) => query.query.replace(/\s+/g, " ").trim());
    expect(queries.some((query) => query.startsWith("insert into mcp_bridge_usage"))).toBe(true);
    expect(db.queries.find((query) => query.query.includes("insert into mcp_bridge_usage"))!.values).toContain("2026-11-24");
    expect(queries).toContain("delete from mcp_tasks where expires_at < now()");
    expect(queries).toContain("delete from mcp_confirmations where expires_at < now() - interval '1 day'");
  });

  it("runs the purge when the rollup fails, and fails the job after both ran", async () => {
    const queries: string[] = [];
    const sql = ((strings: TemplateStringsArray) => {
      const query = strings.join("?");
      queries.push(query);
      return query.includes("mcp_bridge_usage") ? Promise.reject(new Error("rollup down")) : Promise.resolve(Object.assign([], { count: 0 }));
    }) as unknown as ReturnType<typeof makeFakeDb>["sql"];
    await expect(runDailyJobs({ sql, close: async () => {} })).rejects.toThrow("mcp daily jobs failed: usage_rollup");
    expect(queries.some((query) => query.includes("delete from mcp_tasks"))).toBe(true);
    expect(queries.some((query) => query.includes("delete from mcp_confirmations"))).toBe(true);
  });
});

describe("File uploads on the 2026-07-28 generation", () => {
  const STATE = "rmc2.eyJzdCI6InVwbG9hZCJ9.c2ln";
  const DIGEST = { algorithm: "sha-256", value: "n4bQgYhMfWWaL-qgxVrQFaO_TxsrC4Is0V1sFbDwCgg" };
  const FILES = [
    { id: "f1", mimeType: "text/html", size: 26, digest: DIGEST },
    { id: "f2", mimeType: "text/javascript", size: 43, digest: DIGEST },
  ];
  const TARGET_URL = "https://r2.test/staging/index.html?X-Amz-Signature=secret-signature";
  const target = (fileId: string, extra: Record<string, unknown> = {}) => ({
    fileId,
    url: `${TARGET_URL}&f=${fileId}`,
    method: "PUT",
    headers: { "content-type": "text/html" },
    credentials: "omit",
    expiresAt: "2026-10-18T13:15:00.000Z",
    ...extra,
  });
  const uploadRequired = (uploads: unknown[], requestState: unknown = STATE) =>
    Response.json({ status: "upload_required", operationId: "ravi.pages.ship", class: "write", uploads, requestState });
  const shipCall = (capabilities: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    modern("tools/call", { name: "ravi_pages_ship", arguments: { project: "prs", title: "App", files: FILES, paths: ["index.html", "app.js"] }, ...extra }, { capabilities });
  const UPLOADS = { extensions: { "io.modelcontextprotocol/files": { upload: {} } } };

  it("renders upload_required for a client that declared uploads: the targets and the state, nothing in content or telemetry", async () => {
    const { post, db } = setup({ console: () => uploadRequired([target("f1"), target("f2", { headers: {} })]) });
    const result = await send(post, shipCall(UPLOADS));
    expect(result.response.status).toBe(200);
    expect(result.json!.result).toEqual({
      resultType: "upload_required",
      uploads: [target("f1"), target("f2", { headers: {} })],
      requestState: STATE,
      _meta: { "io.modelcontextprotocol/serverInfo": { ...CONSOLE_SERVER_INFO } },
    });
    expect(result.json!.result).not.toHaveProperty("content");
    expect(result.json!.result).not.toHaveProperty("structuredContent");
    const events = db.queries.filter((query) => query.query.includes("insert into mcp_bridge_events"));
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0]!.values)).not.toContain("r2.test");
    expect(JSON.stringify(events[0]!.values)).not.toContain("rmc2");
  });

  it("refuses upload_required for an undeclared client, or a target that does not fit the files draft", async () => {
    const cases: Array<[Record<string, unknown>, Response]> = [
      [{}, uploadRequired([target("f1")])],
      [{ extensions: { "io.modelcontextprotocol/files": {} } }, uploadRequired([target("f1")])],
      [UPLOADS, uploadRequired([])],
      [UPLOADS, uploadRequired([target("f1")], "")],
      [UPLOADS, uploadRequired([target("f1")], "s".repeat(4097))],
      [UPLOADS, uploadRequired([target("f3")])],
      [UPLOADS, uploadRequired([target("f1"), target("f1")])],
      [UPLOADS, uploadRequired([target("f1", { url: "http://r2.test/staging/index.html" })])],
      [UPLOADS, uploadRequired([target("f1", { url: "https://user:pass@r2.test/x" })])],
      [UPLOADS, uploadRequired([target("f1", { url: `https://r2.test/${"a".repeat(8200)}` })])],
      [UPLOADS, uploadRequired([target("f1", { method: "POST" })])],
      [UPLOADS, uploadRequired([target("f1", { credentials: "include" })])],
      [UPLOADS, uploadRequired([target("f1", { expiresAt: "soon" })])],
      [UPLOADS, uploadRequired([target("f1", { headers: { authorization: "Bearer x" } })])],
      [UPLOADS, uploadRequired([target("f1", { headers: { Cookie: "a=b" } })])],
      [UPLOADS, uploadRequired([target("f1", { headers: { "x-http-method-override": "DELETE" } })])],
      [UPLOADS, uploadRequired([target("f1", { headers: { "proxy-authorization": "x" } })])],
      [UPLOADS, uploadRequired([target("f1", { headers: { "x-amz-meta": "a\r\nhost: evil" } })])],
      [UPLOADS, uploadRequired([target("f1", { headers: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`x-h${i}`, "v"])) })])],
    ];
    for (const [capabilities, reply] of cases) {
      const { post } = setup({ console: () => reply.clone() });
      const result = await send(post, shipCall(capabilities));
      expect(result.json!.error).toEqual({ code: -32603, message: "The Ravi Console could not answer this request.", data: { error: "unsupported_outcome" } });
      expect(result.text).not.toContain("r2.test");
      expect(result.text).not.toContain("rmc2");
    }
    // Targets match only file inputs sent as a real array; the Console refuses `files` as JSON text before the person is asked.
    const { post } = setup({ console: () => uploadRequired([target("f1"), target("f2")]) });
    const asText = modern(
      "tools/call",
      { name: "ravi_pages_ship", arguments: { project: "prs", title: "App", files: JSON.stringify(FILES), paths: ["index.html", "app.js"] } },
      { capabilities: UPLOADS },
    );
    const result = await send(post, asText);
    expect(result.json!.error).toMatchObject({ code: -32603, data: { error: "unsupported_outcome" } });
    expect(result.text).not.toContain("r2.test");
  });

  it("answers the Console's capability_required with HTTP 400 and -32021, naming the capability", async () => {
    const required = { extensions: { "io.modelcontextprotocol/files": { upload: {} } } };
    const { post } = setup({ console: () => Response.json({ error: "capability_required", requiredCapabilities: required }, { status: 400 }) });
    const result = await send(post, shipCall({}));
    expect(result.response.status).toBe(400);
    expect(result.json!.error).toEqual({
      code: -32021,
      message: "Missing required client capability: this call needs file uploads",
      data: { requiredCapabilities: required },
    });
  });

  it("forwards the retry's requestState unchanged and renders its result", async () => {
    const { post, consoleCalls } = setup({
      console: () => Response.json({ status: "ok", operationId: "ravi.pages.ship", class: "write", output: { url: "https://acme-prs.servico.example.test/" } }),
    });
    const result = await send(post, shipCall(UPLOADS, { requestState: STATE }));
    expect(result.json!.result).toMatchObject({ resultType: "complete", isError: false, structuredContent: { url: "https://acme-prs.servico.example.test/" } });
    expect(consoleCalls[0]!.body).toMatchObject({ operationId: "ravi.pages.ship", requestState: STATE, arguments: { files: FILES } });
  });

  it("the legacy generation never renders upload_required and keeps capability_required as before", async () => {
    const replies = [uploadRequired([target("f1")]), Response.json({ error: "capability_required" }, { status: 400 })];
    const { post } = setup({ console: () => replies.shift()! });
    const legacyCall = () =>
      post({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "ravi_pages_ship", arguments: { project: "prs", files: FILES } } });
    const first = await legacyCall();
    const firstText = await first.text();
    expect(firstText).not.toContain("upload_required");
    expect(firstText).not.toContain("r2.test");
    const second = await legacyCall();
    expect(second.status).toBe(200);
    expect(((await second.json()) as Record<string, any>).error.code).not.toBe(-32021);
  });
});
