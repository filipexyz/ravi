import { getLatestSessionTurn, getSessionTraceBlob, sha256Text } from "../session-trace/session-trace-db.js";
import { RUNTIME_TREE_ENV } from "./runtime-tree.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession, type AgentConfig, type SessionEntry } from "../router/index.js";
import { dbListContexts, dbUpdateAgent, dbUpsertSkillGrant } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { resolveRuntimeContext } from "./context-registry.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeMessageTarget } from "./host-session.js";
import { buildRuntimeStartRequest } from "./runtime-request-builder.js";
import type { RuntimeCapabilities, RuntimeSessionHandle, SessionRuntimeProvider } from "./types.js";

const SESSION_KEY = "agent:main:context-key-builder";
const SESSION_NAME = "context-key-builder";
const AGENT_ID = "main";
const PROVIDER_ID = "trace-provider";
const MODEL = "trace-model";

const capabilities: RuntimeCapabilities = {
  runtimeControl: { supported: false, operations: [] },
  dynamicTools: { mode: "none" },
  execution: { mode: "sdk" },
  sessionState: { mode: "provider-session-id" },
  usage: { semantics: "terminal-event" },
  tools: {
    permissionMode: "ravi-host",
    accessRequirement: "tool_and_executable",
    supportsParallelCalls: false,
  },
  systemPrompt: { mode: "append" },
  terminalEvents: { guarantee: "adapter" },
  skillVisibility: { availability: "none", loadedState: "none" },
  supportsSessionResume: true,
  supportsSessionFork: true,
  supportsPartialText: true,
  supportsToolHooks: true,
  supportsHostSessionHooks: false,
  supportsPlugins: false,
  supportsMcpServers: false,
  supportsRemoteSpawn: false,
};

const source: RuntimeMessageTarget = {
  channel: "whatsapp",
  accountId: "main",
  chatId: "context-key-builder",
  sourceMessageId: "message-context-key-builder",
};

function session(stateDir: string): SessionEntry {
  return {
    sessionKey: SESSION_KEY,
    name: SESSION_NAME,
    agentId: AGENT_ID,
    agentCwd: stateDir,
    createdAt: 1,
    updatedAt: 1,
  };
}

function agent(stateDir: string): AgentConfig {
  return {
    id: AGENT_ID,
    cwd: stateDir,
    provider: PROVIDER_ID,
    settingSources: ["project"],
  };
}

function emptyRuntimeSession(): RuntimeSessionHandle {
  return {
    provider: PROVIDER_ID,
    events: (async function* () {})(),
    interrupt: async () => {},
  };
}

function streamingSession(prompt: string): RuntimeHostStreamingSession {
  return {
    sessionKey: SESSION_KEY,
    agentId: AGENT_ID,
    queryHandle: emptyRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [createQueuedRuntimeUserMessage({ prompt, source })],
    currentSource: source,
    currentModel: MODEL,
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: "sentinel",
    traceRunId: "run-context-key",
  };
}

function crashRecovery(): RuntimeCrashRecoveryCoordinator {
  let attempt = 0;
  return {
    startTurnAttempt: () => ({ attemptId: `attempt-context-key-${++attempt}` }),
    markTurnAttemptSafety: () => undefined,
  } as unknown as RuntimeCrashRecoveryCoordinator;
}

describe("runtime request first-turn context key", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-request-context-key-");
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir);
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("rejects persisted incompatible configuration before issuing runtime authority", async () => {
    const sessionCwd = stateDir!;
    await expect(
      buildRuntimeStartRequest({
        runId: "run-invalid-model",
        sessionName: SESSION_NAME,
        prompt: { prompt: "work", source },
        session: session(sessionCwd),
        agent: { ...agent(sessionCwd), provider: "claude", model: "deepseek/deepseek-flash" },
        runtimeProviderId: "claude",
        runtimeProvider: {
          id: "claude",
          getCapabilities: () => capabilities,
          startSession: () => emptyRuntimeSession(),
        },
        runtimeCapabilities: capabilities,
        sessionCwd,
        dbSessionKey: SESSION_KEY,
        model: "deepseek/deepseek-flash",
        runtimeResolution: {
          options: { model: "deepseek/deepseek-flash" },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: source,
        streamingSession: streamingSession("work"),
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery: crashRecovery(),
      }),
    ).rejects.toThrow("does not belong");
    expect(dbListContexts({ sessionKey: SESSION_KEY, kind: "turn-runtime", includeInactive: true })).toHaveLength(0);
  });

  it("exports the runtime tree token to the provider env when the launcher passes one, and nothing without it", async () => {
    const sessionCwd = stateDir!;
    const token = `rt_${"5a".repeat(16)}`;
    const build = (runtimeTreeToken?: string) =>
      buildRuntimeStartRequest({
        ...(runtimeTreeToken ? { runtimeTreeToken } : {}),
        runId: `run-runtime-tree-${runtimeTreeToken ? "with" : "without"}`,
        sessionName: SESSION_NAME,
        prompt: { prompt: "ravi agents list", source },
        session: session(sessionCwd),
        agent: agent(sessionCwd),
        runtimeProviderId: PROVIDER_ID,
        runtimeProvider: {
          id: PROVIDER_ID,
          getCapabilities: () => capabilities,
          startSession: () => emptyRuntimeSession(),
        },
        runtimeCapabilities: capabilities,
        sessionCwd,
        dbSessionKey: SESSION_KEY,
        model: MODEL,
        runtimeResolution: {
          options: { model: MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: source,
        streamingSession: streamingSession("ravi agents list"),
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery: crashRecovery(),
      });
    const withToken = await build(token);
    expect(withToken.runtimeRequest.env?.[RUNTIME_TREE_ENV]).toBe(token);
    const withoutToken = await build();
    expect(withoutToken.runtimeRequest.env?.[RUNTIME_TREE_ENV]).toBeUndefined();
  });

  it("does not revoke the published key when the first turn starts after request build", async () => {
    const sessionCwd = stateDir!;
    const source = {
      channel: "slack",
      accountId: "one",
      chatId: "room",
      canonicalChatId: "chat-one",
      sourceMessageId: "inbound",
      actorType: "contact" as const,
      contactId: "person",
      platformIdentityId: "identity",
      identityConfidence: 1,
    };
    const streaming = streamingSession("ravi agents list");
    streaming.currentSource = source;
    streaming.pendingMessages = [createQueuedRuntimeUserMessage({ prompt: "ravi agents list", source })];
    const runtimeProvider: SessionRuntimeProvider = {
      id: PROVIDER_ID,
      getCapabilities: () => capabilities,
      startSession: () => emptyRuntimeSession(),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-context-key-first-turn",
      sessionName: SESSION_NAME,
      prompt: { prompt: "ravi agents list", source },
      session: session(sessionCwd),
      agent: agent(sessionCwd),
      runtimeProviderId: PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: capabilities,
      sessionCwd,
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: source,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery: crashRecovery(),
    });

    const runtimeEnv = runtimeRequest.env;
    if (!runtimeEnv) throw new Error("expected runtime env");
    const publishedKey = runtimeEnv.RAVI_CONTEXT_KEY;
    const toolSpawnEnv = { ...runtimeEnv };
    expect(publishedKey).toBeTruthy();
    expect(resolveRuntimeContext(publishedKey, { touch: false })).not.toBeNull();

    await expect(runtimeRequest.prompt.next()).resolves.toMatchObject({ done: false });

    const first = getLatestSessionTurn(SESSION_KEY)!;
    expect(getSessionTraceBlob(first.requestBlobSha256!)?.contentJson).toMatchObject({
      context_id: resolveRuntimeContext(publishedKey, { touch: false })?.contextId,
      journal_sha256: sha256Text("ravi agents list"),
      queued_message_count: 1,
      source,
      turn_provenance: { origin: "human" },
    });
    expect(runtimeEnv.RAVI_CONTEXT_KEY).toBe(publishedKey);
    expect(streaming.currentRuntimeContextKey).toBe(publishedKey);
    expect(toolSpawnEnv.RAVI_CONTEXT_KEY).toBe(publishedKey);
    expect(resolveRuntimeContext(toolSpawnEnv.RAVI_CONTEXT_KEY, { touch: false })?.contextKey).toBe(publishedKey);
    expect(
      dbListContexts({ sessionKey: SESSION_KEY, kind: "turn-runtime", includeInactive: true }).filter(
        (context) => !context.revokedAt,
      ),
    ).toHaveLength(1);

    streaming.pendingMessages.push({
      ...createQueuedRuntimeUserMessage({ prompt: "second turn", source }),
      replay: true,
    });
    streaming.onTurnComplete?.();
    // Terminal settlement revokes immediately, even while the generator is suspended at yield.
    expect(resolveRuntimeContext(publishedKey, { touch: false })).toBeNull();
    await expect(runtimeRequest.prompt.next()).resolves.toMatchObject({ done: false });

    const replay = getLatestSessionTurn(SESSION_KEY)!;
    expect(replay.turnId).not.toBe(first.turnId);
    expect(getSessionTraceBlob(replay.requestBlobSha256!)?.contentJson).not.toHaveProperty("journal_sha256");
    expect(runtimeEnv.RAVI_CONTEXT_KEY).not.toBe(publishedKey);
    expect(streaming.currentRuntimeContextKey).toBe(runtimeEnv.RAVI_CONTEXT_KEY);
    expect(resolveRuntimeContext(publishedKey, { touch: false })).toBeNull();
    expect(resolveRuntimeContext(runtimeEnv.RAVI_CONTEXT_KEY, { touch: false })).not.toBeNull();

    streaming.done = true;
    streaming.onTurnComplete?.();
    expect(resolveRuntimeContext(runtimeEnv.RAVI_CONTEXT_KEY, { touch: false })).toBeNull();
    await runtimeRequest.prompt.return(undefined);
  });
});

describe("runtime request first-pull judgment", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-request-first-pull-");
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir);
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  // N1 of c4f0ee1: the start's generator judges its queued inputs with the judgment the launcher hands the builder.
  it("hands the launcher's first-pull judgment to the start's generator", async () => {
    const sessionCwd = stateDir!;
    const streaming = streamingSession("first pull");
    const judged: string[][] = [];
    const runtimeProvider: SessionRuntimeProvider = {
      id: PROVIDER_ID,
      getCapabilities: () => capabilities,
      startSession: () => emptyRuntimeSession(),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-first-pull",
      sessionName: SESSION_NAME,
      prompt: { prompt: "first pull", source },
      session: session(sessionCwd),
      agent: agent(sessionCwd),
      runtimeProviderId: PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: capabilities,
      sessionCwd,
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: source,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery: crashRecovery(),
      judgeFirstPull: (messages) => {
        judged.push(messages.map((message) => message.message.content));
        return messages;
      },
    });
    try {
      await expect(runtimeRequest.prompt.next()).resolves.toMatchObject({ done: false });
      expect(judged).toEqual([["first pull"]]);
    } finally {
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return(undefined);
    }
  });
});

describe("runtime request Building Solutions prompt", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-request-building-solutions-");
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir);
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  // Without a prompt source the turn is the operator's own (no external actor to scope authority to).
  async function buildSystemPromptAppend(promptSource?: RuntimeMessageTarget): Promise<string> {
    const sessionCwd = stateDir!;
    const streaming = streamingSession("monta um portal de pedidos");
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-building-solutions",
      sessionName: SESSION_NAME,
      prompt: { prompt: "monta um portal de pedidos", ...(promptSource ? { source: promptSource } : {}) },
      session: session(sessionCwd),
      agent: agent(sessionCwd),
      runtimeProviderId: PROVIDER_ID,
      runtimeProvider: {
        id: PROVIDER_ID,
        getCapabilities: () => capabilities,
        startSession: () => emptyRuntimeSession(),
      },
      runtimeCapabilities: capabilities,
      sessionCwd,
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: source,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery: crashRecovery(),
    });
    streaming.done = true;
    await runtimeRequest.prompt.return(undefined);
    return runtimeRequest.systemPromptAppend ?? "";
  }

  it("mounts the section from the agent's live capabilities and skill allowlist", async () => {
    dbUpdateAgent(AGENT_ID, { defaults: { runtimePermissions: { profile: "full-access" } } });
    dbUpsertSkillGrant({ agentId: AGENT_ID, skillName: "ravi-system-solucoes" });

    expect(await buildSystemPromptAppend()).toContain("## Building Solutions\n\nWhen a request combines pieces");
  });

  it("leaves it out for the bootstrap floor, which runs no bases, pages, triggers or cron command", async () => {
    dbUpsertSkillGrant({ agentId: AGENT_ID, skillName: "ravi-system-solucoes" });

    expect(await buildSystemPromptAppend()).not.toContain("Building Solutions");
  });

  it("leaves it out when the launching turn's actor has no authority (unresolved WhatsApp sender)", async () => {
    dbUpdateAgent(AGENT_ID, { defaults: { runtimePermissions: { profile: "full-access" } } });
    dbUpsertSkillGrant({ agentId: AGENT_ID, skillName: "ravi-system-solucoes" });

    expect(await buildSystemPromptAppend(source)).not.toContain("Building Solutions");
  });
});

describe("runtime request host tools", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-request-host-tools-");
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir);
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("attaches the granted host tools and the Pi allowlist for observation turns", async () => {
    const sessionCwd = stateDir!;
    const hostCapabilities: RuntimeCapabilities = { ...capabilities, dynamicTools: { mode: "host" } };
    const runtimeProvider: SessionRuntimeProvider = {
      id: PROVIDER_ID,
      getCapabilities: () => hostCapabilities,
      startSession: () => emptyRuntimeSession(),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-host-tools",
      sessionName: SESSION_NAME,
      prompt: {
        prompt: "observe the worker turn",
        source,
        _observation: {
          sourceSessionKey: SESSION_KEY,
          sourceSessionName: "worker",
          bindingId: "binding-host-tools",
          ruleId: "rule-host-tools",
          role: "task-observer",
          mode: "report",
          permissionGrants: ["use:tool:tasks_show", "read:tasks:show"],
          eventIds: ["event-host-tools"],
          deliveryId: "delivery-host-tools",
        },
      },
      session: session(sessionCwd),
      agent: agent(sessionCwd),
      runtimeProviderId: PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: hostCapabilities,
      sessionCwd,
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: source,
      streamingSession: streamingSession("observe the worker turn"),
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery: crashRecovery(),
    });

    const dynamicNames = (runtimeRequest.dynamicTools ?? []).map((tool) => tool.name);
    expect(dynamicNames).toContain("tasks_show");
    expect(dynamicNames).not.toContain("agents_list");
    expect(runtimeRequest.allowedTools).toEqual(["tasks_show"]);
    expect(typeof runtimeRequest.handleRuntimeToolCall).toBe("function");
  });
});
