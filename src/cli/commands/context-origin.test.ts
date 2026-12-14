import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  cleanupIsolatedRaviState,
  clearInheritedRuntimeContextEnv,
  createIsolatedRaviState,
} from "../../test/ravi-state.js";
import { getDb as journal, saveMessage } from "../../db.js";
import {
  dbCreateAgent,
  dbUpdateContextRuntimeState,
  dbUpsertChatMessage,
  dbUpsertChat,
  dbCreateSessionChatSubscription,
  getDb,
  dbDetachSessionChatSubscription,
} from "../../router/router-db.js";
import { getOrCreateSession } from "../../router/sessions.js";
import { buildRuntimeRequestContext } from "../../runtime/runtime-request-context.js";
import { recordAdapterRequestTrace } from "../../session-trace/runtime-trace.js";
import { unlinkSync } from "node:fs";
import { ContextCommands } from "./context.js";
import { extractTools, generateManifest } from "../tools-export.js";
import { createSdkTools } from "../tool-definitions.js";
import { buildRegistry } from "../registry-snapshot.js";
import { createGatewayHandlerContext, handleGatewayRequest } from "../../sdk/gateway/server.js";
import { writeCredentialsFile, getCredentialsPath } from "../../runtime/credentials-store.js";
import { createRuntimeContext, revokeRuntimeContext } from "../../runtime/context-registry.js";
import { localCliContext } from "../operator-runtime.js";
import { runWithContext } from "../context.js";
import { readTurnOriginMessage } from "../turn-origin-message.js";
import { RaviClient } from "../../../packages/ravi-os-sdk/src/client.js";
import { emit } from "../../sdk/openapi/emit.js";

let state: string;
const restore = clearInheritedRuntimeContextEnv();
const previousCredentials = process.env.RAVI_CREDENTIALS_PATH;
beforeAll(async () => {
  state = await createIsolatedRaviState("origin-message-");
  process.env.RAVI_CREDENTIALS_PATH = join(state, "credentials.json");
});
afterAll(async () => {
  await cleanupIsolatedRaviState(state);
  restore();
  if (previousCredentials === undefined) delete process.env.RAVI_CREDENTIALS_PATH;
  else process.env.RAVI_CREDENTIALS_PATH = previousCredentials;
});
const agentId = "main";
function setDefault(root: ReturnType<typeof createRuntimeContext>) {
  writeCredentialsFile({
    version: 1,
    default: root.contextKey,
    contexts: {
      [root.contextKey]: {
        context_id: root.contextId,
        agent_id: root.agentId!,
        label: "fixture",
        kind: root.kind,
        issued_at: root.createdAt,
        expires_at: root.expiresAt ?? null,
      },
    },
  });
}
const text = "one human message";
let n = 0;
function fixture(
  options: {
    author?: string;
    thread?: string;
    count?: number;
    journalText?: string;
    body?: string;
    auto?: boolean;
  } = {},
) {
  const seq = ++n;
  const sessionKey = "agent:main:origin-" + seq;
  const sessionName = "origin-" + seq;
  getOrCreateSession(sessionKey, agentId, state, { name: sessionName });
  const chatId = "room-" + seq;
  const channel = "slack",
    accountId = "one",
    threadId = "thread";
  const chat = dbUpsertChat({
    channel,
    instanceId: accountId,
    platformChatId: chatId + "#" + (options.thread ?? threadId),
    chatType: "thread",
  });
  dbCreateSessionChatSubscription({ sessionKey, chatId: chat.id });
  const sourceMessageId = "message";
  const source = {
    channel,
    accountId,
    chatId,
    threadId,
    canonicalChatId: chat.id,
    sourceMessageId,
    actorType: "contact" as const,
    contactId: "person",
    platformIdentityId: "platform",
    identityConfidence: 1,
  };
  dbUpsertChatMessage({
    channel,
    instanceId: accountId,
    chatId: chat.id,
    rawChatId: chatId,
    providerMessageId: sourceMessageId,
    actorType: "contact",
    contactId: options.author ?? source.contactId,
    platformIdentityId: source.platformIdentityId,
  });
  const key = { agentId, channel, accountId, chatId, sourceMessageId };
  const body = options.body ?? text;
  saveMessage(sessionName, "user", body, null, key);
  const row = journal().query("SELECT last_insert_rowid() id").get() as { id: number };
  const { runtimeContext: turn } = buildRuntimeRequestContext({
    dbSessionKey: sessionKey,
    sessionName,
    sessionCwd: state,
    agent: { id: agentId, cwd: state },
    prompt: { prompt: body, source, ...(options.auto ? { _cron: true, _jobId: "test" } : {}) },
    resolvedSource: source,
    runtimeProviderId: "codex",
    model: "test",
    runtimeResolution: {
      options: {},
      sources: { model: null, thinking: null, effort: null },
      hasTaskRuntimeContext: false,
    },
  });
  const contextId = turn.contextId;
  const trace = {
    sessionKey,
    sessionName,
    agentId,
    turnId: "turn-" + seq,
    contextId,
    source,
    queuedMessageCount: options.count ?? 1,
    journalText: options.journalText ?? body,
    prompt: "private provider prompt",
    systemPrompt: "private instructions",
    cwd: state,
    resume: false,
    fork: false,
    hasHooks: false,
    pluginNames: [],
    mcpServerNames: [],
    hasRemoteSpawn: false,
    turnProvenance: {
      origin: "human" as const,
      background: false,
      automationOriginated: false,
      reason: "source.actorType=contact",
    },
  };
  expect(recordAdapterRequestTrace(trace)).not.toBeNull();
  const read = () => runWithContext(localCliContext(), () => readTurnOriginMessage(contextId));
  return { read, turn, sessionName, sessionKey, key, row, contextId, trace, chat };
}

describe("local host origin projection", () => {
  it("finds a single old row across accounts and sessions, then refuses a duplicate outside the tail", () => {
    const f = fixture();
    for (const other of [
      { accountId: "two" },
      { channel: "other" },
      { agentId: "other" },
      { agentId: null },
      { chatId: "other" },
    ])
      saveMessage(f.sessionName, "user", "private", null, { ...f.key, ...other });
    saveMessage("different", "user", "private", null, f.key);
    saveMessage(f.sessionName, "assistant", "private", null, f.key);
    for (let i = 0; i < 28; i++)
      saveMessage(f.sessionName, "user", "private", null, { ...f.key, sourceMessageId: "other-" + i });
    const expected = { id: f.row.id, text, role: "user" as const, source: f.key };
    expect(f.read()).toEqual(expected);
    saveMessage(f.sessionName, "user", text, null, f.key);
    expect(f.read()).toBeUndefined();
  });
  it("the CLI registry returns exactly one origin and a uniform failure after revocation", () => {
    const body =
      "[session surface] This turn came from a chat.\n[Slack room thread:123 mid:234 2026-12-10T00:00:00Z]\nPerson (<@U100>): join https://example.org/rooms/123";
    const f = fixture({ body });
    expect(f.read()).toBeDefined();
    function cli(remote = false) {
      const result = spawnSync(
        process.execPath,
        ["--no-env-file", "src/cli/index.ts", "context", "info", f.contextId, "--origin-message", "--json"],
        {
          env: {
            ...(remote ? { RAVI_CONTEXT_KEY: f.turn.contextKey, RAVI_GATEWAY_URL: "http://127.0.0.1:1" } : {}),
            HOME: state,
            PATH: process.env.PATH,
            RAVI_STATE_DIR: state,
            RAVI_CREDENTIALS_PATH: join(state, "credentials.json"),
            RAVI_SUPPRESS_AUDIT_EVENTS: "1",
          },
          encoding: "utf8",
          timeout: 15000,
        },
      );
      return { status: result.status, output: JSON.parse(result.stdout || result.stderr) };
    }
    expect(cli()).toEqual({
      status: 0,
      output: { originMessage: { id: f.row.id, text: body, role: "user", source: f.key } },
    });
    expect(cli(true)).toMatchObject({ status: 2, output: { error: { code: "CLI_ONLY_OPTION" } } });
    revokeRuntimeContext(f.contextId);
    const denied = cli();
    expect(denied).toMatchObject({ status: 1, output: { error: { code: "ORIGIN_UNPROVEN" } } });
    expect(JSON.stringify(denied)).not.toContain(body);
  }, 50000);
  it("rejects missing, changed, automated, ambiguous or sensitive inputs", () => {
    const f = fixture();
    journal().query("DELETE FROM messages WHERE id=?").run(f.row.id);
    expect(f.read()).toBeUndefined();
    for (const options of [
      { author: "other" },
      { thread: "other" },
      { count: 2 },
      { journalText: "other" },
      { auto: true },
      { body: "rctx_" + "hidden_credential" },
      { body: "password=hidden" },
    ])
      expect(fixture(options).read()).toBeUndefined();
  });
  it("refuses an expired context, a changed account and incomplete source identity", () => {
    const a = fixture();
    getDb().query("UPDATE contexts SET expires_at=1 WHERE context_id=?").run(a.contextId);
    expect(a.read()).toBeUndefined();
    const b = fixture();
    dbUpdateContextRuntimeState(b.contextId, { source: { ...b.turn.source!, accountId: "other" } });
    expect(b.read()).toBeUndefined();
    const c = fixture();
    dbUpdateContextRuntimeState(c.contextId, {
      metadata: { ...c.turn.metadata, actor: { ...c.trace.source, sourceMessageId: "" } },
    });
    expect(c.read()).toBeUndefined();
    const d = fixture();
    getDb().query("UPDATE sessions SET agent_id='other' WHERE session_key=?").run(d.sessionKey);
    expect(d.read()).toBeUndefined();
  });
  it("refuses stale, detached and superseded turns even with a live old lease", () => {
    const f = fixture();
    expect(f.read()).toBeDefined();
    revokeRuntimeContext(f.contextId);
    expect(f.read()).toBeUndefined();
    const g = fixture();
    dbDetachSessionChatSubscription(g.sessionKey, g.chat.id);
    expect(g.read()).toBeUndefined();
    const h = fixture();
    getDb().query("UPDATE session_turns SET status='completed' WHERE turn_id=?").run(h.trace.turnId);
    expect(h.read()).toBeUndefined();
    const k = fixture();
    getDb().query("UPDATE session_turns SET started_at=1 WHERE turn_id=?").run(k.trace.turnId);
    recordAdapterRequestTrace({ ...k.trace, turnId: "successor", contextId: "different" });
    expect(k.read()).toBeUndefined();
  });
  it("a live local bootstrap still needs sessions read and session access, and a revoked default never falls back", () => {
    const f = fixture();
    dbCreateAgent({ id: "bootstrap", cwd: state });
    const info = { permission: "read", objectType: "context", objectId: "info" };
    const read = { permission: "read", objectType: "sessions", objectId: "read" };
    const scope = { permission: "access", objectType: "session", objectId: "*" };
    for (const [capabilities, allowed] of [
      [[info, scope], false],
      [[info, read], false],
      [[read, scope], false],
      [[info, read, scope], true],
      [[info, read, { ...scope, objectId: f.sessionName }], true],
      [[info, read, { ...scope, objectId: f.sessionKey }], false],
      [[info, read, { ...scope, objectId: "other-session" }], false],
      [[{ permission: "admin", objectType: "system", objectId: "*" }], true],
    ] as const) {
      const root = createRuntimeContext({
        kind: "admin-bootstrap",
        agentId: "bootstrap",
        metadata: { bootstrap: true },
        capabilities: [...capabilities],
      });
      setDefault(root);
      try {
        expect(Boolean(f.read())).toBe(allowed);
        revokeRuntimeContext(root.contextId);
        expect(f.read()).toBeUndefined();
      } finally {
        unlinkSync(getCredentialsPath());
      }
    }
  });
  it("checks every bootstrap attribute on the resolved default even with admin", () => {
    const f = fixture();
    for (const [kind, owner, bootstrap] of [
      ["app-runtime", "bootstrap", true],
      ["turn-runtime", "bootstrap", true],
      ["cli-runtime", "bootstrap", true],
      ["admin-bootstrap", agentId, true],
      ["admin-bootstrap", "bootstrap", false],
    ] as const) {
      const root = createRuntimeContext({
        kind,
        agentId: owner,
        metadata: { bootstrap },
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*" }],
      });
      setDefault(root);
      try {
        const ctx = localCliContext();
        expect(ctx.contextOrigin).toBe("default-credential");
        expect(ctx.contextId).toBe(root.contextId);
        expect(runWithContext(ctx, () => readTurnOriginMessage(f.contextId))).toBeUndefined();
      } finally {
        revokeRuntimeContext(root.contextId);
        unlinkSync(getCredentialsPath());
      }
    }
  });
  it("exposes only ordinary context info in the tool manifest and dynamic input schema", () => {
    const [manifest] = generateManifest(extractTools([ContextCommands]).filter((tool) => tool.name === "context_info"));
    const [definition] = createSdkTools([ContextCommands], { filter: /^context_info$/ });
    expect(manifest.parameters.map((p) => p.name)).toEqual(["contextId", "json"]);
    expect(Object.keys(definition.inputSchema.properties)).toEqual(["contextId", "json"]);
    expect(definition.inputSchema.required).toEqual(["contextId"]);
  });

  it("rejects explicit local fields before invoking the tool method and preserves the ordinary detail", async () => {
    const f = fixture();
    const tool = extractTools([ContextCommands]).find((t) => t.name === "context_info")!;
    const info = spyOn(ContextCommands.prototype, "info");
    try {
      for (const capabilities of [
        [{ permission: "read", objectType: "context", objectId: "info" }],
        [{ permission: "admin", objectType: "system", objectId: "*" }],
      ]) {
        const caller = createRuntimeContext({ kind: "app-runtime", agentId, capabilities });
        const invoke = (extra: Record<string, unknown>) =>
          runWithContext({ agentId, context: caller }, () =>
            tool.handler({ contextId: f.contextId, json: true, ...extra }),
          );
        info.mockClear();
        for (const originMessage of [true, false, null, "false", undefined]) {
          const denied = await invoke({ originMessage });
          expect(denied).toMatchObject({ isError: true, exitCode: 2, outcome: "usage_error" });
          expect(JSON.parse(denied.content[0].text)).toMatchObject({ error: { code: "CLI_ONLY_OPTION" } });
          expect(denied.content[0].text).not.toContain(text);
        }
        expect(info).not.toHaveBeenCalled();
        const ordinary = await invoke({});
        expect(info).toHaveBeenCalledTimes(1);
        expect(ordinary.isError).toBe(false);
        const detail = JSON.parse(ordinary.content[0].text);
        expect(detail).toMatchObject({ contextId: f.contextId, status: "active" });
        expect(detail).not.toHaveProperty("originMessage");
      }
    } finally {
      info.mockRestore();
    }
  });

  it("publishes only the ordinary context detail on the generated HTTP route", () => {
    const route = emit(buildRegistry([ContextCommands])).paths["/api/v1/context/info"].post;
    const input = route.requestBody?.content["application/json"].schema;
    expect(input).toMatchObject({ additionalProperties: false, required: ["contextId"] });
    expect(Object.keys(input?.properties ?? {})).toEqual(["contextId"]);
    expect(route.responses["200"].content?.["application/json"].schema).toMatchObject({
      type: "object",
      properties: { status: { enum: ["active", "expired", "revoked"] } },
    });
    expect(JSON.stringify(route)).not.toContain("originMessage");
  });
  it("refuses the actual gateway with info alone or admin even when the origin exists", async () => {
    const f = fixture();
    const gateway = createGatewayHandlerContext({ registry: buildRegistry([ContextCommands]) });
    for (const capabilities of [
      [{ permission: "read", objectType: "context", objectId: "info" }],
      [{ permission: "admin", objectType: "system", objectId: "*" }],
    ]) {
      const caller = createRuntimeContext({
        kind: "app-runtime",
        agentId,
        sessionKey: f.sessionKey,
        sessionName: f.sessionName,
        capabilities,
        metadata: { parentContextId: f.contextId },
      });
      const call = async (body: Record<string, unknown>) => {
        const res = await handleGatewayRequest(
          new Request("http://fixture/api/v1/context/info", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: "Bearer " + caller.contextKey },
            body: JSON.stringify(body),
          }),
          gateway,
        );
        return { status: res?.status, body: await res?.text() };
      };
      const client = new RaviClient({
        async call({ groupSegments, command, body }) {
          expect([...groupSegments, command]).toEqual(["context", "info"]);
          expect(body).toEqual({ contextId: f.contextId });
          const response = await call(body);
          expect(response.status).toBe(200);
          return JSON.parse(response.body!);
        },
      });
      const detail = await client.context.info(f.contextId);
      const status: "active" | "expired" | "revoked" = detail.status;
      expect(status).toBe("active");
      expect(detail.contextId).toBe(f.contextId);
      expect((await call({ contextId: f.contextId, originMessage: false })).status).toBe(400);
      const result = await call({ contextId: f.contextId, originMessage: true });
      expect(result.status).toBe(400);
      expect(result.body).not.toContain(text);
      expect(result.body).not.toContain("private provider prompt");
    }
  });
  it("never treats a tool, app or turn as a host, including a default or fully privileged key", () => {
    const f = fixture();
    expect(f.read()).toBeDefined();
    for (const kind of ["app-runtime", "turn-runtime", "cli-runtime"]) {
      for (const transport of ["tool", "gateway", undefined] as const) {
        for (const capabilities of [
          [{ permission: "read", objectType: "context", objectId: "info" }],
          [{ permission: "admin", objectType: "system", objectId: "*" }],
        ]) {
          runWithContext(
            { transport, contextOrigin: "default-credential", context: { ...f.turn, kind, capabilities } },
            () => {
              expect(readTurnOriginMessage(f.contextId)).toBeUndefined();
            },
          );
        }
      }
    }
  });
});
