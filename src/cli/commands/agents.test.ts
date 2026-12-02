import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const actualCliContextModule = await import("../context.js");
const { mergeAgentDefaultsPatch, rebaseAgentDefaultsObject } = await import("../../router/agent-defaults-patch.js");
const actualRouterDbModule = await import("../../router/router-db.js");
const actualRouterSessionsModule = await import("../../router/sessions.js");

type AgentLike = {
  id: string;
  cwd: string;
  name?: string;
  model?: string | null;
  modelPresetId?: string | null;
  effort?: string;
  provider?: string;
  remote?: string;
  defaults?: Record<string, unknown> | null;
  heartbeat?: {
    enabled: boolean;
    intervalMs: number;
    model?: string;
    accountId?: string;
    activeStart?: string;
    activeEnd?: string;
    lastRunAt?: number;
  };
};

type SessionLike = {
  sessionKey: string;
  name?: string;
  agentId: string;
  agentCwd: string;
  providerSessionId?: string | null;
  sdkSessionId?: string | null;
  runtimeProvider?: string | null;
  runtimeProviderOverride?: string | null;
  modelOverride?: string | null;
  effortOverride?: string | null;
  thinkingLevel?: "off" | "normal" | "verbose" | null;
  lastChannel?: string | null;
  lastTo?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  contextTokens?: number | null;
  compactionCount?: number | null;
  createdAt: number;
  updatedAt: number;
};

let currentAgent: AgentLike | null = null;
let beforeRebaseHook: (() => void) | null = null;
let allAgents: AgentLike[] = [];
let createAgentCalls: Array<Record<string, unknown>> = [];
let updateAgentCalls: Array<{ id: string; partial: Record<string, unknown> }> = [];
let deleteAgentCalls: string[] = [];
let deleteAgentResult = true;
let deleteSessionCalls: string[] = [];
let natsEmitCalls: Array<{ topic: string; payload: unknown }> = [];
let resolvedSession: SessionLike | null = null;
let mainSession: SessionLike | null = null;
let sessionsByAgent: SessionLike[] = [];
let transcriptPath: string | null = null;
const instructionStates = new Map<string, string>();
const sessionTurnUsageSummaries = new Map<string, Record<string, unknown>>();

function defaultTurnUsageSummary(): Record<string, unknown> {
  return {
    lastTurn: null,
    recent: {
      windowMs: 86_400_000,
      completeTurns: 0,
      inputTokensAvg: 0,
      outputTokensAvg: 0,
      effectiveContextTokensAvg: 0,
      effectiveContextTokensMax: 0,
      durationMsAvg: null,
      costUsdTotal: 0,
    },
  };
}

beforeEach(() => {
  sessionTurnUsageSummaries.clear();
});

mock.module("../decorators.js", () => ({
  Group: () => () => {},
  Command: () => () => {},
  CommandAccess: () => () => {},
  Scope: () => () => {},
  CliOnly: () => () => {},
  Entrypoint: () => () => {},
  Returns: Object.assign(() => () => {}, { binary: () => () => {} }),
  Arg: () => () => {},
  Option: () => () => {},
}));

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  getContext: () => undefined,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

mock.module("../../permissions/scope.js", () => ({
  getScopeContext: () => undefined,
  isScopeEnforced: () => false,
  canAccessSession: () => true,
  canModifySession: () => true,
  canAccessContact: () => true,
  canAccessResource: () => true,
  filterVisibleAgents: <T>(_: unknown, agents: T[]) => agents,
  canViewAgent: () => true,
  canWriteContacts: () => true,
  filterAccessibleSessions: <T>(_: unknown, sessions: T[]) => sessions,
}));

mock.module("../../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: () => false,
  publish: mock(async () => {}),
  subscribe: mock(() => (async function* () {})()),
  nats: {
    emit: mock(async (topic: string, payload: unknown) => {
      natsEmitCalls.push({ topic, payload });
    }),
    subscribe: mock(() => (async function* () {})()),
    close: mock(async () => {}),
  },
}));

mock.module("../../router/config.js", () => ({
  getRaviDir: () => "/tmp/ravi",
  getAgent: (id: string) => (currentAgent?.id === id ? currentAgent : null),
  getAllAgents: () => allAgents,
  createAgent: (input: Record<string, unknown>) => {
    createAgentCalls.push(input);
    currentAgent = input as AgentLike;
    return input;
  },
  updateAgent: (id: string, partial: Record<string, unknown>) => {
    updateAgentCalls.push({ id, partial });
    if (currentAgent?.id === id) {
      currentAgent = { ...currentAgent, ...partial };
    }
  },
  patchAgentDefaults: (id: string, patch: Record<string, unknown>) => {
    const merged = mergeAgentDefaultsPatch(id, currentAgent?.id === id ? currentAgent.defaults : null, patch);
    updateAgentCalls.push({ id, partial: { defaults: merged } });
    if (currentAgent?.id === id) {
      currentAgent = { ...currentAgent, defaults: merged };
    }
  },
  rebaseAgentDefaults: (
    id: string,
    base: Record<string, unknown> | null | undefined,
    next: Record<string, unknown> | null | undefined,
  ) => {
    // The real pure merge, not a copy (review N2 of #1057).
    beforeRebaseHook?.();
    const stored = currentAgent?.id === id ? (currentAgent.defaults ?? null) : null;
    const merged = rebaseAgentDefaultsObject(stored, base, next);
    updateAgentCalls.push({ id, partial: { defaults: merged } });
    if (currentAgent?.id === id) currentAgent = { ...currentAgent, defaults: merged };
  },
  deleteAgent: (id: string) => {
    deleteAgentCalls.push(id);
    return deleteAgentResult;
  },
  setAgentDebounce: () => {},
  checkAgentDirs: () => [],
  ensureAgentDirs: () => {},
  loadRouterConfig: () => ({ defaultAgent: "main" }),
  setAgentSpecMode: () => {},
}));

mock.module("../../runtime/agent-instructions.js", () => ({
  ensureAgentInstructionFiles: (cwd: string, options?: { createAgentsStub?: string }) => {
    const current = instructionStates.get(cwd) ?? "missing-both";
    if (current === "missing-both" && options?.createAgentsStub) {
      instructionStates.set(cwd, "agents-canonical");
      return {
        createdClaude: true,
        createdAgents: true,
        updatedClaude: false,
        updatedAgents: false,
      };
    }
    if (
      current === "legacy-claude-canonical" ||
      current === "claude-only" ||
      current === "agents-only" ||
      current === "agents-bridge-only" ||
      current === "duplicated-custom"
    ) {
      instructionStates.set(cwd, "agents-canonical");
      return {
        createdClaude: false,
        createdAgents: false,
        updatedClaude: true,
        updatedAgents: true,
      };
    }
    return {
      createdClaude: false,
      createdAgents: false,
      updatedClaude: false,
      updatedAgents: false,
    };
  },
  inspectAgentInstructionFiles: (cwd: string) => ({
    state: instructionStates.get(cwd) ?? "missing-both",
    agents: null,
    claude: null,
  }),
  loadAgentWorkspaceInstructions: () => null,
}));

mock.module("../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  DmScopeSchema: { safeParse: () => ({ success: true }), options: [] },
}));

function patchSession(sessionKey: string, patch: Partial<SessionLike>): void {
  sessionsByAgent = sessionsByAgent.map((session) =>
    session.sessionKey === sessionKey ? { ...session, ...patch } : session,
  );
  if (resolvedSession?.sessionKey === sessionKey) {
    resolvedSession = { ...resolvedSession, ...patch };
  }
  if (mainSession?.sessionKey === sessionKey) {
    mainSession = { ...mainSession, ...patch };
  }
}

mock.module("../../router/sessions.js", () => ({
  ...actualRouterSessionsModule,
  deleteSession: (sessionKey: string) => {
    deleteSessionCalls.push(sessionKey);
    return true;
  },
  getSessionTurnUsageSummary: (sessionKey: string) =>
    sessionTurnUsageSummaries.get(sessionKey) ?? defaultTurnUsageSummary(),
  getSessionsByAgent: () => sessionsByAgent,
  getSession: (sessionKey: string) => sessionsByAgent.find((session) => session.sessionKey === sessionKey) ?? null,
  getMainSession: () => mainSession,
  resolveSession: () => resolvedSession,
  clearProviderSession: (sessionKey: string) => {
    patchSession(sessionKey, {
      runtimeProvider: undefined,
      providerSessionId: undefined,
      sdkSessionId: undefined,
    });
  },
  updateRuntimeProviderState: (sessionKey: string, runtimeProvider: string | null) => {
    patchSession(sessionKey, { runtimeProvider: runtimeProvider ?? undefined });
  },
  rematerializeSessionRuntimeProviderQuietly: (
    sessionKey: string,
    runtimeProvider: string | null,
    options: { clearStoredSession: boolean },
  ) => {
    patchSession(sessionKey, {
      runtimeProvider: runtimeProvider ?? undefined,
      ...(options.clearStoredSession ? { providerSessionId: undefined, sdkSessionId: undefined } : {}),
    });
  },
  updateSessionRuntimeProviderOverride: (sessionKey: string, provider: string | null) => {
    patchSession(sessionKey, { runtimeProviderOverride: provider ?? undefined });
  },
  updateSessionModelOverride: (sessionKey: string, model: string | null) => {
    patchSession(sessionKey, { modelOverride: model ?? undefined });
  },
}));

mock.module("../../tags/helpers.js", () => ({
  canonicalAssetIdsForTag: () => undefined,
  filterItemsByCanonicalTag: <T>(items: T[]) => items,
}));

mock.module("../../tags/service.js", () => ({
  searchTagBindingsForSelector: () => ({
    bindings: [],
  }),
}));

mock.module("../../transcripts.js", () => ({
  locateRuntimeTranscript: () => (transcriptPath ? { path: transcriptPath } : { path: null, reason: "missing" }),
}));

type PresetLike = { id: string; provider: string; model: string; enabled: boolean; version: number };
let presetsById: Record<string, PresetLike> = {};

mock.module("../../runtime/model-preset-store.js", () => ({
  getRuntimeModelPreset: (id: string) => presetsById[id.trim().toLowerCase()] ?? null,
}));

const { AgentsCommands } = await import("./agents.js");
const { ContractError } = await import("../agent-contract.js");
const {
  agentModelBrokerReturnSchema,
  agentPermissionsReturnSchema,
  agentSetReturnSchema,
  agentShowReturnSchema,
  agentsListReturnSchema,
} = await import("./operational-return-schemas.js");

describe("AgentsCommands public return contracts", () => {
  beforeEach(() => {
    currentAgent = {
      id: "main",
      cwd: "/tmp/main",
      model: "gpt-5",
      effort: "high",
      provider: "codex",
      defaults: {
        runtimePermissions: {
          profile: "bootstrap",
          capabilities: [{ permission: "view", objectType: "agent", objectId: "*" }],
        },
      },
    };
    allAgents = [currentAgent];
    presetsById = {};
  });

  it("validates list and show payloads without accepting undeclared fields", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const listPayload = commands.list(true);
      const showPayload = commands.show("main", true);

      expect(agentsListReturnSchema.safeParse(listPayload).success).toBe(true);
      expect(agentShowReturnSchema.safeParse(showPayload).success).toBe(true);
      expect(agentsListReturnSchema.safeParse({ ...listPayload, unexpected: true }).success).toBe(false);
      expect(agentShowReturnSchema.safeParse({ ...showPayload, unexpected: true }).success).toBe(false);
    } finally {
      console.log = originalLog;
    }
  });
});

describe("AgentsCommands set model validation", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "pi" };
    allAgents = [];
    createAgentCalls = [];
    updateAgentCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    transcriptPath = null;
    sessionTurnUsageSummaries.clear();
    instructionStates.clear();
  });

  it("rejects incompatible agent creation and mutation before writing", async () => {
    const commands = new AgentsCommands();
    expect(() => commands.create("invalid", "/tmp/invalid", "claude", "deepseek/deepseek-flash", true)).toThrow(
      "does not belong",
    );
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    await expect(commands.set("dev", "model", "deepseek/deepseek-flash", true)).rejects.toThrow("does not belong");
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "pi", model: "deepseek/deepseek-flash" };
    await expect(commands.set("dev", "provider", "claude", true)).rejects.toThrow("does not belong");
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("switches provider and model in one write when --model is given (no provider/model deadlock)", async () => {
    // Reproduces the 23/11 incident: claude/sonnet -> pi/deepseek had no valid single-key path.
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "provider", "pi", true)).rejects.toThrow("--model");
    await expect(commands.set("dev", "model", "deepseek/deepseek-flash", true)).rejects.toThrow(
      "provider <provider> --model",
    );
    expect(updateAgentCalls).toHaveLength(0);

    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "provider", "pi", true, false, "deepseek/deepseek-flash");
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { provider: "pi", model: "deepseek/deepseek-flash" } }]);
  });

  it("validates the --model pair together and rejects an incompatible pair before writing", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "provider", "claude", true, false, "deepseek/deepseek-flash")).rejects.toThrow(
      "does not belong",
    );
    await expect(commands.set("dev", "model", "sonnet", true, false, "sonnet")).rejects.toThrow(
      "only valid with key=provider",
    );
    await expect(commands.set("dev", "provider", "pi", true, false, "  ")).rejects.toThrow("cannot be empty");
    await expect(commands.set("dev", "provider", "pi", true, false, "clear")).rejects.toThrow("cannot be 'clear'");
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("rejects --model on every key except provider before any write or early return", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    for (const [key, value] of [
      ["description", "A short description"],
      ["modelPreset", "clear"],
      ["modelPreset", "some-preset"],
      ["groupDebounceMs", "500"],
      ["model", "sonnet"],
      ["effort", "high"],
    ] as const) {
      await expect(commands.set("dev", key, value, true, false, "sonnet")).rejects.toThrow(
        "only valid with key=provider",
      );
    }
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("reports an invalid --model as a usage error with exit code 2", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    const originalError = console.error;
    console.log = () => {};
    console.error = () => {};
    try {
      for (const attempt of [
        () => commands.set("dev", "provider", "pi", true, false, "  "),
        () => commands.set("dev", "description", "x", true, false, "sonnet"),
      ]) {
        const error = await attempt().then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(ContractError);
        expect((error as InstanceType<typeof ContractError>).code).toBe("USAGE_ERROR");
        expect((error as InstanceType<typeof ContractError>).exitCode).toBe(2);
      }
    } finally {
      console.log = originalLog;
      console.error = originalError;
    }
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("trims the provider once so validation and storage agree", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "provider", " pi ", true, false, "kimi-coding")).rejects.toThrow(
      "Invalid Pi model selector: 'kimi-coding' is a provider id",
    );
    expect(updateAgentCalls).toHaveLength(0);
    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "provider", " pi ", true, false, "deepseek/deepseek-flash");
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { provider: "pi", model: "deepseek/deepseek-flash" } }]);
  });

  it("replaces a referenced preset when the pair is written together", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", modelPresetId: "sonnet-preset" };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "provider", "pi", true, false, "deepseek/deepseek-flash");
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([
      { id: "dev", partial: { provider: "pi", model: "deepseek/deepseek-flash", modelPresetId: null } },
    ]);
  });

  it("--clear-session-overrides with --model clears session model overrides, which the paired write made stale", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:pinned",
        name: "pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        runtimeProviderOverride: "claude",
        modelOverride: "opus",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "provider", "pi", true, false, "deepseek/deepseek-flash", true);
    } finally {
      console.log = originalLog;
    }
    expect(sessionsByAgent[0]?.runtimeProviderOverride).toBeUndefined();
    expect(sessionsByAgent[0]?.modelOverride).toBeUndefined();
  });

  it("--force with --model keeps a session pinned to its own runnable provider/model pair", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:pinned",
        name: "pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        runtimeProviderOverride: "claude",
        modelOverride: "opus",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = await commands.set("dev", "provider", "pi", true, true, "deepseek/deepseek-flash");
      expect(payload.forcedClearedOverrides).toEqual([]);
    } finally {
      console.log = originalLog;
    }
    expect(sessionsByAgent[0]?.runtimeProviderOverride).toBe("claude");
    expect(sessionsByAgent[0]?.modelOverride).toBe("opus");
  });

  it("clears the model with 'model clear' without validating it, then the provider can change alone", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "model", "clear", true);
      expect(updateAgentCalls).toEqual([{ id: "dev", partial: { model: null } }]);
      currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude" };
      await commands.set("dev", "provider", "pi", true);
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls[1]).toEqual({ id: "dev", partial: { provider: "pi" } });
  });

  it("rejects Pi provider ids used as model selectors", async () => {
    const commands = new AgentsCommands();

    await expect(commands.set("dev", "model", "kimi-coding", true)).rejects.toThrow(
      "Invalid Pi model selector: 'kimi-coding' is a provider id",
    );

    expect(updateAgentCalls).toHaveLength(0);
  });

  it("rejects switching to Pi when the existing model selector is provider-only", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", model: "kimi-coding" };
    const commands = new AgentsCommands();

    await expect(commands.set("dev", "provider", "pi", true)).rejects.toThrow(
      "Invalid Pi model selector: 'kimi-coding' is a provider id",
    );

    expect(updateAgentCalls).toHaveLength(0);
  });

  it("accepts Pi provider/model selectors", async () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      await commands.set("dev", "model", "kimi-coding/kimi-for-coding", true);
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          model: "kimi-coding/kimi-for-coding",
        },
      },
    ]);
  });

  it("sets canonical reasoning effort on the agent default", async () => {
    const commands = new AgentsCommands();

    await commands.set("dev", "effort", "Ultra", true);

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          effort: "ultra",
        },
      },
    ]);
    expect(currentAgent?.effort).toBe("ultra");
  });

  it("clears agent reasoning effort", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "pi", effort: "ultra" };
    const commands = new AgentsCommands();

    await commands.set("dev", "effort", "clear", true);

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          effort: undefined,
        },
      },
    ]);
  });

  it("rejects invalid agent reasoning effort values", async () => {
    const commands = new AgentsCommands();

    await expect(commands.set("dev", "effort", "turbo", true)).rejects.toThrow("Invalid effort: turbo");
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("agents permissions reports the stored grants, including one landed between its read and write", () => {
    const gh = { permission: "execute", objectType: "executable", objectId: "gh" };
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      provider: "pi",
      defaults: { runtimePermissions: { profile: "explicit-only" } },
    };
    beforeRebaseHook = () => {
      currentAgent = {
        ...currentAgent!,
        defaults: { runtimePermissions: { profile: "explicit-only", capabilities: [gh] } },
      };
    };
    try {
      const payload = new AgentsCommands().permissions(
        "dev",
        "explicit-only",
        "execute:executable:jq",
        true,
        undefined,
        undefined,
        true,
      ) as { after: { capabilities?: Array<{ objectId: string }> } | null; defaults: Record<string, unknown> | null };
      expect(payload.after?.capabilities?.map((cap) => cap.objectId).sort()).toEqual(["gh", "jq"]);
      expect(JSON.stringify(payload.defaults)).toContain('"gh"');
    } finally {
      beforeRebaseHook = null;
    }
  });

  it("merges a defaults write per key and keeps runtimePermissions (27/11 overlay TTS save)", async () => {
    const runtimePermissions = { profile: "full-access" };
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      provider: "pi",
      defaults: { runtimePermissions, stickers: { enabled: true }, tts_voice: "old" },
    };
    const commands = new AgentsCommands();

    await commands.set(
      "dev",
      "defaults",
      JSON.stringify({ tts_provider: "elevenlabs", tts_voice: "new", tts_lang: null }),
      true,
    );

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          defaults: { runtimePermissions, stickers: { enabled: true }, tts_voice: "new", tts_provider: "elevenlabs" },
        },
      },
    ]);
  });

  it("refuses a defaults write that changes runtimePermissions and writes nothing", async () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      provider: "pi",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();

    await expect(
      commands.set("dev", "defaults", JSON.stringify({ runtimePermissions: { profile: "none" } }), true),
    ).rejects.toThrow("cannot change runtimePermissions");
    await expect(commands.set("dev", "defaults", JSON.stringify({ runtimePermissions: null }), true)).rejects.toThrow(
      "cannot change runtimePermissions",
    );
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("creates agents with provider and model in one mutation", async () => {
    currentAgent = null;
    const commands = new AgentsCommands();

    const payload = await commands.create("dev", "/tmp/dev", "codex", "gpt-5.5", true, true);

    expect(createAgentCalls).toEqual([{ id: "dev", cwd: "/tmp/dev", provider: "codex", model: "gpt-5.5" }]);
    expect(payload?.agent).toMatchObject({
      id: "dev",
      provider: "codex",
      model: "gpt-5.5",
    });
  });

  it("validates model when creating an agent", async () => {
    currentAgent = null;
    const commands = new AgentsCommands();

    expect(() => commands.create("dev", "/tmp/dev", "pi", "kimi-coding", true, true)).toThrow(
      "Invalid Pi model selector: 'kimi-coding' is a provider id",
    );

    expect(createAgentCalls).toHaveLength(0);
  });
});

describe("AgentsCommands set session override reporting", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "codex", model: "gpt-5.5" };
    allAgents = [];
    createAgentCalls = [];
    updateAgentCalls = [];
    sessionsByAgent = [];
  });

  it("returns every active session override by canonical session name in JSON", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:raw-channel-829a",
        name: "zeta-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: "gpt-5.6",
        effortOverride: "high",
        thinkingLevel: "verbose",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:another-raw-channel",
        name: "alpha-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: null,
        effortOverride: "max",
        thinkingLevel: null,
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:no-overrides",
        name: "idle-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: null,
        effortOverride: null,
        thinkingLevel: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logCalls.push(args.map(String).join(" "));

    try {
      const payload = await commands.set("dev", "model", "gpt-5.6", true);

      expect(payload).toMatchObject({
        changed: true,
        sessionOverrides: [
          { sessionName: "alpha-session", effort: "max", reasons: ["effort_override"] },
          {
            sessionName: "zeta-session",
            model: "gpt-5.6",
            effort: "high",
            thinking: "verbose",
            reasons: ["model_override", "effort_override", "thinking_override"],
          },
        ],
        rematerializedSessions: [],
        forcedClearedOverrides: [],
      });
      expect(Object.keys(payload?.sessionOverrides[0] ?? {})).toEqual(["sessionName", "reasons", "effort"]);
      expect(agentSetReturnSchema.safeParse(payload).success).toBe(true);
      expect(logCalls.join("\n")).not.toContain("raw-channel");
    } finally {
      console.log = originalLog;
    }
  });

  it("reports changed=false while preserving current session overrides for an idempotent set", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:main",
        name: "dev-main",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        thinkingLevel: "off",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = await commands.set("dev", "model", "gpt-5.5", true);

      expect(payload).toMatchObject({
        changed: false,
        sessionOverrides: [{ sessionName: "dev-main", thinking: "off", reasons: ["thinking_override"] }],
      });
    } finally {
      console.log = originalLog;
    }
  });

  it("prints a concise human warning with all active fields across sessions", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:raw-bravo",
        name: "bravo-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: "gpt-5.5",
        thinkingLevel: "verbose",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:raw-alpha",
        name: "alpha-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        effortOverride: "max",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:raw-idle",
        name: "idle-session",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: null,
        effortOverride: null,
        thinkingLevel: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logCalls.push(args.map(String).join(" "));

    try {
      await commands.set("dev", "model", "gpt-5.6", false);

      expect(logCalls).toEqual([
        "\u2713 model set: dev -> gpt-5.6",
        "Kept: 2 sessions keep their own runtime overrides:",
        "  - alpha-session: effort=max",
        "  - bravo-session: model=gpt-5.5, thinking=verbose",
        "  To make every one of them adopt the agent config instead: re-run with --clear-session-overrides (preview with --dry-run).",
      ]);
      expect(logCalls.join("\n")).not.toContain("raw-");
    } finally {
      console.log = originalLog;
    }
  });

  it("confirms the absence of overrides without a warning on an idempotent human mutation", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:main",
        name: "dev-main",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        modelOverride: null,
        effortOverride: null,
        thinkingLevel: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logCalls.push(args.map(String).join(" "));

    try {
      await commands.set("dev", "model", "gpt-5.5", false);

      expect(logCalls).toEqual(["\u2713 model unchanged: dev -> gpt-5.5", "  Session overrides: none"]);
      expect(logCalls.some((line) => line.startsWith("Warning:"))).toBe(false);
    } finally {
      console.log = originalLog;
    }
  });

  it("rematerializes no-override sessions whose last-used provider drifted", async () => {
    currentAgent = { id: "ravi-console", cwd: "/tmp/ravi-console", provider: "codex" };
    sessionsByAgent = [
      {
        sessionKey: "agent:ravi-console:wa",
        name: "wa-group",
        agentId: "ravi-console",
        agentCwd: "/tmp/ravi-console",
        runtimeProvider: "codex",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:ravi-console:trigger",
        name: "trigger-job",
        agentId: "ravi-console",
        agentCwd: "/tmp/ravi-console",
        runtimeProvider: "claude",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = await commands.set("ravi-console", "provider", "pi", true);

      expect(agentSetReturnSchema.safeParse(payload).success).toBe(true);
      expect(payload.changed).toBe(true);
      expect(payload.sessionOverrides).toEqual([]);
      expect(payload.rematerializedSessions).toEqual([
        {
          sessionName: "trigger-job",
          sessionKey: "agent:ravi-console:trigger",
          reasons: ["stale_runtime_provider"],
          previousRuntimeProvider: "claude",
          runtimeProvider: "pi",
          clearedProviderSession: false,
        },
        {
          sessionName: "wa-group",
          sessionKey: "agent:ravi-console:wa",
          reasons: ["stale_runtime_provider"],
          previousRuntimeProvider: "codex",
          runtimeProvider: "pi",
          clearedProviderSession: false,
        },
      ]);
      expect(sessionsByAgent.find((session) => session.name === "wa-group")?.runtimeProvider).toBe("pi");
      expect(sessionsByAgent.find((session) => session.name === "trigger-job")?.runtimeProvider).toBe("pi");
    } finally {
      console.log = originalLog;
    }
  });

  it("refuses a provider switch that strands a session on a model the new provider cannot run", async () => {
    if (currentAgent === null) throw new Error("Expected the agent fixture to be initialized");
    // The session follows the agent provider (no provider override) but pins a Claude model override.
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude" };
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:follower",
        name: "follower",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        modelOverride: "sonnet",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "provider", "pi", true)).rejects.toThrow("follower");
    await expect(commands.set("dev", "provider", "pi", true, false, "deepseek/deepseek-flash")).rejects.toThrow(
      "follower",
    );
    expect(updateAgentCalls).toHaveLength(0);
    expect(sessionsByAgent[0]?.modelOverride).toBe("sonnet");
  });

  describe("--force on a provider switch (30/11 incident: pi -> claude cleared ~600 thread pins)", () => {
    function incidentSessions(): typeof sessionsByAgent {
      const base = { agentId: "main", agentCwd: "/tmp/main", createdAt: 1, updatedAt: 1 };
      return [
        // Pinned to pi without a model: it would inherit `sonnet`, which pi cannot run.
        {
          ...base,
          sessionKey: "agent:main:old-pi",
          name: "old-pi",
          runtimeProvider: "pi",
          runtimeProviderOverride: "pi",
        },
        // Follows the agent provider but pins a pi model: claude cannot run it.
        {
          ...base,
          sessionKey: "agent:main:follower",
          name: "follower",
          runtimeProvider: "pi",
          modelOverride: "deepseek/deepseek-flash",
        },
        // Threads pinned to their own runnable pair: never touched.
        {
          ...base,
          sessionKey: "agent:main:design",
          name: "design-thread",
          runtimeProvider: "claude",
          runtimeProviderOverride: "claude",
          modelOverride: "opus",
        },
        {
          ...base,
          sessionKey: "agent:main:review",
          name: "review-thread",
          runtimeProvider: "codex",
          runtimeProviderOverride: "codex",
          modelOverride: "gpt-5.5",
        },
        {
          ...base,
          sessionKey: "agent:main:dm",
          name: "luis-dm",
          runtimeProvider: "claude",
          runtimeProviderOverride: "claude",
          modelOverride: "sonnet",
        },
      ];
    }

    it("clears only the overrides that would strand a session and keeps every runnable pin", async () => {
      currentAgent = { id: "main", cwd: "/tmp/main", provider: "pi", model: "deepseek/deepseek-flash" };
      sessionsByAgent = incidentSessions();
      const commands = new AgentsCommands();
      const originalLog = console.log;
      console.log = () => {};
      try {
        const payload = await commands.set("main", "provider", "claude", true, true, "sonnet");

        expect(payload.forcedClearedOverrides).toEqual([
          { sessionName: "follower", reasons: ["model_override"], model: "deepseek/deepseek-flash" },
          { sessionName: "old-pi", reasons: ["provider_override"], provider: "pi" },
        ]);
        expect(payload.sessionOverrides.map((session) => session.sessionName)).toEqual([
          "design-thread",
          "luis-dm",
          "review-thread",
        ]);
      } finally {
        console.log = originalLog;
      }
      const byName = (name: string) => sessionsByAgent.find((session) => session.name === name);
      expect(byName("design-thread")).toMatchObject({ runtimeProviderOverride: "claude", modelOverride: "opus" });
      expect(byName("review-thread")).toMatchObject({ runtimeProviderOverride: "codex", modelOverride: "gpt-5.5" });
      expect(byName("luis-dm")).toMatchObject({ runtimeProviderOverride: "claude", modelOverride: "sonnet" });
      expect(byName("old-pi")?.runtimeProviderOverride).toBeUndefined();
      expect(byName("follower")?.modelOverride).toBeUndefined();
    });

    it("names the exact count in the refusal and promises the others keep their pins", async () => {
      currentAgent = { id: "main", cwd: "/tmp/main", provider: "pi", model: "deepseek/deepseek-flash" };
      sessionsByAgent = incidentSessions();
      const commands = new AgentsCommands();
      await expect(commands.set("main", "provider", "claude", true, false, "sonnet")).rejects.toThrow(
        "Re-run with --force to clear only those 2 overrides (every other session keeps its own provider/model",
      );
      expect(updateAgentCalls).toHaveLength(0);
    });

    it("--dry-run previews exactly what --force would clear and keep, and writes nothing", async () => {
      currentAgent = { id: "main", cwd: "/tmp/main", provider: "pi", model: "deepseek/deepseek-flash" };
      sessionsByAgent = incidentSessions();
      const before = structuredClone(sessionsByAgent);
      const commands = new AgentsCommands();
      const originalLog = console.log;
      console.log = () => {};
      let caught: unknown;
      try {
        await commands.set("main", "provider", "claude", true, true, "sonnet", false, true);
      } catch (error) {
        caught = error;
      } finally {
        console.log = originalLog;
      }
      expect(caught).toBeInstanceOf(ContractError);
      const contract = caught as InstanceType<typeof ContractError>;
      expect(contract.exitCode).toBe(3);
      const plan = (contract.details as { plan: Record<string, unknown> }).plan;
      expect(plan.counts).toEqual({ sessionsCleared: 2, sessionsKept: 3, sessionsRematerialized: 2 });
      expect((plan.sessionsCleared as Array<{ sessionName: string }>).map((s) => s.sessionName)).toEqual([
        "follower",
        "old-pi",
      ]);
      expect(plan.after).toEqual({ provider: "claude", model: "sonnet", modelPresetId: null });
      expect(updateAgentCalls).toHaveLength(0);
      expect(sessionsByAgent).toEqual(before);
    });

    it("--dry-run with --clear-session-overrides lists every pin it would remove", async () => {
      currentAgent = { id: "main", cwd: "/tmp/main", provider: "pi", model: "deepseek/deepseek-flash" };
      sessionsByAgent = incidentSessions();
      const commands = new AgentsCommands();
      const originalLog = console.log;
      console.log = () => {};
      let caught: unknown;
      try {
        await commands.set("main", "provider", "claude", true, false, "sonnet", true, true);
      } catch (error) {
        caught = error;
      } finally {
        console.log = originalLog;
      }
      const plan = ((caught as InstanceType<typeof ContractError>).details as { plan: Record<string, unknown> }).plan;
      expect(plan.counts).toMatchObject({ sessionsCleared: 5, sessionsKept: 0 });
      expect(updateAgentCalls).toHaveLength(0);
    });

    it("--clear-session-overrides clears both axes even on a provider-only write", async () => {
      currentAgent = { id: "main", cwd: "/tmp/main", provider: "claude", model: "sonnet" };
      sessionsByAgent = incidentSessions().filter((session) => session.name === "design-thread");
      const commands = new AgentsCommands();
      const originalLog = console.log;
      console.log = () => {};
      try {
        await commands.set("main", "provider", "claude", true, false, undefined, true);
      } finally {
        console.log = originalLog;
      }
      expect(sessionsByAgent[0]?.runtimeProviderOverride).toBeUndefined();
      expect(sessionsByAgent[0]?.modelOverride).toBeUndefined();
    });

    it("refuses --dry-run on a key that does not move sessions", async () => {
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "name", "Dev", true, false, undefined, false, true)).rejects.toThrow(
        "--dry-run applies to provider, model and modelPreset only",
      );
      expect(updateAgentCalls).toHaveLength(0);
    });
  });

  it("refuses a switch that leaves a provider-pinned session inheriting a model its provider cannot run", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "pi", model: "deepseek/deepseek-flash" };
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:claude-pinned",
        name: "claude-pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        runtimeProviderOverride: "claude",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    // The agent model becomes a pi selector the claude-pinned session would inherit.
    await expect(commands.set("dev", "model", "kimi/other-model", true)).rejects.toThrow("claude-pinned");
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
    await expect(commands.set("dev", "provider", "pi", true, false, "deepseek/deepseek-flash")).rejects.toThrow(
      "claude-pinned",
    );
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("--force on a model write clears only the provider pins the new model strands", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "pi", model: "deepseek/deepseek-flash" };
    const base = { agentId: "dev", agentCwd: "/tmp/dev", createdAt: 1, updatedAt: 1 };
    sessionsByAgent = [
      { ...base, sessionKey: "agent:dev:claude-pinned", name: "claude-pinned", runtimeProviderOverride: "claude" },
      {
        ...base,
        sessionKey: "agent:dev:claude-thread",
        name: "claude-thread",
        runtimeProviderOverride: "claude",
        modelOverride: "opus",
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = await commands.set("dev", "model", "kimi/other-model", true, true);
      expect(payload.forcedClearedOverrides).toEqual([
        { sessionName: "claude-pinned", reasons: ["provider_override"], provider: "claude" },
      ]);
    } finally {
      console.log = originalLog;
    }
    expect(sessionsByAgent.find((s) => s.name === "claude-thread")).toMatchObject({
      runtimeProviderOverride: "claude",
      modelOverride: "opus",
    });
  });

  it("--force clears the model overrides the new provider cannot run, and only those", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude" };
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:follower",
        name: "follower",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        modelOverride: "sonnet",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:compatible",
        name: "compatible",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        modelOverride: "deepseek/deepseek-flash",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      await commands.set("dev", "provider", "pi", true, true);
    } finally {
      console.log = originalLog;
    }
    expect(sessionsByAgent.find((session) => session.name === "follower")?.modelOverride).toBeUndefined();
    expect(sessionsByAgent.find((session) => session.name === "compatible")?.modelOverride).toBe(
      "deepseek/deepseek-flash",
    );
  });

  it("lists provider overrides with reasons and leaves them in place", async () => {
    if (currentAgent === null) throw new Error("Expected the agent fixture to be initialized");
    // Exercise provider reconciliation without a provider-specific agent model.
    currentAgent.model = undefined;
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:pinned",
        name: "pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "codex",
        runtimeProviderOverride: "codex",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = await commands.set("dev", "provider", "pi", true);

      expect(payload.sessionOverrides).toEqual([
        { sessionName: "pinned", reasons: ["provider_override"], provider: "codex" },
      ]);
      expect(payload.rematerializedSessions).toEqual([]);
      expect(sessionsByAgent[0]?.runtimeProvider).toBe("codex");
      expect(sessionsByAgent[0]?.runtimeProviderOverride).toBe("codex");
    } finally {
      console.log = originalLog;
    }
  });

  it("clears every override with --clear-session-overrides and rematerializes those sessions", async () => {
    if (currentAgent === null) throw new Error("Expected the agent fixture to be initialized");
    // Exercise provider reconciliation without a provider-specific agent model.
    currentAgent.model = undefined;
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:pinned",
        name: "pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "codex",
        runtimeProviderOverride: "codex",
        modelOverride: "gpt-5.6",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = await commands.set("dev", "provider", "pi", true, false, undefined, true);

      // Once the provider pin is gone the session follows pi, which cannot run `gpt-5.6`: that model
      // override is cleared with it instead of stranding the session on pi + gpt-5.6.
      expect(payload.forcedClearedOverrides).toEqual([
        {
          sessionName: "pinned",
          reasons: ["provider_override", "model_override"],
          provider: "codex",
          model: "gpt-5.6",
        },
      ]);
      expect(payload.sessionOverrides).toEqual([]);
      expect(payload.rematerializedSessions).toEqual([
        {
          sessionName: "pinned",
          sessionKey: "agent:dev:pinned",
          reasons: ["stale_runtime_provider"],
          previousRuntimeProvider: "codex",
          runtimeProvider: "pi",
          clearedProviderSession: false,
        },
      ]);
      expect(sessionsByAgent[0]?.runtimeProviderOverride).toBeUndefined();
      expect(sessionsByAgent[0]?.modelOverride).toBeUndefined();
      expect(sessionsByAgent[0]?.runtimeProvider).toBe("pi");
    } finally {
      console.log = originalLog;
    }
  });

  it("prints rematerialized drift and remaining overrides on a human provider set", async () => {
    if (currentAgent === null) throw new Error("Expected the agent fixture to be initialized");
    // Exercise provider reconciliation without a provider-specific agent model.
    currentAgent.model = undefined;
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:wa",
        name: "wa-group",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "codex",
        createdAt: 1,
        updatedAt: 1,
      },
      {
        sessionKey: "agent:dev:pinned",
        name: "pinned",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        runtimeProviderOverride: "claude",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => logCalls.push(args.map(String).join(" "));

    try {
      await commands.set("dev", "provider", "pi", false);

      expect(logCalls).toEqual([
        "\u2713 provider set: dev -> pi",
        "Rematerialized 1 session to follow the agent:",
        "  - wa-group: runtime_provider=codex → pi",
        "Kept: 1 session keeps its own runtime overrides:",
        "  - pinned: provider=claude",
        "  To make every one of them adopt the agent config instead: re-run with --clear-session-overrides (preview with --dry-run).",
      ]);
      expect(logCalls.join("\n")).not.toContain("raw-");
    } finally {
      console.log = originalLog;
    }
  });

  it("does not rematerialize last-used provider when a non-runtime key changes", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:wa",
        name: "wa-group",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        runtimeProvider: "claude",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = await commands.set("dev", "name", "Dev Bot", true);

      expect(payload.rematerializedSessions).toEqual([]);
      expect(sessionsByAgent[0]?.runtimeProvider).toBe("claude");
    } finally {
      console.log = originalLog;
    }
  });
});

describe("AgentsCommands model preset mutations", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    createAgentCalls = [];
    updateAgentCalls = [];
    sessionsByAgent = [];
    presetsById = {
      "fast-sonnet": { id: "fast-sonnet", provider: "anthropic", model: "sonnet", enabled: true, version: 3 },
      "off-preset": { id: "off-preset", provider: "anthropic", model: "sonnet", enabled: false, version: 1 },
    };
  });

  it("assigns a preset and clears any direct model atomically", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", model: "haiku" };
    const commands = new AgentsCommands();

    await commands.set("dev", "modelPreset", "fast-sonnet", true);

    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { modelPresetId: "fast-sonnet", model: null } }]);
  });

  describe("stranding through a preset (the preset moves provider and model together)", () => {
    function piPreset() {
      presetsById["pi-flash"] = {
        id: "pi-flash",
        provider: "pi",
        model: "deepseek/deepseek-flash",
        enabled: true,
        version: 1,
      };
      sessionsByAgent = [
        {
          // Pins claude without a model: it would inherit the preset's pi model.
          sessionKey: "agent:dev:claude-pin",
          name: "claude-pin",
          agentId: "dev",
          agentCwd: "/tmp/dev",
          runtimeProvider: "claude",
          runtimeProviderOverride: "claude",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          sessionKey: "agent:dev:codex-thread",
          name: "codex-thread",
          agentId: "dev",
          agentCwd: "/tmp/dev",
          runtimeProvider: "codex",
          runtimeProviderOverride: "codex",
          modelOverride: "gpt-5.5",
          createdAt: 1,
          updatedAt: 1,
        },
      ];
    }

    it("refuses a preset that strands a session, naming it", async () => {
      piPreset();
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "modelPreset", "pi-flash", true)).rejects.toThrow("claude-pin");
      expect(updateAgentCalls).toHaveLength(0);
    });

    it("--dry-run lists the stranded session; --force clears only its provider pin", async () => {
      piPreset();
      const commands = new AgentsCommands();
      const originalLog = console.log;
      console.log = () => {};
      let caught: unknown;
      try {
        await commands.set("dev", "modelPreset", "pi-flash", true, true, undefined, false, true);
      } catch (error) {
        caught = error;
      }
      const plan = ((caught as InstanceType<typeof ContractError>).details as { plan: Record<string, unknown> }).plan;
      expect((plan.sessionsCleared as Array<{ sessionName: string }>).map((s) => s.sessionName)).toEqual([
        "claude-pin",
      ]);
      expect(updateAgentCalls).toHaveLength(0);

      try {
        const payload = await commands.set("dev", "modelPreset", "pi-flash", true, true);
        expect(payload.forcedClearedOverrides).toEqual([
          { sessionName: "claude-pin", reasons: ["provider_override"], provider: "claude" },
        ]);
      } finally {
        console.log = originalLog;
      }
      expect(sessionsByAgent.find((s) => s.name === "codex-thread")).toMatchObject({
        runtimeProviderOverride: "codex",
        modelOverride: "gpt-5.5",
      });
    });
  });

  describe("clear writes that fall back to a configured global model", () => {
    let previousModelEnv: string | undefined;
    beforeEach(() => {
      previousModelEnv = process.env.RAVI_MODEL;
      process.env.RAVI_MODEL = "gpt-5.5";
      sessionsByAgent = [
        {
          // Pins claude without a model: after the clear it would inherit gpt-5.5.
          sessionKey: "agent:dev:claude-pin",
          name: "claude-pin",
          agentId: "dev",
          agentCwd: "/tmp/dev",
          runtimeProvider: "claude",
          runtimeProviderOverride: "claude",
          createdAt: 1,
          updatedAt: 1,
        },
      ];
    });
    afterEach(() => {
      if (previousModelEnv === undefined) delete process.env.RAVI_MODEL;
      else process.env.RAVI_MODEL = previousModelEnv;
    });

    it("refuses 'modelPreset clear' that strands a session; --force leaves it on a runnable pair", async () => {
      // The agent runs codex; once the preset goes it falls back to the configured gpt-5.5.
      currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "codex", modelPresetId: "codex-preset" };
      presetsById["codex-preset"] = {
        id: "codex-preset",
        provider: "codex",
        model: "gpt-5.6",
        enabled: true,
        version: 1,
      };
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "modelPreset", "clear", true)).rejects.toThrow("claude-pin");
      expect(updateAgentCalls).toHaveLength(0);

      const originalLog = console.log;
      console.log = () => {};
      try {
        await commands.set("dev", "modelPreset", "clear", true, true);
      } finally {
        console.log = originalLog;
      }
      expect(updateAgentCalls).toEqual([{ id: "dev", partial: { modelPresetId: null } }]);
      // The claude pin is gone: the session now follows codex with gpt-5.5, a pair codex runs.
      expect(sessionsByAgent[0]?.runtimeProviderOverride).toBeUndefined();
      expect(sessionsByAgent[0]?.modelOverride).toBeUndefined();
      expect(sessionsByAgent[0]?.runtimeProvider).toBe("codex");
    });

    it("refuses 'model clear' that strands a session", async () => {
      currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "codex", model: "gpt-5.6" };
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "model", "clear", true)).rejects.toThrow("claude-pin");
      expect(updateAgentCalls).toHaveLength(0);
    });

    it("refuses a clear that leaves the agent itself unrunnable, even with --force", async () => {
      // claude cannot run the configured gpt-5.5: clearing session pins could not fix that.
      currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", model: "sonnet" };
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "model", "clear", true, true)).rejects.toThrow("would leave agent dev");
      expect(updateAgentCalls).toHaveLength(0);
      expect(sessionsByAgent[0]?.runtimeProviderOverride).toBe("claude");
    });

    it("refuses a preset clear that moves the provider under a session's own model, even on the built-in fallback", async () => {
      delete process.env.RAVI_MODEL;
      currentAgent = { id: "dev", cwd: "/tmp/dev", modelPresetId: "pi-flash" };
      presetsById["pi-flash"] = {
        id: "pi-flash",
        provider: "pi",
        model: "deepseek/deepseek-flash",
        enabled: true,
        version: 1,
      };
      sessionsByAgent = [
        {
          // Follows the agent provider (pi through the preset) with a pi model of its own.
          sessionKey: "agent:dev:follower",
          name: "follower",
          agentId: "dev",
          agentCwd: "/tmp/dev",
          runtimeProvider: "pi",
          modelOverride: "deepseek/deepseek-flash",
          createdAt: 1,
          updatedAt: 1,
        },
      ];
      const commands = new AgentsCommands();
      await expect(commands.set("dev", "modelPreset", "clear", true)).rejects.toThrow("follower");
      expect(updateAgentCalls).toHaveLength(0);
    });
  });

  it("clears a preset reference", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", modelPresetId: "fast-sonnet" };
    const commands = new AgentsCommands();

    await commands.set("dev", "modelPreset", "clear", true);

    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { modelPresetId: null } }]);
  });

  it("clears the preset when a direct model is written", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", provider: "claude", modelPresetId: "fast-sonnet" };
    const commands = new AgentsCommands();

    await commands.set("dev", "model", "sonnet", true);

    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { model: "sonnet", modelPresetId: null } }]);
  });

  it("rejects assigning a disabled preset", async () => {
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "modelPreset", "off-preset", true)).rejects.toThrow(/disabled/);
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("rejects assigning a missing preset", async () => {
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "modelPreset", "ghost", true)).rejects.toThrow(/not found/);
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("rejects a provider write incompatible with the referenced preset", async () => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", modelPresetId: "fast-sonnet" };
    const commands = new AgentsCommands();
    await expect(commands.set("dev", "provider", "codex", true)).rejects.toThrow(/incompatible|references preset/);
    expect(updateAgentCalls).toHaveLength(0);
  });
});

describe("AgentsCommands permissions", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    allAgents = [];
    createAgentCalls = [];
    updateAgentCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    transcriptPath = null;
    sessionTurnUsageSummaries.clear();
    instructionStates.clear();
  });

  it("sets a provider-runtime full-access profile on agent defaults", () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", "full-access", undefined, true, undefined, undefined, true);

      expect(payload).toMatchObject({
        action: "permissions",
        changed: true,
        agentId: "dev",
        after: { profile: "full-access" },
        defaults: { runtimePermissions: { profile: "full-access" } },
      });
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          defaults: { runtimePermissions: { profile: "full-access" } },
        },
      },
    ]);
  });

  it("can show the current provider-runtime permission profile without mutating", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", undefined, undefined, true);

      expect(payload).toMatchObject({
        action: "permissions",
        changed: false,
        agentId: "dev",
        profile: "full-access",
        runtimePermissions: { profile: "full-access" },
      });
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([]);
  });

  it("validates a permission payload before JSON strips optional heartbeat fields", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      heartbeat: {
        enabled: false,
        intervalMs: 1_800_000,
        model: undefined,
        accountId: undefined,
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = commands.permissions("dev", undefined, undefined, true);

      expect(agentPermissionsReturnSchema.safeParse(payload).success).toBe(true);
    } finally {
      console.log = originalLog;
    }
  });

  it("clears provider-runtime permissions from agent defaults", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", "none", undefined, true, undefined, undefined, true);

      expect(payload).toMatchObject({
        action: "permissions",
        changed: true,
        agentId: "dev",
        before: { profile: "full-access" },
        after: null,
        defaults: null,
      });
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: { defaults: null },
      },
    ]);
  });

  it("clears explicit runtime capabilities while preserving profile", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: {
        runtimePermissions: {
          profile: "bootstrap",
          capabilities: ["execute:executable:omni"],
        },
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = commands.permissions("dev", undefined, undefined, true, true, undefined, true);

      expect(payload).toMatchObject({
        action: "permissions",
        changed: true,
        agentId: "dev",
        before: {
          profile: "bootstrap",
          capabilities: [{ permission: "execute", objectType: "executable" }],
        },
        after: { profile: "bootstrap" },
        defaults: { runtimePermissions: { profile: "bootstrap" } },
      });
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: { defaults: { runtimePermissions: { profile: "bootstrap" } } },
      },
    ]);
  });

  it("rejects combining explicit runtime capabilities with clear-capabilities", () => {
    const commands = new AgentsCommands();

    expect(() => commands.permissions("dev", undefined, "execute:executable:omni", true, true)).toThrow(
      "Use either --capabilities or --clear-capabilities, not both",
    );
    expect(updateAgentCalls).toEqual([]);
  });

  it("rejects unknown runtime permission profiles", () => {
    const commands = new AgentsCommands();

    expect(() => commands.permissions("dev", "superuser", undefined, true)).toThrow(
      "Invalid runtime permission profile: superuser. Valid profiles: bootstrap, chat-only, explicit-only, full-access, none",
    );
    expect(updateAgentCalls).toEqual([]);
  });

  it("persists chat-only as an explicit sentinel without --execute", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", "chat-only", undefined, true);

      expect(payload).toMatchObject({
        action: "permissions",
        changed: true,
        agentId: "dev",
        before: { profile: "full-access" },
        after: { profile: "chat-only" },
        defaults: { runtimePermissions: { profile: "chat-only" } },
      });
      commands.permissions("dev", "chat-only");
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: { defaults: { runtimePermissions: { profile: "chat-only" } } },
      },
      {
        id: "dev",
        partial: { defaults: { runtimePermissions: { profile: "chat-only" } } },
      },
    ]);
    expect(logCalls.join("\n")).toContain("conversation only");
    expect(logCalls.join("\n")).not.toContain("Clear:");
  });

  it("requires --execute to leave explicit-only because that restores bootstrap authority", () => {
    currentAgent = {
      id: "cofre",
      cwd: "/tmp/cofre",
      defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["use:tool:Bash"] } },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      commands.permissions("cofre", "bootstrap", undefined, true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    expect((thrown as InstanceType<typeof ContractError>).exitCode).toBe(3);
    expect(updateAgentCalls).toEqual([]);
  });

  it("narrows to explicit-only without --execute when no new capability is added", () => {
    currentAgent = {
      id: "cofre",
      cwd: "/tmp/cofre",
      defaults: { runtimePermissions: { capabilities: ["use:tool:Bash", "read:crypto:*"] } },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.permissions("cofre", "explicit-only", undefined, true);
      expect(payload).toMatchObject({
        after: {
          profile: "explicit-only",
          capabilities: [
            { permission: "use", objectType: "tool", objectId: "Bash" },
            { permission: "read", objectType: "crypto", objectId: "*" },
          ],
        },
      });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toHaveLength(1);
  });

  it("requires --execute to leave chat-only because that restores bootstrap authority", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "chat-only" } },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      commands.permissions("dev", "none", undefined, true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    expect(contractError.envelope().error.plan).toMatchObject({
      beforeProfile: "chat-only",
      afterPresent: false,
      afterProfile: null,
    });
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("lists chat-only beside bootstrap and full-access on the read-only permissions form", () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", undefined, undefined, true);
      expect(payload).toMatchObject({
        chatOnlyCommand: "ravi agents permissions dev chat-only",
        resetToBootstrapCommand: "ravi agents permissions dev none",
      });
      commands.permissions("dev");
    } finally {
      console.log = originalLog;
    }

    const text = logCalls.join("\n");
    expect(text).toContain("Reception only:");
    expect(text).toContain("chat-only");
    expect(text).toContain("Reset to bootstrap:");
    expect(text).toContain("Recurring access:");
    expect(text).toContain("ravi permissions allow <profile> --to agent:dev");
    expect(text).not.toContain("Clear:");
  });

  it("does not claim live authorize after writing --capabilities defaults", () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      const payload = commands.permissions("dev", undefined, "mutate:pages:ship", false, undefined, undefined, true);
      expect(payload).toMatchObject({
        action: "permissions",
        changed: true,
        agentId: "dev",
        authorityLayer: "agent-defaults",
        effectiveOn: "next-issued-runtime-context",
        inspectCommand: "ravi permissions materialize --subject-type agent --subject-id dev --json",
        recurringAccessCommand:
          "ravi permissions allow <profile> --to agent:dev --capabilities <permission>:<objectType>:<objectId> --apply",
      });
      expect(agentPermissionsReturnSchema.safeParse(payload).success).toBe(true);
    } finally {
      console.log = originalLog;
    }

    const text = logCalls.join("\n");
    expect(text).toContain("Agent runtime defaults updated: dev -> custom + 1 explicit");
    expect(text).not.toContain("Runtime permissions set");
    expect(text).toContain("not a live authorize grant");
    expect(text).toContain("next issued runtime context snapshot");
    expect(text).toContain("ravi permissions allow <profile> --to agent:dev");
    expect(text).toContain("no_permission_provider_configured");
  });

  it("narrows a wildcard capability to an already-covered exact capability without --execute", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: {
        runtimePermissions: {
          profile: "bootstrap",
          capabilities: ["mutate:agents:*"],
        },
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};

    try {
      const payload = commands.permissions("dev", undefined, "mutate:agents:debounce", true);

      expect(payload).toMatchObject({
        changed: true,
        before: {
          profile: "bootstrap",
          capabilities: [{ permission: "mutate", objectType: "agents", objectId: "*" }],
        },
        after: {
          profile: "bootstrap",
          capabilities: [{ permission: "mutate", objectType: "agents", objectId: "debounce" }],
        },
      });
    } finally {
      console.log = originalLog;
    }

    expect(updateAgentCalls).toEqual([
      {
        id: "dev",
        partial: {
          defaults: {
            runtimePermissions: {
              profile: "bootstrap",
              capabilities: [{ permission: "mutate", objectType: "agents", objectId: "debounce" }],
            },
          },
        },
      },
    ]);
  });

  it("brakes expansion from an exact capability to a wildcard and reports the scoped change", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: {
        runtimePermissions: {
          profile: "bootstrap",
          capabilities: ["mutate:agents:debounce"],
        },
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;

    try {
      commands.permissions("dev", undefined, "mutate:agents:*", true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }

    expect(thrown).toBeInstanceOf(ContractError);
    expect(thrown).toMatchObject({
      code: "WRITE_REQUIRES_EXECUTE",
      exitCode: 3,
      op: "agents permissions",
    });
    expect((thrown as InstanceType<typeof ContractError>).envelope().error.plan).toEqual({
      agentId: "dev",
      beforePresent: true,
      beforeProfile: "bootstrap",
      beforeCapabilitiesCount: 1,
      afterPresent: true,
      afterProfile: "bootstrap",
      afterCapabilitiesCount: 1,
    });
    expect(updateAgentCalls).toHaveLength(0);
  });
});

describe("AgentsCommands model-broker", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev", defaults: { preserved: true } };
    updateAgentCalls = [];
  });

  it("sets and reads a public broker profile without secrets", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const changed = commands.modelBroker("dev", "hub", "profile_main", "false", undefined, true);
      expect(agentModelBrokerReturnSchema.parse(changed)).toMatchObject({
        action: "model-broker",
        changed: true,
        modelBroker: {
          brokerId: "hub",
          profileRef: "profile_main",
          required: false,
        },
      });
      expect(updateAgentCalls[0]?.partial).toEqual({
        defaults: {
          preserved: true,
          modelBroker: {
            brokerId: "hub",
            profileRef: "profile_main",
            required: false,
          },
        },
      });
      expect(commands.modelBroker("dev", undefined, undefined, undefined, undefined, true)).toMatchObject({
        changed: false,
        modelBroker: { brokerId: "hub", profileRef: "profile_main" },
      });
    } finally {
      console.log = originalLog;
    }
  });

  it("requires both public references for a new selection", () => {
    const commands = new AgentsCommands();
    expect(() => commands.modelBroker("dev", "hub", undefined, undefined, undefined, true)).toThrow(/Both --broker/);
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("reports the verified isolated provider during required-broker dry-run", () => {
    const commands = new AgentsCommands();
    let thrown: unknown;
    try {
      commands.modelBroker("dev", "hub", "profile_main", "true", undefined, true);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ContractError);
    expect(thrown).toMatchObject({
      code: "WRITE_REQUIRES_EXECUTE",
      exitCode: 3,
      op: "agents model-broker",
    });
    expect((thrown as InstanceType<typeof ContractError>).envelope().error.plan).toMatchObject({
      agentId: "dev",
      brokerId: "hub",
      brokerRequired: true,
      capableProviders: ["claude"],
    });
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("persists a required broker after isolated-provider preflight", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const changed = commands.modelBroker("dev", "hub", "profile_main", "true", undefined, true, true);
      expect(changed).toMatchObject({
        changed: true,
        modelBroker: {
          brokerId: "hub",
          profileRef: "profile_main",
          required: true,
        },
      });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toHaveLength(1);
  });
});

describe("AgentsCommands session", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    allAgents = [];
    createAgentCalls = [];
    updateAgentCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    transcriptPath = null;
    instructionStates.clear();
  });

  it("labels lifetime tokens separately from recent turn context", () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:main",
        name: "dev",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        providerSessionId: "provider-1",
        inputTokens: 82_000_000,
        outputTokens: 150_000,
        totalTokens: 82_150_000,
        contextTokens: 375_000,
        createdAt: 1000,
        updatedAt: 2000,
      },
    ];
    sessionTurnUsageSummaries.set("agent:dev:main", {
      lastTurn: {
        runId: "run_1",
        status: "complete",
        startedAt: 1000,
        completedAt: 90_000,
        durationMs: 89_000,
        inputTokens: 188_000,
        outputTokens: 120,
        cacheReadTokens: 187_000,
        cacheCreationTokens: 0,
        effectiveContextTokens: 375_000,
        costUsd: 1.23,
      },
      recent: {
        windowMs: 86_400_000,
        completeTurns: 34,
        inputTokensAvg: 170_000,
        outputTokensAvg: 300,
        effectiveContextTokensAvg: 293_000,
        effectiveContextTokensMax: 466_000,
        durationMsAvg: 101_000,
        costUsdTotal: 31.37,
      },
    });

    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      commands.session("dev");
    } finally {
      console.log = originalLog;
    }

    const output = logCalls.join("\n");
    expect(output).toContain("Lifetime tokens: 82,150,000");
    expect(output).toContain("Effective context: 375,000");
    expect(output).toContain("Last turn: context=375,000 input=188,000 cache=187,000 output=120 duration=1.5m");
    expect(output).toContain("Recent 24h: turns=34 avgContext=293,000 maxContext=466,000 avgInput=170,000 cost=$31.37");
    expect(output).not.toContain("Tokens: 82150000");
  });
});

describe("AgentsCommands debug --json", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    allAgents = [];
    createAgentCalls = [];
    updateAgentCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    transcriptPath = null;
    sessionTurnUsageSummaries.clear();
    instructionStates.clear();
  });

  it("prints raw JSON output for the selected session transcript", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "ravi-agents-debug-"));
    const transcriptFile = join(tempDir, "transcript.jsonl");
    transcriptPath = transcriptFile;
    resolvedSession = {
      sessionKey: "dev-main",
      name: "dev-main",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      providerSessionId: "provider-1",
      runtimeProvider: "codex",
      lastChannel: "whatsapp",
      lastTo: "5511999999999",
      inputTokens: 12,
      outputTokens: 34,
      totalTokens: 46,
      contextTokens: 8,
      compactionCount: 1,
      createdAt: 1000,
      updatedAt: 2000,
    };

    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          timestamp: "2026-03-13T00:00:00.000Z",
          type: "user",
          message: { content: "hello" },
        }),
        JSON.stringify({
          timestamp: "2026-03-13T00:00:01.000Z",
          type: "assistant",
          message: { content: [{ type: "text", text: "world" }] },
        }),
      ].join("\n"),
    );

    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      commands.debug("dev", "dev-main", "1", true);
    } finally {
      console.log = originalLog;
      rmSync(tempDir, { recursive: true, force: true });
    }

    expect(logCalls).toHaveLength(1);
    const payload = JSON.parse(logCalls[0] ?? "{}");
    expect(payload.session).toMatchObject({
      sessionKey: "dev-main",
      name: "dev-main",
      agentId: "dev",
      runtimeId: "provider-1",
      runtimeProvider: "codex",
    });
    expect(payload.transcript).toMatchObject({
      available: true,
      path: transcriptFile,
      totalEntries: 2,
      selectedEntries: 2,
    });
    expect(payload.entries).toHaveLength(2);
    expect(payload.entries[0]).toMatchObject({ type: "user" });
    expect(payload.entries[1]).toMatchObject({ type: "assistant" });
  });

  it("prints a JSON error payload when the session does not exist", () => {
    sessionsByAgent = [
      {
        sessionKey: "dev-main",
        name: "dev-main",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];

    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      commands.debug("dev", "missing-session", undefined, true);
    } finally {
      console.log = originalLog;
    }

    expect(logCalls).toHaveLength(1);
    const payload = JSON.parse(logCalls[0] ?? "{}");
    expect(payload.error).toBe("No session found: missing-session");
    expect(payload.agentId).toBe("dev");
    expect(payload.availableSessions).toEqual(["dev-main"]);
  });
});

describe("AgentsCommands sync-instructions --json", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    allAgents = [
      { id: "legacy", cwd: "/tmp/legacy" },
      { id: "canonical", cwd: "/tmp/canonical" },
      { id: "missing", cwd: "/tmp/missing" },
      { id: "divergent", cwd: "/tmp/divergent" },
    ];
    createAgentCalls = [];
    updateAgentCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    transcriptPath = null;
    instructionStates.clear();
    instructionStates.set("/tmp/legacy", "legacy-claude-canonical");
    instructionStates.set("/tmp/canonical", "agents-canonical");
    instructionStates.set("/tmp/missing", "missing-both");
    instructionStates.set("/tmp/divergent", "divergent-custom-both");
  });

  it("reports migrated, canonical, and missing workspaces", () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      commands.syncInstructions(undefined, false, true);
    } finally {
      console.log = originalLog;
    }

    expect(logCalls).toHaveLength(1);
    const payload = JSON.parse(logCalls[0] ?? "{}");
    expect(payload).toMatchObject({
      total: 4,
      migrated: 1,
      alreadyCanonical: 1,
      missing: 1,
      manualReview: 1,
      incomplete: 0,
    });
  });

  it("can materialize missing workspaces into AGENTS-first state", () => {
    const commands = new AgentsCommands();
    const logCalls: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      logCalls.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      commands.syncInstructions(undefined, true, true);
    } finally {
      console.log = originalLog;
    }

    expect(logCalls).toHaveLength(1);
    const payload = JSON.parse(logCalls[0] ?? "{}");
    expect(payload).toMatchObject({
      total: 4,
      migrated: 2,
      alreadyCanonical: 1,
      missing: 0,
      manualReview: 1,
      incomplete: 0,
    });
  });
});
describe("agents agent-first contract", () => {
  beforeEach(() => {
    currentAgent = { id: "dev", cwd: "/tmp/dev" };
    allAgents = [
      { id: "dev", cwd: "/tmp/dev" },
      { id: "vendas", cwd: "/tmp/vendas" },
    ];
    createAgentCalls = [];
    updateAgentCalls = [];
    deleteAgentCalls = [];
    deleteAgentResult = true;
    deleteSessionCalls = [];
    natsEmitCalls = [];
    resolvedSession = null;
    mainSession = null;
    sessionsByAgent = [];
    presetsById = {};
  });

  it("emits AGENT_NOT_FOUND envelope with suggestions on --json (exit 1)", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      commands.show("vendass", true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("agents show");
    expect(envelope.error.code).toBe("AGENT_NOT_FOUND");
    expect(envelope.error.suggestions).toContain("vendas");
    expect((envelope.error.suggestions as string[]).length).toBeLessThanOrEqual(3);
  });

  it("minimizes the agents delete dry-run to identity and presence flags", () => {
    currentAgent = {
      id: "dev",
      cwd: "C:/sentinel/private/file-9P3X.txt",
      name: "PRIVATE_MESSAGE_8K2R",
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      commands.delete("dev", true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("agents delete");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.dryRun).toBe(true);
    expect(envelope.error.plan).toEqual({
      agentId: "dev",
      cwdPresent: true,
      namePresent: true,
    });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("C:/sentinel/private/file-9P3X.txt");
    expect(JSON.stringify(envelope.error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(deleteAgentCalls).toHaveLength(0);
  });

  it("deletes the agent when --execute is passed", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.delete("dev", true, true);
      expect(payload).toMatchObject({ action: "delete", changed: true, agentId: "dev" });
    } finally {
      console.log = originalLog;
    }
    expect(deleteAgentCalls).toEqual(["dev"]);
  });

  it("minimizes agents reset all to the session count", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:main",
        name: "PRIVATE_MESSAGE_8K2R",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      await commands.reset("dev", "all", true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("agents reset");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.plan).toEqual({ agentId: "dev", target: "all", count: 1 });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(deleteSessionCalls).toHaveLength(0);
  });

  it("minimizes a single-session reset to its allowed identifiers", async () => {
    resolvedSession = {
      sessionKey: "agent:dev:main",
      name: "PRIVATE_MESSAGE_8K2R",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      createdAt: 1,
      updatedAt: 1,
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      await commands.reset("dev", "session-alias", true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    expect(contractError.envelope().error.plan).toEqual({
      agentId: "dev",
      target: "session-alias",
      sessionKey: "agent:dev:main",
    });
    expect(JSON.stringify(contractError.envelope().error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(deleteSessionCalls).toHaveLength(0);
  });

  it("blocks a single-session reset before abort emission or session deletion", async () => {
    resolvedSession = {
      sessionKey: "agent:dev:main",
      name: "dev-main",
      agentId: "dev",
      agentCwd: "/tmp/dev",
      createdAt: 1,
      updatedAt: 1,
    };
    const sessionBefore = { ...resolvedSession };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      await commands.reset("dev", "dev-main", true, undefined);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }

    expect(thrown).toBeInstanceOf(ContractError);
    expect(thrown).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3, op: "agents reset" });
    expect(natsEmitCalls).toHaveLength(0);
    expect(deleteSessionCalls).toHaveLength(0);
    expect(resolvedSession).toEqual(sessionBefore);
  });

  it("resets all sessions when --execute is passed", async () => {
    sessionsByAgent = [
      {
        sessionKey: "agent:dev:main",
        name: "dev-main",
        agentId: "dev",
        agentCwd: "/tmp/dev",
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = await commands.reset("dev", "all", true, true);
      expect(payload).toMatchObject({ action: "reset", changed: true, target: "all", count: 1 });
    } finally {
      console.log = originalLog;
    }
    expect(deleteSessionCalls).toEqual(["agent:dev:main"]);
  });

  it("minimizes an authority-expansion plan to profiles and capability counts", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: {
        runtimePermissions: {
          profile: "bootstrap",
          capabilities: ["execute:provider:PRIVATE_MESSAGE_8K2R"],
        },
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    let thrown: unknown;
    try {
      commands.permissions("dev", "full-access", undefined, true);
    } catch (error) {
      thrown = error;
    } finally {
      console.log = originalLog;
    }
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(3);
    const envelope = contractError.envelope();
    expect(envelope.op).toBe("agents permissions");
    expect(envelope.error.code).toBe("WRITE_REQUIRES_EXECUTE");
    expect(envelope.error.plan).toEqual({
      agentId: "dev",
      beforePresent: true,
      beforeProfile: "bootstrap",
      beforeCapabilitiesCount: 1,
      afterPresent: true,
      afterProfile: "full-access",
      afterCapabilitiesCount: 1,
    });
    expect(JSON.stringify(envelope.error.plan)).not.toContain("PRIVATE_MESSAGE_8K2R");
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("applies a full-access to none authority reduction without --execute", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.permissions("dev", "none", undefined, true);
      expect(payload).toMatchObject({ changed: true, before: { profile: "full-access" }, after: null });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([{ id: "dev", partial: { defaults: null } }]);
  });

  it("removes explicit capabilities without --execute", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: {
        runtimePermissions: { profile: "bootstrap", capabilities: ["execute:executable:omni"] },
      },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.permissions("dev", undefined, undefined, true, true);
      expect(payload).toMatchObject({ changed: true, after: { profile: "bootstrap" } });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([
      { id: "dev", partial: { defaults: { runtimePermissions: { profile: "bootstrap" } } } },
    ]);
  });

  it("allows a no-op permissions request without --execute", () => {
    currentAgent = {
      id: "dev",
      cwd: "/tmp/dev",
      defaults: { runtimePermissions: { profile: "full-access" } },
    };
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.permissions("dev", "full-access", undefined, true);
      expect(payload).toMatchObject({
        changed: true,
        before: { profile: "full-access" },
        after: { profile: "full-access" },
      });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toEqual([
      { id: "dev", partial: { defaults: { runtimePermissions: { profile: "full-access" } } } },
    ]);
  });

  it("keeps the read-only permissions form unbraked (no --execute needed)", () => {
    const commands = new AgentsCommands();
    const originalLog = console.log;
    console.log = () => {};
    try {
      const payload = commands.permissions("dev", undefined, undefined, true);
      expect(payload).toMatchObject({ action: "permissions", changed: false, agentId: "dev" });
    } finally {
      console.log = originalLog;
    }
    expect(updateAgentCalls).toHaveLength(0);
  });

  it("supports --fields compact mode on agents list", () => {
    const commands = new AgentsCommands();
    const logs: string[] = [];
    const originalLog = console.log;
    console.log = (value?: unknown) => {
      if (typeof value === "string") logs.push(value);
    };
    try {
      commands.list(true, undefined, undefined, undefined, "id,cwd");
    } finally {
      console.log = originalLog;
    }
    const payload = JSON.parse(logs.join("\n"));
    expect(payload.items).toHaveLength(2);
    expect(Object.keys(payload.items[0]).sort()).toEqual(["cwd", "id"]);
  });
});

afterAll(() => mock.restore());
