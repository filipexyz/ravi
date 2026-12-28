import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import {
  getOrCreateSession,
  getSession,
  setSessionEphemeral,
  updateProviderSession,
  updateSessionRuntimeProviderOverride,
} from "../router/sessions.js";
import { dbSetSetting } from "../router/router-db.js";
import { RUNTIME_DEFAULT_PROVIDER_SETTING } from "./runtime-defaults.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { configStore } from "../config-store.js";
import { resolveRuntimeSession, restartDestinationMatches } from "./session-resolver.js";
import { registerRuntimeProvider, unregisterRuntimeProvider } from "./provider-registry.js";
import type { RuntimeCapabilities, SessionRuntimeProvider } from "./types.js";

const SESSION_KEY = "agent:main:dm:resolver";
const SESSION_NAME = "main-dm-resolver";
const FILE_BACKED_PROVIDER = "file-backed-test";

let stateDir: string | null = null;

function createFileBackedProviderCapabilities(): RuntimeCapabilities {
  return {
    runtimeControl: { supported: false, operations: [] },
    dynamicTools: { mode: "none" },
    execution: { mode: "subprocess-rpc" },
    sessionState: { mode: "file-backed", requiresCwdMatch: true },
    usage: { semantics: "terminal-event" },
    tools: {
      permissionMode: "provider-native",
      accessRequirement: "tool_and_executable",
      supportsParallelCalls: false,
    },
    systemPrompt: { mode: "append" },
    terminalEvents: { guarantee: "adapter" },
    skillVisibility: { availability: "none", loadedState: "none" },
    supportsSessionResume: true,
    supportsSessionFork: false,
    supportsPartialText: true,
    supportsToolHooks: false,
    supportsPlugins: false,
    supportsMcpServers: false,
    supportsRemoteSpawn: false,
  };
}

function registerFileBackedProvider(): void {
  registerRuntimeProvider(
    FILE_BACKED_PROVIDER,
    (): SessionRuntimeProvider => ({
      id: FILE_BACKED_PROVIDER,
      getCapabilities: createFileBackedProviderCapabilities,
      startSession: () => ({
        provider: FILE_BACKED_PROVIDER,
        events: (async function* () {})(),
        interrupt: async () => {},
      }),
    }),
  );
}

describe("runtime session resolver", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-session-resolver-");
    configStore.refresh();
  });

  afterEach(async () => {
    unregisterRuntimeProvider(FILE_BACKED_PROVIDER);
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  // B24 (Codex 80a90e0): the last selection of the start's agent. A released paused input carries the agent it was
  // accepted for in its target; with another agent on the session now, the selection refuses (retryable, nothing ran)
  // instead of choosing the current one.
  it.each(["main", "other-agent"])(
    "selects a released paused input's agent only when the session runs it (%s)",
    async (current) => {
      const { recoveryTarget } = await import("./message-types.js");
      const { RecoveryTargetChanged } = await import("./start-admission.js");
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
      if (current !== "main") {
        const { getDb } = await import("../router/router-db.js");
        getDb().query("UPDATE sessions SET agent_id=? WHERE session_key=?").run(current, SESSION_KEY);
      }
      const resolve = () =>
        resolveRuntimeSession({
          sessionName: SESSION_NAME,
          prompt: { prompt: "paused", [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt, agentId: "main" } },
          defaultRuntimeProviderId: "codex",
        });
      if (current === "main") expect(resolve()?.agentId).toBe("main");
      else expect(resolve).toThrow(RecoveryTargetChanged);
    },
  );

  // COR-N1 (Sonnet b3b94e5): a prompt that names its agent was accepted for that agent and runs as it; its release
  // is checked against that agent, not the session's, and another target agent is still refused.
  it.each([
    ["other-agent", true],
    ["main", false],
  ] as const)(
    "checks a released input that names its agent against that agent (target %s)",
    async (targetAgent, passes) => {
      const { recoveryTarget } = await import("./message-types.js");
      const { RecoveryTargetChanged } = await import("./start-admission.js");
      const { createdAt } = getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
      // Both agents exist: only the bound agent decides (a removed one is refused, B24 of b3b94e5).
      configStore.refresh();
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue({
        ...config,
        agents: {
          ...config.agents,
          main: { id: "main", cwd: stateDir ?? "/tmp" },
          "other-agent": { id: "other-agent", cwd: stateDir ?? "/tmp" },
        },
      });
      const resolve = () =>
        resolveRuntimeSession({
          sessionName: SESSION_NAME,
          prompt: {
            prompt: "paused",
            _agentId: "other-agent",
            [recoveryTarget]: { sessionKey: SESSION_KEY, createdAt, agentId: targetAgent },
          },
          defaultRuntimeProviderId: "codex",
        });
      try {
        if (passes) expect(resolve).not.toThrow();
        else expect(resolve).toThrow(RecoveryTargetChanged);
      } finally {
        configured.mockRestore();
      }
    },
  );

  // SEG-N1 of 52cfd84: a thread child opened to run as its chosen agent runs as it whatever agent the prompt names.
  // A released input there is recorded for, and checked against, the chosen agent: a target naming the prompt's agent
  // is refused, and the chosen one passes.
  it.each([
    ["main", false],
    ["reviewer", true],
  ] as const)(
    "checks a released input of a thread child against the child's chosen agent (target %s)",
    async (targetAgent, passes) => {
      const { recoveryTarget } = await import("./message-types.js");
      const { RecoveryTargetChanged } = await import("./start-admission.js");
      const { getDb } = await import("../router/router-db.js");
      const { runThreadMutation } = await import("../threads/schema-fence.js");
      const childKey = "agent:reviewer:slack:dm:D1:thread:111";
      const childName = "reviewer-thread-111";
      const { createdAt } = getOrCreateSession(childKey, "reviewer", stateDir ?? "/tmp", { name: childName });
      runThreadMutation(
        getDb(),
        `INSERT INTO slack_thread_lifecycle (request_id, source, status, parent_session_key, parent_session_name,
           account_id, instance_id, platform_chat_id, initial_prompt, child_session_key, child_agent_id, created_at,
           updated_at)
         VALUES ('req-seg-n1', 'action', 'open', 'agent:main:main', 'main', 'ravi-slack', 'ravi-slack', 'D1', 'review',
           ?, 'reviewer', ?, ?)`,
        childKey,
        Date.now(),
        Date.now(),
      );
      configStore.refresh();
      const config = configStore.getConfig();
      const configured = spyOn(configStore, "getConfig").mockReturnValue({
        ...config,
        agents: {
          ...config.agents,
          main: { id: "main", cwd: stateDir ?? "/tmp" },
          reviewer: { id: "reviewer", cwd: stateDir ?? "/tmp" },
        },
      });
      const prompt = {
        prompt: "paused",
        _agentId: "main",
        [recoveryTarget]: { sessionKey: childKey, createdAt, agentId: targetAgent },
      };
      const resolve = () =>
        resolveRuntimeSession({ sessionName: childName, prompt, defaultRuntimeProviderId: "codex" });
      try {
        if (passes) expect(resolve()?.agentId).toBe("reviewer");
        else expect(resolve).toThrow(RecoveryTargetChanged);
      } finally {
        configured.mockRestore();
      }
    },
  );

  it("resumes stored provider state for the same runtime provider", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    updateProviderSession(SESSION_KEY, "codex", "provider-existing", {
      runtimeSessionParams: { sessionId: "provider-existing" },
      runtimeSessionDisplayId: "provider-existing",
    });

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "Qual o melhor pro nosso cenário?" },
      defaultRuntimeProviderId: "codex",
    });

    expect(resolved?.storedProviderSessionId).toBe("provider-existing");
    expect(resolved?.canResumeStoredSession).toBe(true);
    expect(resolved?.resumeDecision).toMatchObject({
      hadStoredProviderSessionId: true,
      requestedRuntimeProvider: "codex",
      supportsSessionResume: true,
      providerMatches: true,
      canResume: true,
      reason: "resuming",
      staleCleared: false,
    });
  });

  it("resumes last-used provider when agent or global default differs", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    updateProviderSession(SESSION_KEY, "codex", "provider-existing", {
      runtimeSessionDisplayId: "provider-existing",
    });
    dbSetSetting(RUNTIME_DEFAULT_PROVIDER_SETTING, "claude");
    configStore.refresh();

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "continue after daemon restart" },
      defaultRuntimeProviderId: "claude",
    });

    expect(resolved?.runtimeProviderId).toBe("codex");
    expect(resolved?.storedProviderSessionId).toBe("provider-existing");
    expect(resolved?.canResumeStoredSession).toBe(true);
    expect(resolved?.resumeDecision).toMatchObject({
      hadStoredProviderSessionId: true,
      requestedRuntimeProvider: "codex",
      storedRuntimeProvider: "codex",
      providerMatches: true,
      canResume: true,
      reason: "resuming",
      staleCleared: false,
    });
    expect(getSession(SESSION_KEY)?.providerSessionId).toBe("provider-existing");
  });

  it("does not treat a leftover Claude id as last-used when runtimeProvider is unset", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", {
      name: SESSION_NAME,
      sdkSessionId: "legacy-claude-session",
    });
    dbSetSetting(RUNTIME_DEFAULT_PROVIDER_SETTING, "codex");
    configStore.refresh();

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "hello after agent default moved to Codex" },
      defaultRuntimeProviderId: "codex",
    });

    expect(resolved?.runtimeProviderId).toBe("codex");
    expect(resolved?.storedProviderSessionId).toBe("legacy-claude-session");
    expect(resolved?.canResumeStoredSession).toBe(false);
    expect(resolved?.resumeDecision).toMatchObject({
      hadStoredProviderSessionId: true,
      storedRuntimeProvider: "claude",
      requestedRuntimeProvider: "codex",
      providerMatches: false,
      canResume: false,
      reason: "provider_mismatch",
      staleCleared: false,
    });
    expect(getSession(SESSION_KEY)?.sdkSessionId).toBe("legacy-claude-session");
  });

  it("refuses a restart snapshot with no captured agent even when the key still exists", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    configStore.refresh();
    expect(() =>
      resolveRuntimeSession({
        sessionName: SESSION_NAME,
        prompt: {
          prompt: "restart without an owner",
          _daemonRestartResume: { restartEpoch: "epoch-1", sessionKey: SESSION_KEY, runtimeProvider: "codex" },
        },
        defaultRuntimeProviderId: "claude",
      }),
    ).toThrow("Restart destination changed before runtime launch");
  });

  it("uses the restart-snapshot provider when last-used is missing", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    dbSetSetting(RUNTIME_DEFAULT_PROVIDER_SETTING, "claude");
    configStore.refresh();

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: {
        prompt: "[System] Daemon reiniciou (test). Continue de onde parou.",
        _daemonRestartResume: {
          restartEpoch: "epoch-1",
          sessionKey: SESSION_KEY,
          destinationAgentId: "main",
          runtimeProvider: "codex",
        },
      },
      defaultRuntimeProviderId: "claude",
    });

    expect(resolved?.runtimeProviderId).toBe("codex");
    expect(resolved?.resumeDecision).toMatchObject({
      requestedRuntimeProvider: "codex",
      reason: "missing_provider_session",
      staleCleared: false,
    });
  });

  it("clears stale provider state only for an explicit runtime provider mismatch", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    updateProviderSession(SESSION_KEY, "codex", "provider-existing");
    updateSessionRuntimeProviderOverride(SESSION_KEY, "claude");

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "fresh start" },
      defaultRuntimeProviderId: "codex",
    });

    expect(resolved?.runtimeProviderId).toBe("claude");
    expect(resolved?.storedProviderSessionId).toBeUndefined();
    expect(resolved?.canResumeStoredSession).toBe(false);
    expect(resolved?.resumeDecision).toMatchObject({
      hadStoredProviderSessionId: true,
      requestedRuntimeProvider: "claude",
      providerMatches: false,
      canResume: false,
      reason: "provider_mismatch",
      staleCleared: true,
    });
    expect(getSession(SESSION_KEY)?.providerSessionId).toBeUndefined();
  });

  it("uses a stored runtime.defaultProvider before the hardcoded default", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    dbSetSetting(RUNTIME_DEFAULT_PROVIDER_SETTING, "claude");
    configStore.refresh();

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "use stored provider default" },
      defaultRuntimeProviderId: "codex",
    });

    expect(resolved?.runtimeProviderId).toBe("claude");
  });

  it("uses session runtime provider override before agent/default provider", () => {
    getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    updateSessionRuntimeProviderOverride(SESSION_KEY, "claude");

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "use session provider override" },
      defaultRuntimeProviderId: "codex",
    });

    expect(resolved?.runtimeProviderId).toBe("claude");
    expect(resolved?.resumeDecision).toMatchObject({
      requestedRuntimeProvider: "claude",
      reason: "missing_provider_session",
    });
  });

  it("resumes file-backed provider state only when the file exists and cwd matches", () => {
    registerFileBackedProvider();
    const cwd = stateDir ?? "/tmp";
    const sessionFile = join(cwd, "provider-session.json");
    writeFileSync(sessionFile, "{}");

    getOrCreateSession(SESSION_KEY, "main", cwd, { name: SESSION_NAME });
    updateProviderSession(SESSION_KEY, FILE_BACKED_PROVIDER, "file-backed-session", {
      runtimeSessionParams: {
        sessionFile,
        cwd,
      },
      runtimeSessionDisplayId: "file-backed-session",
    });

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "resume file-backed provider" },
      defaultRuntimeProviderId: FILE_BACKED_PROVIDER,
    });

    expect(resolved?.storedProviderSessionId).toBe("file-backed-session");
    expect(resolved?.canResumeStoredSession).toBe(true);
    expect(resolved?.resumeDecision).toMatchObject({
      providerMatches: true,
      sessionStateValid: true,
      canResume: true,
      reason: "resuming",
      staleCleared: false,
    });
  });

  it("clears stale file-backed provider state when the session file is missing", () => {
    registerFileBackedProvider();
    const cwd = stateDir ?? "/tmp";

    getOrCreateSession(SESSION_KEY, "main", cwd, { name: SESSION_NAME });
    updateProviderSession(SESSION_KEY, FILE_BACKED_PROVIDER, "missing-file-session", {
      runtimeSessionParams: {
        sessionFile: join(cwd, "missing-provider-session.json"),
        cwd,
      },
      runtimeSessionDisplayId: "missing-file-session",
    });

    const resolved = resolveRuntimeSession({
      sessionName: SESSION_NAME,
      prompt: { prompt: "do not resume stale file" },
      defaultRuntimeProviderId: FILE_BACKED_PROVIDER,
    });

    expect(resolved?.storedProviderSessionId).toBeUndefined();
    expect(resolved?.canResumeStoredSession).toBe(false);
    expect(resolved?.resumeDecision).toMatchObject({
      providerMatches: true,
      sessionStateValid: false,
      sessionStateInvalidReason: "session_file_missing",
      canResume: false,
      reason: "session_state_invalid",
      staleCleared: true,
    });
    expect(getSession(SESSION_KEY)?.providerSessionId).toBeUndefined();
  });
});

describe("restart destination", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-restart-destination-");
    configStore.refresh();
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const resume = {
    prompt: "continue",
    _daemonRestartResume: { restartEpoch: "update_test", sessionKey: SESSION_KEY, destinationAgentId: "main" },
  };

  it("admits a replay only while the live row and the routing snapshot both name its executor", () => {
    const cwd = stateDir ?? "/tmp";
    const owned = getOrCreateSession(SESSION_KEY, "main", cwd, { name: SESSION_NAME });
    expect(restartDestinationMatches(SESSION_NAME, resume)).toBe(true);
    // A snapshot taken before an await that already names another agent refuses the replay.
    expect(restartDestinationMatches(SESSION_NAME, resume, { ...owned, agentId: "dev" })).toBe(false);
    getOrCreateSession(SESSION_KEY, "dev", cwd);
    // The live row moved to another agent: a stale snapshot naming the executor is not enough.
    expect(restartDestinationMatches(SESSION_NAME, resume, owned)).toBe(false);
    expect(restartDestinationMatches(SESSION_NAME, resume)).toBe(false);
  });

  it("refuses a replay into an expired ephemeral session, even from a snapshot taken before expiry", () => {
    const owned = getOrCreateSession(SESSION_KEY, "main", stateDir ?? "/tmp", { name: SESSION_NAME });
    setSessionEphemeral(SESSION_KEY, -1);
    expect(restartDestinationMatches(SESSION_NAME, resume, owned)).toBe(false);
    expect(restartDestinationMatches(SESSION_NAME, resume)).toBe(false);
  });
});
