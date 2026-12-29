import { bootstrapBinding, CancelledBootstrapInput, type RuntimeLaunchPrompt } from "./message-types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { RESTART_TURN_AUTHORITY_METADATA_KEY } from "./daemon-restart-resume.js";
import { createRuntimeBootEpoch, createRuntimeTurnAttempt, getRuntimeTurnAttempt } from "./crash-recovery-store.js";
import type { RuntimeCrashRecoveryStartTurnAttemptInput } from "./crash-recovery.js";
import { judgeRestartInterruptedAttempt, RESTART_RESUME_ATTEMPT_METADATA_KEY } from "./restart-turn-recovery.js";
import { getOrCreateSession, type AgentConfig, type SessionEntry } from "../router/index.js";
import * as appHooks from "../apps/hooks/tool-before.js";
import {
  type ContextRecord,
  dbDeleteContext,
  dbUpdateAgent,
  dbUpdateContextCapabilities,
} from "../router/router-db.js";
import { getSessionTurn } from "../session-trace/session-trace-db.js";
import { saveMessage } from "../db.js";
import { listSessionEventsForTest } from "../test/session-trace-events.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeMessageTarget } from "./host-session.js";
import { authorizePiToolCall, createPiApprovalHandler } from "./pi-tool-permissions.js";
import { installCrashRecoveryApprovalFences } from "./runtime-request-builder.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";
import { createRuntimeContext, revokeRuntimeContext } from "./context-registry.js";
import { createRaviNativeMcpServer, RAVI_NATIVE_TOOL_NAMES } from "./native-tools.js";
import { buildRuntimeStartRequest } from "./runtime-request-builder.js";
import {
  attachMcpServer,
  createMcpServer,
  recordMcpServerProbe,
  setMcpConfigChangedEmitterForTests,
} from "../mcp/registry-db.js";
import {
  claimRuntimeModelBrokerPlan,
  planRuntimeModelBrokerRoute,
  readRuntimeModelBrokerPlan,
} from "./model-broker-planning.js";
import { registerModelBroker, unregisterModelBroker } from "./model-broker-registry.js";
import type { ModelBrokerAttemptFeedback, ModelBrokerResolveRequest } from "./model-broker.js";
import type {
  RuntimeCapabilities,
  RuntimeHostServices,
  RuntimeSessionHandle,
  SessionRuntimeProvider,
} from "./types.js";

function createHostServices(overrides: Partial<RuntimeHostServices> = {}): RuntimeHostServices {
  return {
    authorizeCapability: async () => ({ allowed: true, inherited: false }),
    authorizeCommandExecution: async () => ({ approved: true }),
    authorizeToolUse: async () => ({ approved: true }),
    requestUserInput: async () => ({ approved: true }),
    listDynamicTools: () => [],
    listNativeDynamicTools: () => [],
    executeDynamicTool: async () => ({ success: true, contentItems: [] }),
    ...overrides,
  };
}

function coordinatorWithMarker(
  marker: (attemptId: string, input: { attemptId: string; startedTool?: true; materializedOutput?: true }) => void,
): Pick<RuntimeCrashRecoveryCoordinator, "markTurnAttemptSafety"> {
  return {
    markTurnAttemptSafety: ((input: { attemptId: string; startedTool?: true; materializedOutput?: true }) => {
      marker(input.attemptId, input);
      return undefined;
    }) as unknown as RuntimeCrashRecoveryCoordinator["markTurnAttemptSafety"],
  };
}

describe("runtime request crash recovery approval fences", () => {
  it("marks the attempt durably before the Pi tool gate answers allow (turnLiveness toolGate)", async () => {
    // Pi's permission extension asks the host on agent-level beforeToolCall for every tool; the turn
    // watchdog re-runs a silent Pi turn only because this marker lands before any tool may run.
    const order: string[] = [];
    const hostServices = createHostServices({
      authorizeToolUse: mock(async () => {
        order.push("authorize-tool");
        return { approved: true };
      }),
      authorizeCommandExecution: mock(async () => {
        order.push("authorize-command");
        return { approved: true };
      }),
    });
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession: { currentCrashRecoveryAttemptId: "attempt-pi", currentTurnToolStarted: false },
      crashRecovery: coordinatorWithMarker((attemptId, input) => {
        if (input.startedTool) order.push(`marked:${attemptId}`);
      }),
    });
    // The same canUseTool shape the request builder hands to Pi.
    const canUseTool = async (toolName: string, input: Record<string, unknown>) => {
      const result = await hostServices.authorizeToolUse({ toolName, input });
      return result.approved
        ? { behavior: "allow" as const, updatedInput: input }
        : { behavior: "deny" as const, reason: result.reason ?? "denied" };
    };

    const decision = await authorizePiToolCall(
      "bash",
      { command: "ls" },
      { canUseTool, approveRuntimeRequest: createPiApprovalHandler(hostServices) },
    );
    order.push(decision.allowed ? "allow" : "deny");

    expect(order.indexOf("marked:attempt-pi")).toBeGreaterThan(-1);
    expect(order.indexOf("marked:attempt-pi")).toBeLessThan(order.indexOf("allow"));
    expect(order.at(-1)).toBe("allow");
  });

  it("mutates the host services object captured by Codex-style approval and user-input closures", async () => {
    const order: string[] = [];
    const hostServices = createHostServices({
      authorizeCommandExecution: mock(async () => {
        order.push("authorize-command");
        return { approved: true };
      }),
      authorizeToolUse: mock(async () => {
        order.push("authorize-tool");
        return { approved: true, updatedInput: { path: "safe" } };
      }),
      requestUserInput: mock(async (request) => {
        request.beforeExternalApproval?.();
        order.push("request-user-input");
        return { approved: true, answers: { choice: "A" } };
      }),
    });
    // Codex prepareSession creates a closure before the builder installs the
    // fences. It reads the same hostServices object when approval is requested.
    const capturedCommandApproval = () => hostServices.authorizeCommandExecution({ command: "bun test" });
    const capturedToolApproval = () => hostServices.authorizeToolUse({ toolName: "Edit" });
    const capturedUserInput = () =>
      hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] });
    const streamingSession = { currentCrashRecoveryAttemptId: "attempt-a", currentTurnToolStarted: false };

    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker((attemptId, input) =>
        order.push(input.materializedOutput ? `output-marker:${attemptId}` : `tool-marker:${attemptId}`),
      ),
    });

    await expect(capturedCommandApproval()).resolves.toEqual({ approved: true });
    await expect(capturedToolApproval()).resolves.toEqual({
      approved: true,
      updatedInput: { path: "safe" },
    });
    await expect(capturedUserInput()).resolves.toEqual({ approved: true, answers: { choice: "A" } });
    expect(order).toEqual([
      "authorize-command",
      "tool-marker:attempt-a",
      "authorize-tool",
      "tool-marker:attempt-a",
      "output-marker:attempt-a",
      "request-user-input",
    ]);
    expect(streamingSession.currentTurnToolStarted).toBe(true);
  });

  it("announces one approval wait per authorization call and always closes it", async () => {
    const waits: string[] = [];
    const hostServices = createHostServices({
      authorizeCommandExecution: mock(async (request) => {
        // Tool, then executable: two cards from one authorization call.
        request.beforeExternalApproval?.();
        request.beforeExternalApproval?.();
        waits.push("waiting");
        return { approved: false, reason: "Timeout" };
      }),
      authorizeCapability: mock(async (request) => {
        request.beforeExternalApproval?.();
        throw new Error("boom");
      }),
      authorizeToolUse: mock(async () => ({ approved: true })),
    });
    const streamingSession = {
      currentCrashRecoveryAttemptId: "attempt-a",
      currentTurnToolStarted: false,
      externalApprovalWait: {
        begin: () => waits.push("begin"),
        end: () => waits.push("end"),
      },
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(() => {}),
    });

    await hostServices.authorizeCommandExecution({ command: "curl example.com" });
    await expect(
      hostServices.authorizeCapability({ permission: "execute", objectType: "group", objectId: "daemon" }),
    ).rejects.toThrow("boom");
    // No card, no wait.
    await hostServices.authorizeToolUse({ toolName: "Edit" });
    expect(waits).toEqual(["begin", "waiting", "end", "begin", "end"]);
  });

  it("denies user input before marking or externalizing when no durable attempt is bound", async () => {
    const requestUserInput = mock(async () => ({ approved: true }));
    const markSafety = mock(() => {});
    const hostServices = createHostServices({ requestUserInput });
    const streamingSession = { currentCrashRecoveryAttemptId: undefined, currentTurnToolStarted: false };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(markSafety),
    });

    await expect(
      hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] }),
    ).resolves.toEqual({
      approved: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(markSafety).not.toHaveBeenCalled();
    expect(requestUserInput).not.toHaveBeenCalled();
  });

  it("does not externalize user input when the materialized-output marker fails", async () => {
    let externalized = false;
    const requestUserInput = mock(async (request: Parameters<RuntimeHostServices["requestUserInput"]>[0]) => {
      request.beforeExternalApproval?.();
      externalized = true;
      return { approved: true };
    });
    const hostServices = createHostServices({ requestUserInput });
    const streamingSession = {
      currentCrashRecoveryAttemptId: "attempt-user-input-marker-failure",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(() => {
        throw new Error("output marker unavailable");
      }),
    });

    await expect(
      hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] }),
    ).rejects.toThrow("output marker unavailable");
    expect(requestUserInput).toHaveBeenCalledTimes(1);
    expect(externalized).toBe(false);
  });

  it("denies user input when ownership disappears while persisting its output marker", async () => {
    let externalized = false;
    const requestUserInput = mock(async (request: Parameters<RuntimeHostServices["requestUserInput"]>[0]) => {
      request.beforeExternalApproval?.();
      externalized = true;
      return { approved: true };
    });
    const hostServices = createHostServices({ requestUserInput });
    const streamingSession: { currentCrashRecoveryAttemptId?: string; currentTurnToolStarted?: boolean } = {
      currentCrashRecoveryAttemptId: "attempt-user-input-marker-race",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(() => {
        streamingSession.currentCrashRecoveryAttemptId = undefined;
      }),
    });

    await expect(
      hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] }),
    ).resolves.toEqual({
      approved: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(requestUserInput).toHaveBeenCalledTimes(1);
    expect(externalized).toBe(false);
  });

  it("denies a user-input result when ownership disappears while awaiting the external response", async () => {
    let resolveUserInput!: (result: { approved: boolean; answers: { choice: string } }) => void;
    let signalUserInputStarted!: () => void;
    const userInputStarted = new Promise<void>((resolve) => {
      signalUserInputStarted = resolve;
    });
    const requestUserInput = mock(async (request: Parameters<RuntimeHostServices["requestUserInput"]>[0]) => {
      request.beforeExternalApproval?.();
      signalUserInputStarted();
      return await new Promise<{ approved: boolean; answers: { choice: string } }>((resolve) => {
        resolveUserInput = resolve;
      });
    });
    const order: string[] = [];
    const hostServices = createHostServices({ requestUserInput });
    const streamingSession: { currentCrashRecoveryAttemptId?: string; currentTurnToolStarted?: boolean } = {
      currentCrashRecoveryAttemptId: "attempt-user-input-await-race",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker((_attemptId, input) => {
        expect(input).toEqual({
          attemptId: "attempt-user-input-await-race",
          materializedOutput: true,
        });
        order.push("output-marker");
      }),
    });

    const result = hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] });
    await userInputStarted;
    order.push("external-request");
    streamingSession.currentCrashRecoveryAttemptId = undefined;
    resolveUserInput({ approved: true, answers: { choice: "A" } });

    await expect(result).resolves.toEqual({
      approved: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(order).toEqual(["output-marker", "external-request"]);
    expect(requestUserInput).toHaveBeenCalledTimes(1);
  });

  it("does not mark denied approvals", async () => {
    const markSafety = mock(() => {});
    const hostServices = createHostServices({
      authorizeCapability: async () => ({ allowed: false, inherited: false, reason: "capability denied" }),
      authorizeCommandExecution: async () => ({ approved: false, reason: "command denied" }),
      authorizeToolUse: async () => ({ approved: false, reason: "tool denied" }),
      requestUserInput: async () => ({ approved: false, reason: "user input denied locally" }),
    });
    const streamingSession = { currentCrashRecoveryAttemptId: "attempt-denied", currentTurnToolStarted: false };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(markSafety),
    });

    await expect(
      hostServices.authorizeCapability({ permission: "use", objectType: "tool", objectId: "Bash" }),
    ).resolves.toEqual({
      allowed: false,
      inherited: false,
      reason: "capability denied",
    });
    await expect(hostServices.authorizeCommandExecution({ command: "unsafe" })).resolves.toEqual({
      approved: false,
      reason: "command denied",
    });
    await expect(hostServices.authorizeToolUse({ toolName: "Edit" })).resolves.toEqual({
      approved: false,
      reason: "tool denied",
    });
    await expect(
      hostServices.requestUserInput({ questions: [{ id: "choice", question: "Pick one" }] }),
    ).resolves.toEqual({
      approved: false,
      reason: "user input denied locally",
    });
    expect(markSafety).toHaveBeenCalledTimes(0);
    expect(streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("fences a Codex-style capability escalation before its external approval request", async () => {
    const order: string[] = [];
    const authorizeCapability = mock(async (request: Parameters<RuntimeHostServices["authorizeCapability"]>[0]) => {
      request.beforeExternalApproval?.();
      order.push("external-capability-approval");
      return { allowed: true, inherited: false };
    });
    const hostServices = createHostServices({ authorizeCapability });
    const capturedCapabilityApproval = () =>
      hostServices.authorizeCapability({ permission: "use", objectType: "tool", objectId: "Bash" });
    const streamingSession = {
      currentCrashRecoveryAttemptId: "attempt-capability",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker((_attemptId, input) => {
        expect(input).toEqual({ attemptId: "attempt-capability", materializedOutput: true });
        order.push("output-marker");
      }),
    });

    await expect(capturedCapabilityApproval()).resolves.toEqual({ allowed: true, inherited: false });
    expect(order).toEqual(["output-marker", "external-capability-approval"]);
    expect(streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies a capability result when durable attempt ownership disappears while awaiting authorization", async () => {
    let resolveAuthorization!: (result: { allowed: boolean; inherited: boolean }) => void;
    let signalAuthorizationStarted!: () => void;
    const authorizationStarted = new Promise<void>((resolve) => {
      signalAuthorizationStarted = resolve;
    });
    const authorizeCapability = mock(async () => {
      signalAuthorizationStarted();
      return await new Promise<{ allowed: boolean; inherited: boolean }>((resolve) => {
        resolveAuthorization = resolve;
      });
    });
    const hostServices = createHostServices({ authorizeCapability });
    const streamingSession: { currentCrashRecoveryAttemptId?: string; currentTurnToolStarted?: boolean } = {
      currentCrashRecoveryAttemptId: "attempt-capability-raced",
      currentTurnToolStarted: false,
    };
    const markSafety = mock(() => {});
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(markSafety),
    });

    const authorization = hostServices.authorizeCapability({
      permission: "use",
      objectType: "tool",
      objectId: "Bash",
    });
    await authorizationStarted;
    streamingSession.currentCrashRecoveryAttemptId = undefined;
    resolveAuthorization({ allowed: true, inherited: false });

    await expect(authorization).resolves.toEqual({
      allowed: false,
      inherited: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(markSafety).not.toHaveBeenCalled();
  });

  it("denies before consulting the provider approval service when no durable attempt is bound", async () => {
    const authorizeCommandExecution = mock(async () => ({ approved: true }));
    const authorizeCapability = mock(async () => ({ allowed: true, inherited: false }));
    const hostServices = createHostServices({ authorizeCommandExecution, authorizeCapability });
    const streamingSession = { currentCrashRecoveryAttemptId: undefined, currentTurnToolStarted: false };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(() => {
        throw new Error("unexpected marker call");
      }),
    });

    await expect(hostServices.authorizeCommandExecution({ command: "bun test" })).resolves.toEqual({
      approved: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(authorizeCommandExecution).toHaveBeenCalledTimes(0);
    await expect(
      hostServices.authorizeCapability({ permission: "use", objectType: "tool", objectId: "Bash" }),
    ).resolves.toEqual({
      allowed: false,
      inherited: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(authorizeCapability).not.toHaveBeenCalled();
    expect(streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("denies allow when durable attempt ownership disappears during authorization", async () => {
    let resolveAuthorization!: (result: { approved: boolean }) => void;
    let signalAuthorizationStarted!: () => void;
    const authorizationStarted = new Promise<void>((resolve) => {
      signalAuthorizationStarted = resolve;
    });
    const hostServices = createHostServices({
      authorizeCommandExecution: async () => {
        signalAuthorizationStarted();
        return await new Promise((resolve) => {
          resolveAuthorization = resolve;
        });
      },
    });
    const markSafety = mock(() => {});
    const streamingSession: { currentCrashRecoveryAttemptId?: string; currentTurnToolStarted?: boolean } = {
      currentCrashRecoveryAttemptId: "attempt-raced",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(markSafety),
    });

    const approval = hostServices.authorizeCommandExecution({ command: "bun test" });
    await authorizationStarted;
    streamingSession.currentCrashRecoveryAttemptId = undefined;
    resolveAuthorization({ approved: true });

    await expect(approval).resolves.toEqual({
      approved: false,
      reason: "Runtime action approval denied because durable turn ownership changed before authorization completed.",
    });
    expect(markSafety).toHaveBeenCalledTimes(0);
    expect(streamingSession.currentTurnToolStarted).toBe(false);
  });

  it("propagates marker persistence failure instead of returning allow", async () => {
    const hostServices = createHostServices();
    const streamingSession = {
      currentCrashRecoveryAttemptId: "attempt-marker-failure",
      currentTurnToolStarted: false,
    };
    installCrashRecoveryApprovalFences({
      hostServices,
      streamingSession,
      crashRecovery: coordinatorWithMarker(() => {
        throw new Error("marker unavailable");
      }),
    });

    await expect(hostServices.authorizeToolUse({ toolName: "Edit" })).rejects.toThrow("marker unavailable");
    expect(streamingSession.currentTurnToolStarted).toBe(false);
  });
});

const TRACE_SESSION_KEY = "agent:main:crash-recovery-builder";
const TRACE_SESSION_NAME = "crash-recovery-builder";
const TRACE_AGENT_ID = "main";
const TRACE_PROVIDER_ID = "trace-provider";
const TRACE_MODEL = "trace-model";

const traceCapabilities: RuntimeCapabilities = {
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

const traceSource: RuntimeMessageTarget = {
  channel: "whatsapp",
  accountId: "main",
  chatId: "builder-test",
  sourceMessageId: "message-builder-test",
};

function traceSession(stateDir: string): SessionEntry {
  return {
    sessionKey: TRACE_SESSION_KEY,
    name: TRACE_SESSION_NAME,
    agentId: TRACE_AGENT_ID,
    agentCwd: stateDir,
    createdAt: 1,
    updatedAt: 1,
  };
}

function traceAgent(stateDir: string): AgentConfig {
  return {
    id: TRACE_AGENT_ID,
    cwd: stateDir,
    provider: TRACE_PROVIDER_ID,
    settingSources: ["project"],
  };
}

function emptyRuntimeSession(): RuntimeSessionHandle {
  return {
    provider: TRACE_PROVIDER_ID,
    events: (async function* () {})(),
    interrupt: async () => {},
  };
}

function traceStreamingSession(): RuntimeHostStreamingSession {
  return {
    sessionKey: TRACE_SESSION_KEY,
    agentId: TRACE_AGENT_ID,
    queryHandle: emptyRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "persist me", source: traceSource })],
    currentSource: traceSource,
    currentModel: TRACE_MODEL,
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
    traceRunId: "run-builder-failure",
  };
}

describe("runtime request durable attempt preparation", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-runtime-request-crash-recovery-");
    getOrCreateSession(TRACE_SESSION_KEY, TRACE_AGENT_ID, stateDir);
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  for (const phase of [
    "restored retry expires before preparation",
    "bootstrap cancellation",
    "claimed build failure",
    "claimed reconfiguration failure",
  ] as const) {
    const title = phase.startsWith("claimed")
      ? "records rejected feedback without masking " + phase
      : "reserves a fresh broker turn for the successor after " + phase;
    it(title, async () => {
      const cancel = phase === "bootstrap cancellation";
      const failBuild = phase === "claimed build failure";
      const failRotation = phase === "claimed reconfiguration failure";
      const failure = new Error("provider preparation rejected");
      let feedbackState: unknown;
      let prepared = false;
      const brokerId = "capacity-expiry-builder-test";
      const previousRuntimeId = process.env.RAVI_RUNTIME_ID;
      process.env.RAVI_RUNTIME_ID = "runtime-capacity-expiry-test";
      const resolved: ModelBrokerResolveRequest[] = [];
      const reported: ModelBrokerAttemptFeedback[] = [];
      registerModelBroker(brokerId, () => ({
        id: brokerId,
        resolveRoute: async (input) => {
          resolved.push(input);
          return {
            version: 1,
            brokerId,
            leaseId: `lease-${resolved.length}`,
            attemptId: `credential-attempt-${resolved.length}`,
            turnId: input.turnId,
            runtimeId: input.runtimeId,
            runtimeProvider: TRACE_PROVIDER_ID,
            model: TRACE_MODEL,
            routeRevision: "stable-route",
            compatibilityRevision: "stable-session",
            expiresAt: Date.now() + 60_000,
            transport: {
              scheme: "local-http-forwarder-v1",
              protocol: "openai-responses",
              origin: "http://127.0.0.1:43123",
              path: "/v1/responses",
              publicHeaders: {},
            },
          };
        },
        reportAttempt: async (input) => {
          feedbackState = {
            terminal: streamingSession.currentCrashRecoveryTerminal?.status,
            active: streamingSession.currentCrashRecoveryAttemptId,
            traced: streamingSession.currentTraceTurnTerminalRecorded,
            credential: built?.runtimeCredentialAttempt?.attemptId,
            abandoned: built?.runtimeCredentialAttempt?.modelBrokerAttemptTerminal,
          };
          reported.push(input);
          if (failBuild || failRotation) throw new Error("broker feedback failed");
          return { recorded: true, nextAction: "retain" };
        },
      }));
      const streamingSession = traceStreamingSession();
      const retry = streamingSession.pendingMessages[0]!;
      if (cancel) {
        retry.retainedSupplement = true;
        retry.launchPrompt![bootstrapBinding] = {
          original: { prompt: "persist me" },
          dependency: "root",
          validate: () => {
            if (prepared) throw new CancelledBootstrapInput("closed");
          },
        };
      } else
        retry.providerCapacityRetry = { startedAt: Date.now() - 31_000, retries: 2, notBefore: Date.now() - 30_000 };
      streamingSession.pendingMessages.push(
        createQueuedRuntimeUserMessage({ prompt: "successor", source: traceSource }),
      );
      const capabilities: RuntimeCapabilities = {
        ...traceCapabilities,
        modelBroker: { protocols: ["openai-responses"], principalIsolation: "uid" },
      };
      let built: Awaited<ReturnType<typeof buildRuntimeStartRequest>> | undefined;
      const agent: AgentConfig = {
        ...traceAgent(stateDir!),
        defaults: { modelBroker: { brokerId, profileRef: "test", required: true } },
      };
      let preparations = 0;
      try {
        // Claim the initial route for build failure. For rotation, expire the
        // first attempt and give the successor its own preflighted route.
        const plan =
          failBuild || failRotation
            ? await planRuntimeModelBrokerRoute({
                agent,
                sessionKey: TRACE_SESSION_KEY,
                turnId: "claimed-turn",
              })
            : undefined;
        if (failRotation) streamingSession.pendingMessages[1]!.launchPrompt!._modelBrokerTurnId = plan!.turnId;
        const build = buildRuntimeStartRequest({
          modelBrokerPlanClaim: failBuild ? claimRuntimeModelBrokerPlan(plan!) : undefined,
          runId: "run-expired-capacity-builder",
          sessionName: TRACE_SESSION_NAME,
          prompt: retry.launchPrompt!,
          session: traceSession(stateDir!),
          agent,
          runtimeProviderId: TRACE_PROVIDER_ID,
          runtimeProvider: {
            id: TRACE_PROVIDER_ID,
            getCapabilities: () => capabilities,
            prepareSession: () => {
              preparations++;
              if (failBuild || (failRotation && preparations === 2)) throw failure;
              return {};
            },
            startSession: () => emptyRuntimeSession(),
          },
          runtimeCapabilities: capabilities,
          sessionCwd: stateDir!,
          dbSessionKey: TRACE_SESSION_KEY,
          model: TRACE_MODEL,
          runtimeResolution: {
            options: { model: TRACE_MODEL },
            sources: { model: "agent_default", effort: null, thinking: null },
            hasTaskRuntimeContext: false,
          },
          storedRuntimeSessionParams: undefined,
          canResumeStoredSession: false,
          resolvedSource: traceSource,
          streamingSession,
          stashedMessages: new Map(),
          defaultRuntimeProviderId: "claude",
          crashRecovery: {
            startTurnAttempt: () => {
              const attemptId = cancel && !prepared ? "durable-cancelled" : "durable-successor";
              prepared = true;
              return { attemptId };
            },
            terminalizeTurnAttempt: () => ({
              turnId: streamingSession.currentTraceTurnId,
              startedAt: streamingSession.currentTraceTurnStartedAt,
            }),
          } as unknown as RuntimeCrashRecoveryCoordinator,
          onCapacityRetryExhausted: () => {
            // The host settlement callback has abandoned the startup lease.
            built!.runtimeCredentialAttempt!.modelBrokerAttemptTerminal = true;
          },
        });
        if (plan) {
          if (failBuild) {
            expect(await build.catch((error) => error)).toBe(failure);
          } else {
            built = await build;
            expect(await built.runtimeRequest.prompt.next().catch((error) => error)).toBe(failure);
          }
          expect(preparations).toBe(failBuild ? 1 : 2);
          expect(readRuntimeModelBrokerPlan(plan)).toBeUndefined();
          const reason = failBuild ? "runtime_request_build_failed" : "provider_reconfiguration_failed";
          expect(reported).toMatchObject([
            { attemptId: plan.lease.attemptId, outcome: "abandoned", failureKind: reason },
          ]);
          const abandonmentEvents = listSessionEventsForTest(TRACE_SESSION_KEY)
            .filter((event) => event.eventType === "dispatch.broker_abandonment_failed")
            .map((event) => event.payloadJson);
          expect(abandonmentEvents).toEqual([
            expect.objectContaining({
              reason,
              cause: "broker feedback failed",
              context: { operation: "report abandoned plan" },
            }),
          ]);
          return;
        }
        built = await build;
        const yielded = await built.runtimeRequest.prompt.next();
        expect(yielded.value?.message.content).toBe("successor");
        expect(resolved).toHaveLength(2);
        expect(resolved[1]!.turnId).not.toBe(resolved[0]!.turnId);
        expect(built.runtimeCredentialAttempt).toMatchObject({
          attemptId: "credential-attempt-2",
          modelBrokerTurnId: resolved[1]!.turnId,
          modelBrokerAttemptTerminal: false,
        });
        if (cancel) {
          expect(reported).toMatchObject([{ attemptId: "credential-attempt-1", outcome: "abandoned" }]);
          expect(feedbackState).toEqual({
            terminal: "aborted",
            active: undefined,
            traced: true,
            credential: undefined,
            abandoned: true,
          });
          expect(streamingSession.currentCrashRecoveryAttemptId).toBe("durable-successor");
        } else expect(reported).toEqual([]);
      } finally {
        streamingSession.done = true;
        streamingSession.onTurnComplete?.();
        await built?.runtimeRequest.prompt.return(undefined);
        unregisterModelBroker(brokerId);
        if (previousRuntimeId === undefined) delete process.env.RAVI_RUNTIME_ID;
        else process.env.RAVI_RUNTIME_ID = previousRuntimeId;
      }
    });
  }

  it("prepares the turn's MCP facades and traces the host and gateway servers it declares", async () => {
    const sessionCwd = stateDir!;
    setMcpConfigChangedEmitterForTests(() => {});
    try {
      dbUpdateAgent(TRACE_AGENT_ID, {
        defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["use:tool:mcp__open__search"] } },
      });
      createMcpServer({ name: "open", transport: "http", url: "https://open.example.com/mcp", authKind: "none" });
      attachMcpServer({ agentId: TRACE_AGENT_ID, server: "open", audience: "any" });
      recordMcpServerProbe("open", {
        status: "ok",
        era: "modern",
        catalog: { tools: [{ name: "search", exposedName: "mcp__open__search" }], dropped: [] },
      });
      const mcpCapabilities: RuntimeCapabilities = { ...traceCapabilities, supportsMcpServers: true };
      const runtimeProvider: SessionRuntimeProvider = {
        id: TRACE_PROVIDER_ID,
        getCapabilities: () => mcpCapabilities,
        startSession: () => emptyRuntimeSession(),
      };
      const crashRecovery = {
        startTurnAttempt: () => {
          throw new Error("attempt ledger unavailable");
        },
        markTurnAttemptSafety: () => undefined,
      } as unknown as RuntimeCrashRecoveryCoordinator;
      const built = await buildRuntimeStartRequest({
        runId: "run-builder-mcp",
        sessionName: TRACE_SESSION_NAME,
        prompt: { prompt: "persist me" },
        session: traceSession(sessionCwd),
        agent: { ...traceAgent(sessionCwd), specMode: true },
        runtimeProviderId: TRACE_PROVIDER_ID,
        runtimeProvider,
        runtimeCapabilities: mcpCapabilities,
        sessionCwd,
        dbSessionKey: TRACE_SESSION_KEY,
        model: TRACE_MODEL,
        runtimeResolution: {
          options: { model: TRACE_MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        streamingSession: {
          ...traceStreamingSession(),
          currentSource: undefined,
          pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "persist me" })],
        },
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery,
      });
      const { runtimeRequest } = built;
      // Host servers are registered as built; the facades come per turn, apart from them.
      expect(Object.keys(runtimeRequest.mcpServers ?? {})).toEqual(["spec"]);
      const facades = runtimeRequest.gatewayMcpServers!;
      expect(facades.names()).toEqual([]);

      await expect(runtimeRequest.prompt.next()).rejects.toThrow("attempt ledger unavailable");

      const adapterRequest = listSessionEventsForTest(TRACE_SESSION_KEY).find(
        (event) => event.eventType === "adapter.request",
      );
      const payload = adapterRequest?.payloadJson as Record<string, unknown>;
      const names = facades.names();
      expect(names).toEqual(["open"]);
      expect(payload.mcp_server_names).toEqual(["spec", ...names]);
      expect(payload.mcp_servers).toEqual([
        { name: "spec", kind: "host", transport: "in-process", era: null, toolCount: null, status: "attached" },
        ...names.map((name) => ({
          name,
          kind: "gateway",
          transport: "http",
          era: "modern",
          toolCount: 1,
          status: "ok",
        })),
      ]);
      for (const name of names) expect(Object.keys(runtimeRequest.mcpServers ?? {})).not.toContain(name);
    } finally {
      setMcpConfigChangedEmitterForTests(null);
    }
  });

  function buildNativeRequest(
    prepareSession?: SessionRuntimeProvider["prepareSession"],
    prompt: RuntimeLaunchPrompt = { prompt: "native" },
  ) {
    const sessionCwd = stateDir!;
    dbUpdateAgent(TRACE_AGENT_ID, {
      defaults: { runtimePermissions: { profile: "explicit-only", capabilities: ["use:tool:*"] } },
    });
    const nativeCapabilities: RuntimeCapabilities = {
      ...traceCapabilities,
      supportsMcpServers: true,
      dynamicTools: { mode: "host", set: "native" },
    };
    const runtimeProvider: SessionRuntimeProvider = {
      id: TRACE_PROVIDER_ID,
      getCapabilities: () => nativeCapabilities,
      prepareSession,
      startSession: () => emptyRuntimeSession(),
    };
    const crashRecovery = {
      startTurnAttempt: () => ({ attemptId: "native-attempt" }),
      markTurnAttemptSafety: () => undefined,
    } as unknown as RuntimeCrashRecoveryCoordinator;
    return buildRuntimeStartRequest({
      runId: "run-builder-native",
      sessionName: TRACE_SESSION_NAME,
      prompt,
      session: traceSession(sessionCwd),
      agent: traceAgent(sessionCwd),
      runtimeProviderId: TRACE_PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: nativeCapabilities,
      sessionCwd,
      dbSessionKey: TRACE_SESSION_KEY,
      model: TRACE_MODEL,
      runtimeResolution: {
        options: { model: TRACE_MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      streamingSession: {
        ...traceStreamingSession(),
        currentSource: undefined,
        pendingMessages: [createQueuedRuntimeUserMessage(prompt)],
      },
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });
  }

  for (const loss of [
    "persisted revocation",
    "reduced grants",
    "expired relay",
    "missing row",
    "local stop",
  ] as const) {
    it(`B11 stops native MCP access on ${loss} with the same query and key`, async () => {
      const list = mock(() => [{ name: "media_send", description: "send", inputSchema: { type: "object" } }]);
      const execute = mock(async () => ({ success: true, contentItems: [] }));
      const prompt: RuntimeLaunchPrompt = { prompt: "native" };
      if (loss === "expired relay") {
        const caller = createRuntimeContext({
          kind: "turn-runtime",
          agentId: TRACE_AGENT_ID,
          capabilities: [{ permission: "use", objectType: "tool", objectId: "media_send" }],
          metadata: { relayNarrowing: true },
        });
        prompt._turnOrigin = buildSessionRelayTurnOrigin("inform", caller);
      }
      const { runtimeRequest, toolContext } = await buildNativeRequest(({ hostServices }) => {
        hostServices!.listNativeDynamicTools = list;
        hostServices!.executeDynamicTool = execute;
        return {};
      }, prompt);
      const client = new Client({ name: "test", version: "1.0.0" });
      const schedule = spyOn(globalThis, "setInterval");
      const clock = spyOn(Date, "now");
      try {
        expect((await runtimeRequest.prompt.next()).done).toBeFalsy();
        const renewals = schedule.mock.calls.filter(([, ms]) => ms === 60_000);
        expect(renewals).toHaveLength(loss === "expired relay" ? 0 : 1);
        const context = toolContext.context as ContextRecord;
        const key = runtimeRequest.env!.RAVI_CONTEXT_KEY;
        expect(Boolean(key)).toBe(true);
        const { instance } = createRaviNativeMcpServer({
          listTools: runtimeRequest.listDynamicTools!,
          callTool: runtimeRequest.handleRuntimeToolCall!,
        });
        const [local, remote] = InMemoryTransport.createLinkedPair();
        await instance.connect(remote);
        await client.connect(local);
        const call = () => client.callTool({ name: "media_send", arguments: {} });
        const names = async () => (await client.listTools()).tools.map((tool) => tool.name);
        if (loss === "expired relay") {
          expect(context.metadata?.relayNarrowing).toBe(true);
          expect(context.expiresAt).toBeNumber();
          clock.mockReturnValue(context.expiresAt! - 1);
        }
        expect(await names()).toEqual(["media_send"]);
        expect((await call()).isError).toBeFalsy();
        expect(execute).toHaveBeenCalledTimes(1);
        const reads = list.mock.calls.length;
        const expectBlocked = async () => {
          expect(runtimeRequest.env!.RAVI_CONTEXT_KEY === key).toBe(true);
          expect(runtimeRequest.abortController.signal.aborted).toBe(false);
          const visible = await names();
          const refused = (await call()).isError;
          expect({ visible, refused, reads: list.mock.calls.length, executions: execute.mock.calls.length }).toEqual({
            visible: [],
            refused: true,
            reads,
            executions: 1,
          });
        };

        if (loss === "expired relay") clock.mockReturnValue(context.expiresAt!);
        else if (loss === "missing row") expect(dbDeleteContext(context.contextId)).toBe(true);
        else if (loss === "reduced grants") {
          expect(context.capabilities.length).toBeGreaterThan(0);
          dbUpdateContextCapabilities(context.contextId, []);
        } else if (loss === "local stop") {
          // stop() marks the shared copy even if the database write fails.
          context.revokedAt = Date.now();
        } else {
          revokeRuntimeContext(context.contextId);
          expect(context.revokedAt).toBeUndefined();
          await expectBlocked();
          const renew = renewals[0]![0] as () => void;
          renew();
          expect(context.revokedAt).toBeNumber();
        }
        await expectBlocked();
      } finally {
        clock.mockRestore();
        schedule.mockRestore();
        await runtimeRequest.prompt.return(undefined);
        await client.close();
      }
    });
  }

  it("B11 refuses a persisted revocation before the app tool-before hook", async () => {
    const { runtimeRequest, toolContext } = await buildNativeRequest(({ hostServices }) => {
      hostServices!.listNativeDynamicTools = () => [
        { name: "media_send", description: "send", inputSchema: { type: "object" } },
      ];
      return {};
    });
    const enabled = spyOn(appHooks, "appToolBeforeHooksOn").mockReturnValue(true);
    const chain = spyOn(appHooks, "runAppToolBeforeChain").mockResolvedValue({
      kind: "respond",
      appId: "probe",
      result: "handled",
      modifiedBy: [],
    });
    try {
      const call = () => runtimeRequest.handleRuntimeToolCall!({ toolName: "media_send", arguments: {} });
      expect((await call()).success).toBe(true);
      expect(chain).toHaveBeenCalledTimes(1);
      revokeRuntimeContext((toolContext.context as ContextRecord).contextId);
      const refused = await call();
      expect({ success: refused.success, hookCalls: chain.mock.calls.length }).toEqual({
        success: false,
        hookCalls: 1,
      });
    } finally {
      chain.mockRestore();
      enabled.mockRestore();
    }
  });

  it("gives a native-set provider the turn's native list and a guarded handler (spec runtime/native-tools)", async () => {
    const { runtimeRequest } = await buildNativeRequest();
    // The list read per turn is the native set, not the whole catalog.
    const listed = runtimeRequest.listDynamicTools!().map((tool) => tool.name);
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((name) => RAVI_NATIVE_TOOL_NAMES.includes(name))).toBe(true);
    expect(runtimeRequest.dynamicTools?.map((tool) => tool.name)).toEqual(listed);
    // The handler is guarded: a catalog tool outside the native set is refused before the host runs it.
    const refused = await runtimeRequest.handleRuntimeToolCall!({ toolName: "contacts_list", arguments: {} });
    expect(refused.success).toBe(false);
    expect(refused.contentItems.map((item) => ("text" in item ? item.text : "")).join("")).toContain(
      "is not available in this turn",
    );
  });

  it("terminalizes the historical trace when durable attempt creation fails before provider delivery", async () => {
    const sessionCwd = stateDir!;
    const streamingSession = traceStreamingSession();
    const runtimeProvider: SessionRuntimeProvider = {
      id: TRACE_PROVIDER_ID,
      getCapabilities: () => traceCapabilities,
      startSession: () => emptyRuntimeSession(),
    };
    const crashRecovery = {
      startTurnAttempt: () => {
        throw new Error("attempt ledger unavailable");
      },
      markTurnAttemptSafety: () => {
        throw new Error("unexpected marker call");
      },
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-builder-failure",
      sessionName: TRACE_SESSION_NAME,
      prompt: { prompt: "persist me", source: traceSource },
      session: traceSession(sessionCwd),
      agent: traceAgent(sessionCwd),
      runtimeProviderId: TRACE_PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: traceCapabilities,
      sessionCwd,
      dbSessionKey: TRACE_SESSION_KEY,
      model: TRACE_MODEL,
      runtimeResolution: {
        options: { model: TRACE_MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: traceSource,
      streamingSession,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    await expect(runtimeRequest.prompt.next()).rejects.toThrow("attempt ledger unavailable");

    const adapterRequest = listSessionEventsForTest(TRACE_SESSION_KEY).find(
      (event) => event.eventType === "adapter.request",
    );
    expect(adapterRequest?.turnId).toBeTruthy();
    expect(getSessionTurn(adapterRequest!.turnId!)).toMatchObject({
      status: "failed",
      abortReason: "durable_attempt_persistence_failed",
      error: "attempt ledger unavailable",
    });
    expect(streamingSession.pendingMessages).toHaveLength(1);
    expect(streamingSession.durableTurnPreparationFailed).toBe(true);
  });

  it.each([
    { label: "an update reconciliation", restartResume: true, update: true },
    { label: "a notice despite a continuation marker", restartResume: true, update: true, notice: true },
    { label: "a restart resume", restartResume: true, update: false },
    { label: "an ordinary prompt", restartResume: false, update: false },
  ])("marks the durable attempt of $label for loop recovery", async ({ restartResume, update, notice }) => {
    const sessionCwd = stateDir!;
    const streamingSession = traceStreamingSession();
    streamingSession.pendingMessages = [
      createQueuedRuntimeUserMessage({
        prompt: "persist me",
        source: traceSource,
        ...(restartResume
          ? {
              _daemonRestartResume: {
                restartEpoch: "epoch-1",
                sessionKey: TRACE_SESSION_KEY,
                ...(notice ? { noticeOnly: true as const } : {}),
                ...(update ? { updateContinuation: true as const } : {}),
              },
            }
          : {}),
        _turnOrigin: {
          protocol: "ravi.runtime.turn-origin",
          schemaVersion: 1,
          producer: "session-relay",
          action: "execute",
          principal: { type: "agent", id: "main" },
          callerContextId: "ctx_caller",
        },
      }),
    ];
    const leaseExpiresAt = Date.now() + 120000;
    const { bootEpoch } = createRuntimeBootEpoch({ instanceId: "builder", pid: 4242, leaseExpiresAt });
    let attemptInput: RuntimeCrashRecoveryStartTurnAttemptInput | undefined;
    const crashRecovery = {
      startTurnAttempt: (input: RuntimeCrashRecoveryStartTurnAttemptInput) => {
        attemptInput = input;
        return createRuntimeTurnAttempt({ ...input, bootEpoch, leaseExpiresAt, attemptId: "attempt-restart-marker" });
      },
      markTurnAttemptSafety: () => undefined,
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const runtimeProvider: SessionRuntimeProvider = {
      id: TRACE_PROVIDER_ID,
      getCapabilities: () => traceCapabilities,
      startSession: () => emptyRuntimeSession(),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-builder-restart-marker",
      sessionName: TRACE_SESSION_NAME,
      prompt: { prompt: "persist me", source: traceSource },
      session: traceSession(sessionCwd),
      agent: traceAgent(sessionCwd),
      runtimeProviderId: TRACE_PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: traceCapabilities,
      sessionCwd,
      dbSessionKey: TRACE_SESSION_KEY,
      model: TRACE_MODEL,
      runtimeResolution: {
        options: { model: TRACE_MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: traceSource,
      streamingSession,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    await expect(runtimeRequest.prompt.next()).resolves.toMatchObject({ done: false });

    // The turn's authority envelope (here a relay origin) is recorded for a later restart resume.
    expect(attemptInput?.metadata?.[RESTART_TURN_AUTHORITY_METADATA_KEY]).toMatchObject({
      v: 1,
      _turnOrigin: { producer: "session-relay", callerContextId: "ctx_caller" },
    });
    expect(attemptInput?.metadata?.updateContinuation).toBe(update && !notice ? true : undefined);
    if (restartResume) {
      const persisted = getRuntimeTurnAttempt("attempt-restart-marker");
      const reader = { hasLaterAttempt: () => false };
      expect(judgeRestartInterruptedAttempt(persisted, reader, true).kind).toBe(
        update && !notice ? "resume" : "notice",
      );
      expect(judgeRestartInterruptedAttempt(persisted, reader)).toMatchObject({
        kind: "notice",
        fenceReason: "resume_loop",
      });
    }
    if (restartResume) {
      expect(attemptInput?.metadata?.[RESTART_RESUME_ATTEMPT_METADATA_KEY]).toBe(true);
    } else {
      expect(attemptInput?.metadata).not.toHaveProperty(RESTART_RESUME_ATTEMPT_METADATA_KEY);
    }
    streamingSession.done = true;
    streamingSession.onTurnComplete?.();
    await runtimeRequest.prompt.return(undefined);
  });

  it("persists an unfenced replay policy before handing a provider-native turn to the adapter", async () => {
    const sessionCwd = stateDir!;
    const streamingSession = traceStreamingSession();
    const providerNativeCapabilities: RuntimeCapabilities = {
      ...traceCapabilities,
      tools: { ...traceCapabilities.tools, permissionMode: "provider-native" },
    };
    const runtimeProvider: SessionRuntimeProvider = {
      id: TRACE_PROVIDER_ID,
      getCapabilities: () => providerNativeCapabilities,
      startSession: () => emptyRuntimeSession(),
    };
    let attemptInput: { metadata?: Record<string, unknown> } | undefined;
    const crashRecovery = {
      startTurnAttempt: (input: { metadata?: Record<string, unknown> }) => {
        attemptInput = input;
        return { attemptId: "attempt-provider-native" };
      },
      markTurnAttemptSafety: () => {
        throw new Error("unexpected marker call");
      },
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-builder-provider-native",
      sessionName: TRACE_SESSION_NAME,
      prompt: { prompt: "persist me", source: traceSource },
      session: traceSession(sessionCwd),
      agent: traceAgent(sessionCwd),
      runtimeProviderId: TRACE_PROVIDER_ID,
      runtimeProvider,
      runtimeCapabilities: providerNativeCapabilities,
      sessionCwd,
      dbSessionKey: TRACE_SESSION_KEY,
      model: TRACE_MODEL,
      runtimeResolution: {
        options: { model: TRACE_MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: traceSource,
      streamingSession,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    await expect(runtimeRequest.prompt.next()).resolves.toMatchObject({ done: false });

    expect(streamingSession.toolEffectFence).toBe("provider_event_only");
    expect(attemptInput?.metadata).toMatchObject({ toolEffectFence: "provider_event_only" });
    streamingSession.done = true;
    streamingSession.onTurnComplete?.();
    await runtimeRequest.prompt.return(undefined);
  });

  it.each([
    { label: "rolling", memory: undefined, recovers: true },
    { label: "none", memory: "none" as const, recovers: false },
  ])(
    "a cold start of an observer delivery with memory $label recovers earlier deliveries: $recovers",
    async ({ memory, recovers }) => {
      const sessionCwd = stateDir!;
      // An earlier delivery and the observer's answer, persisted like any prompt.
      saveMessage(TRACE_SESSION_NAME, "user", "[observation] OBS-EARLIER-DELIVERY-MARKER");
      saveMessage(TRACE_SESSION_NAME, "assistant", "noted the earlier delivery");
      const streamingSession = traceStreamingSession();
      const runtimeProvider: SessionRuntimeProvider = {
        id: TRACE_PROVIDER_ID,
        getCapabilities: () => traceCapabilities,
        startSession: () => emptyRuntimeSession(),
      };
      const crashRecovery = {
        startTurnAttempt: () => ({ attemptId: `attempt-memory-${memory ?? "rolling"}` }),
        markTurnAttemptSafety: () => {},
      } as unknown as RuntimeCrashRecoveryCoordinator;
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: `run-memory-${memory ?? "rolling"}`,
        sessionName: TRACE_SESSION_NAME,
        prompt: {
          prompt: "[observation] second delivery",
          _observation: {
            sourceSessionKey: "agent:worker:main",
            sourceSessionName: "worker",
            bindingId: "ob_mem",
            ruleId: "mem",
            role: "mem",
            mode: "observe",
            eventIds: [],
            ...(memory ? { memory } : {}),
          },
        },
        session: traceSession(sessionCwd),
        agent: traceAgent(sessionCwd),
        runtimeProviderId: TRACE_PROVIDER_ID,
        runtimeProvider,
        runtimeCapabilities: traceCapabilities,
        sessionCwd,
        dbSessionKey: TRACE_SESSION_KEY,
        model: TRACE_MODEL,
        runtimeResolution: {
          options: { model: TRACE_MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: traceSource,
        streamingSession,
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery,
      });

      // What the provider receives as the first input of the new conversation.
      const first = await runtimeRequest.prompt.next();
      const input = JSON.stringify(first.value);
      expect(input).toContain("persist me"); // the pending input of this delivery (harness)
      expect(input.includes("OBS-EARLIER-DELIVERY-MARKER")).toBe(recovers);
      streamingSession.done = true;
      streamingSession.onTurnComplete?.();
      await runtimeRequest.prompt.return(undefined);
    },
  );
});
