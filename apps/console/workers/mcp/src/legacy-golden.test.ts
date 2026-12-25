// The legacy generation of the Console endpoint (`/{bridge_token}/console/mcp`, MCP 2025-11-25, 2025-06-18 and
// 2025-03-26 with `Mcp-Session-Id`) answers every client that connected before the 2026-07-28 generation existed,
// Managed Agents cloud runs included. Its bytes are recorded in `legacy-golden.fixture.json` and must not change:
// status, headers and body of each case below, request by request. The fixture was recorded from the Worker as it was
// before the 2026-07-28 generation was added (`RAVI_MCP_GOLDEN_RECORD=1 bun test workers/mcp/src/legacy-golden.test.ts`
// writes it again; a change to it is a change to what connected clients receive, and needs a spec change).
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Console endpoint: two generations).

import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { handleMcpRequest } from "./index";
import { BRIDGE_TOKEN, makeAccessToken, makeBridge, makeEnv, makeFakeDb } from "./test-support";

const CONSOLE_URL = `https://mcp.borda.example.test/${BRIDGE_TOKEN}/console/mcp`;
const FIXTURE_PATH = join(import.meta.dir, "legacy-golden.fixture.json");
const RANDOM_SESSION_ID = "<random 256-bit base64url>";

type GoldenCase = {
  name: string;
  method?: string;
  body?: string;
  /** The `Mcp-Session-Id` the client sends; null sends none, so the Worker makes one. */
  sessionId?: string | null;
  headers?: Record<string, string>;
};

type GoldenAnswer = { status: number; headers: Array<[string, string]>; body: string };

const rpc = (method: string, params?: unknown, id: string | number = 1) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
const initialize = (protocolVersion: string) =>
  rpc("initialize", { protocolVersion, capabilities: {}, clientInfo: { name: "golden-client", version: "1.0.0" } });

const CASES: GoldenCase[] = [
  { name: "initialize 2025-11-25", body: initialize("2025-11-25") },
  { name: "initialize 2025-06-18", body: initialize("2025-06-18") },
  { name: "initialize 2025-03-26", body: initialize("2025-03-26") },
  { name: "initialize with an unknown version", body: initialize("2024-01-01") },
  { name: "initialize without a session id", body: initialize("2025-06-18"), sessionId: null },
  { name: "ping", body: rpc("ping", undefined, 7) },
  { name: "tools/list", body: rpc("tools/list", {}, 2), headers: { "mcp-protocol-version": "2025-06-18" } },
  {
    name: "tools/call of a read",
    body: rpc("tools/call", { name: "ravi_bases_views_query", arguments: { project: "demo", viewId: "v1" } }, 3),
    headers: { "mcp-protocol-version": "2025-11-25" },
  },
  {
    name: "tools/call of a write: the preview",
    body: rpc("tools/call", { name: "ravi_bases_views_rows_create", arguments: { project: "demo", values: { name: "Ana" } } }, 4),
  },
  {
    name: "tools/call of a write: the confirm",
    body: rpc(
      "tools/call",
      {
        name: "ravi_bases_views_rows_create",
        arguments: { project: "demo", values: { name: "Ana" }, confirmationToken: "rmc2.payload.sig" },
      },
      "five",
    ),
  },
  { name: "an unknown method", body: rpc("resources/list", {}, 6) },
  { name: "a notification", body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) },
  { name: "a client response", body: JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }) },
  { name: "GET", method: "GET" },
  { name: "DELETE", method: "DELETE" },
  { name: "an array body", body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]) },
  { name: "a body that is not JSON", body: "{not json" },
  { name: "an empty object", body: "{}" },
  { name: "a message without the jsonrpc member", body: JSON.stringify({ id: 9, method: "ping" }) },
];

/** The Console as the Worker sees it: tools/list, a read, a write's preview and its confirm. */
function consoleAnswer(body: Record<string, unknown>): Response {
  if (body.operationId === undefined) {
    return Response.json({
      tools: [
        {
          operationId: "ravi.bases.views.query",
          title: "Query a view",
          description: "Reads rows",
          class: "read",
          needsConfirmation: false,
          inputSchema: { type: "object", properties: { project: { type: "string" } }, required: ["project"] },
          annotations: { title: "Query a view", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        {
          operationId: "ravi.bases.views.rows.create",
          title: "Add a row",
          description: "Adds a row",
          class: "write",
          needsConfirmation: true,
          inputSchema: { type: "object", properties: { project: { type: "string" }, confirmationToken: { type: "string" } } },
          annotations: { title: "Add a row", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
        },
      ],
    });
  }
  if (body.operationId === "ravi.bases.views.query") {
    return Response.json({ status: "ok", operationId: body.operationId, class: "read", output: { rows: [{ name: "Ana" }] } });
  }
  const args = (body.arguments ?? {}) as Record<string, unknown>;
  if (args.confirmationToken) {
    return Response.json({ status: "ok", operationId: body.operationId, class: "write", output: { rowId: "r1" } });
  }
  return Response.json({
    status: "confirmation_required",
    operationId: body.operationId,
    class: "write",
    summary: "Add a row. Nothing has changed yet.",
    changes: [{ label: "name", value: "Ana" }],
    confirmationToken: "rmc2.payload.sig",
    expiresAt: "2026-10-18T12:05:00.000Z",
  });
}

async function answer(golden: GoldenCase, consolePayloads: Array<Record<string, unknown>>): Promise<GoldenAnswer> {
  const db = makeFakeDb([
    { match: "from mcp_bridges", rows: [makeBridge()] },
    { match: "from mcp_oauth_tokens token", rows: [makeAccessToken()] },
  ]);
  const headers = new Headers({ "content-type": "application/json", authorization: "Bearer mcp_at_secret" });
  const sessionId = golden.sessionId === undefined ? "session-from-client" : golden.sessionId;
  if (sessionId) headers.set("mcp-session-id", sessionId);
  for (const [name, value] of Object.entries(golden.headers ?? {})) headers.set(name, value);
  const response = await handleMcpRequest({
    request: new Request(CONSOLE_URL, { method: golden.method ?? "POST", headers, body: golden.body }),
    env: makeEnv(),
    db,
    requestId: "req_test",
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      consolePayloads.push(payload);
      return consoleAnswer(payload);
    }) as typeof fetch,
  });
  const responseHeaders = [...response.headers.entries()].map(([name, value]): [string, string] => {
    if (name === "mcp-session-id" && !sessionId) {
      expect(value).toMatch(/^[A-Za-z0-9_-]{43}$/);
      return [name, RANDOM_SESSION_ID];
    }
    return [name, value];
  });
  return { status: response.status, headers: responseHeaders, body: await response.text() };
}

describe("Console endpoint, legacy generation: recorded bytes", () => {
  it("answers every recorded case with the same status, headers and body", async () => {
    const recorded: Record<string, GoldenAnswer> = {};
    for (const golden of CASES) recorded[golden.name] = await answer(golden, []);

    if (process.env.RAVI_MCP_GOLDEN_RECORD === "1") {
      writeFileSync(FIXTURE_PATH, `${JSON.stringify(recorded, null, 2)}\n`);
    }
    const fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Record<string, GoldenAnswer>;
    expect(Object.keys(fixture).sort()).toEqual(CASES.map((golden) => golden.name).sort());
    for (const golden of CASES) {
      expect({ case: golden.name, ...recorded[golden.name] }).toEqual({ case: golden.name, ...fixture[golden.name]! });
    }
  });

  it("sends the Console no protocol block, requestState or inputResponses on the legacy generation", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    for (const golden of CASES) await answer(golden, payloads);
    expect(payloads.length).toBeGreaterThan(0);
    for (const payload of payloads) {
      expect(payload).not.toHaveProperty("protocol");
      expect(payload).not.toHaveProperty("requestState");
      expect(payload).not.toHaveProperty("inputResponses");
    }
  });
});
