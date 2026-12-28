import { ClaudeBackgroundTasks } from "./claude-background-tasks.js";
import { readNativeWake } from "./background-task-target.js";
import { beginQuotaEpisode, quotaEpisode, claimQuotaSwitch } from "./credential-episode.js";
import { bootstrapBinding, CancelledBootstrapInput } from "./message-types.js";
import { capabilitySetHash } from "../permissions/source/canonical.js";
import { resolveRuntimeContext } from "./context-registry.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { PERSON_FAILURE_PREFIX, PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getRecentHistory, saveMessage, getChatDbPath } from "../db.js";
import { Database } from "bun:sqlite";
import { nats } from "../nats.js";
import * as requestBuilder from "./runtime-request-builder.js";
import { startRuntimeSession } from "./session-launcher.js";
import { RuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import { failureNoticeSource } from "./failure-notice.js";
import { observeFailureNoticeDelivery, trackFailureRecovery } from "./failure-notice.js";
import {
  attachChatToSession,
  detachChatFromSession,
  resetSession,
  updateProviderSession,
  clearProviderSession,
} from "../router/sessions.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import {
  dbUpsertObserverRule,
  ensureObserverBindingsForSession,
  setObservationPromptPublisherForTests,
} from "./observation-plane.js";
import {
  getOrCreateSession,
  getSession,
  updateSessionName,
  updateSessionSource,
  updateRuntimeProviderState,
  type AgentConfig,
  type SessionEntry,
} from "../router/index.js";
import { getSessionTurnUsageSummary } from "../router/sessions.js";
import { dbCreateAgent, dbDeleteAgent, dbGetContext, dbSetSetting, dbUpsertChat, getDb } from "../router/router-db.js";
import { cleanupIsolatedRuntimeState, createIsolatedRuntimeState } from "../test/runtime-state.js";
import { listSessionEventsForTest } from "../test/session-trace-events.js";
import { getSessionTraceBlob, getSessionTurn } from "../session-trace/session-trace-db.js";
import { recordAdapterRequestTrace } from "../session-trace/runtime-trace.js";
import { chosenThreadChildAgentId } from "../threads/child-agent.js";
import { configStore } from "../config-store.js";
import {
  claimSlackThreadCreation,
  completeSlackThreadCreation,
  createSlackThreadLifecycle,
  markSlackThreadRootDelivered,
} from "../channels/slack/thread-lifecycle-store.js";
import {
  bindRuntimeCredentialAttemptTurn,
  createRuntimeCredential,
  recordRuntimeCredentialFailure,
  getRuntimeCredentialHealth,
  markRuntimeCredentialAttemptStarted,
  reserveRuntimeCredentialAttempt,
} from "./credential-store.js";
import { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { isRuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import { registerRuntimeCredentialRefreshHook, unregisterRuntimeCredentialRefreshHook } from "./credential-refresh.js";
import { createRuntimeContext } from "./context-registry.js";
import { getRuntimeTurnAttempt } from "./crash-recovery-store.js";
import {
  RUNTIME_CONTEXT_WINDOW_RECOVERY_REASON,
  RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON,
} from "./context-window-recovery.js";
import {
  canReleaseRuntimeDeliveryBarrier,
  createQueuedRuntimeUserMessage,
  isCurrentBootstrapInput,
  createRuntimeMessageGenerator,
  pickRuntimeTurnAuthorityEnvelope,
} from "./delivery-queue.js";
import type { RuntimeHostStreamingSession, RuntimeMessageTarget, RuntimeUserMessage } from "./host-session.js";
import { MAX_INACTIVITY_RECOVERIES, resetInactivityRecoveryBudget, runRuntimeEventLoop } from "./host-event-loop.js";
import type { ModelBrokerAttemptFeedback } from "./model-broker.js";
import { registerModelBroker, unregisterModelBroker } from "./model-broker-registry.js";
import {
  getRuntimeLiveState,
  getRuntimeLiveStateForSession,
  noteRuntimeTurnSignal,
  updateRuntimeLiveState,
} from "./live-state.js";
import {
  formatUserFacingTurnFailure,
  PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE,
  PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE,
} from "./public-failure.js";
import { PROVIDER_CAPACITY_EXHAUSTED_MESSAGE, PROVIDER_CAPACITY_UNSAFE_MESSAGE } from "./provider-capacity-retry.js";
import type { RuntimeRecoveryExhaustedAlertInput } from "./runtime-recovery-alert.js";
import {
  buildRuntimeStartRequest,
  resolveRuntimeCredentialUpstreamProvider,
  resolveRuntimePromptSource,
} from "./runtime-request-builder.js";
import { registerRuntimeProvider, unregisterRuntimeProvider } from "./provider-registry.js";
import { resolveRuntimeSession, resolveRuntimeSessionIdentity } from "./session-resolver.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import { resolveSessionOutputTarget } from "./session-output-target.js";
import { loadedSkillMatchesGate } from "./skill-gate.js";
import { markLoadedFromSkillGate, readSkillVisibilityFromParams } from "./skill-visibility.js";
import { markLocalInboxItem, recordLocalInboxSystemEvent } from "../inbox/local-db.js";
import { preserveRejectedRuntimeStart } from "./start-admission-inbox.js";
import { buildDaemonRestartResumePrompt } from "./daemon-restart-resume.js";
import { dbRecordDaemonRestartSessionSnapshot, dbUpsertDaemonRestartEpoch } from "../router/router-db.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";
import type {
  RuntimeCapabilities,
  RuntimeEvent,
  RuntimeProviderId,
  RuntimeSessionHandle,
  RuntimeSkillVisibilitySnapshot,
  SessionRuntimeProvider,
} from "./types.js";

let stateDir: string | null = null;
let crashRecovery: RuntimeCrashRecoveryCoordinator;

const SESSION_KEY = "agent:main:main";
const SESSION_NAME = "trace-runtime";
const AGENT_ID = "main";
const PROVIDER: RuntimeProviderId = "trace-provider";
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
  supportsPlugins: true,
  supportsMcpServers: false,
  supportsRemoteSpawn: false,
};

const source: RuntimeMessageTarget = {
  channel: "whatsapp",
  accountId: "main",
  instanceId: "instance-1",
  chatId: "5511999999999",
  canonicalChatId: "chat_1",
  actorType: "contact",
  contactId: "contact_1",
  platformIdentityId: "pi_contact_1",
  rawSenderId: "5511999999999@s.whatsapp.net",
  normalizedSenderId: "5511999999999",
  identityConfidence: 1,
  identityProvenance: { source: "test" },
  sourceMessageId: "wamid-1",
};

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: AGENT_ID,
    cwd: stateDir ?? "/tmp",
    provider: PROVIDER,
    settingSources: ["project"],
    ...overrides,
  };
}

function makeSession(): SessionEntry {
  return {
    sessionKey: SESSION_KEY,
    name: SESSION_NAME,
    agentId: AGENT_ID,
    agentCwd: stateDir ?? "/tmp",
    createdAt: 1,
    updatedAt: 1,
  };
}

function makeStreamingSession(overrides: Partial<RuntimeHostStreamingSession> = {}): RuntimeHostStreamingSession {
  const abortController = new AbortController();
  return {
    sessionKey: SESSION_KEY,
    agentId: AGENT_ID,
    queryHandle: makeRuntimeSession([]),
    starting: false,
    abortController,
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [],
    currentSource: source,
    currentModel: MODEL,
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: true,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: "sentinel",
    traceRunId: "run-1",
    toolEffectFence: "host_write_ahead",
    ...overrides,
  };
}

// The provider owns the raw frame parser. The host sees only registered task observations.
function nativeTraceSession(events: RuntimeEvent[]): RuntimeSessionHandle {
  let tasks!: ClaudeBackgroundTasks;
  return {
    ...makeRuntimeSession([]),
    observeBackgroundTasks(listener) {
      tasks = new ClaudeBackgroundTasks(listener);
    },
    events: (async function* () {
      for (const event of events) {
        tasks.observe(event, false);
        yield event;
      }
    })(),
  };
}

function makeRuntimeSession(
  events: RuntimeEvent[],
  options: Pick<RuntimeSessionHandle, "ambiguousTurnRecoveryStrategy"> = {},
): RuntimeSessionHandle {
  return {
    provider: PROVIDER,
    events: (async function* () {
      for (const event of events) {
        yield event;
      }
    })(),
    interrupt: async () => {},
    ...options,
  };
}

function makeRuntimeSessionThenHang(
  events: RuntimeEvent[],
  lifecycle?: string[],
  options: Pick<RuntimeSessionHandle, "ambiguousTurnRecoveryStrategy"> = {},
): RuntimeSessionHandle {
  let resolveClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  return {
    provider: PROVIDER,
    events: (async function* () {
      for (const event of events) {
        yield event;
      }
      await closed;
    })(),
    interrupt: async () => {
      lifecycle?.push("interrupt");
    },
    close: async () => {
      lifecycle?.push("close");
      resolveClose();
    },
    ...options,
  };
}

function makeNeverEndingRuntimeSession(
  lifecycle?: string[],
  options: Pick<RuntimeSessionHandle, "ambiguousTurnRecoveryStrategy"> = {},
): RuntimeSessionHandle {
  let resolveClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    resolveClose = resolve;
  });
  return {
    provider: PROVIDER,
    events: {
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            await closed;
            return { done: true, value: undefined };
          },
        };
      },
    },
    interrupt: async () => {
      lifecycle?.push("interrupt");
    },
    close: async () => {
      lifecycle?.push("close");
      resolveClose();
    },
    ...options,
  };
}

function makeSkillVisibility(state: "advertised" | "loaded" = "loaded"): RuntimeSkillVisibilitySnapshot {
  return {
    skills: [
      {
        id: "trace-skill",
        provider: PROVIDER,
        state,
        confidence: state === "loaded" ? "observed" : "declared",
        source: "test",
        loadedAt: state === "loaded" ? 123 : null,
        lastSeenAt: 123,
      },
    ],
    loadedSkills: state === "loaded" ? ["trace-skill"] : [],
    updatedAt: 123,
  };
}

function makeRaviTaskSkillVisibility(): RuntimeSkillVisibilitySnapshot {
  return {
    skills: [
      {
        id: "ravi-system-tasks",
        provider: "codex",
        state: "advertised",
        confidence: "declared",
        source: "codex:sync",
        evidence: [{ kind: "system-prompt", observedAt: 100, detail: "test catalog" }],
        loadedAt: null,
        lastSeenAt: 100,
      },
    ],
    loadedSkills: [],
    updatedAt: 100,
  };
}

function makeLoadedRaviTaskSkillVisibility(): RuntimeSkillVisibilitySnapshot {
  return {
    skills: [
      {
        id: "ravi-system-tasks",
        provider: "codex",
        state: "loaded",
        confidence: "observed",
        source: "catalog:ravi-system/tasks",
        evidence: [{ kind: "skill-gate", observedAt: 100, detail: "delivered by skill gate for Bash" }],
        loadedAt: 100,
        lastSeenAt: 100,
      },
    ],
    loadedSkills: ["ravi-system-tasks"],
    updatedAt: 100,
  };
}

/**
 * Claude re-attaches its plugin catalog to every turn.complete, keyed by the
 * frontmatter `name` (`routes-manager`), never by the gate alias
 * (`ravi-system-routes-manager`).
 */
function makeClaudeCatalogSkillVisibility(now = 100): RuntimeSkillVisibilitySnapshot {
  return {
    skills: [
      {
        id: "routes-manager",
        provider: "claude",
        state: "advertised",
        confidence: "declared",
        source: "plugin:ravi-system/routes",
        evidence: [{ kind: "plugin-bootstrap", observedAt: now }],
        loadedAt: null,
        lastSeenAt: now,
      },
      {
        id: "sessions",
        provider: "claude",
        state: "advertised",
        confidence: "declared",
        source: "plugin:ravi-system/sessions",
        evidence: [{ kind: "plugin-bootstrap", observedAt: now }],
        loadedAt: null,
        lastSeenAt: now,
      },
    ],
    loadedSkills: [],
    updatedAt: now,
  };
}

/**
 * What the gate persists for `ravi-system-routes-manager` today: alias
 * equivalence marks the record Claude already advertises under the short id.
 */
function makeGateLoadedRoutesSkillVisibility(): RuntimeSkillVisibilitySnapshot {
  return markLoadedFromSkillGate(makeClaudeCatalogSkillVisibility(100), {
    provider: "claude",
    skill: "ravi-system-routes-manager",
    source: "catalog:ravi-system/routes",
    toolName: "Bash",
    now: 200,
  });
}

/**
 * What sessions gated before alias equivalence still carry: the loaded record
 * sits under the gate alias, which no provider catalog ever re-announces.
 */
function makeLegacyGateAliasSkillVisibility(): RuntimeSkillVisibilitySnapshot {
  const catalog = makeClaudeCatalogSkillVisibility(100);
  return {
    skills: [
      {
        id: "ravi-system-routes-manager",
        provider: "claude",
        state: "loaded",
        confidence: "observed",
        source: "catalog:ravi-system/routes",
        evidence: [{ kind: "skill-gate", observedAt: 200, detail: "delivered by skill gate for Bash" }],
        loadedAt: 200,
        lastSeenAt: 200,
      },
      ...catalog.skills,
    ],
    loadedSkills: ["ravi-system-routes-manager"],
    updatedAt: 200,
  };
}

function makeClaudeTurnComplete(displayId: string): RuntimeEvent {
  return {
    type: "turn.complete",
    providerSessionId: displayId,
    session: {
      displayId,
      params: { sessionId: displayId, skillVisibility: makeClaudeCatalogSkillVisibility() },
    },
    usage: { inputTokens: 10, outputTokens: 4 },
  };
}

function seedRuntimeCredentialAttempt(id: string) {
  const credential = createRuntimeCredential({
    id,
    label: `Credential ${id}`,
    runtimeProvider: PROVIDER,
    upstreamProvider: "openai",
    authMethod: "api-key",
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "OPENAI_API_KEY",
        secretRef: `env:${id.toUpperCase()}_SECRET`,
        sourceHint: `${id.toUpperCase()}_SECRET`,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  const attemptId = reserveRuntimeCredentialAttempt({
    credentialId: credential.id,
    sessionKey: SESSION_KEY,
    sessionName: SESSION_NAME,
    runId: "run-1",
    runtimeProvider: credential.runtimeProvider,
    upstreamProvider: credential.upstreamProvider,
    model: MODEL,
  });

  return {
    attemptId,
    credentialId: credential.id,
    label: credential.label,
    fingerprint: credential.fingerprint,
    runtimeProvider: credential.runtimeProvider,
    ...(credential.upstreamProvider ? { upstreamProvider: credential.upstreamProvider } : {}),
    ...(credential.authMethod ? { authMethod: credential.authMethod } : {}),
    ...(credential.sessionCompatibilityKey ? { sessionCompatibilityKey: credential.sessionCompatibilityKey } : {}),
    resolvedEnv: {},
    sensitiveEnvKeys: credential.sensitiveEnvKeys,
    remoteForwardEnvKeys: credential.remoteForwardEnvKeys,
    bindings: credential.bindings,
  };
}

function seedAdapterTrace(streaming: RuntimeHostStreamingSession, turnId = "turn-1", prompt = "hello runtime"): void {
  const trace = recordAdapterRequestTrace({
    sessionKey: SESSION_KEY,
    sessionName: SESSION_NAME,
    agentId: AGENT_ID,
    runId: streaming.traceRunId,
    turnId,
    provider: PROVIDER,
    model: MODEL,
    prompt,
    systemPrompt: "## Identidade\n\nVoce e Ravi.",
    cwd: stateDir ?? "/tmp",
    resume: false,
    fork: false,
    source,
    deliveryBarrier: "after_tool",
    hasHooks: false,
    pluginNames: [],
    mcpServerNames: [],
    hasRemoteSpawn: false,
    toolAccessMode: "restricted",
    capabilitySummary: { ...capabilities },
  });

  if (!trace) {
    throw new Error("adapter trace was not recorded");
  }

  streaming.currentTraceTurnId = trace.turnId;
  streaming.currentTraceTurnStartedAt = trace.startedAt;
  streaming.currentTraceUserPromptSha256 = trace.userPromptSha256;
  streaming.currentTraceSystemPromptSha256 = trace.systemPromptSha256;
  streaming.currentTraceRequestBlobSha256 = trace.requestBlobSha256;
  streaming.currentTraceTurnTerminalRecorded = false;
  const provenance = streaming.currentTurnProvenance ?? classifyTurnProvenance({ source: streaming.currentSource });
  const attempt = crashRecovery.startTurnAttempt({
    turnId: trace.turnId,
    runId: streaming.traceRunId ?? "run-1",
    sessionKey: SESSION_KEY,
    sessionName: SESSION_NAME,
    agentId: AGENT_ID,
    provider: PROVIDER,
    model: streaming.currentModel,
    startedAt: trace.startedAt,
    requestBlobSha256: trace.requestBlobSha256,
    userPromptSha256: trace.userPromptSha256,
    systemPromptSha256: trace.systemPromptSha256,
    originKind: provenance.origin,
    source: streaming.currentSource ?? null,
    turnProvenance: provenance,
    deliveryBarrier: "after_tool",
    pendingIds: streaming.currentTurnPendingIds ?? [],
  });
  streaming.currentCrashRecoveryAttemptId = attempt.attemptId;
  bindRuntimeCredentialAttemptTurn(streaming.currentRuntimeCredential?.attemptId, turnId);
  markRuntimeCredentialAttemptStarted(streaming.currentRuntimeCredential?.attemptId);
}

async function runTraceLoop(
  streaming: RuntimeHostStreamingSession,
  runtimeSession: RuntimeSessionHandle,
  overrides: Partial<Parameters<typeof runRuntimeEventLoop>[0]> = {},
): Promise<void> {
  await runRuntimeEventLoop({
    runId: streaming.traceRunId ?? "run-1",
    sessionName: SESSION_NAME,
    session: makeSession(),
    agent: makeAgent(),
    streaming,
    runtimeSession,
    runtimeCapabilities: capabilities,
    model: MODEL,
    instanceId: "test-instance",
    defaultRuntimeProviderId: "claude",
    streamingSessions: new Map([[SESSION_NAME, streaming]]),
    stashedMessages: new Map(),
    safeEmit: async () => {},
    drainPendingStarts: () => {},
    crashRecovery,
    ...overrides,
  });
}

function runtimeRaceLatch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeRaceBrokerCredential(brokerId: string, turnId: string) {
  return {
    attemptId: `attempt_${turnId}`,
    credentialId: `model-broker:${brokerId}:profile_main`,
    modelBrokerId: brokerId,
    modelBrokerProfileRef: "profile_main",
    modelBrokerLeaseId: `lease_${turnId}`,
    modelBrokerRuntimeId: "runtime_race",
    modelBrokerSessionKey: SESSION_KEY,
    modelBrokerTurnId: turnId,
    modelBrokerRouteRevision: "route_race",
    modelBrokerCompatibilityRevision: "compat_race",
    modelBrokerSelectionCompatibilityKey: "selection_race",
    modelBrokerLeaseExpiresAt: Date.now() + 60_000,
    modelBrokerAttemptTerminal: false,
    label: "Ownership race broker attempt",
    fingerprint: "sha256:ownership-race",
    runtimeProvider: PROVIDER,
    authMethod: "model-broker",
    resolvedEnv: {},
    sensitiveEnvKeys: [],
    remoteForwardEnvKeys: [],
    bindings: [],
  };
}

describe("runtime session trace instrumentation", () => {
  let natsEmitSpy: ReturnType<typeof spyOn> | undefined;

  beforeEach(async () => {
    stateDir = await createIsolatedRuntimeState("ravi-runtime-trace-test-", {
      [MODEL]: {
        input_cost_per_token: 0.000001,
        output_cost_per_token: 0.000002,
        cache_read_input_token_cost: 0.0000005,
        cache_creation_input_token_cost: 0.00000125,
      },
    });
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir ?? "/tmp");
    crashRecovery = new RuntimeCrashRecoveryCoordinator({ instanceId: "trace-test" });
    crashRecovery.start();
    natsEmitSpy = spyOn(nats, "emit").mockImplementation(async () => {});
  });

  afterEach(async () => {
    natsEmitSpy?.mockRestore();
    natsEmitSpy = undefined;
    if (crashRecovery.acceptingDeliveries) {
      crashRecovery.stopGracefully("test_cleanup");
    }
    await cleanupIsolatedRuntimeState(stateDir);
    stateDir = null;
  });

  it("fixes the owner and execution of a native task at its start and wakes that owner (B2 and B5 of #1500)", async () => {
    // The owner is absent: the default executor runs in its place, under the owner's persisted session.
    getDb().query("UPDATE sessions SET name=?, agent_id='owner-x' WHERE session_key=?").run(SESSION_NAME, SESSION_KEY);
    const stream = await import("../omni/session-stream.js");
    const published: Array<{ name: string; payload: Record<string, unknown> }> = [];
    const publish = spyOn(stream, "publishSessionPrompt").mockImplementation(async (name, payload) => {
      published.push({ name, payload: payload as Record<string, unknown> });
    });
    const streaming = makeStreamingSession({ sessionAgentId: "owner-x" });
    seedAdapterTrace(streaming, "turn-native-origin");
    const rawTerminal = { type: "result", subtype: "success" };
    try {
      await runTraceLoop(
        streaming,
        nativeTraceSession([
          { type: "provider.raw", rawEvent: { type: "system", subtype: "task_started", task_id: "nt-1" } },
          { type: "provider.raw", rawEvent: rawTerminal },
          {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 1 },
            rawEvent: rawTerminal,
          },
          {
            type: "provider.raw",
            rawEvent: { type: "system", subtype: "task_updated", task_id: "nt-1", patch: { status: "completed" } },
          },
          {
            type: "provider.raw",
            rawEvent: { type: "system", subtype: "task_notification", task_id: "nt-1", status: "completed" },
          },
        ]),
        { session: { ...makeSession(), createdAt: getSession(SESSION_KEY)!.createdAt } },
      );
      for (let i = 0; i < 50 && published.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      publish.mockRestore();
    }
    const started = listSessionEventsForTest(SESSION_KEY).find(
      (event) => event.eventType === "background_task.started",
    );
    expect(started?.payloadJson).toMatchObject({ taskId: "nt-1", ownerAgentId: "owner-x", automationRunId: null });
    expect(published).toHaveLength(1);
    expect(published[0]!.name).toBe(SESSION_NAME);
    expect(readNativeWake(published[0]!.payload._nativeWakeId)?.prompt._backgroundTask).toMatchObject({
      kind: "native_task_finished",
      taskIds: ["nt-1"],
      originSessionKey: SESSION_KEY,
      originAgentId: "owner-x",
      originAutomationRunId: null,
    });
  });

  it("records an unread start origin so a restart still refuses it (B2 of #1500)", async () => {
    getDb().query("UPDATE sessions SET name=? WHERE session_key=?").run(SESSION_NAME, SESSION_KEY);
    const stream = await import("../omni/session-stream.js");
    const published: Array<Record<string, unknown>> = [];
    const publish = spyOn(stream, "publishSessionPrompt").mockImplementation(async (_name, payload) => {
      published.push(payload as Record<string, unknown>);
    });
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-native-unread");
    const rawTerminal = { type: "result", subtype: "success" };
    // The execution lookup fails while the task starts: its origin cannot be read.
    getDb().run("ALTER TABLE automation_child_runs RENAME TO automation_child_runs_hidden");
    try {
      await runTraceLoop(
        streaming,
        nativeTraceSession([
          { type: "provider.raw", rawEvent: { type: "system", subtype: "task_started", task_id: "nt-unread" } },
          { type: "provider.raw", rawEvent: rawTerminal },
          {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 1 },
            rawEvent: rawTerminal,
          },
          {
            type: "provider.raw",
            rawEvent: { type: "system", subtype: "task_notification", task_id: "nt-unread", status: "completed" },
          },
        ]),
        { session: { ...makeSession(), createdAt: getSession(SESSION_KEY)!.createdAt } },
      );
      for (let i = 0; i < 50 && published.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      getDb().run("ALTER TABLE automation_child_runs_hidden RENAME TO automation_child_runs");
      publish.mockRestore();
    }
    const started = listSessionEventsForTest(SESSION_KEY).find(
      (event) => event.eventType === "background_task.started",
    );
    expect(started?.payloadJson).toMatchObject({ taskId: "nt-unread", automationRunId: null, originUnresolved: true });
    expect(published).toHaveLength(1);
    expect(readNativeWake(published[0]!._nativeWakeId)?.prompt._backgroundTask).toMatchObject({
      taskIds: ["nt-unread"],
      originUnresolved: true,
    });
  });

  it("only records provider activity for the current runtime owner", async () => {
    const old = makeStreamingSession();
    seedAdapterTrace(old, "turn-old-signal");
    const oldAttemptId = old.currentCrashRecoveryAttemptId!;
    const replacement = makeStreamingSession({ traceRunId: "run-successor-signal" });
    const live = new Map([[SESSION_NAME, old]]);
    const waitingForOldEvent = runtimeRaceLatch();
    const releaseOldEvent = runtimeRaceLatch();
    let ownedSignal: ReturnType<typeof getRuntimeLiveState> | undefined;
    let lateSignal: ReturnType<typeof getRuntimeLiveState> | undefined;
    const signalStartedAt = Date.now();
    const runtime = makeRuntimeSession([]);
    runtime.events = (async function* (): AsyncGenerator<RuntimeEvent> {
      yield { type: "provider.activity" };
      ownedSignal = getRuntimeLiveState(SESSION_NAME);
      waitingForOldEvent.release();
      await releaseOldEvent.promise;
      yield { type: "provider.activity" };
      lateSignal = getRuntimeLiveState(SESSION_NAME);
      old.done = true;
    })();
    const loop = runTraceLoop(old, runtime, { streamingSessions: live });
    await waitingForOldEvent.promise;
    const persistedSignal = getDb()
      .query("SELECT * FROM runtime_turn_progress WHERE attempt_id = ?")
      .get(oldAttemptId) as { turn_id: string; last_signal_at: number } | null;
    live.set(SESSION_NAME, replacement);
    updateRuntimeLiveState(SESSION_NAME, {
      activity: "thinking",
      summary: "successor owns the live state",
      provider: "codex",
      runId: "run-successor-signal",
    });
    noteRuntimeTurnSignal(SESSION_NAME, "turn-successor-signal", 123);
    const successorSignal = getRuntimeLiveState(SESSION_NAME);
    releaseOldEvent.release();
    await loop;

    expect(ownedSignal?.turnId).toBe("turn-old-signal");
    expect(ownedSignal?.lastSignalAt).toBeGreaterThanOrEqual(signalStartedAt);
    expect(persistedSignal?.turn_id).toBe("turn-old-signal");
    expect(persistedSignal?.last_signal_at).toBeGreaterThanOrEqual(signalStartedAt);
    expect(getDb().query("SELECT * FROM runtime_turn_progress WHERE attempt_id = ?").get(oldAttemptId)).toEqual(
      persistedSignal,
    );
    expect(lateSignal).toEqual(successorSignal);
    expect(getRuntimeLiveState(SESSION_NAME)).toEqual(successorSignal);
    expect(live.get(SESSION_NAME)).toBe(replacement);
  });

  it("preserves a same-provider replacement after old completion awaits broker feedback", async () => {
    const brokerId = "ownership-race-completion";
    const feedbackEntered = runtimeRaceLatch();
    const releaseFeedback = runtimeRaceLatch();
    const replacementReady = runtimeRaceLatch();
    const closeReplacement = runtimeRaceLatch();
    const feedback: ModelBrokerAttemptFeedback[] = [];
    updateSessionName(SESSION_KEY, SESSION_NAME);
    registerModelBroker(brokerId, () => ({
      id: brokerId,
      async resolveRoute() {
        throw new Error("not used");
      },
      async reportAttempt(input) {
        feedback.push(input);
        feedbackEntered.release();
        await releaseFeedback.promise;
        return { recorded: true, nextAction: "retain" };
      },
    }));
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "native-before-race",
      runtimeSessionParams: { sessionId: "native-before-race" },
    });
    const old = makeStreamingSession({
      currentRuntimeCredential: makeRaceBrokerCredential(brokerId, "turn-old-await-feedback"),
      runtimeProviderConfigRevision: 0,
    });
    seedAdapterTrace(old, "turn-old-await-feedback");
    const replacement = makeStreamingSession({ traceRunId: "run-replacement", runtimeProviderConfigRevision: 0 });
    const live = new Map([[SESSION_NAME, old]]);
    const oldLoop = runTraceLoop(
      old,
      makeRuntimeSession([
        { type: "assistant.message", text: "Old turn completed successfully." },
        {
          type: "turn.complete",
          providerSessionId: "native-old-terminal",
          session: { displayId: "native-old-terminal", params: { sessionId: "native-old-terminal", owner: "old" } },
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheCreationTokens: 3 },
          execution: { model: MODEL },
        },
      ]),
      { session: getSession(SESSION_KEY)!, streamingSessions: live },
    );
    let replacementLoop: Promise<void> | undefined;
    try {
      await feedbackEntered.promise;
      expect(old.currentCrashRecoveryTerminal?.status).toBe("complete");
      live.set(SESSION_NAME, replacement);
      seedAdapterTrace(replacement, "turn-new-owner");
      const replacementRuntime: RuntimeSessionHandle = {
        provider: PROVIDER,
        events: (async function* () {
          yield {
            type: "turn.complete" as const,
            providerSessionId: "native-replacement",
            session: {
              displayId: "native-replacement",
              params: { sessionId: "native-replacement", owner: "replacement" },
            },
            usage: { inputTokens: 300, outputTokens: 40, cacheReadTokens: 50, cacheCreationTokens: 10 },
            execution: { model: MODEL },
          };
          replacementReady.release();
          await closeReplacement.promise;
        })(),
        interrupt: async () => {},
        close: async () => closeReplacement.release(),
      };
      replacementLoop = runTraceLoop(replacement, replacementRuntime, {
        session: getSession(SESSION_KEY)!,
        streamingSessions: live,
      });
      await replacementReady.promise;
      expect(getSession(SESSION_KEY)).toMatchObject({ providerSessionId: "native-replacement", contextTokens: 360 });
      releaseFeedback.release();
      await oldLoop;

      const persisted = getSession(SESSION_KEY);
      expect(persisted).toMatchObject({
        runtimeProvider: PROVIDER,
        runtimeProviderConfigRevision: 0,
        providerSessionId: "native-replacement",
        runtimeSessionDisplayId: "native-replacement",
        runtimeSessionParams: { sessionId: "native-replacement", owner: "replacement" },
        contextTokens: 360,
        inputTokens: 310,
        outputTokens: 44,
        totalTokens: 354,
      });
      expect(live.get(SESSION_NAME)).toBe(replacement);
      expect(replacement.abortController.signal.aborted).toBe(false);
      expect(getSessionTurn("turn-old-await-feedback")).toMatchObject({
        status: "complete",
        inputTokens: 10,
        outputTokens: 4,
        cacheReadTokens: 2,
        cacheCreationTokens: 3,
      });
      expect(getRuntimeLiveStateForSession(persisted!)).toMatchObject({ runId: "run-replacement" });
      expect(getRecentHistory(SESSION_NAME).some((row) => row.content === "Old turn completed successfully.")).toBe(
        true,
      );
      expect(feedback).toEqual([expect.objectContaining({ outcome: "succeeded" })]);
      expect(
        getDb()
          .prepare("SELECT COUNT(*) AS count, SUM(input_tokens) AS input FROM cost_events WHERE session_key = ?")
          .get(SESSION_KEY),
      ).toMatchObject({ count: 2, input: 310 });
      expect(getSessionTurn("turn-old-await-feedback")?.costUsd).toBeCloseTo(0.00002275, 10);
    } finally {
      releaseFeedback.release();
      closeReplacement.release();
      replacement.abortController.abort();
      await Promise.all([oldLoop, replacementLoop]);
      unregisterModelBroker(brokerId);
    }
  });

  it("does not reset or revoke a replacement while context failure awaits broker feedback", async () => {
    const feedbackEntered = runtimeRaceLatch();
    const releaseFeedback = runtimeRaceLatch();
    const brokerId = "ownership-race-context-failure";
    const feedback: ModelBrokerAttemptFeedback[] = [];
    registerModelBroker(brokerId, () => ({
      id: brokerId,
      async resolveRoute() {
        throw new Error("not used");
      },
      async reportAttempt(input) {
        feedback.push(input);
        feedbackEntered.release();
        await releaseFeedback.promise;
        return { recorded: true, nextAction: "retain" };
      },
    }));
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "native-before-recovery",
      runtimeSessionParams: { sessionId: "native-before-recovery" },
    });
    const active = createQueuedRuntimeUserMessage({ prompt: "recover the old request", source, _agentId: AGENT_ID });
    const old = makeStreamingSession({
      pendingMessages: [active],
      currentTurnPendingIds: [active.pendingId!],
      currentRuntimeCredential: makeRaceBrokerCredential(brokerId, "turn-old-await-recovery"),
    });
    seedAdapterTrace(old, "turn-old-await-recovery");
    const replacement = makeStreamingSession({ traceRunId: "run-recovery-replacement" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "new owner successor", source, _agentId: AGENT_ID });
    const successorQueue = [successor];
    const live = new Map([[SESSION_NAME, old]]);
    const stash = new Map<string, RuntimeUserMessage[]>();
    const restarts: unknown[] = [];
    const loop = runTraceLoop(
      old,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error:
            "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
          recoverable: false,
        },
      ]),
      {
        session: getSession(SESSION_KEY)!,
        streamingSessions: live,
        stashedMessages: stash,
        restartStashedSession: async (input) => {
          restarts.push(input);
        },
      },
    );
    try {
      await feedbackEntered.promise;
      expect(old.currentCrashRecoveryTerminal?.status).toBe("failed");
      live.set(SESSION_NAME, replacement);
      stash.set(SESSION_NAME, successorQueue);
      updateProviderSession(SESSION_KEY, PROVIDER, "native-recovery-replacement", {
        runtimeSessionParams: { sessionId: "native-recovery-replacement", owner: "replacement" },
        runtimeSessionDisplayId: "native-recovery-replacement",
      });
      const replacementContext = createRuntimeContext({
        kind: "turn-runtime",
        agentId: AGENT_ID,
        sessionKey: SESSION_KEY,
        sessionName: SESSION_NAME,
        capabilities: [],
      });
      releaseFeedback.release();
      await loop;

      expect(getSession(SESSION_KEY)).toMatchObject({
        runtimeProvider: PROVIDER,
        providerSessionId: "native-recovery-replacement",
        runtimeSessionParams: { sessionId: "native-recovery-replacement", owner: "replacement" },
      });
      expect(dbGetContext(replacementContext.contextId)?.revokedAt).toBeUndefined();
      expect(stash.get(SESSION_NAME)).toBe(successorQueue);
      expect(live.get(SESSION_NAME)).toBe(replacement);
      expect(replacement.abortController.signal.aborted).toBe(false);
      expect(restarts).toEqual([]);
      expect(getSessionTurn("turn-old-await-recovery")?.status).toBe("failed");
      expect(feedback).toEqual([expect.objectContaining({ outcome: "provider_failed", effectState: "none" })]);
      expect(
        listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "session.context_window_exhausted"),
      ).toBe(false);
    } finally {
      releaseFeedback.release();
      await loop;
      unregisterModelBroker(brokerId);
    }
  });

  it("does not restart a replacement after final cleanup awaits broker abandonment", async () => {
    const brokerId = "ownership-race-cleanup";
    const feedbackEntered = runtimeRaceLatch();
    const releaseFeedback = runtimeRaceLatch();
    const feedback: ModelBrokerAttemptFeedback[] = [];
    registerModelBroker(brokerId, () => ({
      id: brokerId,
      async resolveRoute() {
        throw new Error("not used");
      },
      async reportAttempt(input) {
        feedback.push(input);
        feedbackEntered.release();
        await releaseFeedback.promise;
        return { recorded: true, nextAction: "retain" };
      },
    }));
    const active = createQueuedRuntimeUserMessage({ prompt: "old unfinished request", source, _agentId: AGENT_ID });
    const old = makeStreamingSession({
      pendingMessages: [active],
      currentTurnPendingIds: [active.pendingId!],
      currentRuntimeCredential: makeRaceBrokerCredential(brokerId, "turn-old-await-cleanup"),
    });
    seedAdapterTrace(old, "turn-old-await-cleanup");
    const live = new Map([[SESSION_NAME, old]]);
    const stash = new Map<string, RuntimeUserMessage[]>();
    const restarts: unknown[] = [];
    let drains = 0;
    const loop = runTraceLoop(old, makeRuntimeSession([]), {
      streamingSessions: live,
      stashedMessages: stash,
      restartStashedSession: async (input) => {
        restarts.push(input);
      },
      drainPendingStarts: () => {
        drains++;
      },
    });
    try {
      await feedbackEntered.promise;
      expect(stash.get(SESSION_NAME)?.map((entry) => entry.message.content)).toEqual(["old unfinished request"]);
      const replacement = makeStreamingSession({ traceRunId: "run-cleanup-replacement" });
      const replacementQueue = [createQueuedRuntimeUserMessage({ prompt: "replacement request", source })];
      live.set(SESSION_NAME, replacement);
      stash.set(SESSION_NAME, replacementQueue);
      releaseFeedback.release();
      await loop;

      expect(restarts).toEqual([]);
      expect(drains).toBe(0);
      expect(live.get(SESSION_NAME)).toBe(replacement);
      expect(stash.get(SESSION_NAME)).toBe(replacementQueue);
      expect(replacement.abortController.signal.aborted).toBe(false);
      expect(feedback).toEqual([expect.objectContaining({ outcome: "abandoned" })]);
      expect(getSessionTurn("turn-old-await-cleanup")?.status).toBe("aborted");
    } finally {
      releaseFeedback.release();
      await loop;
      unregisterModelBroker(brokerId);
    }
  });

  it("the idle timer of the host does not evict a session someone is on a call with, and evicts once the call ends", async () => {
    const previousTtl = process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
    process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = "10";
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir!, { name: SESSION_NAME });
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const runtime = makeRuntimeSessionThenHang([
      {
        type: "turn.complete",
        providerSessionId: "held-provider-session",
        session: { displayId: "held-provider-session", params: {} },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);
    const streaming = makeStreamingSession({ queryHandle: runtime });
    const doneAtEachCheck: boolean[] = [];
    try {
      await runTraceLoop(streaming, runtime, {
        isRuntimeSessionHeld: () => {
          doneAtEachCheck.push(streaming.done);
          // Three timer firings with the call open, then it ends.
          return doneAtEachCheck.length <= 3;
        },
      });
      // Held: the handle stayed up at every firing. The fourth firing, with no call, evicted it.
      expect(doneAtEachCheck).toEqual([false, false, false, false]);
      expect(
        listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "session.idle_evicted"),
      ).toHaveLength(1);
    } finally {
      streaming.abortController.abort();
      if (previousTtl === undefined) delete process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
      else process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = previousTtl;
    }
  });

  it("a hold check that throws does not keep the idle timer from evicting", async () => {
    const previousTtl = process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
    process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = "10";
    getOrCreateSession(SESSION_KEY, AGENT_ID, stateDir!, { name: SESSION_NAME });
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const runtime = makeRuntimeSessionThenHang([
      {
        type: "turn.complete",
        providerSessionId: "held-provider-session",
        session: { displayId: "held-provider-session", params: {} },
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    ]);
    const streaming = makeStreamingSession({ queryHandle: runtime });
    try {
      await runTraceLoop(streaming, runtime, {
        isRuntimeSessionHeld: () => {
          throw new Error("voice store unavailable");
        },
      });
      expect(
        listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "session.idle_evicted"),
      ).toHaveLength(1);
    } finally {
      streaming.abortController.abort();
      if (previousTtl === undefined) delete process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
      else process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = previousTtl;
    }
  });

  for (const child of [false, true]) {
    for (const gate of ["compatible", "skill", "credential", "quota", "reset", "missing", "provider"] as const) {
      it(`cold start after idle eviction preserves context (${child ? "child" : "root"}, ${gate})`, async () => {
        const sessionKey = child ? `${SESSION_KEY}:thread:continuity` : SESSION_KEY;
        const sessionName = child ? "cold-child" : SESSION_NAME;
        const previousTtl = process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
        process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = "10";
        const session = getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionName });
        updateSessionName(sessionKey, sessionName);
        if (child) updateProviderSession(SESSION_KEY, PROVIDER, "unrelated-parent-state");
        saveMessage(sessionName, "user", "Implementar apenas o endpoint de status.");
        saveMessage(sessionName, "assistant", "Decidido: endpoint GET /status, teste focado, sem deploy.");
        saveMessage("another-session", "assistant", "NEVER IMPORT OTHER SESSION CONTEXT");
        const params = {
          sessionId: "previous-provider-session",
          skillVisibility: gate === "skill" ? makeSkillVisibility("advertised") : makeRaviTaskSkillVisibility(),
          ...(gate === "credential" || gate === "quota"
            ? {
                runtimeCredential: {
                  credentialId: "previous-account",
                  fingerprint: "previous",
                  runtimeProvider: PROVIDER,
                },
              }
            : {}),
        };
        const oldRuntime = makeRuntimeSessionThenHang([
          {
            type: "turn.complete",
            providerSessionId: "previous-provider-session",
            session: { displayId: "previous-provider-session", params },
            usage: { inputTokens: 10, outputTokens: 4 },
          },
        ]);
        const oldStreaming = makeStreamingSession({ queryHandle: oldRuntime });
        const live = new Map([[sessionName, oldStreaming]]);
        const provider: SessionRuntimeProvider = {
          id: PROVIDER,
          getCapabilities: () => capabilities,
          startSession: () => makeRuntimeSession([]),
        };
        registerRuntimeProvider(PROVIDER, () => provider);
        try {
          await runTraceLoop(oldStreaming, oldRuntime, { sessionName, session, streamingSessions: live });
          expect(listSessionEventsForTest(sessionKey).some((event) => event.eventType === "session.idle_evicted")).toBe(
            true,
          );
          expect(live.has(sessionName)).toBe(false);
          expect(getSession(sessionKey)?.providerSessionId).toBe("previous-provider-session");

          if (gate === "quota") {
            seedRuntimeCredentialAttempt("previous-account");
            recordRuntimeCredentialFailure("previous-account", {
              runtimeProvider: PROVIDER,
              kind: "quota_exhausted",
              scope: "account",
              confidence: "high",
              retryableByCredential: true,
              source: "sdk-error",
              resetAt: Date.now() + 60_000,
            });
            createRuntimeCredential({
              id: "peer",
              label: "Peer",
              runtimeProvider: PROVIDER,
              agentAllowlist: [AGENT_ID],
              modelAllowlist: [MODEL],
              bindings: [
                {
                  sourceKind: "provider-profile",
                  targetKind: "auth-profile",
                  targetName: "profile",
                  secretRef: "file:/fixture",
                  sensitive: true,
                  remoteForward: false,
                },
              ],
            });
          }
          if (gate === "reset") resetSession(sessionKey);
          if (gate === "missing") clearProviderSession(sessionKey);
          const prompt = { prompt: "pode implementar" };
          const stored = getSession(sessionKey)!;
          if (gate === "provider") {
            stored.runtimeProvider = "previous-provider";
            stored.runtimeProviderOverride = PROVIDER;
          }
          const resolved = resolveRuntimeSession({
            sessionName,
            prompt,
            defaultRuntimeProviderId: PROVIDER,
            identity: {
              sessionEntry: stored,
              session: stored,
              agentId: AGENT_ID,
              agent: makeAgent(),
              agentCwd: stateDir!,
              sessionCwd: stateDir!,
              dbSessionKey: sessionKey,
            },
          })!;
          expect(resolved.canResumeStoredSession).toBe(!["reset", "missing", "provider"].includes(gate));
          saveMessage(sessionName, "user", prompt.prompt);
          const streaming = makeStreamingSession({ pendingMessages: [createQueuedRuntimeUserMessage(prompt)] });
          const { runtimeRequest } = await buildRuntimeStartRequest({
            runId: "run-cold-start",
            sessionName,
            prompt,
            session: stored,
            agent: makeAgent(),
            runtimeProviderId: PROVIDER,
            runtimeProvider: provider,
            runtimeCapabilities: capabilities,
            sessionCwd: stateDir!,
            dbSessionKey: sessionKey,
            model: MODEL,
            runtimeResolution: {
              options: { model: MODEL },
              sources: { model: "agent_default", effort: null, thinking: null },
              hasTaskRuntimeContext: false,
            },
            storedRuntimeSessionParams: resolved.storedRuntimeSessionParams,
            storedProviderSessionId: resolved.storedProviderSessionId,
            canResumeStoredSession: resolved.canResumeStoredSession,
            resumeDecision: resolved.resumeDecision,
            streamingSession: streaming,
            stashedMessages: new Map(),
            defaultRuntimeProviderId: PROVIDER,
            crashRecovery,
          });
          try {
            const yielded = await runtimeRequest.prompt.next();
            const content = yielded.value!.message.content;
            expect(content).toContain("pode implementar");
            expect(content).not.toContain("NEVER IMPORT OTHER SESSION CONTEXT");
            expect(runtimeRequest.forkSession).toBeUndefined();
            if (gate === "quota") expect(streaming.quotaEpisodeId).toBeTruthy();
            if (gate === "compatible") {
              expect(runtimeRequest.resume).toBe("previous-provider-session");
              expect(content).not.toContain("Runtime Context Recovery");
            } else if (gate === "reset") {
              expect(runtimeRequest.resume).toBeUndefined();
              expect(content).not.toContain("Runtime Context Recovery");
              expect(content).not.toContain("Decidido:");
              expect(getRecentHistory(sessionName).some((message) => message.content.startsWith("Decidido:"))).toBe(
                true,
              );
            } else {
              expect(runtimeRequest.resume).toBeUndefined();
              expect(runtimeRequest.resumeSession).toBeUndefined();
              expect(content).toContain("Decidido: endpoint GET /status, teste focado, sem deploy.");
              expect(content).toContain("# Current Request\npode implementar");
              expect(
                listSessionEventsForTest(sessionKey).find((event) => event.eventType === "runtime.continuity")
                  ?.payloadJson,
              ).toMatchObject({
                strategy: "durable_history",
                reason: {
                  skill: "skill_visibility_changed",
                  credential: "credential_changed",
                  quota: "credential_changed",
                  missing: "missing_provider_session",
                  provider: "provider_mismatch",
                }[gate],
              });
            }
            expect(getRecentHistory(sessionName).filter((message) => message.content === prompt.prompt)).toHaveLength(
              1,
            );
            // A second turn on this live handle must not repeat the recovery block.
            streaming.turnActive = false;
            streaming.pendingMessages = [createQueuedRuntimeUserMessage({ prompt: "segundo turno" })];
            streaming.onTurnComplete?.();
            const second = await runtimeRequest.prompt.next();
            expect(second.value!.message.content).toBe("segundo turno");
          } finally {
            streaming.done = true;
            streaming.onTurnComplete?.();
            await runtimeRequest.prompt.return(undefined);
          }
        } finally {
          unregisterRuntimeProvider(PROVIDER);
          oldStreaming.abortController.abort();
          if (previousTtl === undefined) delete process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
          else process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = previousTtl;
        }
      });
    }
  }

  for (const clean of [true, false]) {
    it(`a thread asked for ${clean ? "with" : "without"} --clean-context ${clean ? "skips" : "loads"} the workspace instructions`, async () => {
      const cwd = stateDir ?? "/tmp";
      const rulesDir = join(cwd, ".ravi", "rules");
      mkdirSync(rulesDir, { recursive: true });
      writeFileSync(join(cwd, "AGENTS.md"), "# Orchestration\n\nYou orchestrate: open threads, never do the work.\n");
      writeFileSync(join(rulesDir, "project-tracking.md"), "Clean ctx Ravi rule.\n");
      const threadKey = `${SESSION_KEY}:thread:1796297000.000100`;
      getOrCreateSession(threadKey, AGENT_ID, cwd);
      const lifecycle = createSlackThreadLifecycle({
        parentSessionKey: SESSION_KEY,
        parentSessionName: SESSION_NAME,
        accountId: "ravi-slack",
        instanceId: "instance-1",
        platformChatId: "D0TEST",
        initialPrompt: "review this PR",
        ...(clean ? { workspaceInstructions: "skip" as const } : {}),
      });
      markSlackThreadRootDelivered({ requestId: lifecycle.requestId, providerThreadId: "1796297000.000100" });
      const claim = claimSlackThreadCreation({ requestId: lifecycle.requestId });
      completeSlackThreadCreation({
        requestId: lifecycle.requestId,
        claimId: claim!.creationClaimId!,
        childSessionKey: threadKey,
        childSessionName: `${SESSION_NAME}-t`,
        threadCanonicalChatId: "chat_thread_1",
      });

      const streaming = makeStreamingSession({
        sessionKey: threadKey,
        pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "review this PR", source })],
      });
      const provider: SessionRuntimeProvider = {
        id: PROVIDER,
        getCapabilities: () => capabilities,
        startSession: () => makeRuntimeSession([]),
      };
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: `run-clean-${clean}`,
        sessionName: SESSION_NAME,
        prompt: { prompt: "review this PR", source },
        session: { ...makeSession(), sessionKey: threadKey },
        agent: makeAgent({ systemPromptAppend: "Clean ctx agent instruction.", settingSources: ["user", "project"] }),
        runtimeProviderId: PROVIDER,
        runtimeProvider: provider,
        runtimeCapabilities: capabilities,
        sessionCwd: cwd,
        dbSessionKey: threadKey,
        model: MODEL,
        configModel: MODEL,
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
        crashRecovery,
      });

      // What the provider is told: Claude drops `project`, Codex and Pi read `workspaceInstructions`.
      // Setting sources stay (project denies and hooks still apply); Claude excludes the memory files instead.
      expect(runtimeRequest.settingSources).toEqual(["user", "project"]);
      expect(runtimeRequest.workspaceInstructions).toBe(clean ? "skip" : undefined);
      if (clean) {
        expect(runtimeRequest.systemPromptAppend).not.toContain("You orchestrate");
        expect(runtimeRequest.systemPromptAppend).not.toContain("## Workspace Instructions");
        expect(runtimeRequest.systemPromptAppend).not.toContain("Clean ctx Ravi rule.");
        // The agent's own instructions are its contract and stay.
        expect(runtimeRequest.systemPromptAppend).toContain("Clean ctx agent instruction.");
        expect(runtimeRequest.systemPromptAppend).toContain("## Clean Context");
      } else {
        expect(runtimeRequest.systemPromptAppend).toContain("You orchestrate");
        expect(runtimeRequest.systemPromptAppend).toContain("Clean ctx Ravi rule.");
        expect(runtimeRequest.systemPromptAppend).toContain("Clean ctx agent instruction.");
        expect(runtimeRequest.systemPromptAppend).not.toContain("## Clean Context");
      }

      // And the trace of the assembled prompt says the same.
      await runtimeRequest.prompt.next();
      const turn = getSessionTurn(streaming.currentTraceTurnId ?? "");
      const systemPrompt = getSessionTraceBlob(turn?.systemPromptSha256 ?? "")?.contentText ?? "";
      expect(systemPrompt.includes("You orchestrate")).toBe(!clean);
      expect(getSessionTraceBlob(turn?.requestBlobSha256 ?? "")?.contentJson).toMatchObject({
        workspace_instructions: clean ? "skip" : "load",
        settings_sources: ["user", "project"],
      });
    });
  }

  for (const [reads, sources, remote, envSays] of [
    [true, ["project"], undefined, true],
    [true, ["user"], undefined, true],
    [true, ["user", "project"], undefined, true],
    [true, ["project"], "vm-remote", true],
    [true, ["project"], "worker:w1", true],
    // The runtime reads the file, but not with this request's environment (Claude Code's simple mode, for one).
    [true, ["project"], undefined, false],
    [false, ["project"], undefined, true],
  ] as const) {
    const leftOut = reads && envSays && sources.length === 1 && sources[0] === "project" && remote === undefined;
    it(`a runtime that ${reads ? "reads" : "does not read"} project instructions${envSays ? "" : " (not with this request's env)"} with ${sources.join(",")} settings${remote ? ` on ${remote}` : ""} gets Ravi's copy ${leftOut ? "left out" : "in"}`, async () => {
      const cwd = stateDir ?? "/tmp";
      writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nNative marker 51c9.\n");
      rmSync(join(cwd, "CLAUDE.md"), { force: true });
      const streaming = makeStreamingSession({
        pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "oi", source })],
      });
      const askedWith: Array<Readonly<Record<string, string>>> = [];
      const providerCapabilities: RuntimeCapabilities = {
        ...capabilities,
        systemPrompt: {
          ...capabilities.systemPrompt,
          ...(reads
            ? {
                readsProjectInstructions: (env: Readonly<Record<string, string>>) => {
                  askedWith.push(env);
                  return envSays;
                },
              }
            : {}),
        },
        supportsRemoteSpawn: true,
      };
      const provider: SessionRuntimeProvider = {
        id: PROVIDER,
        getCapabilities: () => providerCapabilities,
        startSession: () => makeRuntimeSession([]),
      };
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: `run-native-${reads}-${envSays}-${sources.join("")}-${remote ?? "local"}`,
        sessionName: SESSION_NAME,
        prompt: { prompt: "oi", source },
        session: makeSession(),
        agent: makeAgent({ settingSources: [...sources], ...(remote ? { remote } : {}) }),
        runtimeProviderId: PROVIDER,
        runtimeProvider: provider,
        runtimeCapabilities: providerCapabilities,
        sessionCwd: cwd,
        dbSessionKey: SESSION_KEY,
        model: MODEL,
        configModel: MODEL,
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
        crashRecovery,
      });

      expect(runtimeRequest.systemPromptAppend.includes("Native marker 51c9.")).toBe(!leftOut);
      expect(runtimeRequest.systemPromptAppend).toContain("## Workspace Instructions");
      // Asked with the environment the runtime starts with, not the daemon's.
      if (reads) {
        expect(askedWith).toHaveLength(1);
        expect(askedWith[0]).toBe(runtimeRequest.env as Readonly<Record<string, string>>);
      }
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return(undefined);
    });
  }

  it("a thread asked for with --agent runs as that agent: its directory, instructions and identity, kept across prompts", async () => {
    const parentCwd = stateDir ?? "/tmp";
    writeFileSync(
      join(parentCwd, "AGENTS.md"),
      "# Orchestration\n\nYou orchestrate: open threads, never do the work.\n",
    );
    // The chosen agent's workspace, outside the parent's directory.
    const reviewerCwd = mkdtempSync(join(process.cwd(), ".ravi-reviewer-workspace-"));
    writeFileSync(join(reviewerCwd, "AGENTS.md"), "# Reviewer\n\nYou are an independent reviewer: follow the brief.\n");
    mkdirSync(join(reviewerCwd, ".ravi", "rules"), { recursive: true });
    writeFileSync(join(reviewerCwd, ".ravi", "rules", "lenses.md"), "Reviewer lens rule.\n");
    dbCreateAgent({ id: "reviewer", cwd: reviewerCwd });
    configStore.refresh();
    try {
      const threadKey = `${SESSION_KEY}:thread:1796297000.000300`;
      const childName = `${SESSION_NAME}-review`;
      const lifecycle = createSlackThreadLifecycle({
        parentSessionKey: SESSION_KEY,
        parentSessionName: SESSION_NAME,
        accountId: "ravi-slack",
        instanceId: "instance-1",
        platformChatId: "D0TEST",
        initialPrompt: "review",
        childAgentId: "reviewer",
      });
      markSlackThreadRootDelivered({ requestId: lifecycle.requestId, providerThreadId: "1796297000.000300" });
      const claim = claimSlackThreadCreation({ requestId: lifecycle.requestId });
      completeSlackThreadCreation({
        requestId: lifecycle.requestId,
        claimId: claim!.creationClaimId!,
        childSessionKey: threadKey,
        childSessionName: childName,
        threadCanonicalChatId: "chat_thread_3",
      });
      // The child is the chosen agent in the chosen agent's directory, as the lifecycle materializes it.
      getOrCreateSession(threadKey, "reviewer", reviewerCwd, { name: childName });
      expect(chosenThreadChildAgentId(threadKey)).toBe("reviewer");
      // A prompt that names the parent's agent (a relay or a notice addressed by the parent) does not move it back.
      const identity = resolveRuntimeSessionIdentity({
        sessionName: childName,
        prompt: { prompt: "review", source, _agentId: AGENT_ID },
      });
      expect(identity).toMatchObject({ agentId: "reviewer", sessionCwd: reviewerCwd, dbSessionKey: threadKey });
      expect(getSession(threadKey)).toMatchObject({ agentId: "reviewer", agentCwd: reviewerCwd });

      const streaming = makeStreamingSession({
        sessionKey: threadKey,
        pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "review", source })],
      });
      const provider: SessionRuntimeProvider = {
        id: PROVIDER,
        getCapabilities: () => capabilities,
        startSession: () => makeRuntimeSession([]),
      };
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: "run-agent-child",
        sessionName: childName,
        prompt: { prompt: "review", source },
        session: identity!.session,
        agent: makeAgent({ id: "reviewer", cwd: reviewerCwd, systemPromptAppend: "Reviewer contract line." }),
        runtimeProviderId: PROVIDER,
        runtimeProvider: provider,
        runtimeCapabilities: capabilities,
        sessionCwd: identity!.sessionCwd,
        dbSessionKey: threadKey,
        model: MODEL,
        configModel: MODEL,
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
        crashRecovery,
      });

      // The reviewer's workspace is the child's own: its instructions and rules load the normal way.
      expect(runtimeRequest.systemPromptAppend).toContain("You are an independent reviewer");
      expect(runtimeRequest.systemPromptAppend).toContain("Reviewer lens rule.");
      expect(runtimeRequest.systemPromptAppend).not.toContain("You orchestrate");
      expect(runtimeRequest.systemPromptAppend).toContain("Reviewer contract line.");
      expect(runtimeRequest.workspaceInstructions).toBeUndefined();
      expect(runtimeRequest.cwd).toBe(reviewerCwd);

      await runtimeRequest.prompt.next();
      const turn = getSessionTurn(streaming.currentTraceTurnId ?? "");
      const systemPrompt = getSessionTraceBlob(turn?.systemPromptSha256 ?? "")?.contentText ?? "";
      expect(systemPrompt).toContain("You are an independent reviewer");
      expect(systemPrompt).not.toContain("You orchestrate");
      expect(getSessionTraceBlob(turn?.requestBlobSha256 ?? "")?.contentJson).toMatchObject({
        cwd: reviewerCwd,
        workspace_instructions: "load",
      });

      // The chosen agent removed later: the next start refuses with the cause, never the parent's agent.
      dbDeleteAgent("reviewer");
      configStore.refresh();
      expect(() =>
        resolveRuntimeSessionIdentity({
          sessionName: childName,
          prompt: { prompt: "again", source, _agentId: AGENT_ID },
        }),
      ).toThrow("The agent this thread runs as no longer exists: reviewer");
      expect(getSession(threadKey)?.agentId).toBe("reviewer");
    } finally {
      rmSync(reviewerCwd, { recursive: true, force: true });
    }
  });

  it("records adapter.request with prompt blobs when the runtime prompt generator yields", async () => {
    const rulesDir = join(stateDir ?? "/tmp", ".ravi", "rules");
    mkdirSync(rulesDir, { recursive: true });
    writeFileSync(join(stateDir ?? "/tmp", "AGENTS.md"), "# Trace Workspace\n\nTrace workspace instruction.\n");
    writeFileSync(join(rulesDir, "project-tracking.md"), "Trace Ravi rule.\n");

    const streaming = makeStreamingSession({
      pendingMessages: [
        createQueuedRuntimeUserMessage({
          prompt: "hello trace",
          source,
          deliveryBarrier: "after_tool",
          taskBarrierTaskId: "task-1",
        }),
        createQueuedRuntimeUserMessage({
          prompt: "source-less follow-up",
          deliveryBarrier: "after_tool",
        }),
      ],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };

    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-build-1",
      sessionName: SESSION_NAME,
      prompt: {
        prompt: "hello trace",
        source,
        taskBarrierTaskId: "task-1",
        deliveryBarrier: "after_tool",
      },
      session: makeSession(),
      agent: makeAgent({ systemPromptAppend: "Trace agent instruction.", effort: "high" }),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      configModel: MODEL,
      runtimeResolution: {
        options: { model: MODEL, effort: "high", thinking: "normal" },
        sources: { model: "agent_default", effort: "task_override", thinking: "task_override" },
        hasTaskRuntimeContext: true,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: source,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect(runtimeRequest.env).toMatchObject({
      RAVI_INSTANCE_ID: "instance-1",
      RAVI_CANONICAL_CHAT_ID: "chat_1",
      RAVI_ACTOR_TYPE: "contact",
      RAVI_CONTACT_ID: "contact_1",
      RAVI_PLATFORM_IDENTITY_ID: "pi_contact_1",
      RAVI_RAW_SENDER_ID: "5511999999999@s.whatsapp.net",
      RAVI_NORMALIZED_SENDER_ID: "5511999999999",
    });

    const yielded = await runtimeRequest.prompt.next();
    expect(yielded.value?.message.content).toBe("hello trace");
    const attemptId = streaming.currentCrashRecoveryAttemptId;
    expect(attemptId).toBeTruthy();
    expect(getRuntimeTurnAttempt(attemptId!)).toMatchObject({
      status: "running",
      sessionKey: SESSION_KEY,
      sessionName: SESSION_NAME,
      agentId: AGENT_ID,
      provider: PROVIDER,
      model: MODEL,
      originKind: "task",
      deliveryBarrier: "after_tool",
      taskBarrierTaskId: "task-1",
      pendingIds: [streaming.currentTurnPendingIds?.[0]],
      startedTool: false,
      materializedOutput: false,
    });
    const events = listSessionEventsForTest(SESSION_KEY);
    const adapterRequest = events.find((event) => event.eventType === "adapter.request");
    expect(adapterRequest?.messageId).toBe("wamid-1");
    expect(adapterRequest).toMatchObject({
      canonicalChatId: "chat_1",
      actorType: "contact",
      contactId: "contact_1",
      platformIdentityId: "pi_contact_1",
      rawSenderId: "5511999999999@s.whatsapp.net",
      normalizedSenderId: "5511999999999",
      identityConfidence: 1,
      identityProvenance: { source: "test" },
    });
    expect(adapterRequest?.payloadJson).toMatchObject({
      run_id: "run-build-1",
      session_key: SESSION_KEY,
      provider: PROVIDER,
      model: MODEL,
      // The queued turn records the options it resolved for itself.
      effort: "high",
      thinking: null,
      model_source: "global_default",
      effort_source: "agent_default",
      thinking_source: null,
      cwd: stateDir,
      delivery_barrier: "after_tool",
      task_barrier_task_id: "task-1",
      tool_access_mode: "restricted",
      turn_provenance: {
        origin: "task",
        background: true,
        automationOriginated: true,
        automationId: "task:task-1",
        reason: "prompt.taskBarrierTaskId",
      },
    });
    expect(streaming.currentTurnProvenance).toMatchObject({ origin: "task", background: true });

    const turn = getSessionTurn(streaming.currentTraceTurnId ?? "");
    expect(turn?.status).toBe("running");
    const systemPrompt = getSessionTraceBlob(turn?.systemPromptSha256 ?? "")?.contentText;
    expect(systemPrompt).toContain("## Identidade");
    expect(systemPrompt).toContain("## Workspace Instructions");
    expect(systemPrompt).toContain("Trace workspace instruction.");
    expect(systemPrompt).toContain("## Ravi Rules");
    expect(systemPrompt).toContain("Trace Ravi rule.");
    expect(systemPrompt).toContain("## Agent Instructions");
    expect(systemPrompt).toContain("Trace agent instruction.");
    expect(getSessionTraceBlob(turn?.userPromptSha256 ?? "")?.contentText).toBe("hello trace");
    expect(getSessionTraceBlob(turn?.requestBlobSha256 ?? "")?.contentJson).toMatchObject({
      user_prompt_chars: "hello trace".length,
      system_prompt_sha256: turn?.systemPromptSha256,
      user_prompt_sha256: turn?.userPromptSha256,
      system_prompt_section_metadata: expect.arrayContaining([
        expect.objectContaining({
          id: "workspace.instructions",
          title: "Workspace Instructions",
          source: join(stateDir ?? "/tmp", "AGENTS.md"),
          chars: expect.any(Number),
          sha256: expect.any(String),
        }),
        expect.objectContaining({
          id: "ravi.rules",
          title: "Ravi Rules",
          source: rulesDir,
          chars: expect.any(Number),
          sha256: expect.any(String),
        }),
        expect.objectContaining({
          id: "agent.system_prompt_append",
          title: "Agent Instructions",
          source: "agent:main:systemPromptAppend",
          chars: "Trace agent instruction.".length,
          sha256: expect.any(String),
        }),
      ]),
    });

    streaming.turnActive = false;
    streaming.onTurnComplete?.();
    const sourceLessTurn = await runtimeRequest.prompt.next();
    expect(sourceLessTurn.value?.message.content).toBe("source-less follow-up");
    expect(streaming.currentSource).toBeUndefined();

    streaming.done = true;
    streaming.onTurnComplete?.();
    await runtimeRequest.prompt.return?.(undefined);
  });

  it("records the hash of the permission a turn runs with, tied to that turn, and it matches the turn's own capabilities", async () => {
    const streaming = makeStreamingSession({
      pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "hello permission trace", source })],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-permission-trace",
      sessionName: SESSION_NAME,
      prompt: { prompt: "hello permission trace", source },
      session: makeSession(),
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      configModel: MODEL,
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
      crashRecovery,
    });
    try {
      await runtimeRequest.prompt.next();
      const turnId = streaming.currentTraceTurnId;
      expect(turnId).toBeTruthy();
      const decisions = listSessionEventsForTest(SESSION_KEY).filter(
        (event) => event.eventType === "permissions.decision",
      );
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        turnId,
        runId: "run-permission-trace",
        eventGroup: "runtime",
        status: "ok",
        // The person and the chat are on the event: the parity replay groups by them.
        contactId: "contact_1",
        canonicalChatId: "chat_1",
      });

      const context = resolveRuntimeContext(streaming.currentRuntimeContextKey ?? "");
      expect(context).toBeTruthy();
      expect(decisions[0]!.payloadJson).toMatchObject({
        hash: capabilitySetHash(context!.capabilities),
        breakGlass: expect.stringMatching(/^(held|withheld|none)$/),
      });
      // The trace keeps the hash and the sources, never the capability list.
      expect(JSON.stringify(decisions[0]!.payloadJson)).not.toContain("objectId");
    } finally {
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return?.(undefined);
    }
  });

  it("serializes attached surfaces and snapshots the reply target for each turn", async () => {
    const slackChat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-main",
      platformChatId: "C123",
      chatType: "group",
      title: "Slack test",
    });
    const whatsappChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "whatsapp-main",
      platformChatId: "wa-test@s.whatsapp.net",
      chatType: "dm",
      title: "WhatsApp test",
    });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: slackChat.id, setOutputTarget: true });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: whatsappChat.id, setOutputTarget: false });

    const slackSource: RuntimeMessageTarget = {
      channel: "slack",
      accountId: "slack-main",
      instanceId: "slack-main",
      chatId: slackChat.platformChatId,
      canonicalChatId: slackChat.id,
    };
    const whatsappSource: RuntimeMessageTarget = {
      channel: "whatsapp",
      accountId: "whatsapp-main",
      instanceId: "whatsapp-main",
      chatId: whatsappChat.platformChatId,
      canonicalChatId: whatsappChat.id,
    };
    const streaming = makeStreamingSession({
      pendingMessages: [
        createQueuedRuntimeUserMessage({ prompt: "from Slack", source: slackSource }),
        createQueuedRuntimeUserMessage({ prompt: "from WhatsApp", source: whatsappSource }),
      ],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-surface-order",
      sessionName: SESSION_NAME,
      prompt: { prompt: "from Slack", source: slackSource },
      session: makeSession(),
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: slackSource,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await runtimeRequest.prompt.next()).value?.message.content).toBe("from Slack");
    expect(streaming.currentSource?.canonicalChatId).toBe(slackChat.id);
    expect(streaming.currentReplyTarget?.canonicalChatId).toBe(slackChat.id);

    streaming.turnActive = false;
    streaming.onTurnComplete?.();

    expect((await runtimeRequest.prompt.next()).value?.message.content).toBe("from WhatsApp");
    expect(streaming.currentSource?.canonicalChatId).toBe(whatsappChat.id);
    expect(streaming.currentReplyTarget?.canonicalChatId).toBe(whatsappChat.id);

    streaming.done = true;
    streaming.onTurnComplete?.();
    await runtimeRequest.prompt.return?.(undefined);
  });

  for (const providerId of ["codex", "pi"] as const) {
    it(`${providerId} finishes the source DM before a notification from the default chat and later input`, async () => {
      updateSessionName(SESSION_KEY, SESSION_NAME);
      const sourceChat = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-main",
        platformChatId: "D_SOURCE",
        chatType: "dm",
        title: "Source DM",
      });
      const defaultChat = dbUpsertChat({
        channel: "slack",
        instanceId: "slack-main",
        platformChatId: "D_DEFAULT",
        chatType: "dm",
        title: "Default DM",
      });
      attachChatToSession({ sessionKey: SESSION_KEY, chatId: sourceChat.id, setOutputTarget: false });
      attachChatToSession({ sessionKey: SESSION_KEY, chatId: defaultChat.id, setOutputTarget: true });

      const inboundSource: RuntimeMessageTarget = {
        channel: "slack",
        accountId: "slack-main",
        instanceId: "slack-main",
        chatId: sourceChat.platformChatId,
        canonicalChatId: sourceChat.id,
        sourceMessageId: "100.001",
      };
      const defaultSource: RuntimeMessageTarget = {
        channel: "slack",
        accountId: "slack-main",
        instanceId: "slack-main",
        chatId: defaultChat.platformChatId,
        canonicalChatId: defaultChat.id,
        sourceMessageId: "slack-during-tool",
      };
      const laterSource: RuntimeMessageTarget = {
        ...inboundSource,
        sourceMessageId: "100.003",
      };
      const activeInbound = createQueuedRuntimeUserMessage({
        prompt: "original DM request",
        source: inboundSource,
        deliveryBarrier: "after_tool",
      });
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: inboundSource,
        currentEffort: "xhigh",
        pendingMessages: [activeInbound],
        turnActive: false,
      });
      const provider: SessionRuntimeProvider = {
        id: providerId,
        getCapabilities: () => capabilities,
        startSession: () => makeRuntimeSession([]),
      };
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: "run-cross-surface-tool-order",
        sessionName: SESSION_NAME,
        prompt: { prompt: "original DM request", source: inboundSource },
        session: makeSession(),
        agent: makeAgent({ provider: providerId }),
        runtimeProviderId: providerId,
        runtimeProvider: provider,
        runtimeCapabilities: capabilities,
        sessionCwd: stateDir ?? "/tmp",
        dbSessionKey: SESSION_KEY,
        model: MODEL,
        runtimeResolution: {
          options: { model: MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: inboundSource,
        streamingSession: streaming,
        stashedMessages: new Map(),
        defaultRuntimeProviderId: providerId,
        crashRecovery,
      });
      const providerTurns: Array<{ prompt: string; sourceChatId?: string; replyChatId?: string }> = [];
      const readProviderTurn = async () => {
        const next = await runtimeRequest.prompt.next();
        if (next.done) throw new Error("runtime prompt stream ended before the queued cross-surface turn");
        providerTurns.push({
          prompt: next.value.message.content,
          sourceChatId: streaming.currentSource?.canonicalChatId,
          replyChatId: streaming.currentReplyTarget?.canonicalChatId,
        });
      };

      let interruptCalls = 0;
      const toolStatesWhenQueued: boolean[] = [];
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => MODEL,
        crashRecovery,
      });
      dispatcher.streamingSessions.set(SESSION_NAME, streaming);
      const runtimeSession: RuntimeSessionHandle = {
        provider: providerId,
        interrupt: async () => {
          interruptCalls++;
        },
        events: (async function* () {
          await readProviderTurn();
          yield {
            type: "tool.started",
            toolUse: { id: "tool-source-dm", name: "Bash", input: { cmd: "true" } },
          } satisfies RuntimeEvent;

          toolStatesWhenQueued.push(streaming.toolRunning);
          await dispatcher.handlePromptImmediate(SESSION_NAME, {
            prompt: "[System] Inform: a different thread finished",
            source: defaultSource,
            _agentId: AGENT_ID,
            deliveryBarrier: "after_tool",
            deliveryBarrierSource: "default",
          });
          await dispatcher.handlePromptImmediate(SESSION_NAME, {
            prompt: "later DM direction",
            source: laterSource,
            context: {
              channelId: "slack",
              channelName: "Slack",
              accountId: laterSource.accountId,
              instanceId: laterSource.instanceId,
              chatId: laterSource.chatId,
              canonicalChatId: laterSource.canonicalChatId,
              messageId: laterSource.sourceMessageId!,
              senderId: "U_SOURCE",
              isGroup: false,
              timestamp: Date.now() + 1,
            },
            _agentId: AGENT_ID,
            deliveryBarrier: "after_tool",
            deliveryBarrierSource: "default",
          });
          yield {
            type: "tool.completed",
            toolUseId: "tool-source-dm",
            toolName: "Bash",
            content: "ok",
          } satisfies RuntimeEvent;
          expect(interruptCalls).toBe(0);
          expect(streaming.currentSource?.canonicalChatId).toBe(sourceChat.id);
          yield { type: "assistant.message", text: "Original DM response" } satisfies RuntimeEvent;
          yield {
            type: "turn.complete",
            providerSessionId: "provider-after-original",
            usage: { inputTokens: 1, outputTokens: 1 },
          } satisfies RuntimeEvent;

          await readProviderTurn();
          yield { type: "assistant.message", text: "@@SILENT@@" } satisfies RuntimeEvent;
          yield {
            type: "turn.complete",
            providerSessionId: "provider-after-slack",
            usage: { inputTokens: 1, outputTokens: 1 },
          } satisfies RuntimeEvent;

          await readProviderTurn();
          yield { type: "assistant.message", text: "later DM response" } satisfies RuntimeEvent;
          yield {
            type: "turn.complete",
            providerSessionId: "provider-after-later-dm",
            usage: { inputTokens: 1, outputTokens: 1 },
          } satisfies RuntimeEvent;
        })(),
      };
      streaming.queryHandle = runtimeSession;

      const releaseAfterTool = dispatcher as unknown as {
        releaseQueuedPromptsAfterTool(sessionName: string): Promise<void>;
      };
      let toolBarrierReleaseCalls = 0;
      const responses: Array<{ response?: string; target?: RuntimeMessageTarget }> = [];
      const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
        if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
          responses.push(data as (typeof responses)[number]);
        }
      });

      try {
        await runTraceLoop(streaming, runtimeSession, {
          agent: makeAgent({ provider: providerId }),
          streamingSessions: dispatcher.streamingSessions,
          onToolBarrierReleased: (sessionName) => {
            toolBarrierReleaseCalls++;
            return releaseAfterTool.releaseQueuedPromptsAfterTool(sessionName);
          },
        });
      } finally {
        emitSpy.mockRestore();
        streaming.done = true;
        streaming.onTurnComplete?.();
        await runtimeRequest.prompt.next();
        await runtimeRequest.prompt.return?.(undefined);
      }

      expect(toolStatesWhenQueued).toEqual([true]);
      expect(toolBarrierReleaseCalls).toBe(1);
      expect(interruptCalls).toBe(0);
      expect(
        listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "dispatch.queued_busy"),
      ).toHaveLength(2);
      expect(providerTurns).toEqual([
        {
          prompt: "original DM request",
          sourceChatId: sourceChat.id,
          replyChatId: sourceChat.id,
        },
        {
          prompt:
            "[session surface] This turn came from a Slack chat. A normal reply returns there.\n" +
            "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\n" +
            "[System] Inform: a different thread finished",
          sourceChatId: defaultChat.id,
          replyChatId: defaultChat.id,
        },
        {
          prompt:
            "[session surface] This turn came from a Slack chat. A normal reply returns there.\n" +
            "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\n" +
            "later DM direction",
          sourceChatId: sourceChat.id,
          replyChatId: sourceChat.id,
        },
      ]);
      expect(
        responses.map((response) => ({
          response: response.response,
          targetChatId: response.target?.canonicalChatId,
        })),
      ).toEqual([
        { response: "Original DM response", targetChatId: sourceChat.id },
        { response: "later DM response", targetChatId: sourceChat.id },
      ]);
      expect(streaming.pendingMessages).toEqual([]);
    });
  }

  it("persists operator/HTTP sessions.send as raw user text and keeps inbound surface hints", async () => {
    const slackSource: RuntimeMessageTarget = {
      channel: "slack",
      accountId: "slack-main",
      instanceId: "slack-main",
      chatId: "C123",
      canonicalChatId: "chat_slack",
      sourceMessageId: "123.456",
    };
    const activeMessage = createQueuedRuntimeUserMessage({
      prompt: "active inbound turn",
      source,
      deliveryBarrier: "after_tool",
    });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: source,
      currentEffort: "xhigh",
      pendingMessages: [activeMessage],
      currentTurnPendingIds: [activeMessage.pendingId!],
      turnActive: true,
      queryHandle: {
        provider: "codex",
        events: (async function* () {})(),
        interrupt: async () => {},
      },
    });
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "trace-test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => MODEL,
      crashRecovery,
    });
    dispatcher.streamingSessions.set(SESSION_NAME, streaming);

    await dispatcher.handlePromptImmediate(SESSION_NAME, {
      prompt: "responde só: pong",
      _cliDestination: true,
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
      source: slackSource,
      _agentId: AGENT_ID,
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
    });

    await dispatcher.handlePromptImmediate(SESSION_NAME, {
      prompt: "hello from gateway",
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
      _agentId: AGENT_ID,
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
    });

    await dispatcher.handlePromptImmediate(SESSION_NAME, {
      prompt: "hello from slack",
      source: slackSource,
      context: {
        channelId: "slack",
        channelName: "Slack",
        accountId: slackSource.accountId,
        instanceId: slackSource.instanceId,
        chatId: slackSource.chatId,
        canonicalChatId: slackSource.canonicalChatId,
        messageId: slackSource.sourceMessageId!,
        senderId: "U123",
        isGroup: false,
        timestamp: Date.now(),
      },
      _agentId: AGENT_ID,
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "default",
    });

    const history = getRecentHistory(SESSION_NAME, 10);
    const userRows = history.filter((message) => message.role === "user").map((message) => message.content);
    expect(userRows).toEqual([
      "responde só: pong",
      "hello from gateway",
      "[session surface] This turn came from a Slack chat. A normal reply returns there.\nhello from slack",
    ]);
    expect(userRows[0]).not.toContain("[session surface]");
    expect(userRows[1]).not.toContain("waiting CLI");
    expect(userRows[1]).not.toContain("no inbound chat");
    expect(streaming.pendingMessages.map((message) => message.message.content)).toEqual([
      "active inbound turn",
      // The operator's own turns, but this agent holds no `ravi knowledge` grant.
      "[session surface] This turn came from the CLI. A normal reply returns to the waiting CLI.\n" +
        "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\nresponde só: pong",
      "[session surface] This turn has no inbound chat. A normal reply stays on this session.\n" +
        "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\nhello from gateway",
      "[session surface] This turn came from a Slack chat. A normal reply returns there.\n" +
        "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\nhello from slack",
    ]);
    expect(streaming.pendingMessages[1]?.launchPrompt?.prompt).toBe("responde só: pong");
    expect(streaming.pendingMessages[1]?.launchPrompt?._runtimePrompt).toContain("waiting CLI");
    expect(streaming.pendingMessages[1]?.launchPrompt?._sessionSurfaceHintText).toContain("waiting CLI");
    expect(streaming.pendingMessages[2]?.launchPrompt?.prompt).toBe("hello from gateway");
    expect(streaming.pendingMessages[2]?.launchPrompt?._runtimePrompt).toContain("stays on this session");
    expect(streaming.pendingMessages[2]?.launchPrompt?._sessionSurfaceHintText).toContain("stays on this session");
  });

  it("queues a second sessions.send during an in-flight turn and emits a terminal for both", async () => {
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const firstSend = createQueuedRuntimeUserMessage({
      prompt: "first overlapping send",
      deliveryBarrier: "after_response",
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
      _correlationId: "corr-first",
    });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: undefined,
      currentEffort: "low",
      pendingMessages: [firstSend],
      currentTurnPendingIds: firstSend.pendingId ? [firstSend.pendingId] : [],
      turnActive: false,
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-overlap-send",
      sessionName: SESSION_NAME,
      prompt: {
        prompt: "first overlapping send",
        _turnOrigin: buildSessionRelayTurnOrigin("send"),
        deliveryBarrier: "after_response",
      },
      session: makeSession(),
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: undefined,
      streamingSession: streaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: PROVIDER,
      crashRecovery,
    });

    const providerTurns: string[] = [];
    const readProviderTurn = async () => {
      const next = await runtimeRequest.prompt.next();
      if (next.done) throw new Error("runtime prompt stream ended before the queued overlapping send");
      providerTurns.push(next.value.message.content);
    };

    let interruptCalls = 0;
    let queuedDuringInFlight = false;
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "trace-test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => MODEL,
      crashRecovery,
    });
    dispatcher.streamingSessions.set(SESSION_NAME, streaming);
    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      interrupt: async () => {
        interruptCalls++;
      },
      events: (async function* () {
        await readProviderTurn();
        await dispatcher.handlePromptImmediate(SESSION_NAME, {
          prompt: "second overlapping send",
          _turnOrigin: buildSessionRelayTurnOrigin("send"),
          _agentId: AGENT_ID,
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _correlationId: "corr-second",
        });
        queuedDuringInFlight = streaming.pendingMessages.some((message) =>
          message.message.content.includes("second overlapping send"),
        );
        expect(queuedDuringInFlight).toBe(true);
        expect(interruptCalls).toBe(0);
        expect(
          listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "dispatch.queued_busy"),
        ).toHaveLength(1);

        yield { type: "assistant.message", text: "first reply" } satisfies RuntimeEvent;
        yield {
          type: "turn.complete",
          providerSessionId: "provider-after-first-send",
          usage: { inputTokens: 1, outputTokens: 1 },
        } satisfies RuntimeEvent;

        await readProviderTurn();
        yield { type: "assistant.message", text: "second reply" } satisfies RuntimeEvent;
        yield {
          type: "turn.complete",
          providerSessionId: "provider-after-second-send",
          usage: { inputTokens: 1, outputTokens: 1 },
        } satisfies RuntimeEvent;
      })(),
    };
    streaming.queryHandle = runtimeSession;

    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    try {
      await runTraceLoop(streaming, runtimeSession, {
        agent: makeAgent(),
        streamingSessions: dispatcher.streamingSessions,
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      });
    } finally {
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return?.(undefined);
    }

    expect(queuedDuringInFlight).toBe(true);
    expect(interruptCalls).toBe(0);
    expect(providerTurns.some((prompt) => prompt.includes("first overlapping send"))).toBe(true);
    expect(providerTurns.some((prompt) => prompt.includes("second overlapping send"))).toBe(true);

    const runtimeTerminals = emitted.filter(
      (entry) =>
        entry.topic === `ravi.session.${SESSION_NAME}.runtime` &&
        (entry.data.type === "turn.complete" ||
          entry.data.type === "turn.failed" ||
          entry.data.type === "turn.interrupted"),
    );
    expect(runtimeTerminals.map((entry) => entry.data.type)).toEqual(["turn.complete", "turn.complete"]);
    // Each terminal names only the prompts its own physical turn consumed (voice door ownership).
    expect(runtimeTerminals.map((entry) => entry.data._correlationIds)).toEqual([["corr-first"], ["corr-second"]]);

    const history = getRecentHistory(SESSION_NAME, 10);
    expect(history.filter((message) => message.role === "user").map((message) => message.content)).toEqual(
      expect.arrayContaining(["second overlapping send"]),
    );
    expect(history.filter((message) => message.role === "assistant").map((message) => message.content)).toEqual([
      "first reply",
      "second reply",
    ]);

    const lastTurn = getSessionTurnUsageSummary(SESSION_KEY).lastTurn;
    expect(lastTurn?.status).toBe("complete");
    expect(lastTurn?.completedAt).toBeGreaterThan(0);
    expect(listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "turn.complete")).toHaveLength(
      2,
    );
  });

  it("restarts with the queued send when the runtime loop fails between turns", async () => {
    // A send queued behind a finished turn has not reached the provider yet;
    // when the runtime loop dies before handing it over, it must survive into
    // the restart instead of staying in the dead session object.
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const firstSend = createQueuedRuntimeUserMessage({
      prompt: "first send before background",
      deliveryBarrier: "after_response",
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
    });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: undefined,
      currentEffort: "low",
      pendingMessages: [firstSend],
      currentTurnPendingIds: firstSend.pendingId ? [firstSend.pendingId] : [],
      turnActive: false,
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-loop-fails-between-turns",
      sessionName: SESSION_NAME,
      prompt: {
        prompt: "first send before background",
        _turnOrigin: buildSessionRelayTurnOrigin("send"),
        deliveryBarrier: "after_response",
      },
      session: makeSession(),
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default", effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: undefined,
      streamingSession: streaming,
      stashedMessages,
      defaultRuntimeProviderId: PROVIDER,
      crashRecovery,
    });

    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "trace-test",
      maxConcurrentSessions: 10,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => MODEL,
      crashRecovery,
    });
    dispatcher.streamingSessions.set(SESSION_NAME, streaming);
    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      interrupt: async () => {},
      events: (async function* () {
        const first = await runtimeRequest.prompt.next();
        expect(first.done).toBe(false);
        await dispatcher.handlePromptImmediate(SESSION_NAME, {
          prompt: "second send queued behind",
          _turnOrigin: buildSessionRelayTurnOrigin("send"),
          _agentId: AGENT_ID,
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
        });
        yield { type: "assistant.message", text: "first reply" } satisfies RuntimeEvent;
        yield {
          type: "turn.complete",
          providerSessionId: "provider-before-background",
          usage: { inputTokens: 1, outputTokens: 1 },
        } satisfies RuntimeEvent;
        throw new Error("provider stream broke between turns");
      })(),
    };
    streaming.queryHandle = runtimeSession;

    const restarts: Array<{ reason: string; stashed: string[] }> = [];
    try {
      await runTraceLoop(streaming, runtimeSession, {
        agent: makeAgent(),
        streamingSessions: dispatcher.streamingSessions,
        stashedMessages,
        restartStashedSession: async ({ reason }) => {
          restarts.push({
            reason,
            stashed: (stashedMessages.get(SESSION_NAME) ?? []).map((message) => message.message.content),
          });
        },
      }).catch(() => undefined);
    } finally {
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return?.(undefined);
    }

    expect(restarts).toHaveLength(1);
    expect(restarts[0]?.reason).toBe("runtime_event_loop_closed");
    expect(restarts[0]?.stashed.some((content) => content.includes("second send queued behind"))).toBe(true);
    expect(restarts[0]?.stashed.some((content) => content.includes("first send before background"))).toBe(false);
  });

  it("rebounds a session-relay continue without _cliDestination to the primary attached output", async () => {
    const leftoverChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "leftover-emit@s.whatsapp.net",
      chatType: "dm",
      title: "leftover lastChannel",
    });
    const inboundChat = dbUpsertChat({
      channel: "slack",
      instanceId: "slack-main",
      platformChatId: "C-inbound-emit",
      chatType: "group",
      title: "inbound slack",
    });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: leftoverChat.id, setOutputTarget: true });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: inboundChat.id, setOutputTarget: false });
    updateSessionSource(SESSION_KEY, {
      channel: "whatsapp",
      accountId: "main",
      chatId: leftoverChat.platformChatId,
    });
    const session = getSession(SESSION_KEY)!;
    const leftoverSource: RuntimeMessageTarget = {
      channel: "whatsapp",
      accountId: "main",
      instanceId: "main",
      chatId: leftoverChat.platformChatId,
      canonicalChatId: leftoverChat.id,
    };
    const inboundSource: RuntimeMessageTarget = {
      channel: "slack",
      accountId: "slack-main",
      instanceId: "slack-main",
      chatId: inboundChat.platformChatId,
      canonicalChatId: inboundChat.id,
    };
    const relayPrompt = {
      prompt: "hello from gateway",
      source: leftoverSource,
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
    };
    expect(resolveRuntimePromptSource(relayPrompt, session)).toBeUndefined();
    expect(
      resolveSessionOutputTarget({
        sessionKey: SESSION_KEY,
        fallback: leftoverSource,
      }).source,
    ).toBe("source-chat");
    expect(
      resolveSessionOutputTarget({
        sessionKey: SESSION_KEY,
        fallback: undefined,
      }).target?.canonicalChatId,
    ).toBe(leftoverChat.id);

    const relayStreaming = makeStreamingSession({
      agentMode: "active",
      currentSource: leftoverSource,
      pendingMessages: [createQueuedRuntimeUserMessage(relayPrompt)],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const runtimeResolution = {
      options: { model: MODEL },
      sources: { model: "agent_default" as const, effort: null, thinking: null },
      hasTaskRuntimeContext: false,
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-session-relay-emit",
      sessionName: SESSION_NAME,
      prompt: relayPrompt,
      session,
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution,
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: resolveRuntimePromptSource(relayPrompt, session),
      streamingSession: relayStreaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await runtimeRequest.prompt.next()).done).toBe(false);
    expect(relayStreaming.currentSource).toBeUndefined();
    expect(relayStreaming.currentReplyTarget?.canonicalChatId).toBe(leftoverChat.id);

    const relayEmits: Array<{ response?: unknown; target?: RuntimeMessageTarget }> = [];
    const relayEmitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        relayEmits.push(data as (typeof relayEmits)[number]);
      }
    });
    try {
      await runTraceLoop(
        relayStreaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "pong from session" },
          {
            type: "turn.complete",
            providerSessionId: "provider-relay",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ]),
      );
    } finally {
      relayEmitSpy.mockRestore();
      relayStreaming.done = true;
      relayStreaming.onTurnComplete?.();
      await runtimeRequest.prompt.return?.(undefined);
    }

    expect(relayEmits).toHaveLength(1);
    expect(relayEmits[0]).toMatchObject({
      response: "pong from session",
      target: { canonicalChatId: leftoverChat.id },
    });
    const assistantRows = getRecentHistory(SESSION_NAME, 10).filter((message) => message.role === "assistant");
    expect(assistantRows.map((message) => message.content)).toEqual(["pong from session"]);

    const inboundPrompt = {
      prompt: "hello from slack",
      source: inboundSource,
    };
    const inboundStreaming = makeStreamingSession({
      agentMode: "active",
      currentSource: inboundSource,
      pendingMessages: [createQueuedRuntimeUserMessage(inboundPrompt)],
    });
    const inboundRequest = await buildRuntimeStartRequest({
      runId: "run-inbound-emit",
      sessionName: SESSION_NAME,
      prompt: inboundPrompt,
      session,
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution,
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: resolveRuntimePromptSource(inboundPrompt, session),
      streamingSession: inboundStreaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await inboundRequest.runtimeRequest.prompt.next()).done).toBe(false);
    expect(inboundStreaming.currentSource?.canonicalChatId).toBe(inboundChat.id);
    expect(inboundStreaming.currentReplyTarget?.canonicalChatId).toBe(inboundChat.id);

    const inboundEmits: Array<{ response?: unknown; target?: RuntimeMessageTarget }> = [];
    const inboundEmitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        inboundEmits.push(data as (typeof inboundEmits)[number]);
      }
    });
    try {
      await runTraceLoop(
        inboundStreaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "inbound slack reply" },
          {
            type: "turn.complete",
            providerSessionId: "provider-inbound",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ]),
      );
    } finally {
      inboundEmitSpy.mockRestore();
      inboundStreaming.done = true;
      inboundStreaming.onTurnComplete?.();
      await inboundRequest.runtimeRequest.prompt.return?.(undefined);
    }

    expect(inboundEmits).toHaveLength(1);
    expect(inboundEmits[0]).toMatchObject({
      response: "inbound slack reply",
      target: { canonicalChatId: inboundChat.id },
    });
    expect(
      getRecentHistory(SESSION_NAME, 10)
        .filter((message) => message.role === "assistant")
        .map((message) => message.content),
    ).toEqual(["pong from session", "inbound slack reply"]);
  });

  it("rebounds a session-relay continue when leftover lastChannel is group: and source is baileys @g.us", async () => {
    const groupChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "group:test-group-1",
      chatType: "group",
      title: "synthetic attached group",
    });
    attachChatToSession({
      sessionKey: SESSION_KEY,
      chatId: groupChat.id,
      role: "primary",
      attachedReason: "whatsapp.group.create",
      setOutputTarget: true,
    });
    updateSessionSource(SESSION_KEY, {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:test-group-1",
    });
    const session = getSession(SESSION_KEY)!;
    const recentContextSource: RuntimeMessageTarget = {
      channel: "whatsapp-baileys",
      accountId: "main",
      chatId: "test-group-1@g.us",
    };
    const relayPrompt = {
      prompt: "continue after tools",
      source: recentContextSource,
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
    };
    expect(resolveRuntimePromptSource(relayPrompt, session)).toBeUndefined();
    expect(
      resolveSessionOutputTarget({
        sessionKey: SESSION_KEY,
        fallback: recentContextSource,
      }).target?.canonicalChatId,
    ).toBe(groupChat.id);

    const relayStreaming = makeStreamingSession({
      agentMode: "active",
      currentSource: recentContextSource,
      pendingMessages: [createQueuedRuntimeUserMessage(relayPrompt)],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-baileys-group-form-relay",
      sessionName: SESSION_NAME,
      prompt: relayPrompt,
      session,
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default" as const, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: resolveRuntimePromptSource(relayPrompt, session),
      streamingSession: relayStreaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await runtimeRequest.prompt.next()).done).toBe(false);
    expect(relayStreaming.currentSource).toBeUndefined();
    expect(relayStreaming.currentReplyTarget?.canonicalChatId).toBe(groupChat.id);
    expect(relayStreaming.currentReplyTarget?.chatId).toBe("group:test-group-1");
    await runtimeRequest.prompt.return?.(undefined);
  });

  it("keeps the previous bound chat when a successor turn loses currentSource", async () => {
    const groupChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "group:test-group-1",
      chatType: "group",
      title: "synthetic attached group",
    });
    attachChatToSession({
      sessionKey: SESSION_KEY,
      chatId: groupChat.id,
      role: "primary",
      attachedReason: "whatsapp.group.create",
      setOutputTarget: true,
    });
    const session = getSession(SESSION_KEY)!;
    const inboundSource: RuntimeMessageTarget = {
      channel: "whatsapp",
      accountId: "main",
      chatId: "group:test-group-1",
      canonicalChatId: groupChat.id,
    };
    const successorPrompt = {
      prompt: "continue after tools",
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
    };
    const successorStreaming = makeStreamingSession({
      agentMode: "active",
      currentSource: inboundSource,
      lastBoundReplyTarget: inboundSource,
      pendingMessages: [createQueuedRuntimeUserMessage(successorPrompt)],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-successor-source-loss",
      sessionName: SESSION_NAME,
      prompt: successorPrompt,
      session,
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default" as const, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: undefined,
      streamingSession: successorStreaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await runtimeRequest.prompt.next()).done).toBe(false);
    expect(successorStreaming.currentSource).toBeUndefined();
    expect(successorStreaming.currentReplyTarget?.canonicalChatId).toBe(groupChat.id);
    expect(successorStreaming.lastBoundReplyTarget?.canonicalChatId).toBe(groupChat.id);
    await runtimeRequest.prompt.return?.(undefined);
  });

  it("keeps CLI-only _cliDestination continues fail-closed for chat emit", async () => {
    const leftoverChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "leftover-cli-dest@s.whatsapp.net",
      chatType: "dm",
      title: "leftover lastChannel",
    });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: leftoverChat.id, setOutputTarget: true });
    updateSessionSource(SESSION_KEY, {
      channel: "whatsapp",
      accountId: "main",
      chatId: leftoverChat.platformChatId,
    });
    const session = getSession(SESSION_KEY)!;
    const leftoverSource: RuntimeMessageTarget = {
      channel: "whatsapp",
      accountId: "main",
      instanceId: "main",
      chatId: leftoverChat.platformChatId,
      canonicalChatId: leftoverChat.id,
    };
    const cliPrompt = {
      prompt: "hello from waiting CLI",
      source: leftoverSource,
      _cliDestination: true,
      _turnOrigin: buildSessionRelayTurnOrigin("send"),
    };
    expect(resolveRuntimePromptSource(cliPrompt, session)).toBeUndefined();

    const cliStreaming = makeStreamingSession({
      agentMode: "active",
      currentSource: leftoverSource,
      pendingMessages: [createQueuedRuntimeUserMessage(cliPrompt)],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const { runtimeRequest } = await buildRuntimeStartRequest({
      runId: "run-cli-destination-emit",
      sessionName: SESSION_NAME,
      prompt: cliPrompt,
      session,
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
      dbSessionKey: SESSION_KEY,
      model: MODEL,
      runtimeResolution: {
        options: { model: MODEL },
        sources: { model: "agent_default" as const, effort: null, thinking: null },
        hasTaskRuntimeContext: false,
      },
      storedRuntimeSessionParams: undefined,
      canResumeStoredSession: false,
      resolvedSource: resolveRuntimePromptSource(cliPrompt, session),
      streamingSession: cliStreaming,
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    });

    expect((await runtimeRequest.prompt.next()).done).toBe(false);
    expect(cliStreaming.currentSource).toBeUndefined();
    expect(cliStreaming.currentReplyTarget).toBeNull();
    await runtimeRequest.prompt.return?.(undefined);
  });

  it("blocks invisible provider env fallback when a managed credential pool cannot resolve", async () => {
    createRuntimeCredential({
      id: "rcred_trace_missing",
      label: "Trace missing secret",
      runtimeProvider: PROVIDER,
      upstreamProvider: "openai",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "OPENAI_API_KEY",
          secretRef: "env:RAVI_TRACE_MISSING_OPENAI_KEY",
          sourceHint: "RAVI_TRACE_MISSING_OPENAI_KEY",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });

    const streaming = makeStreamingSession({
      pendingMessages: [
        createQueuedRuntimeUserMessage({
          prompt: "hello trace",
          deliveryBarrier: "after_tool",
        }),
      ],
    });
    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };

    await expect(
      buildRuntimeStartRequest({
        runId: "run-build-missing-credential",
        sessionName: SESSION_NAME,
        prompt: {
          prompt: "hello trace",
          source,
          deliveryBarrier: "after_tool",
        },
        session: makeSession(),
        agent: makeAgent(),
        runtimeProviderId: PROVIDER,
        runtimeProvider: provider,
        runtimeCapabilities: capabilities,
        sessionCwd: stateDir ?? "/tmp",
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
        crashRecovery,
      }),
    ).rejects.toThrow("No managed runtime credential could be resolved");
  });

  it("throws a typed outage when every credential hit its usage limit: kind, since and next reset, no label for chat", async () => {
    createRuntimeCredential({
      id: "rcred_trace_exhausted",
      label: "trace-secret-label",
      runtimeProvider: PROVIDER,
      upstreamProvider: "openai",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "OPENAI_API_KEY",
          secretRef: "env:RAVI_TRACE_EXHAUSTED_OPENAI_KEY",
          sourceHint: "RAVI_TRACE_EXHAUSTED_OPENAI_KEY",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const failedAt = Date.now() - 20 * 60_000;
    const resetAt = Date.now() + 3 * 24 * 60 * 60_000;
    recordRuntimeCredentialFailure(
      "rcred_trace_exhausted",
      {
        kind: "quota_exhausted",
        confidence: "high",
        runtimeProvider: PROVIDER,
        upstreamProvider: "openai",
        resetAt,
        source: "sdk-error",
      },
      failedAt,
    );

    const provider: SessionRuntimeProvider = {
      id: PROVIDER,
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };
    const error = await buildRuntimeStartRequest({
      runId: "run-build-exhausted-credential",
      sessionName: SESSION_NAME,
      prompt: { prompt: "hello trace", source, deliveryBarrier: "after_tool" },
      session: makeSession(),
      agent: makeAgent(),
      runtimeProviderId: PROVIDER,
      runtimeProvider: provider,
      runtimeCapabilities: capabilities,
      sessionCwd: stateDir ?? "/tmp",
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
      streamingSession: makeStreamingSession({ pendingMessages: [] }),
      stashedMessages: new Map(),
      defaultRuntimeProviderId: "claude",
      crashRecovery,
    }).then(
      () => null,
      (err: unknown) => err,
    );

    expect(isRuntimeCredentialUnavailableError(error)).toBe(true);
    if (!isRuntimeCredentialUnavailableError(error)) return;
    // Operator text keeps the label and the reason.
    expect(error.message).toContain("trace-secret-label refused (status exhausted)");
    expect(error.selection).toMatchObject({ runtimeProvider: PROVIDER, model: MODEL, agentId: "main" });
    expect(error.outage.kind).toBe("usage_limit");
    expect(error.outage.since).toBe(failedAt);
    expect(error.outage.nextRecheckAt).toBe(resetAt);
    // Chat text: Portuguese, the reason and when it comes back, never the label.
    expect(error.publicMessage).toBe(
      "Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 3 dias.",
    );
    expect(error.publicMessage).not.toContain("trace-secret-label");
  });

  it("infers upstream provider and maps Codex auth profiles into the runtime env", async () => {
    const previousCodexProvider = process.env.RAVI_CODEX_PROVIDER;
    const previousPiProvider = process.env.RAVI_PI_PROVIDER;
    const previousClaudeProvider = process.env.RAVI_CLAUDE_UPSTREAM_PROVIDER;
    delete process.env.RAVI_CODEX_PROVIDER;
    delete process.env.RAVI_PI_PROVIDER;
    delete process.env.RAVI_CLAUDE_UPSTREAM_PROVIDER;

    createRuntimeCredential({
      id: "rcred_codex_profile",
      label: "Codex profile",
      runtimeProvider: "codex",
      upstreamProvider: "openai",
      authMethod: "codex-profile",
      sourceKind: "provider-profile",
      authProfileRef: "~/ravi-test-codex-home",
      bindings: [
        {
          sourceKind: "provider-profile",
          targetKind: "auth-profile",
          targetName: "profile",
          secretRef: "file:~/ravi-test-codex-home",
          sourceHint: "~/ravi-test-codex-home",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });

    const streaming = makeStreamingSession({
      pendingMessages: [
        createQueuedRuntimeUserMessage({
          prompt: "hello codex profile",
          deliveryBarrier: "after_tool",
        }),
      ],
    });
    const provider: SessionRuntimeProvider = {
      id: "codex",
      getCapabilities: () => capabilities,
      startSession: () => makeRuntimeSession([]),
    };

    try {
      const { runtimeRequest, runtimeCredentialAttempt } = await buildRuntimeStartRequest({
        runId: "run-build-codex-profile",
        sessionName: SESSION_NAME,
        prompt: {
          prompt: "hello codex profile",
          source,
          deliveryBarrier: "after_tool",
        },
        session: makeSession(),
        agent: makeAgent({ provider: "codex" }),
        runtimeProviderId: "codex",
        runtimeProvider: provider,
        runtimeCapabilities: capabilities,
        sessionCwd: stateDir ?? "/tmp",
        dbSessionKey: SESSION_KEY,
        model: "gpt-5",
        runtimeResolution: {
          options: { model: "gpt-5" },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: source,
        streamingSession: streaming,
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery,
      });

      expect(resolveRuntimeCredentialUpstreamProvider("codex", "gpt-5")).toBe("openai");
      expect(resolveRuntimeCredentialUpstreamProvider("pi", "kimi-coding/kimi-for-coding")).toBe("kimi-coding");
      expect(resolveRuntimeCredentialUpstreamProvider("claude", "sonnet")).toBe("anthropic");
      expect(runtimeCredentialAttempt?.credentialId).toBe("rcred_codex_profile");
      expect(runtimeRequest.env?.CODEX_HOME).toContain("ravi-test-codex-home");

      const yielded = await runtimeRequest.prompt.next();
      expect(yielded.value?.message.content).toBe("hello codex profile");
      streaming.done = true;
      streaming.onTurnComplete?.();
      await runtimeRequest.prompt.return?.(undefined);

      const attemptRow = getDb()
        .prepare("SELECT id, turn_id, status FROM runtime_credential_attempts WHERE credential_id = ?")
        .get("rcred_codex_profile") as { id: string; turn_id: string | null; status: string } | undefined;
      expect(attemptRow?.id).toBe(runtimeCredentialAttempt?.attemptId);
      expect(attemptRow?.turn_id).toBe(streaming.currentTraceTurnId);
      expect(attemptRow?.status).toBe("started");

      const adapterRequest = listSessionEventsForTest(SESSION_KEY).find(
        (event) => event.eventType === "adapter.request",
      );
      expect(adapterRequest?.payloadJson).toMatchObject({
        runtime_credential: "[REDACTED]",
      });
    } finally {
      if (previousCodexProvider === undefined) delete process.env.RAVI_CODEX_PROVIDER;
      else process.env.RAVI_CODEX_PROVIDER = previousCodexProvider;
      if (previousPiProvider === undefined) delete process.env.RAVI_PI_PROVIDER;
      else process.env.RAVI_PI_PROVIDER = previousPiProvider;
      if (previousClaudeProvider === undefined) delete process.env.RAVI_CLAUDE_UPSTREAM_PROVIDER;
      else process.env.RAVI_CLAUDE_UPSTREAM_PROVIDER = previousClaudeProvider;
    }
  });

  it("records tool events and terminal turn.complete state from the runtime event loop", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const crashRecoveryAttemptId = streaming.currentCrashRecoveryAttemptId!;
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-1", name: "Bash", input: { cmd: "rg trace" } },
        },
        {
          type: "tool.progress",
          toolUseId: "tool-1",
        },
        {
          type: "tool.completed",
          toolUseId: "tool-1",
          toolName: "Bash",
          content: "ok",
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          session: {
            displayId: "provider-after",
            params: {
              sessionId: "provider-after",
              skillVisibility: makeSkillVisibility("loaded"),
            },
          },
          usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheCreationTokens: 1 },
        },
      ]),
      {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    const events = listSessionEventsForTest(SESSION_KEY);
    // The provider reported `trace-skill` as loaded for the first time on this
    // terminal, so the vector mutation gets its own telemetry row before the
    // terminal is recorded.
    expect(events.map((event) => event.eventType)).toEqual([
      "adapter.request",
      "tool.start",
      "tool.end",
      "skill.visibility.loaded",
      "turn.complete",
    ]);
    expect(emitted.some(({ data }) => data.type === "tool.progress")).toBe(false);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.map((event) => event.runId)).toEqual(["run-1", "run-1", "run-1", "run-1", "run-1"]);
    expect(events.map((event) => event.turnId)).toEqual(["turn-1", "turn-1", "turn-1", "turn-1", "turn-1"]);
    expect(events[3]?.payloadJson).toMatchObject({
      origin: "turn-complete",
      newlyLoaded: ["trace-skill"],
      loadedSkills: ["trace-skill"],
    });
    const turn = getSessionTurn("turn-1");
    expect(turn?.status).toBe("complete");
    expect(turn?.providerSessionIdAfter).toBe("provider-after");
    expect(turn?.inputTokens).toBe(10);
    expect(turn?.outputTokens).toBe(4);
    expect(getRuntimeTurnAttempt(crashRecoveryAttemptId)).toMatchObject({
      status: "complete",
      completedAt: turn?.completedAt,
      startedTool: true,
      materializedOutput: false,
    });
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["trace-skill"]);
    const persistedSkillVisibility = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as
      | RuntimeSkillVisibilitySnapshot
      | undefined;
    expect(persistedSkillVisibility?.loadedSkills).toEqual(["trace-skill"]);
    expect(events[1]).toMatchObject({
      eventType: "tool.start",
      canonicalChatId: "chat_1",
      actorType: "contact",
      contactId: "contact_1",
    });
    expect(streaming.currentTraceTurnId).toBeUndefined();
    expect(streaming.currentCrashRecoveryTerminal).toMatchObject({
      status: "complete",
      startedTool: true,
      materializedOutput: false,
    });
  });

  it("releases queued delivery barriers after a tool completes without exposing callback failures", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-tool-barrier-release");
    const releasedWithToolRunning: boolean[] = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-release", name: "Bash", input: { cmd: "true" } },
        },
        {
          type: "tool.completed",
          toolUseId: "tool-release",
          toolName: "Bash",
          content: "ok",
        },
        { type: "turn.interrupted" },
      ]),
      {
        onToolBarrierReleased: () => {
          releasedWithToolRunning.push(streaming.toolRunning);
          streaming.currentTurnSuperseded = true;
          streaming.interrupted = true;
          throw new Error("synthetic barrier release failure");
        },
      },
    );

    expect(releasedWithToolRunning).toEqual([false]);
  });

  it("waits for a Codex dynamic tool result to cross JSON-RPC before releasing the barrier", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-tool-result-delivery");
    const afterCompletion: Array<{ toolRunning: boolean; deliveryPending: boolean }> = [];
    const released: Array<{ resultDelivered: boolean; toolRunning: boolean; deliveryPending: boolean }> = [];
    let resultDelivered = false;
    const runtimeSession: RuntimeSessionHandle = {
      provider: "codex",
      events: (async function* () {
        yield {
          type: "tool.started",
          toolUse: { id: "tool-delivery", name: "tools_invoke", input: {} },
        } satisfies RuntimeEvent;
        yield {
          type: "tool.completed",
          toolUseId: "tool-delivery",
          toolName: "tools_invoke",
          content: "ok",
          metadata: { item: { id: "tool-delivery", type: "dynamic_tool_call", status: "completed" } },
        } satisfies RuntimeEvent;
        afterCompletion.push({
          toolRunning: streaming.toolRunning,
          deliveryPending: Boolean(streaming.toolResultDeliveryPending),
        });
        resultDelivered = true;
        yield { type: "tool.result_delivered", toolCallId: "tool-delivery" } satisfies RuntimeEvent;
        yield { type: "turn.interrupted" } satisfies RuntimeEvent;
      })(),
      interrupt: async () => {},
    };

    await runTraceLoop(streaming, runtimeSession, {
      onToolBarrierReleased: () => {
        released.push({
          resultDelivered,
          toolRunning: streaming.toolRunning,
          deliveryPending: Boolean(streaming.toolResultDeliveryPending),
        });
        streaming.currentTurnSuperseded = true;
        streaming.interrupted = true;
      },
    });

    expect(afterCompletion).toEqual([{ toolRunning: true, deliveryPending: true }]);
    expect(released).toEqual([{ resultDelivered: true, toolRunning: false, deliveryPending: false }]);
  });

  it("marks the active credential attempt succeeded on a successful terminal turn", async () => {
    const streaming = makeStreamingSession({
      currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_success"),
    });
    seedAdapterTrace(streaming, "turn-success");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 2, outputTokens: 1 },
        },
      ]),
    );

    const attempt = getDb()
      .prepare("SELECT turn_id, status, completed_at FROM runtime_credential_attempts WHERE credential_id = ?")
      .get("rcred_success") as { turn_id: string | null; status: string; completed_at: number | null } | undefined;
    expect(attempt?.turn_id).toBe("turn-success");
    expect(attempt?.status).toBe("succeeded");
    expect(typeof attempt?.completed_at).toBe("number");
    expect(streaming.currentRuntimeCredential?.attemptId).toBeUndefined();
  });

  it("resets loaded skill visibility when compaction starts", async () => {
    const streaming = makeStreamingSession();
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = "provider-before";
    session.runtimeSessionDisplayId = "provider-before";
    session.runtimeSessionParams = {
      sessionId: "provider-before",
      skillVisibility: makeSkillVisibility("loaded"),
    };
    // The loop receives a snapshot of persisted native state, as on a real resume.
    updateProviderSession(SESSION_KEY, PROVIDER, "provider-before", {
      runtimeSessionParams: session.runtimeSessionParams,
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "status",
          status: "compacting",
        },
      ]),
      {
        session,
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    const persisted = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as RuntimeSkillVisibilitySnapshot;
    expect(persisted.loadedSkills).toEqual([]);
    expect(persisted.skills).toEqual([expect.objectContaining({ id: "trace-skill", state: "stale" })]);
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual([]);
    expect(emitted.some((event) => event.data.type === "skill.visibility.reset")).toBe(true);
  });

  it("clears compaction when the provider leaves compacting status", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "status",
          status: "compacting",
        },
        {
          type: "status",
          status: "thinking",
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    const statusEvents = listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "runtime.status");
    const compactingValues = statusEvents.map((event) => {
      const payload = event.payloadJson;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
      return payload.compacting;
    });
    expect(compactingValues).toEqual([true, false]);
    expect(streaming.compacting).toBe(false);
    expect(streaming.turnActive).toBe(false);
  });

  it("persists one runtime.status per transition instead of every provider tick", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "status", status: "thinking" },
        { type: "status", status: "thinking" },
        { type: "status", status: "thinking" },
        { type: "status", status: "compacting" },
        { type: "status", status: "compacting" },
        { type: "status", status: "thinking" },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    const statuses = listSessionEventsForTest(SESSION_KEY)
      .filter((event) => event.eventType === "runtime.status")
      .map((event) => event.status);
    expect(statuses).toEqual(["thinking", "compacting", "thinking"]);
  });

  it("clears live busy state when the provider emits idle status", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "status",
          status: "idle",
        },
      ]),
    );

    const live = getRuntimeLiveStateForSession(makeSession());
    expect(live).toMatchObject({
      activity: "idle",
      summary: "runtime idle",
    });
    expect(live?.busySince).toBeUndefined();
    expect(live?.toolName).toBeUndefined();
  });

  it("keeps a slow in-progress tool as thinking and returns to idle on turn.complete", async () => {
    const previousNoticeMs = process.env.RAVI_RUNTIME_SLOW_TOOL_NOTICE_MS;
    process.env.RAVI_RUNTIME_SLOW_TOOL_NOTICE_MS = "20";
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);

    try {
      await runTraceLoop(streaming, {
        provider: PROVIDER,
        events: (async function* () {
          yield {
            type: "tool.started",
            toolUse: { id: "slow-1", name: "Bash", input: { cmd: "sleep 30" } },
          } satisfies RuntimeEvent;
          await new Promise((resolve) => setTimeout(resolve, 120));
          const midLive = getRuntimeLiveStateForSession(makeSession());
          expect(midLive?.activity).toBe("thinking");
          expect(midLive?.toolName).toBe("Bash");
          expect(midLive?.busySince).toBeDefined();
          expect(midLive?.summary).toContain("rodando");
          yield {
            type: "tool.completed",
            toolUseId: "slow-1",
            toolName: "Bash",
            content: "ok",
          } satisfies RuntimeEvent;
          yield {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 1 },
          } satisfies RuntimeEvent;
        })(),
        interrupt: async () => {},
      });
    } finally {
      if (previousNoticeMs === undefined) delete process.env.RAVI_RUNTIME_SLOW_TOOL_NOTICE_MS;
      else process.env.RAVI_RUNTIME_SLOW_TOOL_NOTICE_MS = previousNoticeMs;
    }

    const live = getRuntimeLiveStateForSession(makeSession());
    expect(live).toMatchObject({
      activity: "idle",
      summary: "turn complete",
    });
    expect(live?.busySince).toBeUndefined();
    expect(live?.toolName).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 80));
    const afterLateTick = getRuntimeLiveStateForSession(makeSession());
    expect(afterLateTick).toMatchObject({
      activity: "idle",
      summary: "turn complete",
    });
    expect(afterLateTick?.busySince).toBeUndefined();
    expect(afterLateTick?.toolName).toBeUndefined();
  });

  it("clears compaction at terminal boundaries even without an idle status", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "status",
          status: "compacting",
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    expect(streaming.compacting).toBe(false);
    expect(streaming.turnActive).toBe(false);
  });

  function collectRuntimeStatusCompacting(): Array<unknown> {
    return listSessionEventsForTest(SESSION_KEY)
      .filter((event) => event.eventType === "runtime.status")
      .map((event) => {
        const payload = event.payloadJson;
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
        return payload.compacting;
      });
  }

  function attachSpeakingOutputChat(group = false): RuntimeMessageTarget {
    const outputChat = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: group ? "100001234567@g.us" : "compaction-gate@s.whatsapp.net",
      chatType: group ? "group" : "dm",
      title: "compaction-gate",
    });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: outputChat.id, setOutputTarget: true });
    return {
      ...source,
      accountId: "main",
      instanceId: "main",
      chatId: outputChat.platformChatId,
      canonicalChatId: outputChat.id,
    };
  }

  const compactingThenIdle: RuntimeEvent[] = [
    { type: "status", status: "compacting" },
    { type: "status", status: "idle" },
    {
      type: "turn.complete",
      providerSessionId: "provider-after",
      usage: { inputTokens: 1, outputTokens: 1 },
    },
  ];

  it("projects a Codex imageGeneration completion into ordered response media without persisting base64", async () => {
    const attachedSource = attachSpeakingOutputChat();
    const imageBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: attachedSource,
      currentTurnProvenance: classifyTurnProvenance({ source: attachedSource }),
    });
    seedAdapterTrace(streaming, "turn-generated-image");

    const responses: Array<{
      response?: string;
      content?: Array<{
        type?: string;
        text?: string;
        media?: { type?: string; filePath?: string; filename?: string; mimeType?: string; source?: string };
      }>;
    }> = [];
    const emitted: Array<{ topic: string; data: unknown }> = [];
    let generatedFilePath: string | undefined;
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as (typeof responses)[number]);
      }
    });

    try {
      await runTraceLoop(
        streaming,
        {
          ...makeRuntimeSession([
            {
              type: "tool.started",
              toolUse: { id: "image-gen-1", name: "image_gen.imagegen", input: { prompt: "tiny image" } },
            },
            {
              type: "tool.completed",
              toolUseId: "image-gen-1",
              toolName: "image_gen.imagegen",
              content: { id: "generated-image-1", result: imageBase64 },
              rawEvent: {
                type: "item.completed",
                item: { id: "provider-item-1", type: "imageGeneration", result: imageBase64 },
              },
              metadata: {
                provider: "codex",
                nativeEvent: "item.completed",
                item: { id: "provider-item-1", type: "imageGeneration", status: "completed" },
              },
            },
            {
              type: "assistant.message",
              text: "imagem pronta",
              metadata: {
                provider: "codex",
                nativeEvent: "item.completed",
                item: { id: "assistant-item-1", type: "message", phase: "final_answer" },
              },
            },
            {
              type: "turn.complete",
              providerSessionId: "codex-session-after",
              usage: { inputTokens: 1, outputTokens: 1 },
            },
          ]),
          provider: "codex",
        },
        {
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
        },
      );

      expect(responses).toHaveLength(1);
      expect(responses[0]?.response).toBe("imagem pronta");
      expect(responses[0]?.content).toEqual([
        {
          type: "media",
          media: expect.objectContaining({
            type: "image",
            filename: expect.stringContaining("ravi-generated-media"),
            mimeType: "image/png",
            source: "runtime.generated_media",
          }),
        },
        { type: "text", text: "imagem pronta" },
      ]);

      generatedFilePath = responses[0]?.content?.[0]?.media?.filePath;
      expect(generatedFilePath).toBeDefined();
      expect(existsSync(generatedFilePath!)).toBe(true);
      expect(readFileSync(generatedFilePath!).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
      expect(JSON.stringify({ emitted, trace: listSessionEventsForTest(SESSION_KEY) })).not.toContain(imageBase64);
    } finally {
      emitSpy.mockRestore();
      if (generatedFilePath) rmSync(generatedFilePath, { force: true });
    }
  });

  it("clears a failed job's generated image before the next human turn in the same stream", async () => {
    const human = attachSpeakingOutputChat();
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: source,
      failureNoticeSource: null,
      currentTurnProvenance: classifyTurnProvenance({ prompt: { _cron: true } }),
    });
    seedAdapterTrace(streaming, "job-image");
    const responses: Record<string, unknown>[] = [];
    const emit = spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
      if (topic.endsWith(".response")) responses.push(data);
    });
    const events = async function* (): AsyncGenerator<RuntimeEvent> {
      yield { type: "tool.started", toolUse: { id: "gen", name: "image_gen.imagegen", input: { prompt: "tiny" } } };
      yield {
        type: "tool.completed",
        toolUseId: "gen",
        toolName: "image_gen.imagegen",
        content: {
          id: "job-image",
          result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        },
        metadata: {
          provider: "codex",
          nativeEvent: "item.completed",
          item: { id: "job-image", type: "imageGeneration", status: "completed" },
        },
      };
      yield { type: "turn.failed", error: "HTTP 503 Service unavailable", recoverable: false };
      streaming.currentSource = human;
      streaming.currentReplyTarget = human;
      streaming.failureNoticeSource = human;
      streaming.currentTurnProvenance = classifyTurnProvenance({ source: human });
      streaming.turnActive = true;
      seedAdapterTrace(streaming, "human-after-job");
      yield { type: "assistant.message", text: "Hello" };
      yield makeClaudeTurnComplete("human-answer");
    };
    try {
      await runTraceLoop(streaming, { ...makeRuntimeSession([]), provider: "codex", events: events() });
      const trace = listSessionEventsForTest(SESSION_KEY);
      expect(trace.find((e) => e.eventType === "tool.end")?.payloadJson).toMatchObject({
        output: { type: "generated_image", materialized: true },
      });
      expect(trace.some((e) => e.eventType === "turn.failed")).toBe(true);
      expect(responses.map((r) => r.response)).toEqual(["Hello"]);
      expect(JSON.stringify(responses)).not.toContain("runtime.generated_media");
      expect(JSON.stringify(responses)).not.toContain("job-image");
    } finally {
      emit.mockRestore();
    }
  });

  it("does not emit external compaction announcements by default for a human/channel turn", async () => {
    const attachedSource = attachSpeakingOutputChat();
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: attachedSource,
      currentTurnProvenance: classifyTurnProvenance({ source: attachedSource }),
    });
    seedAdapterTrace(streaming);
    const attemptId = streaming.currentCrashRecoveryAttemptId!;

    const responses: string[] = [];
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        const response = (data as { response?: unknown }).response;
        if (typeof response === "string") responses.push(response);
      }
    });

    try {
      await runTraceLoop(streaming, makeRuntimeSession(compactingThenIdle));
    } finally {
      emitSpy.mockRestore();
    }

    expect(responses.some((text) => text.includes("Compactando") || text.includes("compactada"))).toBe(false);
    expect(collectRuntimeStatusCompacting()).toEqual([true, false]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "complete",
      materializedOutput: false,
    });
  });

  it("emits external compaction announcements for a human/channel turn when announceCompaction is enabled", async () => {
    dbSetSetting("announceCompaction", "true");
    const attachedSource = attachSpeakingOutputChat();
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: attachedSource,
      currentTurnProvenance: classifyTurnProvenance({ source: attachedSource }),
    });
    seedAdapterTrace(streaming);
    const attemptId = streaming.currentCrashRecoveryAttemptId!;

    const responses: string[] = [];
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        const response = (data as { response?: unknown }).response;
        if (typeof response === "string") responses.push(response);
      }
    });

    try {
      await runTraceLoop(streaming, makeRuntimeSession(compactingThenIdle));
    } finally {
      emitSpy.mockRestore();
    }

    expect(responses.some((text) => text.includes("Compactando"))).toBe(true);
    expect(responses.some((text) => text.includes("compactada"))).toBe(true);
    expect(collectRuntimeStatusCompacting()).toEqual([true, false]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "complete",
      materializedOutput: true,
    });
  });

  for (const suppressed of [false, true]) {
    it(`routes source-less runtime presence to the bound output (suppressed=${suppressed})`, async () => {
      const target = attachSpeakingOutputChat();
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: undefined,
        currentReplyTarget: target,
        suppressChatEmit: suppressed,
      });
      seedAdapterTrace(streaming);
      const emitted: Array<Record<string, unknown>> = [];
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "attached reply" },
          { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
        {
          safeEmit: async (topic, data) => {
            if (topic.endsWith(".runtime")) emitted.push(data);
          },
        },
      );
      expect(emitted.some((event) => event.type === "turn.complete")).toBe(true);
      for (const event of emitted) {
        expect(event._source).toBeUndefined();
        expect(event._replyTarget).toEqual(suppressed ? undefined : target);
      }
    });
  }

  it("registers and publishes generated cron media without text before the terminal", async () => {
    const { dbCreateCronJob } = await import("../cron/cron-db.js");
    const { admitCronRun, getCronRun } = await import("../cron/run-db.js");
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const job = dbCreateCronJob({
      name: "image",
      schedule: { type: "every", every: 60_000 },
      message: "image",
      agentId: AGENT_ID,
    });
    const runId = "media-only";
    admitCronRun(runId, job, SESSION_NAME, Date.now());
    const prompt = { _cron: true, _jobId: job.id, _cronRunId: runId };
    const target = attachSpeakingOutputChat();
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: target,
      currentReplyTarget: target,
      currentTurnProvenance: classifyTurnProvenance({ prompt }),
    });
    seedAdapterTrace(streaming, runId);
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    const order: unknown[] = [];
    let path: string | undefined;
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (!topic.endsWith(".response")) return;
      const reply = data as import("./message-types.js").ResponseMessage;
      const part = reply.content?.[0];
      if (part?.type === "media") path = part.media.filePath;
      order.push({
        attempt: getRuntimeTurnAttempt(attemptId),
        text: reply.response,
        ref: reply._cronDelivery,
        registered: JSON.parse(getCronRun(runId)?.pending_emits ?? "[]").includes(reply._emitId),
        media: part?.type,
      });
    });
    try {
      await runTraceLoop(
        streaming,
        {
          ...makeRuntimeSession([
            { type: "tool.started", toolUse: { id: "gen", name: "image_gen.imagegen", input: { prompt: "tiny" } } },
            {
              type: "tool.completed",
              toolUseId: "gen",
              toolName: "image_gen.imagegen",
              content: {
                id: "image",
                result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
              },
              metadata: {
                provider: "codex",
                nativeEvent: "item.completed",
                item: { id: "image", type: "imageGeneration", status: "completed" },
              },
            },
            { type: "turn.complete", providerSessionId: "after", usage: { inputTokens: 1, outputTokens: 1 } },
          ]),
          provider: "codex",
        },
        {
          safeEmit: async (topic, data) => {
            if (topic.endsWith(".runtime") && (data as { type: string }).type === "turn.complete")
              order.push("terminal");
          },
        },
      );
      expect(order).toEqual([
        {
          attempt: expect.objectContaining({ status: "complete", materializedOutput: true }),
          text: "",
          ref: { jobId: job.id, runId },
          registered: true,
          media: "media",
        },
        "terminal",
      ]);
    } finally {
      if (path) rmSync(path, { force: true });
    }
  });

  function attachThreadOutput(): RuntimeMessageTarget {
    const threadId = "1234567890.123456";
    const chat = dbUpsertChat({
      channel: "slack",
      instanceId: "main",
      platformChatId: `C123#${threadId}`,
      chatType: "group",
    });
    attachChatToSession({ sessionKey: SESSION_KEY, chatId: chat.id, setOutputTarget: true });
    return {
      channel: "slack",
      accountId: "main",
      instanceId: "main",
      chatId: "C123",
      canonicalChatId: chat.id,
      threadId,
    };
  }

  it.each([
    "missing",
    "silent",
    "valid",
    "default",
    "isolated",
    "same-output",
    "reattached",
    "reselected",
    "isolated-silent",
    "isolated-silent-unbound",
    "group-alias",
    "bare-id",
    "expired",
    "other-account-channel",
    "slack-thread",
    "changed-thread",
    "other-input",
    "new-generation",
    "new-agent",
    "new-subscription",
    "remapped",
    "disabled",
    "changed-account",
    "changed-channel",
    "changed-instance",
    "changed-canonical",
    "changed-output",
    "wrong-account",
    "wrong-thread",
    "old-run",
    "detached",
    "changed-source",
  ] as const)("resolves the dispatched cron destination before using a main chat (%s)", async (mode) => {
    const stream = await import("../omni/session-stream.js");
    const { dbCreateCronJob, dbGetCronJob } = await import("../cron/cron-db.js");
    const { getCronRun, admittedIsolatedReply, recordCronDelivery, reconcileCronDelivery } = await import(
      "../cron/run-db.js"
    );
    const { CronRunner } = await import("../cron/runner.js");
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const isolated = !["missing", "silent", "valid", "default"].includes(mode);
    const threaded = mode === "slack-thread" || mode === "changed-thread";
    const silent = mode === "silent" || mode === "isolated-silent" || mode === "isolated-silent-unbound";
    const delivers = ["valid", "default", "isolated", "same-output", "slack-thread", "group-alias"].includes(mode);
    const target = threaded ? attachThreadOutput() : attachSpeakingOutputChat(isolated);
    expect(resolveSessionOutputTarget({ sessionKey: SESSION_KEY, fallback: undefined }).target?.canonicalChatId).toBe(
      target.canonicalChatId,
    );
    const { closeRouterDb, dbListSessionChatSubscriptions, dbUpsertInstance, dbGetSessionOutputAttachment } =
      await import("../router/router-db.js");
    const { closeSessionStore, updateSessionThreadId, setSessionEphemeral } = await import("../router/sessions.js");
    if (isolated) {
      dbUpsertInstance({ name: "group-account", instanceId: "main", channel: target.channel });
      if (threaded) updateSessionThreadId(SESSION_KEY, target.threadId!);
      if (mode === "other-input") {
        const input = dbUpsertChat({
          channel: "whatsapp",
          instanceId: "main",
          platformChatId: "input@g.us",
          chatType: "group",
        });
        attachChatToSession({ sessionKey: SESSION_KEY, chatId: input.id, setOutputTarget: false });
      }
      updateSessionSource(SESSION_KEY, {
        channel: threaded ? "slack" : "whatsapp-baileys",
        accountId: "group-account",
        chatId: mode === "other-input" ? "input@g.us" : mode === "group-alias" ? "group:100001234567" : target.chatId,
      });
      if (mode === "wrong-thread") updateSessionThreadId(SESSION_KEY, "not-the-parent");
    }
    const job = dbCreateCronJob({
      name: "destination",
      schedule: { type: "at", at: Date.now() + 60_000 },
      message: "check",
      agentId: AGENT_ID,
      ownerPrincipal: "operator",
      sessionTarget: isolated ? "isolated" : "main",
      accountId: mode === "wrong-account" ? "other" : undefined,
      replySession:
        mode === "default" ? undefined : isolated ? SESSION_KEY : mode === "valid" ? SESSION_NAME : "vanished-session",
    });
    const runner = new CronRunner();
    const launch = spyOn(stream, "publishSessionPrompt").mockImplementation(async () => {});
    const prompt = await (async () => {
      try {
        await runner.triggerJob(job.id);
        expect(launch).toHaveBeenCalledTimes(1);
        if (!isolated) expect(launch.mock.calls[0]![0]).toBe(SESSION_NAME);
        else expect(launch.mock.calls[0]![0]).not.toBe(SESSION_NAME);
        return JSON.parse(JSON.stringify(launch.mock.calls[0]![1])) as import("./message-types.js").RuntimeLaunchPrompt;
      } finally {
        launch.mockRestore();
      }
    })();
    expect(prompt.deliveryBarrier).toBe("after_response");
    const sessionKey = isolated ? `agent:${AGENT_ID}:cron:${job.id}` : SESSION_KEY;
    if (isolated) {
      // Reopen the persisted admission with no cached source or execution attachment.
      closeSessionStore();
      closeRouterDb();
      expect(dbListSessionChatSubscriptions(sessionKey)).toHaveLength(0);
      const run = getCronRun(prompt._cronRunId!)!;
      const pin = admittedIsolatedReply(run.id, job.id, run.session_name);
      if (mode === "isolated") {
        expect(admittedIsolatedReply(run.id, "other-job", run.session_name)).toBeUndefined();
        expect(admittedIsolatedReply(run.id, job.id, "other-worker")).toBeUndefined();
      }
      if (["other-input", "wrong-thread", "wrong-account"].includes(mode)) {
        expect(pin).toBeUndefined();
      } else {
        expect(pin?.chatId).toBe(target.canonicalChatId);
      }
      const selection = { sessionKey: SESSION_KEY, chatId: target.canonicalChatId!, setOutputTarget: true };
      if (mode === "same-output" || mode === "reattached") {
        // Inbound sync reselects the existing output. Make the time difference
        // deterministic and exercise same-tick row reuse on actual reattachment.
        const clock = spyOn(Date, "now").mockReturnValue(pin!.outputAt! + (mode === "same-output" ? 500 : 0));
        try {
          if (mode === "reattached") detachChatFromSession(SESSION_KEY, selection.chatId);
          const result = attachChatToSession(selection);
          expect(result.subscription.id).toBe(pin!.subscriptionId);
          if (mode === "same-output") {
            expect(result.created).toBe(false);
            expect(result.subscription.outputAttachedAt).toBe(pin!.outputAt);
          } else {
            expect(result.subscription.outputAttachedAt).toBeGreaterThan(pin!.outputAt!);
          }
        } finally {
          clock.mockRestore();
        }
      }
      if (mode === "expired") setSessionEphemeral(SESSION_KEY, -1000);
      if (mode === "bare-id") prompt.source!.chatId = "100001234567";
      if (mode === "new-generation") {
        // Keep the subscription intact to isolate the session-generation check.
        getDb().query("UPDATE sessions SET created_at = created_at + 1 WHERE session_key = ?").run(SESSION_KEY);
      }
      if (mode === "new-agent") {
        dbCreateAgent({ id: "replacement", cwd: stateDir! });
        getOrCreateSession(SESSION_KEY, "replacement", stateDir!);
      }
      if (mode === "new-subscription") {
        getDb().query("UPDATE session_chat_subscriptions SET id = id + 1000 WHERE id = ?").run(pin!.subscriptionId);
      }
      if (mode === "remapped" || mode === "disabled" || mode === "other-account-channel") {
        dbUpsertInstance({
          name: "group-account",
          instanceId: mode === "remapped" ? "other" : "main",
          channel: mode === "other-account-channel" ? "slack" : "whatsapp",
          enabled: mode !== "disabled",
        });
      }
      if (mode === "changed-source") prompt.source!.chatId = "different@g.us";
      if (mode === "changed-account") prompt.source!.accountId = "other";
      if (mode === "changed-channel") prompt.source!.channel = "slack";
      if (mode === "changed-instance") prompt.source!.instanceId = "other";
      if (mode === "changed-canonical") prompt.source!.canonicalChatId = "another-chat";
      if (mode === "changed-thread") prompt.source!.threadId = "different";
      if (mode === "detached") {
        detachChatFromSession(SESSION_KEY, target.canonicalChatId!);
        // Even the same chat now attached to the worker cannot resurrect the binding.
        attachChatToSession({ sessionKey, chatId: target.canonicalChatId!, setOutputTarget: true });
      }
      if (mode === "old-run" || mode === "isolated-silent-unbound") {
        getDb()
          .query(
            "UPDATE cron_runs SET notification_json = json_remove(notification_json, '$.isolatedReply') WHERE id = ?",
          )
          .run(prompt._cronRunId!);
      }
      if (mode === "changed-output" || mode === "reselected") {
        const other = dbUpsertChat({
          channel: "whatsapp",
          instanceId: "main",
          platformChatId: "another@g.us",
          chatType: "group",
        });
        attachChatToSession({ sessionKey: SESSION_KEY, chatId: other.id, setOutputTarget: true });
        if (mode === "reselected") {
          attachChatToSession(selection);
          expect(dbGetSessionOutputAttachment(SESSION_KEY)?.id).toBe(pin!.subscriptionId);
        }
      }
    }
    const publications: unknown[] = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic.endsWith(".response")) publications.push(data);
    });
    const dispatched = JSON.stringify(prompt);
    const missing = !delivers && mode !== "isolated-silent";
    const playTurn = async (replay = false) => {
      const prompt = JSON.parse(dispatched) as import("./message-types.js").RuntimeLaunchPrompt;
      const runId = replay ? "run-2" : "run-1";
      const session = isolated ? getSession(sessionKey)! : makeSession();
      const sessionName = session.name!;
      const streamingSessions = new Map<string, RuntimeHostStreamingSession>();
      const streaming = makeStreamingSession({
        agentMode: "active",
        turnActive: false,
        sessionKey,
        lastBoundReplyTarget: isolated ? source : target,
        pendingMessages: [createQueuedRuntimeUserMessage(prompt)],
      });
      streamingSessions.set(sessionName, streaming);
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId,
        sessionName,
        prompt,
        session,
        agent: makeAgent(),
        runtimeProviderId: PROVIDER,
        runtimeProvider: {
          id: PROVIDER,
          getCapabilities: () => capabilities,
          startSession: () => makeRuntimeSession([]),
        },
        runtimeCapabilities: capabilities,
        sessionCwd: stateDir!,
        dbSessionKey: sessionKey,
        model: MODEL,
        runtimeResolution: {
          options: { model: MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        resolvedSource: resolveRuntimePromptSource(prompt, session),
        streamingSession: streaming,
        stashedMessages: new Map(),
        defaultRuntimeProviderId: "claude",
        crashRecovery,
      });
      try {
        expect((await runtimeRequest.prompt.next()).done).toBe(false);
        if (missing || replay) {
          expect(streaming.currentSource).toBeUndefined();
          expect(streaming.currentReplyTarget).toBeNull();
        }
        await runTraceLoop(
          streaming,
          makeRuntimeSession([
            { type: "assistant.message", text: silent ? "@@SILENT@@" : "fixture result" },
            { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
          ]),
          {
            runId,
            sessionName,
            session,
            streamingSessions,
            safeEmit: async (topic, data) => {
              if (topic.endsWith(".runtime")) await runner.handleRuntimeEvent({ topic, data });
            },
          },
        );
      } finally {
        streaming.done = true;
        streaming.onTurnComplete?.();
        await runtimeRequest.prompt.return?.(undefined);
      }
    };
    await playTurn();
    const sessionName = getSession(sessionKey)!.name!;
    expect(publications).toHaveLength(delivers ? 1 : 0);
    const run = getCronRun(prompt._cronRunId!);
    if (isolated) expect(dbListSessionChatSubscriptions(sessionKey)).toHaveLength(mode === "detached" ? 1 : 0);
    if (missing && !silent) {
      expect(run).toMatchObject({
        turn_status: "ok",
        status: "error",
        delivery_status: "dropped",
        delivery_reason: "missing_target",
      });
      expect(dbGetCronJob(job.id)).toMatchObject({ lastStatus: "error", lastDeliveryReason: "missing_target" });
      expect(dbGetCronJob(job.id)?.nextRunAt).toBeUndefined();
    } else if (silent) {
      expect(run).toMatchObject({ turn_status: "ok", status: "ok", delivery_status: null });
    } else {
      expect(publications[0]).toMatchObject({
        target: {
          channel: target.channel,
          canonicalChatId: target.canonicalChatId,
          chatId: target.chatId,
          instanceId: "main",
          ...(threaded ? { threadId: target.threadId } : {}),
        },
        _cronDelivery: { runId: prompt._cronRunId, jobId: job.id },
      });
      if (mode === "same-output") {
        const { claimChannelOutboundReceipt, recordChannelOutboundSent } = await import(
          "../channels/outbound-receipts.js"
        );
        const reply = publications[0] as import("./message-types.js").ResponseMessage;
        const ref = reply._cronDelivery!;
        expect(run).toMatchObject({ turn_status: "ok", status: "pending", delivery_status: "pending" });
        expect(JSON.parse(run!.pending_emits!)).toEqual([reply._emitId]);
        expect(admittedIsolatedReply(ref.runId, job.id, sessionName)).toBeUndefined();
        const claim = {
          idempotencyKey: "fixture-key",
          requestFingerprint: "fixture-hash",
          owner: "sender",
          jobId: "outgoing",
          requestId: "request",
          sessionName,
          provider: "fixture",
        };
        recordCronDelivery(ref, sessionName, reply._emitId!, { status: "queued" }, [claim.jobId]);
        claimChannelOutboundReceipt(claim);
        expect(reconcileCronDelivery(ref.runId, 0)).toBeNull();
        recordChannelOutboundSent({ ...claim, sentAt: Date.now() });
        expect(reconcileCronDelivery(ref.runId, 0)).toMatchObject({ status: "ok", delivery_status: "delivered" });
        expect(recordCronDelivery(ref, sessionName, reply._emitId!, { status: "delivered" })).toBeNull();
        expect(reconcileCronDelivery(ref.runId, 0)).toBeNull();
        // Replay the serialized prompt on a fresh worker after the terminal.
        await playTurn(true);
        expect(publications).toHaveLength(1);
        expect(getCronRun(ref.runId)).toMatchObject({ status: "ok", delivery_status: "delivered" });
      }
    }
  });

  it("registers the exact cron reply before publication and never waits for deliberate silence", async () => {
    const { dbCreateCronJob } = await import("../cron/cron-db.js");
    const { admitCronRun, getCronRun } = await import("../cron/run-db.js");
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const job = dbCreateCronJob({
      name: "fixture",
      schedule: { type: "every", every: 60_000 },
      message: "check",
      agentId: AGENT_ID,
    });
    const target = attachSpeakingOutputChat();
    const publications: unknown[] = [];
    for (const [runId, text] of [
      ["quiet", "@@SILENT@@"],
      ["visible", "fixture result"],
    ] as const) {
      admitCronRun(runId, job, SESSION_NAME, Date.now());
      const prompt = { _cron: true, _jobId: job.id, _cronRunId: runId };
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: target,
        currentReplyTarget: target,
        currentTurnProvenance: classifyTurnProvenance({ prompt }),
      });
      seedAdapterTrace(streaming, `turn-${runId}`);
      natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
        if (!topic.endsWith(".response")) return;
        const reply = data as import("./message-types.js").ResponseMessage;
        publications.push({
          ref: reply._cronDelivery,
          registered: JSON.parse(getCronRun(runId)?.pending_emits ?? "[]").includes(reply._emitId),
        });
      });
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text },
          { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      );
    }
    expect(getCronRun("quiet")?.delivery_status).toBeNull();
    expect(publications).toEqual([{ ref: { jobId: job.id, runId: "visible" }, registered: true }]);
  });

  it.each(["live", "recovered"] as const)(
    "publishes once on a refused cron registration and never settles it as success (%s)",
    async (path) => {
      const { dbCreateCronJob, dbGetCronJob } = await import("../cron/cron-db.js");
      const { admitCronRun, getCronRun, pendingCronTerminals } = await import("../cron/run-db.js");
      const { CronRunner } = await import("../cron/runner.js");
      updateSessionName(SESSION_KEY, SESSION_NAME);
      const job = dbCreateCronJob({
        name: "registration",
        schedule: { type: "at", at: Date.now() },
        message: "check",
        agentId: AGENT_ID,
        ownerPrincipal: "unknown",
      });
      const runId = "registration-refused";
      admitCronRun(runId, job, SESSION_NAME, Date.now());
      const target = attachSpeakingOutputChat();
      const prompt = { _cron: true, _jobId: job.id, _cronRunId: runId };
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: target,
        currentReplyTarget: target,
        currentTurnProvenance: classifyTurnProvenance({ prompt }),
      });
      seedAdapterTrace(streaming);
      const publications: unknown[] = [];
      const events: Array<{ topic: string; data: Record<string, unknown> }> = [];
      natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
        if (topic.endsWith(".response")) publications.push(data);
      });
      getDb().exec(`CREATE TEMP TRIGGER refuse_registration BEFORE UPDATE OF pending_emits ON cron_runs
        WHEN NEW.pending_emits IS NOT NULL BEGIN SELECT RAISE(ABORT, 'simulated registration failure'); END`);
      try {
        await runTraceLoop(
          streaming,
          makeRuntimeSession([
            { type: "assistant.message", text: "authorized fixture" },
            { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
          ]),
          {
            safeEmit: async (topic, data) => {
              if (topic.endsWith(".runtime") && data.type === "turn.complete") events.push({ topic, data });
            },
          },
        );
      } finally {
        getDb().exec("DROP TRIGGER refuse_registration");
      }
      expect(publications).toHaveLength(1);
      expect(publications[0]).toMatchObject({ response: "authorized fixture", target, _emitId: expect.any(String) });
      expect(publications[0]).not.toHaveProperty("_cronDelivery");
      expect(getCronRun(runId)?.pending_emits).toBeNull();
      expect(events).toHaveLength(1);
      expect(events[0]!.data._cronDeliveryIssue).toBe("unconfirmed");
      expect(pendingCronTerminals()).toEqual([
        expect.objectContaining({ runId, kind: "complete", deliveryIssue: "unconfirmed" }),
      ]);
      const runner = new CronRunner();
      if (path === "recovered") {
        // Run only the recovery pass. No scheduler, subscriptions or dispatch.
        runner["running"] = true;
        await runner["reconcileTurnOutcomes"]();
        runner["running"] = false;
      } else {
        await runner.handleRuntimeEvent(events[0]!);
      }
      expect(getCronRun(runId)).toMatchObject({
        turn_status: "ok",
        delivery_status: "unknown",
        delivery_reason: "unconfirmed",
        status: "error",
      });
      await runner.handleRuntimeEvent(events[0]!);
      expect(dbGetCronJob(job.id)).toMatchObject({
        lastStatus: "error",
        lastError: "Response delivery unknown (unconfirmed)",
      });
      expect(dbGetCronJob(job.id)?.nextRunAt).toBeUndefined();
      expect(publications).toHaveLength(1);
    },
  );

  it.each(["source", "declared", "headless", "suppressed", "silent"] as const)(
    "distinguishes an unresolved cron destination from intentional absence of a reply (%s)",
    async (mode) => {
      const { dbCreateCronJob } = await import("../cron/cron-db.js");
      const { admitCronRun, getCronRun } = await import("../cron/run-db.js");
      const { CronRunner } = await import("../cron/runner.js");
      updateSessionName(SESSION_KEY, SESSION_NAME);
      const job = dbCreateCronJob({
        name: "destination",
        schedule: { type: "every", every: 60_000 },
        message: "check",
        agentId: AGENT_ID,
        ownerPrincipal: "unknown",
      });
      const runId = "destination";
      admitCronRun(runId, job, SESSION_NAME, Date.now());
      const prompt = { _cron: true, _jobId: job.id, _cronRunId: runId, _cronReplyExpected: mode === "declared" };
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: mode === "headless" || mode === "declared" ? undefined : source,
        suppressChatEmit: mode === "suppressed",
        currentTurnAuthority: pickRuntimeTurnAuthorityEnvelope(prompt),
        currentTurnProvenance: classifyTurnProvenance({ prompt }),
      });
      seedAdapterTrace(streaming);
      const runner = new CronRunner();
      const publications: unknown[] = [];
      natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
        if (topic.endsWith(".response")) publications.push(data);
      });
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: mode === "silent" ? "@@SILENT@@" : "fixture result" },
          { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
        {
          safeEmit: async (topic, data) => {
            if (topic.endsWith(".runtime")) await runner.handleRuntimeEvent({ topic, data });
          },
        },
      );
      expect(publications).toHaveLength(0);
      const lost = mode === "source" || mode === "declared";
      expect(getCronRun(runId)).toMatchObject({
        turn_status: "ok",
        status: lost ? "error" : "ok",
        delivery_status: lost ? "dropped" : null,
        delivery_reason: lost ? "missing_target" : null,
      });
    },
  );

  it("keeps the turn-start reply target when subscriptions change mid-turn", async () => {
    const attachedSource = attachSpeakingOutputChat();
    const capturedTarget = resolveSessionOutputTarget({
      sessionKey: SESSION_KEY,
      fallback: attachedSource,
    }).target;
    expect(capturedTarget).not.toBeNull();
    detachChatFromSession(SESSION_KEY, attachedSource.canonicalChatId!);
    expect(resolveSessionOutputTarget({ sessionKey: SESSION_KEY, fallback: attachedSource }).target).toBeNull();

    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: attachedSource,
      currentReplyTarget: capturedTarget,
      currentTurnProvenance: classifyTurnProvenance({ source: attachedSource }),
    });
    seedAdapterTrace(streaming, "turn-reply-target-snapshot");
    const responses: Array<{ response?: unknown; target?: unknown }> = [];
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: unknown; target?: unknown });
      }
    });

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "captured response" },
          {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ]),
      );
    } finally {
      emitSpy.mockRestore();
    }

    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      response: "captured response",
      target: { canonicalChatId: attachedSource.canonicalChatId },
    });
  });

  for (const scenario of [
    { name: "cron", prompt: { _cron: true } },
    { name: "trigger", prompt: { _trigger: true } },
    { name: "session followup", prompt: { _sessionFollowup: true } },
    { name: "heartbeat", prompt: { _heartbeat: true } },
  ] as const) {
    it(`suppresses external compaction announcements for a ${scenario.name} turn while preserving trace observability`, async () => {
      const attachedSource = attachSpeakingOutputChat();
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: attachedSource,
        currentTurnProvenance: classifyTurnProvenance({
          prompt: scenario.prompt,
          source: attachedSource,
        }),
      });
      seedAdapterTrace(streaming);

      const responses: string[] = [];
      const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
        if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
          const response = (data as { response?: unknown }).response;
          if (typeof response === "string") responses.push(response);
        }
      });

      try {
        await runTraceLoop(streaming, makeRuntimeSession(compactingThenIdle));
      } finally {
        emitSpy.mockRestore();
      }

      expect(responses.some((text) => text.includes("Compactando") || text.includes("compactada"))).toBe(false);
      // Internal observability MUST be preserved for automation origins.
      expect(collectRuntimeStatusCompacting()).toEqual([true, false]);
      const statusEvents = listSessionEventsForTest(SESSION_KEY).filter(
        (event) => event.eventType === "runtime.status",
      );
      expect(
        statusEvents.every((event) => {
          const payload = event.payloadJson;
          if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
          return payload.externalAnnouncementsAllowed === false;
        }),
      ).toBe(true);
    });
  }

  it("marks a skill loaded when a ravi skills show command completes", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const runtimeSession = makeRuntimeSession([
      {
        type: "tool.started",
        toolUse: {
          id: "tool-skill",
          name: "shell",
          input: { command: "/bin/zsh -lc 'bin/ravi skills show tasks --json'" },
        },
        metadata: { turn: { id: "provider-turn" }, item: { id: "tool-skill", type: "command_execution" } },
      },
      {
        type: "tool.completed",
        toolUseId: "tool-skill",
        toolName: "shell",
        content: JSON.stringify({
          skill: {
            name: "tasks",
            source: "catalog:ravi-system/tasks",
            pluginName: "ravi-system",
            skillFilePath: "skills/tasks/SKILL.md",
            content: "---\nname: tasks\n---\n\n# Tasks\n",
          },
        }),
        metadata: { turn: { id: "provider-turn" }, item: { id: "tool-skill", type: "command_execution" } },
      },
      {
        type: "turn.complete",
        providerSessionId: "provider-after",
        session: {
          displayId: "provider-after",
          params: {
            sessionId: "provider-after",
            skillVisibility: makeRaviTaskSkillVisibility(),
          },
        },
        usage: { inputTokens: 10, outputTokens: 4 },
      },
    ]);
    runtimeSession.skillVisibility = makeRaviTaskSkillVisibility();

    await runTraceLoop(streaming, runtimeSession, {
      safeEmit: async (topic, data) => {
        emitted.push({ topic, data });
      },
    });

    const persisted = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as RuntimeSkillVisibilitySnapshot;
    expect(persisted.loadedSkills).toEqual(["ravi-system-tasks"]);
    expect(persisted.skills).toEqual([
      expect.objectContaining({
        id: "ravi-system-tasks",
        state: "loaded",
        confidence: "observed",
        loadedAt: expect.any(Number),
        evidence: expect.arrayContaining([
          expect.objectContaining({
            kind: "tool-call",
            eventType: "ravi.skills.show",
            itemId: "tool-skill",
          }),
        ]),
      }),
    ]);
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["ravi-system-tasks"]);
    expect(emitted.some((event) => event.data.type === "skill.visibility.loaded")).toBe(true);
    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.complete");
    const terminalPayload = terminal?.payloadJson as
      | { session?: { params?: { skillVisibility?: RuntimeSkillVisibilitySnapshot } } }
      | undefined;
    const terminalSession = terminalPayload?.session;
    expect(terminalSession?.params?.skillVisibility?.loadedSkills).toEqual(["ravi-system-tasks"]);
  });

  it("keeps skill-gate loaded state when provider turn completion reports only advertised skills", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = "provider-before";
    session.runtimeSessionDisplayId = "provider-before";
    session.runtimeSessionParams = {
      sessionId: "provider-before",
      skillVisibility: makeLoadedRaviTaskSkillVisibility(),
    };
    // The loop receives a snapshot of persisted native state, as on a real resume.
    updateProviderSession(SESSION_KEY, PROVIDER, "provider-before", {
      runtimeSessionParams: session.runtimeSessionParams,
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          session: {
            displayId: "provider-after",
            params: {
              sessionId: "provider-after",
              skillVisibility: makeRaviTaskSkillVisibility(),
            },
          },
          usage: { inputTokens: 10, outputTokens: 4 },
        },
      ]),
      { session },
    );

    const persisted = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as RuntimeSkillVisibilitySnapshot;
    expect(persisted.loadedSkills).toEqual(["ravi-system-tasks"]);
    expect(persisted.skills).toEqual([expect.objectContaining({ id: "ravi-system-tasks", state: "loaded" })]);
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["ravi-system-tasks"]);
  });

  it("keeps externally persisted skill-gate state when in-memory session params are stale", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = "provider-before";
    session.runtimeSessionDisplayId = "provider-before";

    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "provider-before",
      runtimeSessionDisplayId: "provider-before",
      runtimeSessionParams: {
        sessionId: "provider-before",
        skillVisibility: makeLoadedRaviTaskSkillVisibility(),
      },
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          session: {
            displayId: "provider-after",
            params: {
              sessionId: "provider-after",
              skillVisibility: makeRaviTaskSkillVisibility(),
            },
          },
          usage: { inputTokens: 10, outputTokens: 4 },
        },
      ]),
      { session },
    );

    const persisted = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as RuntimeSkillVisibilitySnapshot;
    expect(persisted.loadedSkills).toEqual(["ravi-system-tasks"]);
    expect(persisted.skills).toEqual([expect.objectContaining({ id: "ravi-system-tasks", state: "loaded" })]);
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["ravi-system-tasks"]);
  });

  /**
   * Turn 1 already happened: `ravi routes --help` was gated, the skill was
   * delivered, the vector was persisted, the retry ran. Turns 2 and 3 are later
   * user messages whose turn.complete re-attaches Claude's advertised catalog
   * (`routes-manager`, `sessions`) with the record back at `advertised`.
   */
  async function expectLoadedVectorSurvivesLaterTurns(
    persistedAfterTurnOne: RuntimeSkillVisibilitySnapshot,
    expectedSkills: Array<[string, string]>,
  ) {
    const [loadedId] = persistedAfterTurnOne.loadedSkills;
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "provider-turn-1",
      runtimeSessionDisplayId: "provider-turn-1",
      runtimeSessionParams: { sessionId: "provider-turn-1", skillVisibility: persistedAfterTurnOne },
    });

    for (const [index, displayId] of ["provider-turn-2", "provider-turn-3"].entries()) {
      const streaming = makeStreamingSession();
      seedAdapterTrace(streaming, `turn-${index + 2}`);
      const session = getSession(SESSION_KEY)!;
      const runtimeSession = makeRuntimeSession([makeClaudeTurnComplete(displayId)]);
      runtimeSession.skillVisibility = makeClaudeCatalogSkillVisibility();

      await runTraceLoop(streaming, runtimeSession, { session });

      const persisted = getSession(SESSION_KEY)?.runtimeSessionParams
        ?.skillVisibility as RuntimeSkillVisibilitySnapshot;
      expect(persisted.loadedSkills).toEqual([loadedId]);
      expect(persisted.skills.map((skill) => [skill.id, skill.state])).toEqual(expectedSkills);
      const loadedRecord = persisted.skills.find((skill) => skill.id === loadedId);
      expect(loadedRecord?.loadedAt).toBe(200);
      expect(loadedRecord?.evidence).toContainEqual(expect.objectContaining({ kind: "skill-gate", observedAt: 200 }));
      expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual([loadedId]);
    }

    // The gate reads the same persisted vector, so the retry stays unblocked.
    const gateView = readSkillVisibilityFromParams(getSession(SESSION_KEY)?.runtimeSessionParams);
    expect(gateView.loadedSkills.some((skill) => loadedSkillMatchesGate(skill, "ravi-system-routes-manager"))).toBe(
      true,
    );
    // Nothing re-announced the load, so no duplicate telemetry rows either.
    expect(
      listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "skill.visibility.loaded"),
    ).toEqual([]);
  }

  it("keeps the gate-marked short id loaded across later turns when Claude re-announces its catalog", async () => {
    const persisted = makeGateLoadedRoutesSkillVisibility();
    expect(persisted.loadedSkills).toEqual(["routes-manager"]);
    await expectLoadedVectorSurvivesLaterTurns(persisted, [
      ["routes-manager", "loaded"],
      ["sessions", "advertised"],
    ]);
  });

  it("keeps a pre-equivalence gate alias loaded across later turns even though no catalog re-announces it", async () => {
    await expectLoadedVectorSurvivesLaterTurns(makeLegacyGateAliasSkillVisibility(), [
      ["ravi-system-routes-manager", "loaded"],
      ["routes-manager", "advertised"],
      ["sessions", "advertised"],
    ]);
  });

  it("mirrors an in-process skill-gate delivery into live state and skill.visibility.loaded telemetry", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = "provider-before";
    session.runtimeSessionDisplayId = "provider-before";
    session.runtimeSessionParams = {
      sessionId: "provider-before",
      skillVisibility: makeClaudeCatalogSkillVisibility(),
    };
    // The loop receives a snapshot of persisted native state, as on a real resume.
    updateProviderSession(SESSION_KEY, PROVIDER, "provider-before", {
      runtimeSessionParams: session.runtimeSessionParams,
    });
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const gateSnapshot = makeGateLoadedRoutesSkillVisibility();

    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      events: (async function* () {
        // The authorize path fires while the provider turn is in flight; the
        // bootstrap closure has already refreshed the in-memory params.
        session.runtimeSessionParams = { ...session.runtimeSessionParams, skillVisibility: gateSnapshot };
        updateProviderSession(SESSION_KEY, PROVIDER, "provider-before", {
          runtimeSessionParams: session.runtimeSessionParams,
        });
        streaming.onSkillGatePersisted?.(gateSnapshot, { skill: "ravi-system-routes-manager", toolName: "Bash" });
        expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["routes-manager"]);
        yield makeClaudeTurnComplete("provider-after");
      })(),
      interrupt: async () => {},
    };
    runtimeSession.skillVisibility = makeClaudeCatalogSkillVisibility();

    await runTraceLoop(streaming, runtimeSession, {
      session,
      safeEmit: async (topic, data) => {
        emitted.push({ topic, data });
      },
    });

    const loadedEvents = listSessionEventsForTest(SESSION_KEY).filter(
      (event) => event.eventType === "skill.visibility.loaded",
    );
    expect(loadedEvents).toHaveLength(1);
    expect(loadedEvents[0]).toMatchObject({ turnId: "turn-1", runId: "run-1" });
    // `skill` is the gate alias; `newlyLoaded` names the record alias
    // equivalence actually marked in the vector.
    expect(loadedEvents[0]?.payloadJson).toMatchObject({
      origin: "skill-gate",
      skill: "ravi-system-routes-manager",
      toolName: "Bash",
      newlyLoaded: ["routes-manager"],
      loadedSkills: ["routes-manager"],
    });
    const runtimeLoaded = emitted.filter(
      ({ topic, data }) => topic === `ravi.session.${SESSION_NAME}.runtime` && data.type === "skill.visibility.loaded",
    );
    expect(runtimeLoaded).toHaveLength(1);
    expect(runtimeLoaded[0]?.data).toMatchObject({
      origin: "skill-gate",
      newlyLoaded: ["routes-manager"],
      loadedSkills: ["routes-manager"],
    });

    // turn.complete re-announced `routes-manager` as advertised; loaded wins.
    const persisted = getSession(SESSION_KEY)?.runtimeSessionParams?.skillVisibility as RuntimeSkillVisibilitySnapshot;
    expect(persisted.loadedSkills).toEqual(["routes-manager"]);
    expect(getRuntimeLiveStateForSession(makeSession())?.loadedSkills).toEqual(["routes-manager"]);
    expect(streaming.onSkillGatePersisted).toBeUndefined();
  });

  it("seeds live state from the persisted loaded vector when a runtime process starts", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming);
    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = "provider-before";
    session.runtimeSessionDisplayId = "provider-before";
    session.runtimeSessionParams = {
      sessionId: "provider-before",
      skillVisibility: makeGateLoadedRoutesSkillVisibility(),
    };
    let liveAtStart: string[] | undefined;

    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      events: (async function* () {
        liveAtStart = getRuntimeLiveStateForSession(makeSession())?.loadedSkills;
        yield makeClaudeTurnComplete("provider-after");
      })(),
      interrupt: async () => {},
    };
    // A fresh provider process only knows its advertised catalog.
    runtimeSession.skillVisibility = makeClaudeCatalogSkillVisibility();

    await runTraceLoop(streaming, runtimeSession, { session });

    expect(liveAtStart).toEqual(["routes-manager"]);
    const liveSkills = getRuntimeLiveStateForSession(makeSession())?.skills;
    expect(liveSkills?.map((skill) => [skill.id, skill.state])).toEqual([
      ["routes-manager", "loaded"],
      ["sessions", "advertised"],
    ]);
  });

  it("does not persist raw stream lifecycle events in the trace ledger", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-raw-default");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "provider.raw",
          rawEvent: { type: "item.started" },
          metadata: { nativeEvent: "item.started", item: { id: "msg-1", type: "agent_message" } },
        },
        {
          type: "assistant.message",
          text: "ok",
          metadata: { nativeEvent: "item.completed", item: { id: "msg-1", type: "agent_message" } },
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    expect(listSessionEventsForTest(SESSION_KEY).map((event) => event.eventType)).toEqual([
      "adapter.request",
      "assistant.message",
      "turn.complete",
    ]);
  });

  it("releases a mixed assistant/tool raw envelope only after both durable safety markers", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-raw-write-ahead");
    const rawAssistant = {
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "tool-1", name: "Bash", input: { cmd: "true" } },
          { type: "text", text: "accepted answer" },
        ],
      },
    };
    const rawTerminal = { type: "result", subtype: "success" };
    const order: string[] = [];
    const originalMark = crashRecovery.markTurnAttemptSafety.bind(crashRecovery);
    const markerSpy = spyOn(crashRecovery, "markTurnAttemptSafety").mockImplementation((input) => {
      order.push(input.materializedOutput ? "marker:output" : "marker:started");
      return originalMark(input);
    });
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "provider.raw", rawEvent: rawAssistant },
          {
            type: "tool.started",
            toolUse: { id: "tool-1", name: "Bash", input: { cmd: "true" } },
            rawEvent: rawAssistant,
          },
          { type: "assistant.message", text: "accepted answer", rawEvent: rawAssistant },
          { type: "provider.raw", rawEvent: rawTerminal },
          {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 1 },
            rawEvent: rawTerminal,
          },
        ]),
        {
          runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "claude" },
          safeEmit: async (topic, data) => {
            if (topic.endsWith(".claude") && data.type === "assistant") order.push("emit:raw-assistant");
            emitted.push({ topic, data });
          },
        },
      );
    } finally {
      markerSpy.mockRestore();
    }

    expect(order).toEqual(["marker:started", "marker:output", "emit:raw-assistant"]);
    expect(
      emitted.find((entry) => entry.topic.endsWith(".runtime") && entry.data.type === "assistant.message")?.data,
    ).not.toHaveProperty("rawEvent");
  });

  it("drops a mixed Claude raw envelope when its assistant text is silent", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-raw-mixed-silent");
    const rawAssistant = {
      type: "assistant",
      secretText: "@@SILENT@@",
      message: { content: [{ type: "tool_use", id: "tool-silent", name: "Bash" }] },
    };
    const rawTerminal = { type: "result", subtype: "success", secretText: "must-not-escape" };
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "provider.raw", rawEvent: rawAssistant },
        {
          type: "tool.started",
          toolUse: { id: "tool-silent", name: "Bash" },
          rawEvent: rawAssistant,
        },
        { type: "assistant.message", text: "@@SILENT@@", rawEvent: rawAssistant },
        { type: "provider.raw", rawEvent: rawTerminal },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 0 },
          rawEvent: rawTerminal,
        },
      ]),
      {
        runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "claude" },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.some((entry) => entry.data.secretText !== undefined)).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "provider.raw")).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "assistant.message")).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "silent")).toBe(true);
  });

  it("does not let Pi item lifecycle events release assistant raw content before response policy", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-pi-fallback-raw-silent");
    const rawMessageStart = {
      type: "message_start",
      secretText: "pi-fallback-start-must-not-escape",
      message: { role: "assistant", content: [{ type: "text", text: "@@SILENT@@" }] },
    };
    const rawMessageEnd = {
      type: "message_end",
      secretText: "pi-fallback-end-must-not-escape",
      message: { role: "assistant", content: [{ type: "text", text: "@@SILENT@@" }] },
    };
    const rawTerminal = { type: "agent_end" };
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "provider.raw", rawEvent: rawMessageStart },
        { type: "item.started", item: { id: "pi-message", type: "assistant" }, rawEvent: rawMessageStart },
        { type: "provider.raw", rawEvent: rawMessageEnd },
        { type: "item.completed", item: { id: "pi-message", type: "assistant" }, rawEvent: rawMessageEnd },
        { type: "assistant.message", text: "@@SILENT@@", rawEvent: rawMessageEnd },
        { type: "provider.raw", rawEvent: rawTerminal },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 0 },
          rawEvent: rawTerminal,
        },
      ]),
      {
        runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "pi" },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.some((entry) => entry.data.secretText !== undefined)).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "assistant.message")).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "silent")).toBe(true);
  });

  it("drops Pi tool-only assistant raw content until a real tool fence exists", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-pi-tool-only-raw");
    const rawMessageEnd = {
      type: "message_end",
      secretText: "pi-tool-call-before-fence",
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "Bash", arguments: { cmd: "true" } }],
      },
    };
    const rawToolStart = { type: "tool_execution_start", toolName: "Bash", toolCallId: "tool-1" };
    const rawToolEnd = { type: "tool_execution_end", toolName: "Bash", toolCallId: "tool-1" };
    const rawTerminal = { type: "agent_end" };
    const order: string[] = [];
    const originalMark = crashRecovery.markTurnAttemptSafety.bind(crashRecovery);
    const markerSpy = spyOn(crashRecovery, "markTurnAttemptSafety").mockImplementation((input) => {
      if (input.startedTool) order.push("marker:started");
      return originalMark(input);
    });
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "provider.raw", rawEvent: rawMessageEnd },
          { type: "item.completed", item: { id: "pi-tool-message", type: "assistant" }, rawEvent: rawMessageEnd },
          { type: "provider.raw", rawEvent: rawToolStart },
          {
            type: "tool.started",
            toolUse: { id: "tool-1", name: "Bash", input: { cmd: "true" } },
            rawEvent: rawToolStart,
          },
          { type: "provider.raw", rawEvent: rawToolEnd },
          {
            type: "tool.completed",
            toolUseId: "tool-1",
            toolName: "Bash",
            content: "ok",
            rawEvent: rawToolEnd,
          },
          { type: "provider.raw", rawEvent: rawTerminal },
          {
            type: "turn.complete",
            providerSessionId: "provider-after",
            usage: { inputTokens: 1, outputTokens: 0 },
            rawEvent: rawTerminal,
          },
        ]),
        {
          runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "pi" },
          safeEmit: async (topic, data) => {
            if (topic.endsWith(".pi") && data.type === "tool_execution_start") order.push("emit:tool-start");
            emitted.push({ topic, data });
          },
        },
      );
    } finally {
      markerSpy.mockRestore();
    }

    expect(emitted.some((entry) => entry.data.secretText === "pi-tool-call-before-fence")).toBe(false);
    expect(order.indexOf("marker:started")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("emit:tool-start")).toBeGreaterThan(order.indexOf("marker:started"));
  });

  it("does not release a previously fenced raw envelope after ownership is lost", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-raw-ownership-race");
    const rawToolStart = { type: "tool_execution_start", secretText: "must-stay-owned" };
    const rawNext = { type: "tool_execution_end" };
    const ownershipFailure = new Error("attempt ownership lost");
    let lost = false;
    const failedCoordinator = {
      get acceptingDeliveries() {
        return !lost;
      },
      get ownershipFailure() {
        return lost ? ownershipFailure : null;
      },
      getActiveTurnAttempt: (attemptId: string) => crashRecovery.getActiveTurnAttempt(attemptId),
      markTurnAttemptSafety: (input: Parameters<RuntimeCrashRecoveryCoordinator["markTurnAttemptSafety"]>[0]) => {
        const marked = crashRecovery.markTurnAttemptSafety(input);
        lost = true;
        streaming.currentCrashRecoveryAttemptId = undefined;
        streaming.internalAbortReason = "crash_recovery_ownership_lost";
        return marked;
      },
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "provider.raw", rawEvent: rawToolStart },
        {
          type: "tool.started",
          toolUse: { id: "tool-ownership", name: "Bash", input: { cmd: "true" } },
          rawEvent: rawToolStart,
        },
        { type: "provider.raw", rawEvent: rawNext },
      ]),
      {
        crashRecovery: failedCoordinator,
        runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "pi" },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.some((entry) => entry.data.secretText === "must-stay-owned")).toBe(false);
  });

  it("drops provider raw envelopes that never correlate to a canonical boundary", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-raw-orphan");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "provider.raw", rawEvent: { type: "unknown", secretText: "orphan-one" } },
        { type: "provider.raw", rawEvent: { type: "unknown", secretText: "orphan-two" } },
      ]),
      {
        runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "claude" },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.some((entry) => entry.data.secretText !== undefined)).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "provider.raw")).toBe(false);
  });

  it("keeps suppressed recoverable failures raw-free on the canonical runtime topic", async () => {
    const streaming = makeStreamingSession({ interrupted: true });
    seedAdapterTrace(streaming, "turn-suppressed-failure-raw");
    const rawFailure = { type: "error", message: "operation was aborted", secretText: "partial assistant" };
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "provider.raw", rawEvent: rawFailure },
        {
          type: "turn.failed",
          error: "operation was aborted",
          recoverable: true,
          rawEvent: rawFailure,
        },
      ]),
      {
        runtimeCapabilities: { ...capabilities, legacyEventTopicSuffix: "claude" },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    const interrupted = emitted.find(
      (entry) => entry.topic.endsWith(".runtime") && entry.data.type === "turn.interrupted",
    );
    expect(interrupted?.data).not.toHaveProperty("rawEvent");
    expect(emitted.some((entry) => entry.data.secretText !== undefined)).toBe(false);
  });

  it("persists final assistant output without concatenating commentary", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-final-with-commentary");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "assistant.message",
          text: "Checking the durable state.",
          metadata: {
            item: {
              id: "commentary-a",
              phase: "commentary",
            },
          },
        },
        {
          type: "assistant.message",
          text: "Final answer only.",
          metadata: {
            item: {
              id: "final-a",
              phase: "final_answer",
            },
          },
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    // sessions/turn-output: commentary is materialized as its own row with its
    // class, never concatenated into the final answer.
    const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistant.map(({ content, utterance_class }) => [content, utterance_class])).toEqual([
      ["Checking the durable state.", "commentary"],
      ["Final answer only.", "final"],
    ]);
    expect(assistant.every(({ turn_id }) => turn_id === "turn-final-with-commentary")).toBe(true);
    expect(getSessionTurn("turn-final-with-commentary")?.outputState).toBe("final");
  });

  it("continues delivery when durable assistant output cannot be written", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-storage-failure");
    getRecentHistory(SESSION_NAME, 1);
    const db = new Database(getChatDbPath());
    db.exec(`CREATE TRIGGER fail_assistant_write BEFORE INSERT ON messages
      WHEN NEW.role = 'assistant' BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END`);
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "The answer is ready." },
          { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
        {
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data: data as Record<string, unknown> });
          },
        },
      );
      expect(
        emitted.some(
          ({ topic, data }) =>
            topic.endsWith(".runtime") && data.type === "assistant.message" && data.text === "The answer is ready.",
        ),
      ).toBe(true);
      expect(getSessionTurn("turn-storage-failure")?.status).toBe("complete");
      expect(getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant")).toHaveLength(0);
    } finally {
      db.exec("DROP TRIGGER fail_assistant_write");
      db.close();
    }
  });

  it("keeps commentary of a turn that fails without a final utterance and marks it incomplete with NULL usage", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-commentary-then-fail");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Reading the repo.", metadata: { item: { phase: "commentary" } } },
        { type: "assistant.message", text: "Running the tests.", metadata: { item: { phase: "commentary" } } },
        { type: "turn.failed", error: "provider_inactive", recoverable: false },
      ]),
    );

    const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistant.map(({ content, utterance_class }) => [content, utterance_class])).toEqual([
      ["Reading the repo.", "commentary"],
      ["Running the tests.", "commentary"],
    ]);
    const turn = getSessionTurn("turn-commentary-then-fail");
    expect(turn?.status).toBe("failed");
    expect(turn?.outputState).toBe("incomplete");
    // No usage was reported: NULL, never 0.
    expect(turn?.inputTokens).toBeNull();
    expect(turn?.outputTokens).toBeNull();
    const summary = getSessionTurnUsageSummary(SESSION_KEY);
    expect(summary.lastTurn?.inputTokens).toBeNull();
    expect(summary.lastTurn?.outputState).toBe("incomplete");
    // The aggregate skips the unknown turn instead of adding zero, and counts it apart.
    expect(summary.recent.completeTurns).toBe(0);
    expect(summary.recent.unknownUsageTurns).toBe(1);
  });

  for (const terminal of ["turn.failed", "turn.interrupted"] as const) {
    it(`preserves reported usage when a turn ends with ${terminal}`, async () => {
      const streaming = makeStreamingSession();
      const turnId = `turn-measured-${terminal}`;
      seedAdapterTrace(streaming, turnId);
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "Measured work.", metadata: { item: { phase: "commentary" } } },
          terminal === "turn.failed"
            ? {
                type: terminal,
                error: "provider_inactive",
                recoverable: false,
                usage: { inputTokens: 23, outputTokens: 9, cacheReadTokens: 4 },
              }
            : { type: terminal, usage: { inputTokens: 23, outputTokens: 9, cacheReadTokens: 4 } },
        ]),
      );
      expect(getSessionTurn(turnId)).toMatchObject({
        inputTokens: 23,
        outputTokens: 9,
        cacheReadTokens: 4,
        outputState: "incomplete",
      });
    });
  }

  it("writes one row for an exact same-turn commentary replay, and a new row in a later turn", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-replay-a");
    const commentary = { item: { phase: "commentary" } };

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Looking at the logs.", metadata: commentary },
        { type: "assistant.message", text: "Looking at the logs.", metadata: commentary },
        { type: "assistant.message", text: "Done." },
        { type: "turn.complete", providerSessionId: "provider-after", usage: { inputTokens: 1, outputTokens: 1 } },
      ]),
    );
    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["Looking at the logs.", "Done."]);

    // The same text in another turn is a new utterance, not a replay.
    expect(
      saveMessage(SESSION_NAME, "assistant", "Looking at the logs.", null, {
        utteranceClass: "commentary",
        turnId: "turn-replay-b",
      }),
    ).toBe(true);
    expect(
      saveMessage(SESSION_NAME, "assistant", "Looking at the logs.", null, {
        utteranceClass: "commentary",
        turnId: "turn-replay-b",
      }),
    ).toBe(false);
    expect(getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant")).toHaveLength(3);
  });

  it("persists each visible assistant.message as its own chat.db row in one physical turn", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-two-visible-parts");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Part one." },
        { type: "assistant.message", text: "Part two." },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      ]),
    );

    const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistant.map(({ content }) => content)).toEqual(["Part one.", "Part two."]);
    expect(assistant).toHaveLength(2);
    expect(assistant[0]!.id).not.toBe(assistant[1]!.id);
    expect(assistant.some(({ content }) => content.includes("Part one.\n\nPart two."))).toBe(false);
  });

  it("persists A1/A2/A3 utterances as three rows before runtime SSE and before turn.complete", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-a1-a2-a3-live");
    const rowsWhenRuntimeSse: string[][] = [];
    const rowsAfterEachUtterance: string[][] = [];

    await runTraceLoop(
      streaming,
      {
        provider: PROVIDER,
        events: (async function* () {
          for (const text of ["A1_LIVESTR_X", "A2_LIVESTR_X", "A3_LIVESTR_X"]) {
            yield { type: "assistant.message", text } satisfies RuntimeEvent;
            rowsAfterEachUtterance.push(
              getRecentHistory(SESSION_NAME)
                .filter(({ role }) => role === "assistant")
                .map(({ content }) => content),
            );
          }
          yield {
            type: "turn.complete",
            providerSessionId: "provider-a1a2a3",
            usage: { inputTokens: 1, outputTokens: 3 },
          } satisfies RuntimeEvent;
        })(),
        interrupt: async () => {},
      },
      {
        safeEmit: async (_topic, data) => {
          if (data.type === "assistant.message") {
            rowsWhenRuntimeSse.push(
              getRecentHistory(SESSION_NAME)
                .filter(({ role }) => role === "assistant")
                .map(({ content }) => content),
            );
          }
        },
      },
    );

    expect(rowsAfterEachUtterance).toEqual([
      ["A1_LIVESTR_X"],
      ["A1_LIVESTR_X", "A2_LIVESTR_X"],
      ["A1_LIVESTR_X", "A2_LIVESTR_X", "A3_LIVESTR_X"],
    ]);
    expect(rowsWhenRuntimeSse).toEqual(rowsAfterEachUtterance);
    const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistant.map(({ content }) => content)).toEqual(["A1_LIVESTR_X", "A2_LIVESTR_X", "A3_LIVESTR_X"]);
    expect(assistant).toHaveLength(3);
    expect(new Set(assistant.map(({ id }) => id)).size).toBe(3);
    expect(assistant.some(({ content }) => content.includes("A1_LIVESTR_XA2_LIVESTR_X"))).toBe(false);
  });

  it("persists a mid-turn utterance then a final list body and terminalizes lastTurn", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-mid-then-continue");
    const rowsWhenRuntimeSse: string[][] = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Vou listar os agentes deste Ravi." },
        {
          type: "tool.started",
          toolUse: { id: "call-agents-list", name: "agents.list", input: {} },
        },
        {
          type: "tool.completed",
          toolUseId: "call-agents-list",
          toolName: "agents.list",
          content: "main\njarvis",
        },
        { type: "assistant.message", text: "- main\n- jarvis" },
        {
          type: "turn.complete",
          providerSessionId: "provider-mid-continue",
          usage: { inputTokens: 2, outputTokens: 4 },
        },
      ]),
      {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
          if (data.type === "assistant.message") {
            rowsWhenRuntimeSse.push(
              getRecentHistory(SESSION_NAME)
                .filter(({ role }) => role === "assistant")
                .map(({ content }) => content),
            );
          }
        },
      },
    );

    expect(rowsWhenRuntimeSse).toEqual([
      ["Vou listar os agentes deste Ravi."],
      ["Vou listar os agentes deste Ravi.", "- main\n- jarvis"],
    ]);
    const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistant.map(({ content }) => content)).toEqual(["Vou listar os agentes deste Ravi.", "- main\n- jarvis"]);
    expect(assistant).toHaveLength(2);
    expect(assistant[0]!.id).not.toBe(assistant[1]!.id);

    const runtimeTerminals = emitted.filter(
      (entry) =>
        entry.topic === `ravi.session.${SESSION_NAME}.runtime` &&
        (entry.data.type === "turn.complete" ||
          entry.data.type === "turn.failed" ||
          entry.data.type === "turn.interrupted"),
    );
    expect(runtimeTerminals.map((entry) => entry.data.type)).toEqual(["turn.complete"]);

    const lastTurn = getSessionTurnUsageSummary(SESSION_KEY).lastTurn;
    expect(lastTurn?.status).toBe("complete");
    expect(lastTurn?.completedAt).toBeGreaterThan(0);
    expect(getSessionTurn("turn-mid-then-continue")?.status).toBe("complete");
  });

  it.each([
    { delivery: "in-process", hangsAfterCompaction: false },
    { delivery: "in-process", hangsAfterCompaction: true },
    { delivery: "callback", hangsAfterCompaction: false },
    { delivery: "callback", hangsAfterCompaction: true },
  ])("pauses after-tool inactivity during compaction (%j)", async ({ delivery, hangsAfterCompaction }) => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    const streaming = makeStreamingSession();
    const turnId = `turn-tool-compaction-${delivery}-${hangsAfterCompaction}`;
    seedAdapterTrace(streaming, turnId);
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const runtimeSession = makeRuntimeSessionThenHang([]);
    const hangEvents = runtimeSession.events;
    let abortedDuringCompaction: boolean | undefined;
    let compactionCompletedAt = 0;
    if (delivery === "callback") runtimeSession.provider = "codex";
    runtimeSession.events = (async function* (): AsyncGenerator<RuntimeEvent> {
      yield { type: "tool.started", toolUse: { id: "tool-before-compact", name: "shell", input: {} } };
      yield {
        type: "tool.completed",
        toolUseId: "tool-before-compact",
        toolName: "shell",
        content: "done",
        ...(delivery === "callback" ? { metadata: { item: { type: "dynamic_tool_call" } } } : {}),
      };
      yield { type: "status", status: "compacting" };
      if (delivery === "callback") {
        // A delayed callback can arrive after compaction has already started.
        yield { type: "tool.result_delivered", toolCallId: "tool-before-compact" };
      }
      await new Promise((resolve) => setTimeout(resolve, 1_200));
      abortedDuringCompaction = streaming.abortController.signal.aborted;
      compactionCompletedAt = Date.now();
      yield { type: "status", status: "thinking" };
      if (hangsAfterCompaction) {
        yield* hangEvents;
      } else {
        yield { type: "assistant.message", text: "Finished after compaction." };
        yield {
          type: "turn.complete",
          providerSessionId: "provider-after-compaction",
          usage: { inputTokens: 1, outputTokens: 1 },
        };
      }
    })();

    try {
      await runTraceLoop(streaming, runtimeSession, {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      });
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
    }

    expect(abortedDuringCompaction).toBe(false);
    expect(emitted.some((event) => event.data.type === "provider.inactive")).toBe(hangsAfterCompaction);
    const terminals = listSessionEventsForTest(SESSION_KEY).filter((event) =>
      ["turn.complete", "turn.failed", "turn.interrupted"].includes(event.eventType),
    );
    expect(terminals).toHaveLength(1);
    // A provider that goes silent is interrupted and auto-recovered, never failed:
    // the session is told what happened and continues instead of dying in the dark.
    expect(terminals[0]?.eventType).toBe(hangsAfterCompaction ? "turn.interrupted" : "turn.complete");
    expect(getSessionTurn(turnId)?.status).toBe(hangsAfterCompaction ? "interrupted" : "complete");
    if (hangsAfterCompaction) {
      expect(terminals[0]!.timestamp - compactionCompletedAt).toBeGreaterThanOrEqual(1_000);
      expect(terminals[0]?.payloadJson).toMatchObject({ abort_reason: "provider_inactive" });
    }
  });

  it("keeps a long generation alive after a tool while the provider signals activity", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-tool-then-long-generation");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const runtimeSession = makeRuntimeSessionThenHang([]);
    runtimeSession.events = (async function* (): AsyncGenerator<RuntimeEvent> {
      yield { type: "tool.started", toolUse: { id: "tool-read", name: "Read", input: {} } };
      yield { type: "tool.completed", toolUseId: "tool-read", toolName: "Read", content: "skill" };
      // The model thinks / streams a large tool input for longer than the
      // after-tool window, with only liveness signals and no canonical event.
      // Short gaps leave a wide margin under the 1s watch; the total still
      // runs past it, so the test only passes if each signal re-arms the watch.
      for (let i = 0; i < 10; i++) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        const signalStartedAt = Date.now();
        yield { type: "provider.activity" };
        expect(getRuntimeLiveState(SESSION_NAME)?.turnId).toBe("turn-tool-then-long-generation");
        expect(getRuntimeLiveState(SESSION_NAME)?.lastSignalAt).toBeGreaterThanOrEqual(signalStartedAt);
      }
      yield { type: "assistant.message", text: "Arquivo escrito." };
      yield {
        type: "turn.complete",
        providerSessionId: "provider-long-generation",
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    })();

    try {
      await runTraceLoop(streaming, runtimeSession, {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      });
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
    }

    expect(emitted.some((event) => event.data.type === "provider.inactive")).toBe(false);
    expect(emitted.some((event) => event.data.type === "provider.activity")).toBe(false);
    expect(getSessionTurn("turn-tool-then-long-generation")?.status).toBe("complete");
  });

  it("recovers a mid-turn utterance plus tool hang by interrupting and continuing", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-mid-then-tool-hang");
    // A cron turn: its continuation must act for the same automation.
    streaming.currentTurnAuthority = pickRuntimeTurnAuthorityEnvelope({ _cron: true, _jobId: "job-daily" });
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const stashed = new Map<string, RuntimeUserMessage[]>();
    const providerLifecycle: string[] = [];
    const started = Date.now();

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSessionThenHang(
          [
            { type: "assistant.message", text: "Vou listar os agentes deste Ravi." },
            {
              type: "tool.started",
              toolUse: { id: "call-agents-list", name: "agents.list", input: {} },
            },
            {
              type: "tool.completed",
              toolUseId: "call-agents-list",
              toolName: "agents.list",
              content: "main\njarvis",
            },
          ],
          providerLifecycle,
        ),
        {
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
          stashedMessages: stashed,
        },
      );
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
    }

    // The promise to the caller is that the session is TOLD what happened, so
    // assert the notice itself and not only the terminal state.
    const queued = stashed.get(SESSION_NAME) ?? [];
    expect(queued).toHaveLength(1);
    expect(queued[0]?.message.content).toContain("Inatividade");
    expect(queued[0]?.message.content).toContain("O turno nao foi encerrado");
    expect(queued[0]?.launchPrompt).toMatchObject({
      _cron: true,
      _jobId: "job-daily",
      source: streaming.currentSource,
    });

    expect(Date.now() - started).toBeLessThan(8_000);
    expect(providerLifecycle).toEqual(["close"]);
    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["Vou listar os agentes deste Ravi."]);
    expect(emitted.some((event) => event.data.type === "provider.inactive")).toBe(true);
    // Interrupted and auto-recovered, not failed: the runtime tells the session
    // what happened and keeps it alive instead of ending the turn in the dark.
    expect(emitted.some((event) => event.data.type === "turn.interrupted")).toBe(true);
    expect(emitted.some((event) => event.data.type === "turn.failed")).toBe(false);

    const lastTurn = getSessionTurnUsageSummary(SESSION_KEY).lastTurn;
    expect(lastTurn?.status).toBe("interrupted");
    expect(lastTurn?.completedAt).toBeGreaterThan(0);
    expect(getSessionTurn("turn-mid-then-tool-hang")?.status).toBe("interrupted");
    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.payloadJson).toMatchObject({
      abort_reason: "provider_inactive",
      autoRecovered: true,
    });
    // Nothing about this turn is recorded as a failure: it was interrupted and
    // the session continues with a notice.
    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.failed")).toBe(false);
  });

  it.each([false, true])(
    "B7 preserves watchdog notice origin through credential hold beside a human (inherited task=%s)",
    async (inherited) => {
      resetInactivityRecoveryBudget(SESSION_NAME);
      const previous = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
      const result = inherited
        ? { prompt: "human reply", source }
        : { prompt: "background result", deliveryBarrier: "after_response" as const };
      const fallback = resolveRuntimePromptSource(result, {
        ...makeSession(),
        lastChannel: source.channel,
        lastAccountId: source.accountId,
        lastTo: source.chatId,
      });
      expect(fallback?.chatId).toBe(source.chatId);
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: fallback,
        currentTaskBarrierTaskId: inherited ? "active-task" : undefined,
        failureNoticeSource: failureNoticeSource(result) ?? null,
      });
      seedAdapterTrace(streaming, "watchdog-internal-result");
      const stash = new Map<string, RuntimeUserMessage[]>();
      try {
        await runTraceLoop(
          streaming,
          makeRuntimeSessionThenHang([
            { type: "tool.started", toolUse: { id: "internal-call", name: "lookup", input: {} } },
            { type: "tool.completed", toolUseId: "internal-call", toolName: "lookup", content: "ok" },
          ]),
          { stashedMessages: stash },
        );
      } finally {
        if (previous === undefined) delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
        else process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previous;
      }
      const continuation = stash.get(SESSION_NAME)![0]!;
      expect(continuation.message.content).toContain("Inatividade");
      const person = { ...source, chatId: "other-conversation" };
      const targets: unknown[] = [];
      natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
        if (topic.endsWith(".response")) targets.push((data as { target: unknown }).target);
      });
      configStore.refresh();
      const cfg = configStore.getConfig();
      const config = spyOn(configStore, "getConfig").mockReturnValue({
        ...cfg,
        defaultAgent: "main",
        agents: { main: makeAgent({ provider: "claude", model: "sonnet" }) },
      });
      const build = spyOn(requestBuilder, "buildRuntimeStartRequest").mockImplementation(async () => {
        throw new RuntimeCredentialUnavailableError({
          message: "No usable credential",
          selection: { runtimeProvider: "claude", model: "sonnet", agentId: "main" },
          outage: { kind: "usage_limit" },
          now: Date.now(),
        });
      });
      let held = false;
      try {
        await startRuntimeSession({
          sessionName: "main",
          prompt: { prompt: "restart", _resumeStashedMessages: true, _agentId: "main" },
          configModel: "sonnet",
          instanceId: "test",
          streamingSessions: new Map(),
          stashedMessages: new Map([
            ["main", [continuation, createQueuedRuntimeUserMessage({ prompt: "hello", source: person })]],
          ]),
          safeEmit: async () => {},
          drainPendingStarts: () => {},
          holdForRuntimeCredential: () => {
            held = true;
            return true;
          },
          crashRecovery,
        });
        expect(held).toBe(true);
        expect(targets).toHaveLength(inherited ? 2 : 1);
        expect(targets).toContainEqual(expect.objectContaining(person));
        expect(failureNoticeSource(continuation.launchPrompt!)).toEqual(inherited ? source : undefined);
      } finally {
        build.mockRestore();
        config.mockRestore();
      }
    },
    15000,
  );

  it("stops retrying and says so once inactivity recovery is exhausted", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    resetInactivityRecoveryBudget(SESSION_NAME);

    const terminals: string[] = [];
    const exhaustedNotices: string[] = [];

    try {
      for (let attempt = 0; attempt <= MAX_INACTIVITY_RECOVERIES; attempt += 1) {
        const streaming = makeStreamingSession();
        seedAdapterTrace(streaming, `turn-budget-${attempt}`);
        const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
        const stashed = new Map<string, RuntimeUserMessage[]>();

        await runTraceLoop(
          streaming,
          // Yield a completed tool so the after-tool provider watch is armed, then
          // hang: this is the shape that reaches the inactivity recovery.
          makeRuntimeSessionThenHang([
            { type: "assistant.message", text: "trabalhando" },
            { type: "tool.started", toolUse: { id: `tool-${attempt}`, name: "bash", input: {} } },
            { type: "tool.completed", toolUseId: `tool-${attempt}`, toolName: "bash", content: "ok" },
          ]),
          {
            safeEmit: async (topic, data) => {
              emitted.push({ topic, data });
            },
            stashedMessages: stashed,
          },
        );

        const terminal = emitted.find((entry) => String(entry.data.type).startsWith("turn."));
        terminals.push(String(terminal?.data.type));
        const notice = stashed.get(SESSION_NAME)?.[0]?.message.content;
        if (notice?.includes("preciso de intervencao")) exhaustedNotices.push(notice);
      }
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
      resetInactivityRecoveryBudget(SESSION_NAME);
    }

    // The budget is spent on recovery; the attempt past it stops retrying.
    expect(terminals.slice(0, MAX_INACTIVITY_RECOVERIES)).toEqual(
      new Array(MAX_INACTIVITY_RECOVERIES).fill("turn.interrupted"),
    );
    expect(terminals[MAX_INACTIVITY_RECOVERIES]).toBe("turn.failed");
    // Never silently: the last attempt tells the session a human is needed.
    expect(exhaustedNotices).toHaveLength(1);
  });

  it.each([{ lateProviderTerminal: false }, { lateProviderTerminal: true }])(
    "ends an inactivity-recovered turn for end-of-turn observers, with the person's text and no runtime lines (%j)",
    async ({ lateProviderTerminal }) => {
      const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
      resetInactivityRecoveryBudget(SESSION_NAME);
      const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
      setObservationPromptPublisherForTests(async (sessionName, payload) => {
        published.push({ sessionName, payload });
      });
      dbCreateAgent({ id: "trace-observer", cwd: stateDir ?? "/tmp" });
      dbUpsertObserverRule({
        id: "trace-alerts",
        scope: "session",
        sourceSession: SESSION_NAME,
        observerAgentId: "trace-observer",
        observerRole: "trace-alerts",
        observerProfileId: "compact",
        deliveryPolicy: "end_of_turn",
        metadata: { when: ["turn.no_final_reply", "turn.interrupt"] },
      });
      ensureObserverBindingsForSession({ sessionName: SESSION_NAME, session: makeSession() });

      const request = createQueuedRuntimeUserMessage({
        prompt:
          "[session surface] This turn came from a WhatsApp chat. A normal reply returns there.\n" +
          "[knowledge] audience=none: ravi knowledge will refuse on this turn (exit 3).\n" +
          "configura o omie pra mim",
        source,
        _agentId: AGENT_ID,
      });
      const streaming = makeStreamingSession({
        pendingMessages: [request],
        currentTurnPendingIds: [request.pendingId!],
      });
      seedAdapterTrace(streaming, "turn-inactive-observed");

      try {
        const events: RuntimeEvent[] = [
          { type: "assistant.message", text: "Checking the Omie config." },
          { type: "tool.started", toolUse: { id: "tool-omie", name: "bash", input: {} } },
          { type: "tool.completed", toolUseId: "tool-omie", toolName: "bash", content: "ok" },
        ];
        const runtime = makeRuntimeSessionThenHang(events);
        if (lateProviderTerminal) {
          // A provider that still reports the aborted turn after the recovery closed it.
          const close = runtime.close!;
          let closed!: () => void;
          const closedPromise = new Promise<void>((resolve) => {
            closed = resolve;
          });
          runtime.close = async () => {
            await close();
            closed();
          };
          runtime.events = (async function* () {
            for (const event of events) yield event;
            await closedPromise;
            yield { type: "turn.interrupted" } as RuntimeEvent;
          })();
        }
        await runTraceLoop(streaming, runtime, { stashedMessages: new Map() });
        await new Promise((resolve) => setTimeout(resolve, 50));
      } finally {
        setObservationPromptPublisherForTests();
        if (previousTimeout === undefined) {
          delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
        } else {
          process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
        }
        resetInactivityRecoveryBudget(SESSION_NAME);
      }

      // One delivery for the dead turn, not one from the recovery and another from a late terminal.
      expect(published).toHaveLength(1);
      const prompt = String(published[0]?.payload.prompt);
      expect(prompt).toContain("user: configura o omie pra mim");
      expect(prompt).not.toContain("[session surface]");
      expect(prompt).toContain("⚠ turn.no_final_reply");
      expect(prompt).toContain("⚠ turn.interrupt");
      expect(prompt).toContain("end: interrupted:");
    },
  );

  it.each([
    { label: "a chat", withChat: true, notices: 1 },
    { label: "no chat", withChat: false, notices: 0 },
  ])("counts narration only for replies that reach a chat ($label)", async ({ withChat, notices }) => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    setObservationPromptPublisherForTests(async (sessionName, payload) => {
      published.push({ sessionName, payload });
    });
    dbCreateAgent({ id: "trace-narration-observer", cwd: stateDir ?? "/tmp" });
    dbUpsertObserverRule({
      id: "trace-narration",
      scope: "session",
      sourceSession: SESSION_NAME,
      observerAgentId: "trace-narration-observer",
      observerRole: "trace-narration",
      observerProfileId: "compact",
      deliveryPolicy: "end_of_turn",
      metadata: { when: ["chat.narration"] },
    });
    ensureObserverBindingsForSession({ sessionName: SESSION_NAME, session: makeSession() });
    // Without a chat: no source to fall back on and not a sentinel, so the reply target is unresolved.
    const streaming = makeStreamingSession(
      withChat
        ? { agentMode: "active", currentReplyTarget: source }
        : { currentSource: undefined, agentMode: "active" },
    );
    seedAdapterTrace(streaming, `turn-narration-${withChat ? "chat" : "none"}`);
    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: "Looking at it." },
          { type: "assistant.message", text: "Done." },
          {
            type: "turn.complete",
            providerSessionId: "native-narration",
            session: { displayId: "native-narration", params: { sessionId: "native-narration" } },
            usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheCreationTokens: 0 },
            execution: { model: MODEL },
          },
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      setObservationPromptPublisherForTests();
    }
    expect(published).toHaveLength(notices);
  });

  it("includes a task checkpoint on the incompatible-session fallback after tool use", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    resetInactivityRecoveryBudget(SESSION_NAME);
    const objective = "Restore the bolao frontend and update artifacts/design.md";
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-incompatible-checkpoint", objective);
    const stashed = new Map<string, RuntimeUserMessage[]>();

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSessionThenHang([
          { type: "assistant.message", text: "Checking the design file." },
          {
            type: "tool.started",
            toolUse: { id: "call-design", name: "bash", input: { command: "cat artifacts/design.md" } },
          },
          {
            type: "tool.completed",
            toolUseId: "call-design",
            toolName: "bash",
            content: "wrote artifacts/design.md",
          },
        ]),
        { stashedMessages: stashed },
      );
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
      resetInactivityRecoveryBudget(SESSION_NAME);
    }

    const notice = stashed.get(SESSION_NAME)?.[0]?.message.content ?? "";
    expect(notice).toContain("Inatividade");
    expect(notice).toContain("[Checkpoint]");
    expect(notice).toContain("Objective:");
    expect(notice).toContain(objective);
    expect(notice).toContain("Verified progress:");
    expect(notice).toContain("bash completed");
    expect(notice).toContain("Remaining work:");
    expect(notice).toContain("Artifact hints:");
    expect(notice).toContain("artifacts/design.md");
  });

  it("does not reset the inactivity budget when a recovery completes with @@SILENT@@", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = "1000";
    resetInactivityRecoveryBudget(SESSION_NAME);

    const hang = () =>
      makeRuntimeSessionThenHang([
        { type: "assistant.message", text: "trabalhando" },
        { type: "tool.started", toolUse: { id: "tool-budget", name: "bash", input: {} } },
        { type: "tool.completed", toolUseId: "tool-budget", toolName: "bash", content: "ok" },
      ]);
    const completeWith = async (turnId: string, text: string) => {
      const streaming = makeStreamingSession();
      seedAdapterTrace(streaming, turnId);
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text },
          {
            type: "turn.complete",
            providerSessionId: `provider-${turnId}`,
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ]),
      );
    };
    const recover = async (turnId: string) => {
      const streaming = makeStreamingSession();
      seedAdapterTrace(streaming, turnId);
      await runTraceLoop(streaming, hang(), { stashedMessages: new Map() });
    };
    const attempts = () =>
      listSessionEventsForTest(SESSION_KEY)
        .filter((event) => event.eventType === "turn.interrupted")
        .map((event) => {
          const payload = event.payloadJson;
          return payload && typeof payload === "object" && !Array.isArray(payload) && "attempt" in payload
            ? Number((payload as { attempt?: unknown }).attempt)
            : -1;
        });

    try {
      await recover("turn-silent-budget-1");
      await completeWith("turn-silent-budget-silent", "@@SILENT@@");
      await recover("turn-silent-budget-2");
      await completeWith("turn-silent-budget-progress", "updated artifacts/design.md");
      await recover("turn-silent-budget-3");
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_PROVIDER_INACTIVITY_MS = previousTimeout;
      }
      resetInactivityRecoveryBudget(SESSION_NAME);
    }

    expect(attempts()).toEqual([1, 2, 1]);
  });

  it("does not persist silent heartbeat, no-response, or @@SILENT@@ assistant text", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-silent-no-row");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Routine finished HEARTBEAT_OK" },
        { type: "assistant.message", text: "No response requested." },
        { type: "assistant.message", text: "@@SILENT@@" },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 0 },
        },
      ]),
    );

    expect(getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant")).toEqual([]);
    expect(getSessionTurn("turn-silent-no-row")).toMatchObject({ status: "complete", outputState: "silent" });
    expect(getSessionTurn("turn-silent-no-row")?.completedAt).not.toBeNull();
    const unfinished = makeStreamingSession();
    seedAdapterTrace(unfinished, "turn-without-terminal");
    expect(getSessionTurn("turn-without-terminal")).toMatchObject({
      status: "running",
      completedAt: null,
      outputState: null,
    });
  });

  it.each(["@@SILENT@@", "Routine finished HEARTBEAT_OK", "No response requested."])(
    "preserves explicit silence through later commentary: %s",
    async (marker) => {
      const streaming = makeStreamingSession();
      seedAdapterTrace(streaming, "turn-silent-then-commentary");

      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: marker },
          { type: "assistant.message", text: "Recorded the routine.", metadata: { item: { phase: "commentary" } } },
          { type: "assistant.message", text: "" },
          { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
      );

      const assistant = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
      expect(assistant.map(({ content, utterance_class }) => [content, utterance_class])).toEqual([
        ["Recorded the routine.", "commentary"],
      ]);
      expect(getSessionTurn("turn-silent-then-commentary")).toMatchObject({
        status: "complete",
        outputState: "silent",
      });
    },
  );

  it.each(["final", "tool"])("invalidates explicit silence after a subsequent %s", async (continuation) => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-silence-invalidated");
    const events: RuntimeEvent[] =
      continuation === "final"
        ? [{ type: "assistant.message", text: "Here is the result.", metadata: { item: { phase: "final_answer" } } }]
        : [
            { type: "tool.started", toolUse: { id: "read-after-silent", name: "Read", input: { path: "README.md" } } },
            { type: "tool.completed", toolUseId: "read-after-silent", toolName: "Read", content: "ok" },
          ];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "@@SILENT@@" },
        ...events,
        { type: "assistant.message", text: "Recorded the routine.", metadata: { item: { phase: "commentary" } } },
        { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } },
      ]),
    );

    expect(getSessionTurn("turn-silence-invalidated")).toMatchObject({
      status: "complete",
      outputState: continuation === "final" ? "final" : "incomplete",
    });
  });

  it("suppresses a truncated silence marker and keeps prose that cites the marker", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-silent-truncated-citation");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "@@SILEN" },
        { type: "assistant.message", text: "Para silenciar, responda @@SILENT@@ no fim." },
        { type: "assistant.message", text: "@@SILENT@@ Checking the current state." },
        {
          type: "turn.complete",
          providerSessionId: "provider-after",
          usage: { inputTokens: 1, outputTokens: 0 },
        },
      ]),
    );

    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["Para silenciar, responda @@SILENT@@ no fim.", "Checking the current state."]);
  });

  it("does not persist prompt-too-long assistant text as a durable row", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-prompt-too-long-no-row");

    await runTraceLoop(streaming, makeRuntimeSession([{ type: "assistant.message", text: "prompt is too long" }]));

    expect(getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant")).toEqual([]);
  });

  it("keeps sequential user/assistant turns as distinct chat.db rows", async () => {
    saveMessage(SESSION_NAME, "user", "hello", null, { agentId: AGENT_ID });
    const first = makeStreamingSession();
    seedAdapterTrace(first, "turn-seq-1");
    await runTraceLoop(
      first,
      makeRuntimeSession([
        { type: "assistant.message", text: "welcome" },
        {
          type: "turn.complete",
          providerSessionId: "provider-1",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    saveMessage(SESSION_NAME, "user", "ping", null, { agentId: AGENT_ID });
    const second = makeStreamingSession();
    seedAdapterTrace(second, "turn-seq-2");
    await runTraceLoop(
      second,
      makeRuntimeSession([
        { type: "assistant.message", text: "pong" },
        {
          type: "turn.complete",
          providerSessionId: "provider-2",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
    );

    const rows = getRecentHistory(SESSION_NAME);
    expect(rows.map(({ role, content }) => [role, content])).toEqual([
      ["user", "hello"],
      ["assistant", "welcome"],
      ["user", "ping"],
      ["assistant", "pong"],
    ]);
    const assistants = rows.filter(({ role }) => role === "assistant");
    expect(assistants).toHaveLength(2);
    expect(assistants[1]!.content).not.toContain(assistants[0]!.content);
    expect(assistants[0]!.content).not.toContain(assistants[1]!.content);
  });

  it("keeps the provider utterance in history independently of delivery cleanup", async () => {
    saveMessage(SESSION_NAME, "user", "oi", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "Olá. A conexão foi restabelecida.", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "primeiro?", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "Olá", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "ok.", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "pong", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "user", "oi", null, { agentId: AGENT_ID });

    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-empty-join-mash");
    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "assistant.message",
          text: "Olá. A conexão foi restabelecida.Olá. A conexão foi restabelecida.primeiro?Oláok.pongOi. No que você quer trabalhar?",
        },
        {
          type: "turn.complete",
          providerSessionId: "provider-mash",
          usage: { inputTokens: 1, outputTokens: 8 },
        },
      ]),
    );

    const rows = getRecentHistory(SESSION_NAME, 20);
    const assistants = rows.filter(({ role }) => role === "assistant");
    expect(assistants.map(({ content }) => content)).toEqual([
      "Olá. A conexão foi restabelecida.",
      "primeiro?",
      "Olá",
      "ok.",
      "pong",
      "Olá. A conexão foi restabelecida.Olá. A conexão foi restabelecida.primeiro?Oláok.pongOi. No que você quer trabalhar?",
    ]);
    expect(assistants.at(-1)?.turn_id).toBe("turn-empty-join-mash");
  });

  it("stores a provider text block as one row even when delivery splits it", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-empty-join-first");
    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "primeiro?Olá" },
        {
          type: "turn.complete",
          providerSessionId: "provider-first-mash",
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      ]),
    );

    const assistants = getRecentHistory(SESSION_NAME).filter(({ role }) => role === "assistant");
    expect(assistants.map(({ content }) => content)).toEqual(["primeiro?Olá"]);
    expect(assistants).toHaveLength(1);
  });

  it("delivers a new-turn exact repeat of an earlier assistant phrase", async () => {
    saveMessage(SESSION_NAME, "user", "oi", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "Tô aqui.", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "user", "miranda", null, { agentId: AGENT_ID });

    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-exact-repeat");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const outbound: Array<{ topic: string; data: Record<string, unknown> }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      outbound.push({ topic, data: data as Record<string, unknown> });
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Tô aqui." },
        {
          type: "turn.complete",
          providerSessionId: "provider-exact-repeat",
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      ]),
      {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["Tô aqui.", "Tô aqui."]);
    const assistantEvent = emitted.find(
      (entry) => entry.topic.endsWith(".runtime") && entry.data.type === "assistant.message",
    );
    expect(assistantEvent?.data.text).toBe("Tô aqui.");
    expect(emitted.some((entry) => entry.data.type === "silent")).toBe(false);
    expect(
      outbound.some(
        (entry) =>
          entry.topic.endsWith(".response") &&
          typeof entry.data.response === "string" &&
          entry.data.response === "Tô aqui.",
      ),
    ).toBe(true);
  });

  it("keeps a new-turn utterance even when delivery suppresses a suspected mashed replay", async () => {
    saveMessage(SESSION_NAME, "user", "oi", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "primeiro?", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "assistant", "Olá", null, { agentId: AGENT_ID });
    saveMessage(SESSION_NAME, "user", "oi", null, { agentId: AGENT_ID });

    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-mashed-replay-skip");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "primeiro?Olá" },
        {
          type: "turn.complete",
          providerSessionId: "provider-mashed-skip",
          usage: { inputTokens: 1, outputTokens: 2 },
        },
      ]),
      {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual(["primeiro?", "Olá", "primeiro?Olá"]);
    expect(getSessionTurn("turn-mashed-replay-skip")?.outputState).toBe("final");
    expect(emitted.some((entry) => entry.data.type === "assistant.message")).toBe(false);
    expect(emitted.some((entry) => entry.topic.endsWith(".runtime") && entry.data.type === "silent")).toBe(true);
    expect(emitted.find((entry) => entry.topic.endsWith(".runtime") && entry.data.type === "silent")?.data.reason).toBe(
      "mashed_replay",
    );
  });

  it("classifies a provider login stub as turn.failed and keeps it off the transcript", async () => {
    updateRuntimeProviderState(SESSION_KEY, "codex", {
      providerSessionId: "codex-thread",
      runtimeSessionDisplayId: "codex-thread",
    });
    const session = getSession(SESSION_KEY);
    expect(session?.runtimeProvider).toBe("codex");

    const streaming = makeStreamingSession({ agentMode: "active" });
    seedAdapterTrace(streaming, "turn-login-stub");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const outbound: unknown[] = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      outbound.push({ topic, data });
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "assistant.message", text: "Not logged in · Please run /login" },
        {
          type: "turn.complete",
          providerSessionId: "claude-fresh",
          usage: { inputTokens: 0, outputTokens: 0 },
        },
      ]),
      {
        session: session ?? makeSession(),
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(
      getRecentHistory(SESSION_NAME)
        .filter(({ role }) => role === "assistant")
        .map(({ content }) => content),
    ).toEqual([]);
    expect(emitted.some((entry) => entry.data.type === "assistant.message")).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "turn.failed")).toBe(true);
    expect(JSON.stringify(outbound)).not.toContain("/login");
    expect(JSON.stringify(outbound)).not.toContain("Not logged in");

    const persisted = getSession(SESSION_KEY);
    expect(persisted?.runtimeProvider).toBe("codex");
    expect(persisted?.providerSessionId).toBe("codex-thread");

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.failed");
    expect(terminal?.status).toBe("failed");
    expect(getSessionTurn("turn-login-stub")).toMatchObject({ status: "failed", inputTokens: 0, outputTokens: 0 });
  });

  it("keeps accepted interrupted usage when real retirement occurs before the host trace", async () => {
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const runtime = makeRuntimeSession([{ type: "turn.interrupted", usage: { inputTokens: 13, outputTokens: 5 } }]);
    const streaming = makeStreamingSession({ queryHandle: runtime });
    const turnId = "turn-interrupted-retirement-accounting";
    seedAdapterTrace(streaming, turnId);
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    const dispatcher = new RuntimeSessionDispatcher({
      instanceId: "trace-test",
      maxConcurrentSessions: 2,
      interactiveReservedSessions: 0,
      safeEmit: async () => {},
      notifyRuntimeRecoveryExhausted: async () => {},
      getConfigModel: () => MODEL,
      crashRecovery,
    });
    dispatcher.streamingSessions.set(SESSION_NAME, streaming);
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const restarts: unknown[] = [];
    let retired = 0;
    let accepted: ReturnType<typeof getRuntimeTurnAttempt> | undefined;
    await runTraceLoop(streaming, runtime, {
      streamingSessions: dispatcher.streamingSessions,
      stashedMessages: dispatcher.stashedMessages,
      restartStashedSession: async (input) => {
        restarts.push(input);
      },
      safeEmit: async (topic, data) => {
        emitted.push({ topic, data });
        if (data.type !== "turn.interrupted") return;
        accepted = getRuntimeTurnAttempt(attemptId);
        expect(accepted?.status).toBe("interrupted");
        expect(
          await dispatcher.applySessionModelChange(SESSION_NAME, "retired-model", {
            drainReleasedSlot: false,
            restartStashedMessages: false,
          }),
        ).toBe("restart-next-turn");
        retired++;
        expect(dispatcher.streamingSessions.has(SESSION_NAME)).toBe(false);
      },
    });
    expect(retired).toBe(1);
    expect(getRuntimeTurnAttempt(attemptId)).toEqual(accepted!);
    expect(getSessionTurn(turnId)).toMatchObject({
      status: "interrupted",
      completedAt: accepted!.completedAt,
      inputTokens: 13,
      outputTokens: 5,
      runId: "run-1",
      provider: PROVIDER,
      model: MODEL,
    });
    expect(
      listSessionEventsForTest(SESSION_KEY).filter(
        (event) => event.turnId === turnId && event.eventType === "turn.interrupted",
      ),
    ).toHaveLength(1);
    expect(emitted.filter(({ data }) => data.type === "turn.interrupted")).toHaveLength(1);
    expect(streaming.abortController.signal.aborted).toBe(true);
    expect(streaming.done).toBe(true);
    expect(restarts).toEqual([]);
    expect(dispatcher.stashedMessages.size).toBe(0);
  });

  for (const retirement of ["abort", "model"] as const) {
    it(`preserves ${retirement} accounting when real retirement precedes provider terminal acceptance`, async () => {
      updateSessionName(SESSION_KEY, SESSION_NAME);
      const entered = runtimeRaceLatch();
      const release = runtimeRaceLatch();
      let offered = 0;
      const runtime: RuntimeSessionHandle = {
        provider: PROVIDER,
        events: (async function* () {
          entered.release();
          await release.promise;
          offered++;
          yield { type: "turn.interrupted" as const, usage: { inputTokens: 13, outputTokens: 5 } };
        })(),
        async interrupt() {},
      };
      const streaming = makeStreamingSession({ queryHandle: runtime });
      const turnId = `turn-retirement-before-provider-${retirement}`;
      seedAdapterTrace(streaming, turnId);
      const attemptId = streaming.currentCrashRecoveryAttemptId!;
      const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 2,
        interactiveReservedSessions: 0,
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => MODEL,
        crashRecovery,
      });
      dispatcher.streamingSessions.set(SESSION_NAME, streaming);
      const restarts: unknown[] = [];
      const loop = runTraceLoop(streaming, runtime, {
        streamingSessions: dispatcher.streamingSessions,
        stashedMessages: dispatcher.stashedMessages,
        restartStashedSession: async (input) => {
          restarts.push(input);
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      });
      try {
        await entered.promise;
        expect(offered).toBe(0);
        expect(getRuntimeTurnAttempt(attemptId)?.status).toBe("running");
        if (retirement === "abort") {
          expect(dispatcher.abortSession({ sessionName: SESSION_NAME, sessionKey: SESSION_KEY })).toBe(true);
        } else {
          expect(
            await dispatcher.applySessionModelChange(SESSION_NAME, "retired-model", {
              drainReleasedSlot: false,
              restartStashedMessages: false,
            }),
          ).toBe("restart-next-turn");
        }
        const accepted = getRuntimeTurnAttempt(attemptId)!;
        const expected = retirement === "abort" ? "aborted" : "interrupted";
        expect(accepted.status).toBe(expected);
        expect(streaming.done).toBe(true);
        expect(dispatcher.streamingSessions.has(SESSION_NAME)).toBe(false);
        release.release();
        await loop;
        expect(getRuntimeTurnAttempt(attemptId)).toEqual(accepted);
        expect(getSessionTurn(turnId)).toMatchObject({
          status: expected,
          completedAt: accepted.completedAt,
          inputTokens: null,
          outputTokens: null,
        });
        expect(
          listSessionEventsForTest(SESSION_KEY).filter(
            (event) => event.turnId === turnId && event.eventType === "turn.interrupted",
          ),
        ).toHaveLength(1);
        expect(emitted.filter(({ data }) => data.type === "turn.interrupted")).toHaveLength(
          retirement === "abort" ? 1 : 0,
        );
        expect(restarts).toEqual([]);
        expect(dispatcher.stashedMessages.size).toBe(0);
      } finally {
        release.release();
        await loop;
      }
    });
  }

  it("records provider turn interruptions as terminal interrupted turns", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-interrupted");

    await runTraceLoop(streaming, makeRuntimeSession([{ type: "turn.interrupted" }]));

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.status).toBe("interrupted");
    expect(terminal?.payloadJson).toMatchObject({ abort_reason: "provider_interrupted" });
    expect(getSessionTurn("turn-interrupted")?.status).toBe("interrupted");
  });

  it("reports an interrupted model-broker attempt once with its durable effect boundary", async () => {
    const brokerId = "interrupted-model-broker-test";
    const feedback: ModelBrokerAttemptFeedback[] = [];
    registerModelBroker(brokerId, () => ({
      id: brokerId,
      async resolveRoute() {
        throw new Error("not used");
      },
      async reportAttempt(input) {
        feedback.push(input);
        return { recorded: true, nextAction: "retain" };
      },
    }));
    try {
      const streaming = makeStreamingSession({
        currentRuntimeCredential: {
          attemptId: "attempt_interrupted",
          credentialId: `model-broker:${brokerId}:profile_main`,
          modelBrokerId: brokerId,
          modelBrokerProfileRef: "profile_main",
          modelBrokerLeaseId: "lease_interrupted",
          modelBrokerRuntimeId: "runtime_a",
          modelBrokerSessionKey: SESSION_KEY,
          modelBrokerTurnId: "turn-model-broker-interrupted",
          modelBrokerRouteRevision: "route_a",
          modelBrokerCompatibilityRevision: "compat_a",
          modelBrokerSelectionCompatibilityKey: "selection_a",
          modelBrokerLeaseExpiresAt: Date.now() + 60_000,
          modelBrokerAttemptTerminal: false,
          label: "Interrupted broker attempt",
          fingerprint: "sha256:interrupted",
          runtimeProvider: PROVIDER,
          authMethod: "model-broker",
          resolvedEnv: {},
          sensitiveEnvKeys: [],
          remoteForwardEnvKeys: [],
          bindings: [],
        },
      });
      seedAdapterTrace(streaming, "turn-model-broker-interrupted");

      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          {
            type: "tool.started",
            toolUse: { id: "tool-interrupted-broker", name: "Bash", input: { cmd: "true" } },
          },
          { type: "turn.interrupted" },
        ]),
      );

      expect(feedback).toEqual([
        expect.objectContaining({
          attemptId: "attempt_interrupted",
          outcome: "abandoned",
          effectState: "tool_started",
        }),
      ]);
      expect(streaming.currentRuntimeCredential?.modelBrokerAttemptTerminal).toBe(true);
    } finally {
      unregisterModelBroker(brokerId);
    }
  });

  it("drops an interrupted physical turn after durable tool activity while preserving its successor", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "unsafe tool turn", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({ prompt: "safe successor", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-interrupted-after-tool");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-interrupted", name: "Bash", input: { cmd: "touch unsafe" } },
        },
        { type: "turn.interrupted" },
      ]),
    );

    expect(streaming.pendingMessages.map((message) => message.message.content)).toEqual(["safe successor"]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "interrupted",
      startedTool: true,
      materializedOutput: false,
    });
  });

  it("keeps an intentional tool-boundary interrupt silent and retains the successor", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "old input" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "new user input" });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      currentTurnSuperseded: true,
      interrupted: true,
      pendingMessages: [active, successor],
      currentTurnPendingIds: [active.pendingId!],
    });
    seedAdapterTrace(streaming, "turn-human-interrupt");
    const responses: unknown[] = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response`) responses.push(data);
    });
    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "tool.started", toolUse: { id: "read-1", name: "Read", input: { path: "README.md" } } },
        { type: "tool.completed", toolUseId: "read-1", toolName: "Read", content: "ok" },
        { type: "turn.interrupted" },
      ]),
    );
    expect(responses).toEqual([]);
    expect(streaming.pendingMessages.map((message) => message.pendingId)).toContain(successor.pendingId);
    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.interrupted")).toBe(true);
  });

  it("refuses Grok turn.complete on the 15:52 open-Bash timeline", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "inspect env", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({
      prompt: "follow-up inbound",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-grok-open-bash");
    const responses: Array<{ response?: string }> = [];
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: string });
      }
    });

    await runTraceLoop(
      streaming,
      {
        ...makeRuntimeSession([
          { type: "assistant.message", text: "Vou inspecionar o ambiente." },
          {
            type: "tool.started",
            toolUse: { id: "call_read", name: "Read", input: { path: "README.md" } },
          },
          {
            type: "tool.completed",
            toolUseId: "call_read",
            toolName: "Read",
            content: "ok",
          },
          {
            type: "tool.started",
            toolUse: { id: "call_bash", name: "Bash", input: { command: "uname" } },
          },
          { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } },
        ]),
        provider: "grok",
      },
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.complete")).toBe(false);
    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.status).toBe("interrupted");
    expect(terminal?.payloadJson).toMatchObject({
      recoverable: true,
      suppressedRecoverable: true,
      abort_reason: "open_tools_recoverable_failure",
    });
    expect(responses.some((entry) => entry.response === "Vou inspecionar o ambiente.")).toBe(true);
    expect(
      responses.some(
        (entry) => entry.response === formatUserFacingTurnFailure(PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE),
      ),
    ).toBe(false);
    expect(responses.some((entry) => (entry.response ?? "").includes("The model stopped while a tool"))).toBe(false);
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual(["follow-up inbound"]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "open_tools_recoverable_failure" }]);
    expect(streaming.done).toBe(true);
  });

  it("does not deliver recoverable interrupt-class provider prose after an open tool", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "inspect env", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({
      prompt: "follow-up inbound",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-interrupt-open-tool");
    const responses: Array<{ response?: string }> = [];
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: string });
      }
    });
    const providerError = "Codex turn failed: item.started without item.completed";

    await runTraceLoop(
      streaming,
      {
        ...makeRuntimeSession([]),
        events: (async function* () {
          yield { type: "assistant.message" as const, text: "Vou inspecionar o ambiente." };
          yield {
            type: "tool.started" as const,
            toolUse: { id: "call_bash", name: "Bash", input: { command: "uname" } },
          };
          streaming.interrupted = true;
          yield {
            type: "turn.failed" as const,
            error: providerError,
            recoverable: true,
          };
        })(),
      },
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.status).toBe("interrupted");
    expect(terminal?.payloadJson).toMatchObject({
      recoverable: true,
      suppressedRecoverable: true,
      abort_reason: "recoverable_interrupt_failure",
    });
    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.complete")).toBe(false);
    expect(responses.some((entry) => entry.response === "Vou inspecionar o ambiente.")).toBe(true);
    expect(responses.some((entry) => (entry.response ?? "").includes(providerError))).toBe(false);
    expect(responses.some((entry) => (entry.response ?? "").startsWith("Error:"))).toBe(false);
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual(["follow-up inbound"]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "recoverable_interrupt_failure" }]);
    expect(streaming.done).toBe(true);
  });

  it("refuses Grok turn.complete after tools with zero post-tool assistant text", async () => {
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
    });
    seedAdapterTrace(streaming, "turn-grok-tools-silence");
    const responses: Array<{ response?: string }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: string });
      }
    });

    await runTraceLoop(streaming, {
      ...makeRuntimeSession([
        { type: "assistant.message", text: "Vou inspecionar o ambiente." },
        {
          type: "tool.started",
          toolUse: { id: "call_read", name: "Read", input: { path: "README.md" } },
        },
        {
          type: "tool.completed",
          toolUseId: "call_read",
          toolName: "Read",
          content: "ok",
        },
        {
          type: "tool.started",
          toolUse: { id: "call_bash", name: "Bash", input: { command: "uname" } },
        },
        {
          type: "tool.completed",
          toolUseId: "call_bash",
          toolName: "Bash",
          content: "",
        },
        { type: "turn.complete", usage: { inputTokens: 1, outputTokens: 1 } },
      ]),
      provider: "grok",
    });

    expect(getSessionTurn("turn-grok-tools-silence")).toMatchObject({
      status: "failed",
      inputTokens: 1,
      outputTokens: 1,
    });
    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.complete")).toBe(false);
    expect(
      responses.some(
        (entry) => entry.response === formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE),
      ),
    ).toBe(true);
  });

  it("recovers an interrupted turn after completed tools instead of discarding silently", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "tool batch turn", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({ prompt: "safe successor", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-interrupted-after-completed-tools");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    const responses: Array<{ response?: string }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: string });
      }
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-read", name: "Read", input: { path: "README.md" } },
        },
        {
          type: "tool.completed",
          toolUseId: "tool-read",
          toolName: "Read",
          content: "ok",
        },
        {
          type: "tool.started",
          toolUse: { id: "tool-fetch", name: "WebFetch", input: { url: "https://example.test/doc" } },
        },
        {
          type: "tool.completed",
          toolUseId: "tool-fetch",
          toolName: "WebFetch",
          content: "fetched",
        },
        { type: "text.delta", text: "working" },
        { type: "turn.interrupted" },
      ]),
    );

    expect(streaming.interrupted).toBe(false);
    expect(streaming.pendingMessages.map((message) => message.message.content)).toEqual(["safe successor"]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "interrupted",
      startedTool: true,
      materializedOutput: true,
    });
    expect(
      responses.some(
        (entry) => entry.response === formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE),
      ),
    ).toBe(true);
  });

  it("recovers an interrupted turn after tools completed even without materialized text", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "tools only turn", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({ prompt: "safe successor", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-interrupted-after-tools-only");
    const responses: Array<{ response?: string }> = [];
    natsEmitSpy?.mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        responses.push(data as { response?: string });
      }
    });

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-read", name: "Read", input: { path: "README.md" } },
        },
        {
          type: "tool.completed",
          toolUseId: "tool-read",
          toolName: "Read",
          content: "ok",
        },
        { type: "turn.interrupted" },
      ]),
    );

    expect(streaming.interrupted).toBe(false);
    expect(streaming.pendingMessages.map((message) => message.message.content)).toEqual(["safe successor"]);
    expect(
      responses.some(
        (entry) => entry.response === formatUserFacingTurnFailure(PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE),
      ),
    ).toBe(true);
  });

  it("drops an interrupted physical turn after durable output while preserving its successor", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "partially answered turn", source, _agentId: AGENT_ID });
    const successor = createQueuedRuntimeUserMessage({ prompt: "safe successor", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      pendingMessages: [active, successor],
      currentTurnPendingIds: active.pendingId ? [active.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-interrupted-after-output");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;

    await runTraceLoop(
      streaming,
      makeRuntimeSession([{ type: "text.delta", text: "partial result" }, { type: "turn.interrupted" }]),
    );

    expect(streaming.pendingMessages.map((message) => message.message.content)).toEqual(["safe successor"]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "interrupted",
      startedTool: false,
      materializedOutput: true,
    });
  });

  it("settles an interrupted cron once when the response after completed tools throws", async () => {
    const { dbCreateCronJob } = await import("../cron/cron-db.js");
    const { admitCronRun, getCronRun, pendingCronTerminals, settleCronRun } = await import("../cron/run-db.js");
    const { CronRunner } = await import("../cron/runner.js");
    updateSessionName(SESSION_KEY, SESSION_NAME);
    const job = dbCreateCronJob({
      name: "interrupted",
      schedule: { type: "every", every: 60_000 },
      message: "cron input",
      agentId: AGENT_ID,
    });
    const runId = "interrupted-admission";
    admitCronRun(runId, job, SESSION_NAME, Date.now());
    const prompt = { prompt: job.message, source, _agentId: AGENT_ID, _cron: true, _jobId: job.id, _cronRunId: runId };
    const active = createQueuedRuntimeUserMessage(prompt);
    const successor = createQueuedRuntimeUserMessage({ prompt: "next", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentReplyTarget: source,
      currentTurnProvenance: classifyTurnProvenance({ prompt }),
      currentTurnPendingIds: [active.pendingId!],
      pendingMessages: [active, successor],
    });
    seedAdapterTrace(streaming, "turn-cron-response-failure");
    const failure = new Error("response transport unavailable");
    natsEmitSpy?.mockImplementation(async (topic: string) => {
      if (topic === `ravi.session.${SESSION_NAME}.response`) throw failure;
    });
    const runtime = makeRuntimeSession([
      { type: "tool.started", toolUse: { id: "read", name: "Read", input: { path: "README.md" } } },
      { type: "tool.completed", toolUseId: "read", toolName: "Read", content: "ok" },
      { type: "turn.interrupted" },
    ]);
    const stash = new Map<string, RuntimeUserMessage[]>();
    const events: Array<{ topic: string; data: Record<string, unknown> }> = [];
    await expect(
      runTraceLoop(streaming, runtime, {
        stashedMessages: stash,
        restartStashedSession: async () => {},
        safeEmit: async (topic, data) => {
          if (topic.endsWith(".runtime") && data.type === "turn.interrupted") events.push({ topic, data });
        },
      }),
    ).rejects.toThrow(failure);
    expect(stash.get(SESSION_NAME)?.map((item) => item.pendingId)).toEqual([successor.pendingId]);
    expect(events).toHaveLength(1);
    expect(events[0]!.data.turnReplayed).not.toBe(true);
    expect(pendingCronTerminals()).toEqual([
      expect.objectContaining({ runId, jobId: job.id, sessionName: SESSION_NAME, kind: "interrupted" }),
    ]);
    await new CronRunner().handleRuntimeEvent(events[0]!);
    expect(getCronRun(runId)?.status).toBe("error");
    expect(pendingCronTerminals()).toEqual([]);
    expect(settleCronRun(runId, SESSION_NAME, { lastStatus: "ok" })).toBeNull();
    expect(getCronRun(runId)?.status).toBe("error");
  });

  it.each(["stream", "provider", "transport", "successor-only"] as const)(
    "settles an interrupted cron only when its own input will not continue (%s)",
    async (path) => {
      const message = (prompt: string) =>
        createQueuedRuntimeUserMessage({
          prompt,
          deliveryBarrier: "after_tool",
          source,
          _agentId: AGENT_ID,
        });
      const original = message("cron input");
      const successor = message("independent input");
      const replay = path !== "successor-only";
      const streaming = makeStreamingSession({
        currentTurnProvenance: classifyTurnProvenance({
          prompt: { _cron: true, _jobId: "job", _cronRunId: "admission" },
        }),
        currentTurnPendingIds: [original.pendingId!],
        pendingMessages: [original, successor],
        currentTurnToolStarted: !replay,
        toolRunning: false,
      });
      seedAdapterTrace(streaming, "turn-cron-interrupt");
      const runtime =
        path === "provider"
          ? makeRuntimeSession([{ type: "turn.interrupted" }])
          : path === "transport"
            ? makeRuntimeSession([
                {
                  type: "turn.failed",
                  error: "Codex CLI exited without a terminal event (code 0)",
                  recoverable: true,
                  failureKind: "transport",
                },
              ])
            : makeRuntimeSession([]);
      const replayed: boolean[] = [];
      const stash = new Map<string, RuntimeUserMessage[]>();
      await runTraceLoop(streaming, runtime, {
        stashedMessages: stash,
        restartStashedSession: async () => {},
        safeEmit: async (topic, data) => {
          if (topic.endsWith(".runtime") && data.type === "turn.interrupted") replayed.push(data.turnReplayed === true);
        },
      });
      expect(replayed).toEqual([replay]);
      const receipts = listSessionEventsForTest(SESSION_KEY).filter(
        (event) => event.eventType === "cron.turn_terminal",
      );
      expect(receipts.map((event) => event.status)).toEqual(replay ? [] : ["interrupted"]);
      if (path !== "provider") {
        expect(stash.get(SESSION_NAME)?.map((item) => item.pendingId)).toEqual(
          replay ? [original.pendingId, successor.pendingId] : [successor.pendingId],
        );
      }
    },
  );

  it("replays a pending user turn when the provider stream closes without a terminal event before tools", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "received from slack",
      deliveryBarrier: "after_response",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentTurnToolStarted: false,
      toolRunning: false,
    });
    seedAdapterTrace(streaming, "turn-stream-closed-before-tool");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "received from slack",
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "runtime_event_loop_closed" }]);

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.status).toBe("aborted");
    expect(terminal?.payloadJson).toMatchObject({
      abort_reason: "runtime_event_loop_closed",
      autoRecovered: true,
    });
    expect(getSessionTurn("turn-stream-closed-before-tool")?.status).toBe("aborted");
  });

  it("reconciles an unsafe ambiguous turn only when the provider advertises support", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "reconcile provider-owned turn",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    queued.clientMessageId = "ravi:provider-reconciliation";
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      toolEffectFence: "provider_event_only",
    });
    seedAdapterTrace(streaming, "turn-provider-reconciliation");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([], {
        ambiguousTurnRecoveryStrategy: "reconcile_by_client_message_id",
      }),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)).toEqual([
      expect.objectContaining({
        clientMessageId: "ravi:provider-reconciliation",
        replay: true,
        terminalReplayAllowed: false,
      }),
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "runtime_event_loop_closed" }]);
  });

  it("does not hand an unsafe ambiguous turn to a provider without reconciliation support", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not blindly replay provider-owned turn",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      toolEffectFence: "provider_event_only",
    });
    seedAdapterTrace(streaming, "turn-provider-without-reconciliation");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
  });

  it("does not replay a turn after streamed output was durably materialized", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not duplicate partial output",
      deliveryBarrier: "after_response",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentTurnToolStarted: false,
      toolRunning: false,
    });
    seedAdapterTrace(streaming, "turn-stream-closed-after-output");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([{ type: "text.delta", text: "partial answer" }]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "aborted",
      materializedOutput: true,
    });
  });

  it("fails before projecting provider output when the durable attempt binding is missing", async () => {
    const streaming = makeStreamingSession();
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await expect(
      runTraceLoop(streaming, makeRuntimeSession([{ type: "text.delta", text: "must not escape" }]), {
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      }),
    ).rejects.toThrow("Crash recovery attempt binding missing before provider side effect");

    expect(emitted).toEqual([]);
  });

  it("does not persist or project an accepted assistant message before its output marker", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-assistant-marker-failure");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const markerSpy = spyOn(crashRecovery, "markTurnAttemptSafety").mockImplementation(() => {
      throw new Error("output marker unavailable");
    });

    try {
      await expect(
        runTraceLoop(streaming, makeRuntimeSession([{ type: "assistant.message", text: "must not materialize" }]), {
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
        }),
      ).rejects.toThrow("output marker unavailable");
    } finally {
      markerSpy.mockRestore();
    }

    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "assistant.message")).toBe(false);
    expect(emitted.some((entry) => entry.data.type === "assistant.message")).toBe(false);
  });

  it("fails closed when a provider terminal arrives without its durable attempt binding", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-terminal-without-binding");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    streaming.currentCrashRecoveryAttemptId = undefined;

    await expect(
      runTraceLoop(
        streaming,
        makeRuntimeSession([
          {
            type: "turn.complete",
            providerSessionId: "provider-terminal-without-binding",
            usage: { inputTokens: 1, outputTokens: 1 },
          },
        ]),
      ),
    ).rejects.toThrow("Crash recovery attempt binding missing before terminal provider state");

    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({ status: "running", completedAt: null });
    expect(getSessionTurn("turn-terminal-without-binding")).toMatchObject({ status: "running", completedAt: null });
  });

  it("always closes provider resources after crash recovery ownership is lost", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-ownership-lost");
    let iteratorReturnCalls = 0;
    let handleCloseCalls = 0;
    let emitted = false;
    let delivered = false;
    const iterator: AsyncIterator<RuntimeEvent> & AsyncIterable<RuntimeEvent> = {
      next: async () => {
        if (delivered) return { done: true, value: undefined as never };
        delivered = true;
        return { done: false, value: { type: "text.delta", text: "must stay fenced" } };
      },
      return: async () => {
        iteratorReturnCalls++;
        return { done: true, value: undefined as never };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      events: iterator,
      interrupt: async () => {},
      close: async () => {
        handleCloseCalls++;
      },
    };
    const ownershipFailure = new Error("lost marker fence");
    const failedCoordinator = {
      acceptingDeliveries: false,
      ownershipFailure,
      markTurnAttemptSafety: () => {
        streaming.currentCrashRecoveryAttemptId = undefined;
        streaming.internalAbortReason = "crash_recovery_ownership_lost";
        streaming.abortController.abort();
        throw ownershipFailure;
      },
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const streamingSessions = new Map([[SESSION_NAME, streaming]]);

    await expect(
      runTraceLoop(streaming, runtimeSession, {
        crashRecovery: failedCoordinator,
        streamingSessions,
        safeEmit: async () => {
          emitted = true;
        },
      }),
    ).rejects.toThrow("lost marker fence");

    expect(emitted).toBe(false);
    expect(streaming.abortController.signal.aborted).toBe(true);
    expect(handleCloseCalls).toBe(1);
    expect(iteratorReturnCalls).toBe(1);
    expect(streamingSessions.has(SESSION_NAME)).toBe(false);
  });

  it("does not fabricate a terminal latch or trace after ownership is already lost", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-terminal-after-ownership-loss");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    streaming.currentCrashRecoveryAttemptId = undefined;
    const failedCoordinator = {
      acceptingDeliveries: false,
      ownershipFailure: new Error("lost durable ownership"),
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.complete",
          providerSessionId: "provider-after-loss",
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      ]),
      {
        crashRecovery: failedCoordinator,
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({ status: "running", completedAt: null });
    expect(getSessionTurn("turn-terminal-after-ownership-loss")).toMatchObject({
      status: "running",
      completedAt: null,
    });
    expect(listSessionEventsForTest(SESSION_KEY).map((event) => event.eventType)).toEqual(["adapter.request"]);
  });

  it("does not replay a turn after durable tool authorization without a provider tool event", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not duplicate authorized tool",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentTurnToolStarted: false,
      toolRunning: false,
    });
    seedAdapterTrace(streaming, "turn-stream-closed-after-tool-allow");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    crashRecovery.markTurnAttemptSafety({ attemptId, startedTool: true });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "aborted",
      startedTool: true,
    });
  });

  it("stashes and bounded-restarts pending input after durable turn preparation fails", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "retry durable handoff",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      durableTurnPreparationFailed: true,
    });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        expect(input.cutProvider).toBe(PROVIDER);
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "retry durable handoff",
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "runtime_event_loop_closed" }]);
    expect(streaming.durableTurnPreparationFailed).toBe(false);
  });

  it("preserves durable turn input without locally retrying after crash recovery ownership is lost", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not retry without ownership",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      durableTurnPreparationFailed: true,
    });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const rejectedCoordinator = {
      acceptingDeliveries: false,
      ownershipFailure: new Error("lost ownership"),
    } as unknown as RuntimeCrashRecoveryCoordinator;

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      crashRecovery: rejectedCoordinator,
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "do not retry without ownership",
    ]);
    expect(restartRequests).toEqual([]);
  });

  it("restarts only the successor when a superseded provider turn closes without a terminal event", async () => {
    const superseded = createQueuedRuntimeUserMessage({
      prompt: "superseded work",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const successor = createQueuedRuntimeUserMessage({
      prompt: "new direction",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [superseded, successor],
      currentTurnPendingIds: superseded.pendingId ? [superseded.pendingId] : [],
      currentTurnSuperseded: true,
      currentTurnToolStarted: false,
      toolRunning: false,
      interrupted: true,
    });
    seedAdapterTrace(streaming, "turn-stream-closed-after-supersede");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual(["new direction"]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "runtime_event_loop_closed" }]);
  });

  it.each([true, false])(
    "records exhausted recovery and notifies only original human requests (human=%s)",
    async (human) => {
      const alerts: RuntimeRecoveryExhaustedAlertInput[] = [];
      const runtimeEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];
      const responses: Array<{ topic: string; data: Record<string, unknown> }> = [];
      const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
        if (topic.endsWith(".response")) responses.push({ topic, data });
      });
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async (topic, data) => {
          runtimeEvents.push({ topic, data });
        },
        notifyRuntimeRecoveryExhausted: async (input) => {
          alerts.push(input);
        },
        getConfigModel: () => MODEL,
        crashRecovery,
      });
      dispatcher.stashedMessages.set(SESSION_KEY, [
        createQueuedRuntimeUserMessage({
          prompt: "retry this turn",
          ...(!human ? { _jobOutcome: { jobId: "job", status: "done" } } : {}),
          source,
          _agentId: AGENT_ID,
          _runtimeProviderId: PROVIDER,
        }),
      ]);

      let starts = 0;
      dispatcher.startStreamingSession = async () => {
        starts++;
      };
      const recovery = dispatcher as unknown as {
        restartStashedSession(sessionName: string, reason: string): Promise<void>;
      };

      try {
        await recovery.restartStashedSession(SESSION_KEY, "runtime_event_loop_closed");
        await recovery.restartStashedSession(SESSION_KEY, "runtime_event_loop_closed");
        await recovery.restartStashedSession(SESSION_KEY, "runtime_event_loop_closed");
      } finally {
        emitSpy.mockRestore();
      }

      const suppression = listSessionEventsForTest(SESSION_KEY).find(
        (event) => event.eventType === "dispatch.restart_suppressed",
      );
      expect(starts).toBe(2);
      expect(responses).toHaveLength(human ? 1 : 0);
      if (human)
        expect(responses[0]?.data.response).toBe(
          `${PERSON_FAILURE_PREFIX}${PERSON_FAILURE_SENTENCES.recoveryExhausted}`,
        );
      expect(dispatcher.stashedMessages.has(SESSION_KEY)).toBe(true);
      expect(alerts).toHaveLength(1);
      expect(runtimeEvents).toHaveLength(1);
      expect(suppression).toMatchObject({
        status: "blocked",
        payloadJson: {
          reason: "runtime_event_loop_closed",
          restartAttempts: 2,
          stashedQueueSize: 1,
          resumeStashedMessages: true,
          userResponseSuppressed: true,
        },
      });
    },
  );

  it.each([true, false])("renews exhausted recovery only after a visible answer (bound provider=%s)", async (bound) => {
    const target = attachSpeakingOutputChat();
    const responses: Record<string, unknown>[] = [];
    const emit = spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
      if (topic.endsWith(".response")) responses.push(data);
    });
    const exhaust = async (prompt: string) => {
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => MODEL,
        crashRecovery,
      });
      const input = createQueuedRuntimeUserMessage({ prompt, source: target, _agentId: AGENT_ID });
      expect(input.launchPrompt?._runtimeProviderId).toBeUndefined();
      dispatcher.stashedMessages.set(SESSION_KEY, [input]);
      dispatcher.startStreamingSession = async () => {};
      const recovery = dispatcher as unknown as {
        restartStashedSession(sessionName: string, reason: string, options: { cutProvider?: string }): Promise<void>;
      };
      for (let i = 0; i < 3; i++) {
        await recovery.restartStashedSession(
          SESSION_KEY,
          "runtime_event_loop_closed",
          bound ? { cutProvider: PROVIDER } : {},
        );
      }
      expect(dispatcher.stashedMessages.get(SESSION_KEY)).toContain(input);
    };
    const warning = PERSON_FAILURE_PREFIX + PERSON_FAILURE_SENTENCES.recoveryExhausted;
    try {
      await exhaust("first");
      expect(responses.map((r) => r.response)).toEqual([warning]);
      expect(responses[0]?._emitId).toBeString();
      observeFailureNoticeDelivery({ emitId: responses[0]?._emitId, status: "delivered" });
      expect(trackFailureRecovery(PROVIDER, { ...target, accountId: "another" }, "other-account", true)).toBe(false);
      expect(trackFailureRecovery(PROVIDER, { ...target, threadId: "another" }, "other-thread", true)).toBe(false);
      if (bound) expect(trackFailureRecovery("different-provider", target, "other-provider", true)).toBe(false);
      await exhaust("same outage");
      expect(responses).toHaveLength(1);

      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: target,
        failureNoticeSource: target,
      });
      seedAdapterTrace(streaming, "answer-between-outages");
      await runTraceLoop(
        streaming,
        makeRuntimeSession([{ type: "assistant.message", text: "Resolved" }, makeClaudeTurnComplete("answered")]),
      );
      expect(responses.map((r) => r.response)).toEqual([warning, "Resolved"]);
      await exhaust("before delivery");
      expect(responses).toHaveLength(2);
      observeFailureNoticeDelivery({ emitId: responses[1]?._emitId, status: "delivered", target });
      await exhaust("new outage");
      expect(responses.map((r) => r.response)).toEqual([warning, "Resolved", warning]);
      expect(responses[2]?._emitId).not.toBe(responses[0]?._emitId);
    } finally {
      emit.mockRestore();
    }
  });

  it("closes the provider handle and event iterator when the host session is aborted", async () => {
    let handleCloseCalls = 0;
    let iteratorReturnCalls = 0;
    let releaseHandleClose!: () => void;
    const handleClosed = new Promise<void>((resolve) => {
      releaseHandleClose = resolve;
    });
    const iterator: AsyncIterator<RuntimeEvent> & AsyncIterable<RuntimeEvent> = {
      next: () => new Promise<IteratorResult<RuntimeEvent>>(() => {}),
      return: async () => {
        iteratorReturnCalls++;
        return { done: true, value: undefined };
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      events: iterator,
      interrupt: async () => {},
      close: async () => {
        handleCloseCalls++;
        await handleClosed;
      },
    };
    const streaming = makeStreamingSession();

    const loop = runTraceLoop(streaming, runtimeSession);
    await Promise.resolve();
    streaming.abortController.abort();
    for (let attempt = 0; attempt < 20 && iteratorReturnCalls === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }

    expect(iteratorReturnCalls).toBe(1);
    releaseHandleClose();
    await loop;

    expect(handleCloseCalls).toBe(1);
  });

  it("does not replay an unterminated turn after a tool has started", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not replay after side effects",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentTurnToolStarted: true,
      toolRunning: false,
    });
    seedAdapterTrace(streaming, "turn-stream-closed-after-tool");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
    });

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.interrupted");
    expect(terminal?.payloadJson).toMatchObject({
      abort_reason: "runtime_event_loop_closed",
      autoRecovered: false,
    });
  });

  it("terminalizes a SIGKILL/exit 137 tool failure and drains after_tool without a daemon restart", async () => {
    const active = createQueuedRuntimeUserMessage({
      prompt: "run the heavy bash job",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const firstQueued = createQueuedRuntimeUserMessage({
      prompt: "first follow-up",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const secondQueued = createQueuedRuntimeUserMessage({
      prompt: "second follow-up",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [active],
      turnActive: false,
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: SESSION_NAME,
      session: streaming,
      stashedMessages: new Map(),
    });
    const firstYield = await generator.next();
    expect(firstYield.value).toMatchObject({ message: { content: "run the heavy bash job" } });
    expect(streaming.turnActive).toBe(true);
    expect(streaming.onTurnComplete).not.toBeNull();

    streaming.pendingMessages.push(firstQueued, secondQueued);
    seedAdapterTrace(streaming, "turn-fatal-tool-sigkill");

    let generatorWoken = false;
    const previousOnTurnComplete = streaming.onTurnComplete;
    streaming.onTurnComplete = () => {
      generatorWoken = true;
      previousOnTurnComplete?.();
    };

    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const barrierRelease: Array<{ toolRunning: boolean; afterToolReleasable: boolean }> = [];
    const providerLifecycle: string[] = [];

    const loop = runTraceLoop(
      streaming,
      makeRuntimeSessionThenHang(
        [
          {
            type: "tool.started",
            toolUse: { id: "bash-oom", name: "Bash", input: { command: "heavy" } },
          },
          {
            type: "tool.completed",
            toolUseId: "bash-oom",
            toolName: "Bash",
            content: "Command failed with exit code 137\nKilled",
            isError: true,
          },
        ],
        providerLifecycle,
      ),
      {
        onToolBarrierReleased: () => {
          barrierRelease.push({
            toolRunning: streaming.toolRunning,
            afterToolReleasable: canReleaseRuntimeDeliveryBarrier(SESSION_NAME, streaming, "after_tool"),
          });
        },
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    const outcome = await Promise.race([
      loop.then(() => "completed" as const),
      new Promise<"hung">((resolve) => {
        setTimeout(() => resolve("hung"), 2_500);
      }),
    ]);
    if (outcome === "hung") {
      streaming.abortController.abort();
      await loop;
    }

    expect(outcome).toBe("completed");
    expect(generatorWoken).toBe(true);
    expect(streaming.toolRunning).toBe(false);
    expect(streaming.turnActive).toBe(false);
    expect(canReleaseRuntimeDeliveryBarrier(SESSION_NAME, streaming, "after_tool")).toBe(true);
    expect(barrierRelease).toEqual([{ toolRunning: false, afterToolReleasable: true }]);
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "first follow-up",
      "second follow-up",
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "fatal_tool_failure" }]);
    expect(emitted.some((event) => event.data.type === "tool.fatal")).toBe(true);
    expect(emitted.some((event) => event.data.type === "turn.failed")).toBe(true);
    expect(providerLifecycle).toContain("close");

    const events = listSessionEventsForTest(SESSION_KEY);
    expect(events.some((event) => event.eventType === "session.fatal_tool")).toBe(true);
    const terminal = events.find((event) => event.eventType === "turn.failed");
    expect(terminal?.status).toBe("failed");
    expect(terminal?.payloadJson).toMatchObject({
      abort_reason: "fatal_tool_failure",
      autoRecovered: true,
    });
    expect(getSessionTurn("turn-fatal-tool-sigkill")?.status).toBe("failed");

    streaming.done = true;
    streaming.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("does not close the turn for an ordinary tool error while the provider stream is still open", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "retry the listing",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-ordinary-tool-error");
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const loop = runTraceLoop(
      streaming,
      makeRuntimeSessionThenHang([
        {
          type: "tool.started",
          toolUse: { id: "bash-ls", name: "Bash", input: { command: "ls missing" } },
        },
        {
          type: "tool.completed",
          toolUseId: "bash-ls",
          toolName: "Bash",
          content: "ls: missing: No such file or directory\nExit code 1",
          isError: true,
        },
      ]),
      {
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    const outcome = await Promise.race([
      loop.then(() => "completed" as const),
      new Promise<"open">((resolve) => {
        setTimeout(() => resolve("open"), 400);
      }),
    ]);
    streaming.abortController.abort();
    await loop;

    expect(outcome).toBe("open");
    expect(restartRequests).toEqual([]);
    expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "session.fatal_tool")).toBe(false);
  });

  it("records failed turns with error details", async () => {
    const streaming = makeStreamingSession();
    seedAdapterTrace(streaming, "turn-failed");

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "model unavailable",
          recoverable: false,
          rawEvent: {
            type: "error",
            message: "provider down; cookie=PRIVATE_COOKIE; PRIVATE_TAIL",
            body: { transcript: "PRIVATE_BODY" },
            stack: "PRIVATE_STACK",
          },
        },
      ]),
    );

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.failed");
    expect(terminal?.status).toBe("failed");
    expect(terminal?.error).toBe("model unavailable");
    expect(terminal?.payloadJson).toMatchObject({
      recoverable: false,
      cause: "model unavailable\nCaused by: provider down; cookie=[redacted:cookie]",
    });
    expect(terminal?.payloadJson).not.toHaveProperty("rawEvent");
    expect(JSON.stringify(terminal?.payloadJson)).not.toContain("PRIVATE_");
    expect(getSessionTurn("turn-failed")?.status).toBe("failed");
  });

  it("keeps the chat response sanitized while the live state and observers get the cause", async () => {
    const attachedSource = attachSpeakingOutputChat();
    const rawError =
      "ENOENT: no such file or directory, scandir '/Users/luis/.cache/ravi/plugins/ravi-system/skills/slack'";
    const streaming = makeStreamingSession({ agentMode: "active", currentSource: attachedSource });
    seedAdapterTrace(streaming, "turn-internal-failure");
    const responses: string[] = [];
    const traceTurnIds: unknown[] = [];
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        const response = (data as { response?: unknown }).response;
        if (typeof response === "string") responses.push(response);
        traceTurnIds.push((data as { traceTurnId?: unknown }).traceTurnId);
      }
    });
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    setObservationPromptPublisherForTests(async (sessionName, payload) => {
      published.push({ sessionName, payload });
    });
    dbCreateAgent({ id: "trace-failure-observer", cwd: stateDir ?? "/tmp" });
    dbUpsertObserverRule({
      id: "trace-failures",
      scope: "session",
      sourceSession: SESSION_NAME,
      observerAgentId: "trace-failure-observer",
      observerRole: "trace-failures",
      observerProfileId: "compact",
      deliveryPolicy: "end_of_turn",
      metadata: { when: ["turn.failed"] },
    });
    ensureObserverBindingsForSession({ sessionName: SESSION_NAME, session: makeSession() });

    try {
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          {
            type: "turn.failed",
            error: rawError,
            recoverable: false,
          },
        ]),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      emitSpy.mockRestore();
      setObservationPromptPublisherForTests();
    }

    // The person in the chat gets the sentence; the path never reaches the chat.
    expect(responses).toEqual([`${PERSON_FAILURE_PREFIX}${PERSON_FAILURE_SENTENCES.internal}`]);
    expect(responses.join("\n")).not.toContain("/Users/luis");
    // Agents and the operator read the live state and the observer digest: they get the cause
    // (02/12/2026 error inventory, E4).
    expect(getRuntimeLiveStateForSession(makeSession())?.summary).toBe(rawError);
    expect(published).toHaveLength(1);
    const prompt = String(published[0]?.payload.prompt);
    expect(prompt).toContain("end: failed: ENOENT: no such file or directory, scandir");
    expect(prompt).not.toContain("internal runtime error");

    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.failed");
    expect(terminal?.error).toBe(rawError);
    expect(terminal?.turnId).toBe("turn-internal-failure");
    expect(getSessionTurn("turn-internal-failure")?.status).toBe("failed");
    expect(streaming.currentTraceTurnId).toBeUndefined();
    expect(traceTurnIds).toEqual(["turn-internal-failure"]);
  });

  // The operator reading alone (their own direct chat) gets the cause and the turn under the
  // sentence; anyone else gets the sentence only (spec quality/error-contract).
  it.each([
    { operator: true, name: "the operator's own direct chat" },
    { operator: false, name: "anyone else's chat" },
  ])("adds the cause to a failed turn's notice only in $name", async ({ operator }) => {
    const attachedSource = attachSpeakingOutputChat();
    const rawError = "Claude provider error (overloaded): API Error: 529 Overloaded";
    const streaming = makeStreamingSession({
      agentMode: "active",
      currentSource: attachedSource,
      ...(operator ? { currentTurnAuthority: { _operatorPrivateReader: true } } : {}),
    });
    seedAdapterTrace(streaming, "turn-operator-failure");
    const responses: string[] = [];
    const emitSpy = spyOn(nats, "emit").mockImplementation(async (topic: string, data: unknown) => {
      if (topic === `ravi.session.${SESSION_NAME}.response` && data && typeof data === "object") {
        const response = (data as { response?: unknown }).response;
        if (typeof response === "string") responses.push(response);
      }
    });
    try {
      await runTraceLoop(streaming, makeRuntimeSession([{ type: "turn.failed", error: rawError, recoverable: false }]));
    } finally {
      emitSpy.mockRestore();
    }

    const sentence = `${PERSON_FAILURE_PREFIX}${PERSON_FAILURE_SENTENCES.providerUnavailable}`;
    expect(responses).toEqual([operator ? `${sentence}\nCausa: ${rawError}\nTurno: turn-operator-failure` : sentence]);
  });

  it("keeps an outage active after a silent turn and a failed answer delivery", async () => {
    const target = attachSpeakingOutputChat();
    const responses: Record<string, unknown>[] = [];
    const emit = spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
      if (topic.endsWith(".response")) responses.push(data);
    });
    const run = async (id: string, events: RuntimeEvent[]) => {
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource: target,
        failureNoticeSource: target,
      });
      seedAdapterTrace(streaming, id);
      await runTraceLoop(streaming, makeRuntimeSession(events));
    };
    const fail = (id: string) =>
      run(id, [{ type: "turn.failed", error: "HTTP 503 Service unavailable", recoverable: false }]);
    try {
      await fail("start");
      observeFailureNoticeDelivery({ emitId: responses[0]?._emitId, status: "delivered", target });
      await run("silent", [{ type: "assistant.message", text: "@@SILENT@@" }, makeClaudeTurnComplete("silent")]);
      await fail("still-down");
      expect(responses).toHaveLength(1);
      await run("lost", [{ type: "assistant.message", text: "lost" }, makeClaudeTurnComplete("lost")]);
      expect(responses[1]?.response).toBe("lost");
      observeFailureNoticeDelivery({ emitId: responses[1]?._emitId, status: "failed", target });
      await fail("again");
      expect(responses).toHaveLength(2);
    } finally {
      emit.mockRestore();
    }
  });

  it("never leaks internal failures through the bound chat and never filters genuine assistant text", async () => {
    const currentSource = attachSpeakingOutputChat();
    const responses: unknown[] = [];
    const emit = spyOn(nats, "emit").mockImplementation(async (topic: string, data: Record<string, unknown>) => {
      if (topic.endsWith(".response")) {
        responses.push(data.response);
        observeFailureNoticeDelivery({ emitId: data._emitId, status: "delivered", target: currentSource });
      }
    });
    const error = "HTTP 503 Service unavailable";
    try {
      for (const [index, origin] of [null, currentSource, currentSource, null].entries()) {
        const streaming = makeStreamingSession({ agentMode: "active", currentSource, failureNoticeSource: origin });
        seedAdapterTrace(streaming, "incident-" + index);
        await runTraceLoop(streaming, makeRuntimeSession([{ type: "turn.failed", error, recoverable: false }]));
      }
      expect(responses).toHaveLength(1);
      expect(listSessionEventsForTest(SESSION_KEY).filter((e) => e.eventType === "turn.failed")).toHaveLength(4);
      const streaming = makeStreamingSession({
        agentMode: "active",
        currentSource,
        failureNoticeSource: currentSource,
      });
      seedAdapterTrace(streaming, "incident-success");
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "assistant.message", text: String(responses[0]) },
          makeClaudeTurnComplete("incident-ok"),
        ]),
      );
      expect(responses).toHaveLength(2);
      const next = makeStreamingSession({ agentMode: "active", currentSource, failureNoticeSource: currentSource });
      seedAdapterTrace(next, "incident-next");
      await runTraceLoop(next, makeRuntimeSession([{ type: "turn.failed", error, recoverable: false }]));
      expect(responses).toHaveLength(3);
    } finally {
      emit.mockRestore();
    }
  });

  it("times out active provider turns that stop emitting runtime events", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = "1000";
    const queued = createQueuedRuntimeUserMessage({
      prompt: "stuck audit alert",
      deliveryBarrier: "after_task",
      source,
      _agentId: AGENT_ID,
    });
    queued.clientMessageId = "ravi:inactive-turn";
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      lastActivity: Date.now() - 2_000,
      toolEffectFence: "provider_event_only",
    });
    seedAdapterTrace(streaming, "turn-provider-inactive");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const providerLifecycle: string[] = [];

    try {
      await runTraceLoop(
        streaming,
        makeNeverEndingRuntimeSession(providerLifecycle, {
          ambiguousTurnRecoveryStrategy: "reconcile_by_client_message_id",
        }),
        {
          stashedMessages,
          restartStashedSession: async (input) => {
            restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
          },
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
        },
      );
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = previousTimeout;
      }
    }

    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "provider_turn_inactive" }]);
    expect(providerLifecycle).toEqual(["interrupt", "close"]);
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual(["stuck audit alert"]);
    expect(stashedMessages.get(SESSION_NAME)?.[0]).toMatchObject({
      clientMessageId: "ravi:inactive-turn",
      replay: true,
      terminalReplayAllowed: false,
    });
    expect(emitted.some((event) => event.data.type === "provider.inactive")).toBe(true);
    expect(emitted.some((event) => event.data.type === "turn.failed")).toBe(true);

    const events = listSessionEventsForTest(SESSION_KEY);
    expect(events.some((event) => event.eventType === "session.timeout" && event.status === "timeout")).toBe(true);
    const terminal = events.find((event) => event.eventType === "turn.failed");
    expect(terminal?.status).toBe("timeout");
    expect(terminal?.payloadJson).toMatchObject({
      abort_reason: "provider_turn_inactive",
      autoRecovered: true,
    });
    expect(getSessionTurn("turn-provider-inactive")?.status).toBe("timeout");
  });

  describe("first-output window of a provider with a liveness contract", () => {
    // 01/12 01:00Z: the journal cron's Pi turn got no model output for 15 min, died, and its input was lost.
    const livenessCapabilities: RuntimeCapabilities = {
      ...capabilities,
      turnLiveness: { firstOutputTimeoutMs: 1_000, toolGate: "durable_before_execute" },
    };

    async function runSilentTurn(input: {
      turnId: string;
      priorReplays?: number;
      idleMs: string;
      superseded?: boolean;
      beforeLoop?: (streaming: RuntimeHostStreamingSession) => void;
    }) {
      const previousTimeout = process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
      process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = input.idleMs;
      const queued = createQueuedRuntimeUserMessage({
        prompt: "[cron] Journal Check-in Diário",
        deliveryBarrier: "after_task",
        source,
        _agentId: AGENT_ID,
      });
      if (input.priorReplays) queued.silentTurnReplays = input.priorReplays;
      const successor = createQueuedRuntimeUserMessage({
        prompt: "mensagem que chegou depois",
        source,
        _agentId: AGENT_ID,
      });
      const streaming = makeStreamingSession({
        pendingMessages: input.superseded ? [queued, successor] : [queued],
        currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
        ...(input.superseded ? { currentTurnSuperseded: true } : {}),
        lastActivity: Date.now() - 2_000,
        toolEffectFence: "provider_event_only",
      });
      seedAdapterTrace(streaming, input.turnId);
      const stashedMessages = new Map<string, RuntimeUserMessage[]>();
      const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
      const startedAt = Date.now();
      input.beforeLoop?.(streaming);
      try {
        await runTraceLoop(streaming, makeNeverEndingRuntimeSession(), {
          runtimeCapabilities: livenessCapabilities,
          stashedMessages,
          restartStashedSession: async () => {},
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
        });
      } finally {
        if (previousTimeout === undefined) {
          delete process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
        } else {
          process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = previousTimeout;
        }
      }
      const terminal = listSessionEventsForTest(SESSION_KEY).find(
        (event) => event.eventType === "turn.failed" && event.turnId === input.turnId,
      );
      return { stashedMessages, emitted, terminal, elapsedMs: Date.now() - startedAt };
    }

    it("cuts a silent turn at the first-output window and re-runs its input once", async () => {
      const { stashedMessages, emitted, terminal } = await runSilentTurn({
        turnId: "turn-silent-first-output",
        idleMs: "60000",
      });

      const stashed = stashedMessages.get(SESSION_NAME) ?? [];
      expect(stashed.map((message) => message.message.content)).toEqual(["[cron] Journal Check-in Diário"]);
      expect(stashed[0]?.silentTurnReplays).toBe(1);
      expect(terminal?.payloadJson).toMatchObject({ cause: "Provider produced no model output for 1000ms." });
      const inactive = emitted.find((event) => event.data.type === "provider.inactive");
      expect(inactive?.data).toMatchObject({ phase: "first_output" });
      const failed = emitted.find((event) => event.data.type === "turn.failed");
      expect(failed?.data).toMatchObject({ phase: "first_output", timeoutMs: 1_000, turnReplayed: true });
    });

    it("does not re-run the same input after a second silent death", async () => {
      const { stashedMessages, emitted, terminal } = await runSilentTurn({
        turnId: "turn-silent-second-death",
        idleMs: "60000",
        priorReplays: 1,
      });

      expect((stashedMessages.get(SESSION_NAME) ?? []).map((message) => message.message.content)).not.toContain(
        "[cron] Journal Check-in Diário",
      );
      expect(terminal?.payloadJson).toMatchObject({ cause: "Provider produced no model output for 1000ms." });
      const failed = emitted.find((event) => event.data.type === "turn.failed");
      expect(failed?.data).toMatchObject({ phase: "first_output" });
      expect(failed?.data.turnReplayed).toBeUndefined();
    });

    it("does not report a re-run when only the successors of a superseded turn come back", async () => {
      const { stashedMessages, emitted } = await runSilentTurn({
        turnId: "turn-silent-superseded",
        idleMs: "60000",
        superseded: true,
      });

      expect((stashedMessages.get(SESSION_NAME) ?? []).map((message) => message.message.content)).toEqual([
        "mensagem que chegou depois",
      ]);
      const failed = emitted.find((event) => event.data.type === "turn.failed");
      expect(failed?.data.turnReplayed).toBeUndefined();
    });

    it("keeps the idle window while a permission card waits on a person", async () => {
      // The model asked for a tool and the host is waiting on a person: silence is not a dead stream.
      const { emitted } = await runSilentTurn({
        turnId: "turn-silent-awaiting-approval",
        idleMs: "4000",
        beforeLoop: (streaming) => {
          const opened = setInterval(() => {
            if (!streaming.externalApprovalWait) return;
            streaming.externalApprovalWait.begin();
            clearInterval(opened);
          }, 5);
        },
      });

      const failed = emitted.find((event) => event.data.type === "turn.failed");
      expect(failed?.data).toMatchObject({ phase: "idle", timeoutMs: 4_000 });
    });
  });

  it("does not restart an inactive provider turn after durable output", async () => {
    const previousTimeout = process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
    process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = "1000";
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not replay timed out output",
      deliveryBarrier: "after_response",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      lastActivity: Date.now() - 2_000,
    });
    seedAdapterTrace(streaming, "turn-provider-inactive-after-output");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    crashRecovery.markTurnAttemptSafety({ attemptId, materializedOutput: true });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    try {
      await runTraceLoop(streaming, makeNeverEndingRuntimeSession(), {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      });
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS;
      } else {
        process.env.RAVI_RUNTIME_TURN_INACTIVITY_MS = previousTimeout;
      }
    }

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "timeout",
      materializedOutput: true,
    });
    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.failed");
    expect(terminal?.payloadJson).toMatchObject({ autoRecovered: false });
  });

  it.each([
    { capacity: true, cancel: false },
    { capacity: false, cancel: false },
    { capacity: false, cancel: true },
  ])(
    "retains cold-start recovery until handoff and only retries the same capacity request (capacity=$capacity, cancel=$cancel)",
    async ({ capacity, cancel }) => {
      const historyText = "Decided: status endpoint only, no deployment.";
      saveMessage(SESSION_NAME, "assistant", historyText);
      const prompt = { prompt: "implement status", source };
      const queued = createQueuedRuntimeUserMessage(prompt);
      const successor = createQueuedRuntimeUserMessage({ prompt: "next request", source });
      const streaming = makeStreamingSession({ pendingMessages: [queued] });
      if (cancel) {
        const discarded = createQueuedRuntimeUserMessage({
          prompt: "cancel before yield",
          source,
          [bootstrapBinding]: {
            original: prompt,
            validate: () => {
              if (streaming.currentCrashRecoveryAttemptId) throw new CancelledBootstrapInput("closed in preparation");
            },
          },
        });
        discarded.retainedSupplement = true;
        streaming.pendingMessages.unshift(discarded);
      }
      const { runtimeRequest } = await buildRuntimeStartRequest({
        runId: "run-capacity-recovery",
        sessionName: SESSION_NAME,
        prompt,
        session: makeSession(),
        agent: makeAgent(),
        runtimeProviderId: PROVIDER,
        runtimeProvider: {
          id: PROVIDER,
          getCapabilities: () => capabilities,
          startSession: () => makeRuntimeSession([]),
        },
        runtimeCapabilities: capabilities,
        sessionCwd: stateDir!,
        dbSessionKey: SESSION_KEY,
        model: MODEL,
        runtimeResolution: {
          options: { model: MODEL },
          sources: { model: "agent_default", effort: null, thinking: null },
          hasTaskRuntimeContext: false,
        },
        storedRuntimeSessionParams: undefined,
        canResumeStoredSession: false,
        streamingSession: streaming,
        stashedMessages: new Map(),
        defaultRuntimeProviderId: PROVIDER,
        crashRecovery,
      });
      try {
        const first = await runtimeRequest.prompt.next();
        expect(first.value!.message.content).toContain(historyText);
        expect(first.value!.message.content).toContain("# Current Request\nimplement status");
        if (cancel) {
          expect(first.value!.message.content).not.toContain("cancel before yield");
          expect(listSessionEventsForTest(SESSION_KEY).some((event) => event.eventType === "turn.interrupted")).toBe(
            true,
          );
        }
        if (capacity) queued.providerCapacityRetry = { startedAt: Date.now(), retries: 1 };
        streaming.pendingMessages.push(successor);
        streaming.interrupted = true;
        streaming.turnActive = false;
        streaming.onTurnComplete?.();
        const retry = await runtimeRequest.prompt.next();
        if (capacity) expect(retry.value!.message.content).toBe(first.value!.message.content);
        else expect(retry.value!.message.content).not.toContain(historyText);
        streaming.turnActive = false;
        streaming.onTurnComplete?.();
        // The same recovery snapshot must not leak into a queued successor,
        // including a successor that independently needs a capacity retry.
        if (capacity) {
          const next = await runtimeRequest.prompt.next();
          expect(next.value!.message.content).toBe("next request");
          successor.providerCapacityRetry = { startedAt: Date.now(), retries: 1 };
          streaming.interrupted = true;
          streaming.turnActive = false;
          streaming.onTurnComplete?.();
          const nextRetry = await runtimeRequest.prompt.next();
          expect(nextRetry.value!.message.content).toBe("next request");
        }
      } finally {
        streaming.done = true;
        streaming.onTurnComplete?.();
        await runtimeRequest.prompt.return(undefined);
      }
    },
  );

  async function runCapacityScenario(
    options: {
      restoredInput?: RuntimeUserMessage;
      failures?: number;
      beforeFailure?: RuntimeEvent[];
      failureEffectAttempt?: number;
      status?: number;
      proof?: boolean;
      successes?: number;
      inputMutated?: boolean;
      elapsedDuringWaitMs?: number;
      retryAfterSeconds?: number;
      wait?: (delayMs: number, signal: AbortSignal, streaming: RuntimeHostStreamingSession) => Promise<void>;
    } = {},
  ) {
    const queued =
      options.restoredInput ??
      createQueuedRuntimeUserMessage({ prompt: "capacity request", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      // A restored after_response input starts on an idle host. The generator
      // marks the turn active when it actually begins its first pull.
      ...(options.restoredInput ? { turnActive: false } : {}),
      pendingMessages: [queued],
      toolEffectFence: "provider_event_only",
      agentMode: "sentinel",
    });
    let attempts = 0;
    let successes = 0;
    let now = 1_000;
    const waits: number[] = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const inputs: string[] = [];
    const generator = createRuntimeMessageGenerator({
      sessionName: SESSION_NAME,
      session: streaming,
      stashedMessages: new Map(),
      // The host backoff and the queue's handoff deadline share one clock.
      capacityRetryRuntime: { now: () => now },
      traceTurnStart: ({ combinedPrompt }) => {
        seedAdapterTrace(streaming, `capacity-turn-${attempts + 1}`, combinedPrompt);
        return undefined;
      },
    });
    const handle: RuntimeSessionHandle = {
      provider: PROVIDER,
      interrupt: async () => {},
      events: (async function* () {
        for await (const input of generator) {
          attempts++;
          inputs.push(String(input.message.content));
          if (options.failureEffectAttempt === undefined || attempts === options.failureEffectAttempt) {
            for (const event of options.beforeFailure ?? []) yield event;
            if (options.inputMutated) streaming.currentTurnInputMutated = true;
          }
          if (attempts <= (options.failures ?? 1)) {
            yield {
              type: "turn.failed",
              error: "Selected model is at capacity. Please try a different model.",
              rawEvent: {
                status: options.status ?? 503,
                ...(options.retryAfterSeconds === undefined
                  ? {}
                  : { headers: { "Retry-After": String(options.retryAfterSeconds) } }),
              },
              preExecutionRejected: options.proof ?? true,
              providerSessionId: "capacity-thread",
              session: { displayId: "capacity-thread", params: { sessionId: "capacity-thread" } },
            };
            // A terminal failure is final unless the host explicitly retained
            // the logical input through its existing interrupted queue lane.
            if (!streaming.interrupted) break;
          } else {
            yield { type: "assistant.message", text: "finished exactly once" };
            yield {
              type: "turn.complete",
              usage: { inputTokens: 3, outputTokens: 2 },
              providerSessionId: "capacity-thread",
            };
            successes++;
            if (successes >= (options.successes ?? 1)) break;
          }
        }
      })(),
    };
    const stash = new Map<string, RuntimeUserMessage[]>();
    await runTraceLoop(streaming, handle, {
      stashedMessages: stash,
      capacityRetryRuntime: {
        now: () => now,
        random: () => 0,
        wait: async (delayMs, signal) => {
          waits.push(delayMs);
          now += delayMs + (options.elapsedDuringWaitMs ?? 0);
          await options.wait?.(delayMs, signal, streaming);
        },
      },
      safeEmit: async (topic, data) => {
        emitted.push({ topic, data });
      },
    });
    return { attempts, waits, emitted, inputs, streaming, queued, stash };
  }

  it("retries structured capacity once in the same session and completes the logical request", async () => {
    const result = await runCapacityScenario();
    expect(result.attempts).toBe(2);
    expect(result.waits).toEqual([500]);
    expect(result.inputs).toEqual(["capacity request", "capacity request"]);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.failed")).toHaveLength(0);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.complete")).toHaveLength(1);
    expect(
      getRecentHistory(SESSION_NAME, 20).filter((entry) => entry.content === "finished exactly once"),
    ).toHaveLength(1);
    expect(getSession(SESSION_KEY)?.providerSessionId).toBe("capacity-thread");
  });

  it.each(["alone", "successor", "after tool", "fatal tool"])(
    "checks retry eligibility and duplicates for a restored continuation after structured refusal, %s",
    async (mode) => {
      updateSessionName(SESSION_KEY, SESSION_NAME);
      const root = {
        prompt: "first",
        _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "agent", id: AGENT_ID }, "root-context"),
      };
      const receipt = preserveRejectedRuntimeStart({ key: "trace-root", sessionName: SESSION_NAME, prompt: root }).item
        .id;
      markLocalInboxItem(receipt, "done", { eventType: "resume_resumed", payload: { bootstrapPendingId: receipt } });
      recordLocalInboxSystemEvent(receipt, "bootstrap_yielded", {
        sessionKey: SESSION_KEY,
        runId: "first",
        pendingId: receipt,
      });
      const restartEpoch = "trace-capacity";
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "test", createdAt: now });
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionName: SESSION_NAME,
        sessionKey: SESSION_KEY,
        activity: "running",
        nonIdle: true,
        stoppedAt: now,
        lastActivityAt: now,
        metadata: { currentTurnPendingIds: [receipt] },
        pendingMessages: [],
      });
      const wake = {
        ...buildDaemonRestartResumePrompt({
          restartEpoch,
          sessionKey: SESSION_KEY,
          reason: "test",
          mode: "verify_continue",
        }),
        _turnOrigin: root._turnOrigin,
        _agentId: AGENT_ID,
      };
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => MODEL,
        crashRecovery,
        bootstrapState: () => "active",
      });
      const restore = () => dispatcher["prepareDaemonRestartResumePrompt"](SESSION_NAME, wake, getSession(SESSION_KEY));
      try {
        const restored = restore()!;
        expect(restored.messages).toHaveLength(1);
        const restoredInput = restored.messages[0]!;
        if (mode === "fatal tool") {
          const result = await runCapacityScenario({
            restoredInput,
            beforeFailure: [
              { type: "tool.started", toolUse: { id: "bash-oom", name: "Bash", input: {} } },
              {
                type: "tool.completed",
                toolUseId: "bash-oom",
                toolName: "Bash",
                content: "Command failed with exit code 137\nKilled",
                isError: true,
              },
            ],
          });
          expect(result.emitted.some((entry) => entry.data.type === "tool.fatal")).toBe(true);
          expect(result.inputs).toEqual([wake.prompt]);
          expect(result.waits).toEqual([]);
          expect(result.stash.get(SESSION_NAME) ?? []).toEqual([]);
          expect(restore()).toBeNull();
          return;
        }
        if (mode === "after tool") {
          const result = await runCapacityScenario({
            restoredInput,
            beforeFailure: [{ type: "tool.started", toolUse: { id: "already-ran", name: "Read", input: {} } }],
          });
          expect(result.inputs).toEqual([wake.prompt]);
          expect(result.waits).toEqual([]);
          expect(result.emitted.find((entry) => entry.data.type === "turn.failed")?.data.error).toBe(
            PROVIDER_CAPACITY_UNSAFE_MESSAGE,
          );
          expect(restore()).toBeNull();
          expect(
            getRecentHistory(SESSION_NAME, 20).filter((e) => e.role === "user" && e.content === wake.prompt),
          ).toHaveLength(1);
          return;
        }
        // A second copy might already be prepared when the winner reaches the adapter.
        const concurrent = restore()!.messages[0]!;
        const successor = createQueuedRuntimeUserMessage({
          prompt: "independent successor",
          deliveryBarrier: "after_response",
        });
        const withSuccessor = mode === "successor";
        const result = await runCapacityScenario({
          restoredInput,
          successes: withSuccessor ? 2 : 1,
          wait: async (_delay, _signal, streaming) => {
            expect(restore()).toBeNull();
            // Race a pre-prepared copy against the host's next pull.
            streaming.pendingMessages.push(concurrent);
            if (withSuccessor) streaming.pendingMessages.push(successor);
            expect(isCurrentBootstrapInput(concurrent)).toBe(false);
            expect(isCurrentBootstrapInput(restoredInput)).toBe(true);
          },
        });
        expect(result.inputs).toEqual([
          wake.prompt,
          wake.prompt,
          ...(withSuccessor ? [successor.message.content] : []),
        ]);
        expect(successor.providerCapacityRetry).toBeUndefined();
        const dropped = listSessionEventsForTest(SESSION_KEY).filter(
          (event) => event.eventType === "dispatch.bound_input_dropped",
        );
        expect(dropped).toHaveLength(1);
        expect(dropped[0]?.payloadJson).toMatchObject({
          pendingId: concurrent.pendingId,
          dependency: receipt,
          reason: "restart_input_already_delivered",
        });
        expect(result.waits).toEqual([500]);
        expect(result.queued.providerCapacityRetry?.retries).toBe(1);
        expect(result.emitted.filter((e) => e.data.type === "turn.complete")).toHaveLength(withSuccessor ? 2 : 1);
        expect(
          getRecentHistory(SESSION_NAME, 20).filter((e) => e.role === "user" && e.content === wake.prompt),
        ).toHaveLength(1);
        expect(restore()).toBeNull();
        const row = getDb()
          .prepare(
            "SELECT COUNT(*) AS n FROM inbox_item_events WHERE item_id = ? AND event_type = 'bootstrap_restart_yielded'",
          )
          .get(receipt);
        expect(row).toEqual({ n: 1 });
        markLocalInboxItem(receipt, "archived");
        expect(isCurrentBootstrapInput(restoredInput)).toBe(false);
      } finally {
        dispatcher.stopPoolReclaimer();
      }
    },
  );

  it("bounds persistent capacity to three retries and preserves the failed provider session", async () => {
    const result = await runCapacityScenario({ failures: 20 });
    expect(result.attempts).toBe(4);
    expect(result.waits).toEqual([500, 1_000, 2_000]);
    const failures = result.emitted.filter((entry) => entry.data.type === "turn.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.data.error).toBe(PROVIDER_CAPACITY_EXHAUSTED_MESSAGE);
    expect(failures[0]?.data.failureKind).toBe("provider_capacity_exhausted");
    expect(getSession(SESSION_KEY)?.providerSessionId).toBe("capacity-thread");
    expect(getSessionTurn("capacity-turn-4")).toMatchObject({
      status: "failed",
      abortReason: "provider_capacity_exhausted",
      providerSessionIdAfter: "capacity-thread",
    });
  });

  it("gives agents and the operator the provider's own cause when capacity retries run out", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    setObservationPromptPublisherForTests(async (sessionName, payload) => {
      published.push({ sessionName, payload });
    });
    dbCreateAgent({ id: "capacity-observer", cwd: stateDir ?? "/tmp" });
    dbUpsertObserverRule({
      id: "capacity-failures",
      scope: "session",
      sourceSession: SESSION_NAME,
      observerAgentId: "capacity-observer",
      observerRole: "capacity-failures",
      observerProfileId: "compact",
      deliveryPolicy: "end_of_turn",
      metadata: { when: ["turn.failed"] },
    });
    ensureObserverBindingsForSession({ sessionName: SESSION_NAME, session: makeSession() });
    try {
      const result = await runCapacityScenario({ failures: 20 });
      await new Promise((resolve) => setTimeout(resolve, 50));

      // The chat keeps the capacity sentence.
      const failures = result.emitted.filter((entry) => entry.data.type === "turn.failed");
      expect(failures[0]?.data.error).toBe(PROVIDER_CAPACITY_EXHAUSTED_MESSAGE);
      // Agents and the operator read the retry outcome and the provider's own text.
      const cause = "provider_capacity_exhausted: Selected model is at capacity. Please try a different model.";
      expect(getRuntimeLiveStateForSession(makeSession())?.summary).toBe(cause);
      expect(published).toHaveLength(1);
      expect(String(published[0]?.payload.prompt)).toContain(`end: failed: ${cause}`);
    } finally {
      setObservationPromptPublisherForTests();
    }
  });

  it.each([
    {
      name: "tool execution",
      events: [
        { type: "tool.started", toolUse: { id: "last-attempt-tool", name: "Bash", input: {} } },
      ] as RuntimeEvent[],
      inputMutated: false,
    },
    {
      name: "materialized output",
      events: [
        { type: "assistant.message", text: "last attempt delivered", metadata: { item: { phase: "commentary" } } },
      ] as RuntimeEvent[],
      inputMutated: false,
    },
    { name: "input mutation", events: [] as RuntimeEvent[], inputMutated: true },
  ])("reports replay-unsafety after $name on the final capacity attempt", async ({ events, inputMutated }) => {
    const result = await runCapacityScenario({
      failures: 20,
      beforeFailure: events,
      inputMutated,
      failureEffectAttempt: 4,
    });
    expect(result.attempts).toBe(4);
    expect(result.waits).toEqual([500, 1_000, 2_000]);
    const failures = result.emitted.filter((entry) => entry.data.type === "turn.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.data.error).toBe(PROVIDER_CAPACITY_UNSAFE_MESSAGE);
    expect(failures[0]?.data.failureKind).toBe("provider_capacity_retry_unsafe");
    expect(getSessionTurn("capacity-turn-4")).toMatchObject({
      status: "failed",
      abortReason: "provider_capacity_retry_unsafe",
      providerSessionIdAfter: "capacity-thread",
    });
  });

  it("does not retry an ordinary HTTP 400 even if its text mentions capacity", async () => {
    const result = await runCapacityScenario({ status: 400 });
    expect(result.attempts).toBe(1);
    expect(result.waits).toEqual([]);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.failed")).toHaveLength(1);
  });

  it("requires affirmative rejection proof for a provider with asynchronous tool events", async () => {
    const result = await runCapacityScenario({ proof: false });
    expect(result.attempts).toBe(1);
    expect(result.waits).toEqual([]);
    expect(result.emitted.find((entry) => entry.data.type === "turn.failed")?.data.error).toBe(
      PROVIDER_CAPACITY_UNSAFE_MESSAGE,
    );
  });

  it.each([
    {
      name: "tool",
      events: [{ type: "tool.started", toolUse: { id: "already-ran", name: "Bash", input: {} } }] as RuntimeEvent[],
    },
    {
      name: "output",
      events: [
        { type: "assistant.message", text: "already delivered", metadata: { item: { phase: "commentary" } } },
      ] as RuntimeEvent[],
    },
  ])("never replays a capacity failure after $name", async ({ events }) => {
    const result = await runCapacityScenario({ beforeFailure: events });
    expect(result.attempts).toBe(1);
    expect(result.waits).toEqual([]);
    expect(result.emitted.find((entry) => entry.data.type === "turn.failed")?.data.error).toBe(
      PROVIDER_CAPACITY_UNSAFE_MESSAGE,
    );
    if (events[0]?.type === "assistant.message") {
      expect(getRecentHistory(SESSION_NAME, 20).filter((entry) => entry.content === "already delivered")).toHaveLength(
        1,
      );
    }
  });

  it("keeps a newly queued successor out of the capacity retry input", async () => {
    const successor = createQueuedRuntimeUserMessage({ prompt: "later request", source, _agentId: AGENT_ID });
    const result = await runCapacityScenario({
      successes: 2,
      wait: async (_delay, _signal, streaming) => {
        streaming.pendingMessages.push(successor);
      },
    });
    expect(result.attempts).toBe(3);
    expect(result.inputs).toEqual(["capacity request", "capacity request", "later request"]);
    expect(successor.providerCapacityRetry).toBeUndefined();
  });

  it("checkpoints the exact capacity retry cohort and remaining Retry-After while its physical attempt is failed", async () => {
    const successor = createQueuedRuntimeUserMessage({
      prompt: "independent later request",
      source,
      _agentId: AGENT_ID,
    });
    const checkpoints: NonNullable<RuntimeHostStreamingSession["pendingCapacityRetry"]>[] = [];
    const result = await runCapacityScenario({
      failures: 2,
      successes: 2,
      retryAfterSeconds: 10,
      wait: async (delay, _signal, streaming) => {
        const checkpoint = streaming.pendingCapacityRetry;
        expect(checkpoint).toBeDefined();
        expect(streaming.currentCrashRecoveryTerminal).toMatchObject({
          status: "failed",
          startedTool: false,
          materializedOutput: false,
        });
        expect(checkpoint?.pendingIds).toEqual(streaming.currentTurnPendingIds!);
        expect(checkpoint?.state).toEqual({ startedAt: 1_000, retries: checkpoints.length + 1 });
        expect(checkpoint?.notBefore).toBe(1_000 + (checkpoints.length + 1) * 10_000);
        expect(delay).toBe(10_000);
        if (checkpoints.length === 0) streaming.pendingMessages.push(successor);
        expect(checkpoint?.pendingIds).not.toContain(successor.pendingId!);
        const ownMessages = streaming.pendingMessages.filter((message) =>
          checkpoint?.pendingIds.includes(message.pendingId!),
        );
        expect(ownMessages).toHaveLength(1);
        expect(ownMessages[0]?.providerCapacityRetry).toEqual(checkpoint!.state);
        checkpoints.push(structuredClone(checkpoint!));
      },
    });

    expect(checkpoints).toHaveLength(2);
    expect(checkpoints[0]?.pendingIds).toEqual(checkpoints[1]?.pendingIds);
    expect(result.inputs).toEqual([
      "capacity request",
      "capacity request",
      "capacity request",
      "independent later request",
    ]);
    expect(result.waits).toEqual([10_000, 10_000]);
    expect(successor.providerCapacityRetry).toBeUndefined();
    expect(result.streaming.pendingCapacityRetry).toBeUndefined();
  });

  it("does not replay a capacity failure after native input mutation", async () => {
    const result = await runCapacityScenario({ inputMutated: true });
    expect(result.attempts).toBe(1);
    expect(result.waits).toEqual([]);
  });

  it("lets a superseding input cancel capacity backoff without replaying the old request", async () => {
    const result = await runCapacityScenario({
      wait: async (_delay, _signal, streaming) => {
        streaming.currentTurnSuperseded = true;
        streaming.pendingMessages.push(
          createQueuedRuntimeUserMessage({ prompt: "replacement request", source, _agentId: AGENT_ID }),
        );
      },
    });
    expect(result.attempts).toBe(2);
    expect(result.inputs).toEqual(["capacity request", "replacement request"]);
  });

  it("does not start a capacity retry after the elapsed budget expires during backoff", async () => {
    const result = await runCapacityScenario({ elapsedDuringWaitMs: 30_000 });
    expect(result.attempts).toBe(1);
    expect(result.emitted.find((entry) => entry.data.type === "turn.failed")?.data.failureKind).toBe(
      "provider_capacity_exhausted",
    );
    expect(getSessionTurn("capacity-turn-1")?.abortReason).toBe("provider_capacity_exhausted");
  });

  it("cancels the real capacity timer promptly on abort", async () => {
    const queued = createQueuedRuntimeUserMessage({ prompt: "abort during wait", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: [queued.pendingId!],
      toolEffectFence: "provider_event_only",
    });
    seedAdapterTrace(streaming, "capacity-real-abort");
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
    let abortTimer: ReturnType<typeof setTimeout> | undefined;
    const before = Date.now();
    try {
      await runTraceLoop(
        streaming,
        {
          provider: PROVIDER,
          interrupt: async () => {},
          events: (async function* () {
            abortTimer = setTimeout(() => streaming.abortController.abort(), 30);
            yield {
              type: "turn.failed",
              error: "capacity",
              preExecutionRejected: true,
              rawEvent: { status: 503, headers: { "Retry-After": "10" } },
            };
          })(),
        },
        {
          safeEmit: async (topic, data) => {
            emitted.push({ topic, data });
          },
        },
      );
    } finally {
      if (abortTimer) clearTimeout(abortTimer);
    }
    expect(Date.now() - before).toBeLessThan(5_000);
    expect(emitted.filter((entry) => entry.data.type === "turn.interrupted")).toHaveLength(1);
    expect(emitted.filter((entry) => entry.data.type === "turn.failed")).toHaveLength(0);
  });

  it("cancels capacity backoff when the turn is explicitly aborted", async () => {
    const result = await runCapacityScenario({
      wait: async (_delay, _signal, streaming) => streaming.abortController.abort(),
    });
    expect(result.attempts).toBe(1);
    expect(result.waits).toEqual([500]);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.failed")).toHaveLength(0);
  });

  it.each([true, false])("keeps a snapshotted capacity retry logically open on daemon shutdown: %s", async (saved) => {
    const result = await runCapacityScenario({
      wait: async (_delay, _signal, streaming) => {
        streaming.capacityRetrySnapshotSaved = saved;
        streaming.internalAbortReason = "shutdown_all";
        streaming.abortController.abort();
      },
    });
    expect(result.attempts).toBe(1);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.failed")).toHaveLength(0);
    expect(result.emitted.filter((entry) => entry.data.type === "turn.interrupted")).toHaveLength(saved ? 0 : 1);
  });

  it("does not stash an unmanaged authentication failure into the credential retry lane", async () => {
    const queued = createQueuedRuntimeUserMessage({ prompt: "unmanaged auth", source, _agentId: AGENT_ID });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: [queued.pendingId!],
    });
    seedAdapterTrace(streaming, "unmanaged-auth");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restarts: string[] = [];
    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "unauthorized",
          rawEvent: { status: 401 },
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async ({ reason }) => {
          restarts.push(reason);
        },
      },
    );
    expect(stashedMessages.size).toBe(0);
    expect(restarts).toEqual([]);
  });

  it("ends the episode on an owned turn success and permits a fresh notice on the next rejection", async () => {
    const prior = seedRuntimeCredentialAttempt("rcred_first");
    const owner = { sessionKey: SESSION_KEY, agentId: AGENT_ID, runtimeProvider: PROVIDER, model: MODEL };
    const reject = (turn: string) => {
      recordRuntimeCredentialFailure(prior.credentialId, {
        runtimeProvider: PROVIDER,
        scope: "account",
        source: "sdk-error",
        kind: "quota_exhausted",
        retryableByCredential: true,
        confidence: "high",
        resetAt: Date.now() + 60_000,
      });
      return beginQuotaEpisode(owner, prior.credentialId, turn)!;
    };
    const first = reject("first");
    const peer = seedRuntimeCredentialAttempt("rcred_second");
    expect(claimQuotaSwitch(first.episode, peer.credentialId)).toBe(true);
    const streaming = makeStreamingSession({ quotaEpisodeId: first.episode, currentRuntimeCredential: peer });
    seedAdapterTrace(streaming, "resumed");
    await runTraceLoop(
      streaming,
      makeRuntimeSession([{ type: "assistant.message", text: "Resolved" }, makeClaudeTurnComplete("answered")]),
    );
    expect(getSessionTurn("resumed")?.status).toBe("complete");
    expect(quotaEpisode(owner)).toBeNull();
    expect(streaming.quotaEpisodeId).toBeUndefined();
    const next = reject("second");
    expect(next.episode).not.toBe(first.episode);
    expect(claimQuotaSwitch(next.episode, peer.credentialId)).toBe(true);
  });

  it.each(["safe", "model change", "tool", "mutated", "uncertain"] as const)(
    "account quota restarts only the safe cohort (%s)",
    async (mode) => {
      const messages = ["original", "successor"].map((prompt) =>
        createQueuedRuntimeUserMessage({ prompt, deliveryBarrier: "after_response", source, _agentId: AGENT_ID }),
      );
      const streaming = makeStreamingSession({
        pendingMessages: messages,
        currentTurnPendingIds: [messages[0]!.pendingId!],
        currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_quota_recovery"),
        toolEffectFence: mode === "uncertain" ? "provider_event_only" : "host_write_ahead",
      });
      seedAdapterTrace(streaming, "quota-turn");
      if (mode === "model change") streaming.currentModel = "other-model";
      streaming.currentTurnToolStarted = mode === "tool";
      streaming.currentTurnInputMutated = mode === "mutated";
      const stash = new Map<string, RuntimeUserMessage[]>();
      const restarts: string[] = [];
      await runTraceLoop(
        streaming,
        makeRuntimeSession([
          { type: "turn.failed", error: "account exhausted", rawEvent: { status: 429, code: "insufficient_quota" } },
        ]),
        {
          stashedMessages: stash,
          restartStashedSession: async ({ reason }) => {
            restarts.push(reason);
          },
        },
      );
      if (mode === "safe" || mode === "model change") {
        const owner = {
          sessionKey: SESSION_KEY,
          agentId: AGENT_ID,
          runtimeProvider: PROVIDER,
          model: streaming.currentModel,
        };
        expect(quotaEpisode(owner)?.turn_id).toBe("quota-turn");
        if (mode === "model change") expect(quotaEpisode({ ...owner, model: MODEL })).toBeNull();
        expect(restarts).toEqual(["runtime_credential_quota_exhausted"]);
        expect(stash.get(SESSION_NAME)?.map((m) => [m.message.content, m.retainsInputCohort])).toEqual([
          ["original", true],
          ["successor", undefined],
        ]);
      } else {
        expect(restarts).not.toContain("runtime_credential_quota_exhausted");
        expect(stash.get(SESSION_NAME)?.some((m) => m.message.content === "original") ?? false).toBe(false);
      }
    },
  );

  it("stashes the current turn and restarts after authentication failure before tools", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "retry this credential turn",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_retry_before_tool"),
    });
    seedAdapterTrace(streaming, "turn-credential-retry");
    const crashRecoveryAttemptId = streaming.currentCrashRecoveryAttemptId!;
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "authentication failed",
          recoverable: true,
          rawEvent: {
            type: "error",
            status: 401,
            headers: {
              "retry-after": "2",
              "x-request-id": "req_credential_retry",
            },
          },
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.map((event) => event.data.type)).not.toContain("turn.failed");
    const terminal = listSessionEventsForTest(SESSION_KEY).find((event) => event.eventType === "turn.failed");
    expect(terminal).toMatchObject({
      status: "failed",
      payloadJson: expect.objectContaining({
        abort_reason: "runtime_credential_auth_invalid",
        autoRecovered: true,
        credentialRetry: true,
      }),
    });
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "retry this credential turn",
    ]);
    expect(restartRequests).toEqual([
      {
        sessionName: SESSION_NAME,
        reason: "runtime_credential_auth_invalid",
      },
    ]);
    const health = getRuntimeCredentialHealth("rcred_retry_before_tool");
    expect(health?.lastRequestId).toBe("req_credential_retry");
    expect(health?.lastFailureKind).toBe("auth_invalid");
    const credentialAttempt = getDb()
      .prepare("SELECT status, completed_at FROM runtime_credential_attempts WHERE credential_id = ?")
      .get("rcred_retry_before_tool") as { status: string; completed_at: number | null } | undefined;
    expect(credentialAttempt?.status).toBe("failed");
    expect(typeof credentialAttempt?.completed_at).toBe("number");
    const recoveryAttempt = getRuntimeTurnAttempt(crashRecoveryAttemptId);
    expect(recoveryAttempt?.status).toBe("failed");
    expect(getSessionTurn("turn-credential-retry")).toMatchObject({
      status: "failed",
      completedAt: recoveryAttempt?.completedAt,
    });
  });

  it.each(["explicit abort", "replacement"] as const)(
    "does not resume credential recovery after %s while refresh awaits",
    async (transition) => {
      const refreshEntered = runtimeRaceLatch();
      const releaseRefresh = runtimeRaceLatch();
      const refreshReasons: string[] = [];
      registerRuntimeCredentialRefreshHook(PROVIDER, async ({ reason }) => {
        refreshReasons.push(reason);
        refreshEntered.release();
        await releaseRefresh.promise;
        return { action: "unsupported" };
      });
      const active = createQueuedRuntimeUserMessage({ prompt: "old credential request", source, _agentId: AGENT_ID });
      const successor = createQueuedRuntimeUserMessage({
        prompt: "independent successor",
        deliveryBarrier: "after_response",
        source,
        _agentId: AGENT_ID,
      });
      const old = makeStreamingSession({
        pendingMessages: [active, successor],
        currentTurnPendingIds: [active.pendingId!],
        currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_await_refresh"),
      });
      seedAdapterTrace(old, "turn-await-credential-refresh");
      const attemptId = old.currentCrashRecoveryAttemptId!;
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "trace-test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => MODEL,
        crashRecovery,
      });
      const live = dispatcher.streamingSessions;
      const stash = dispatcher.stashedMessages;
      live.set(SESSION_NAME, old);
      const restarts: unknown[] = [];
      let drains = 0;
      const loop = runTraceLoop(
        old,
        makeRuntimeSession([
          {
            type: "turn.failed",
            error: "invalid API key",
            recoverable: true,
            rawEvent: { type: "error", status: 401, code: "invalid_api_key" },
          },
        ]),
        {
          streamingSessions: live,
          stashedMessages: stash,
          restartStashedSession: async (input) => {
            restarts.push(input);
          },
          drainPendingStarts: () => {
            drains++;
          },
        },
      );
      try {
        await refreshEntered.promise;
        const terminalBeforeTransition = getSessionTurn("turn-await-credential-refresh");
        expect(terminalBeforeTransition?.status).toBe("failed");
        // A credential retry stashes the turn together with what is queued behind it: the restart around the
        // retry only reads the stash, so a successor left out of it would be lost.
        expect(stash.get(SESSION_NAME)?.map((message) => message.pendingId)).toEqual([
          active.pendingId,
          successor.pendingId,
        ]);
        let replacement: RuntimeHostStreamingSession | undefined;
        let replacementContextId: string | undefined;
        if (transition === "explicit abort") {
          expect(dispatcher.abortSession({ sessionName: SESSION_NAME, sessionKey: SESSION_KEY })).toBe(true);
          expect(old.abortController.signal.aborted).toBe(true);
          expect(live.has(SESSION_NAME)).toBe(false);
        } else {
          replacement = makeStreamingSession({ traceRunId: "run-credential-replacement" });
          live.set(SESSION_NAME, replacement);
          stash.set(SESSION_NAME, [successor]);
          updateProviderSession(SESSION_KEY, PROVIDER, "native-credential-replacement", {
            runtimeSessionParams: { sessionId: "native-credential-replacement", owner: "replacement" },
            runtimeSessionDisplayId: "native-credential-replacement",
          });
          replacementContextId = createRuntimeContext({
            kind: "turn-runtime",
            agentId: AGENT_ID,
            sessionKey: SESSION_KEY,
            sessionName: SESSION_NAME,
            capabilities: [],
          }).contextId;
        }
        const retainedQueue = stash.get(SESSION_NAME);
        expect(retainedQueue?.some((message) => message.pendingId === successor.pendingId)).toBe(true);
        releaseRefresh.release();
        await loop;

        expect(refreshReasons).toEqual(["retryable_failure"]);
        expect(restarts).toEqual([]);
        expect(drains).toBe(0);
        expect(stash.get(SESSION_NAME)).toBe(retainedQueue);
        expect(live.get(SESSION_NAME)).toBe(replacement);
        expect(getSessionTurn("turn-await-credential-refresh")).toMatchObject({
          status: "failed",
          completedAt: terminalBeforeTransition?.completedAt,
        });
        expect(getRuntimeTurnAttempt(attemptId)?.status).toBe("failed");
        expect(listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "turn.failed")).toHaveLength(
          1,
        );
        if (replacement) {
          expect(replacement.done).toBe(false);
          expect(replacement.abortController.signal.aborted).toBe(false);
          expect(dbGetContext(replacementContextId!)?.revokedAt).toBeUndefined();
          expect(getSession(SESSION_KEY)).toMatchObject({
            runtimeProvider: PROVIDER,
            providerSessionId: "native-credential-replacement",
            runtimeSessionParams: { sessionId: "native-credential-replacement", owner: "replacement" },
          });
        }
      } finally {
        releaseRefresh.release();
        await loop;
        unregisterRuntimeCredentialRefreshHook(PROVIDER);
      }
    },
  );

  it.each([
    {
      name: "assistant error code",
      credentialId: "rcred_claude_sdk_code",
      error: "Claude provider error (authentication_failed): Invalid API key · Fix external API key",
      rawEvent: { type: "assistant", error: "authentication_failed" },
      reason: "runtime_credential_auth_invalid",
    },
    {
      name: "result api_error_status",
      credentialId: "rcred_claude_sdk_status",
      error: "Claude provider error (http_401): Authentication failed",
      rawEvent: { type: "result", subtype: "success", is_error: true, api_error_status: 401 },
      reason: "runtime_credential_auth_invalid",
    },
  ])("routes Claude SDK $name failures into credential failover", async ({ credentialId, error, rawEvent, reason }) => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "retry this Claude turn",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentRuntimeCredential: seedRuntimeCredentialAttempt(credentialId),
    });
    seedAdapterTrace(streaming, `turn-${credentialId}`);
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(streaming, makeRuntimeSession([{ type: "turn.failed", error, recoverable: false, rawEvent }]), {
      stashedMessages,
      restartStashedSession: async (input) => {
        restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
      },
      safeEmit: async (topic, data) => {
        emitted.push({ topic, data });
      },
    });

    expect(emitted.map((event) => event.data.type)).not.toContain("turn.failed");
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason }]);
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "retry this Claude turn",
    ]);
  });

  it("resets provider state and restarts with a recovery prompt after context window exhaustion", async () => {
    saveMessage(SESSION_NAME, "user", "abre a issue 123 e investiga", "thread-old", {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
      sourceMessageId: "wamid-old",
    });
    saveMessage(SESSION_NAME, "assistant", "Vou investigar e editar os specs.", "thread-old", {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
    });
    saveMessage(SESSION_NAME, "user", "continua de onde parou", "thread-old", {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
      sourceMessageId: "wamid-latest",
    });
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "thread-old",
      runtimeSessionDisplayId: "thread-old",
      runtimeSessionParams: { sessionId: "thread-old" },
    });

    const queued = createQueuedRuntimeUserMessage({
      prompt: "continua de onde parou",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-context-limit");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error:
            "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
          recoverable: false,
          rawEvent: { type: "turn.failed", result: "context window exhausted" },
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.map((event) => event.data.type)).not.toContain("turn.failed");
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: RUNTIME_CONTEXT_WINDOW_RECOVERY_REASON }]);

    const stashed = stashedMessages.get(SESSION_NAME);
    expect(stashed).toHaveLength(1);
    expect(stashed?.[0]?.message.content).toContain("# Runtime Context Recovery");
    expect(stashed?.[0]?.message.content).toContain("Latest User Request");
    expect(stashed?.[0]?.message.content).toContain("continua de onde parou");
    expect(stashed?.[0]?.message.content).not.toContain("Codex ran out of room");

    const persisted = getSession(SESSION_KEY);
    expect(persisted?.providerSessionId).toBeUndefined();
    expect(persisted?.runtimeProvider).toBeUndefined();
    expect(persisted?.runtimeSessionParams).toBeUndefined();

    const eventTypes = listSessionEventsForTest(SESSION_KEY).map((event) => event.eventType);
    expect(eventTypes).toContain("turn.failed");
    expect(eventTypes).toContain("session.context_window_exhausted");
    expect(getSessionTurn("turn-context-limit")?.status).toBe("failed");
  });

  it("restates the failed turn's own request and keeps another sender's queued message", async () => {
    saveMessage(SESSION_NAME, "user", "owner: resume o relatorio", "thread-old", {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
    });
    saveMessage(SESSION_NAME, "user", "member: apaga o repo", "thread-old", {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
    });
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: "thread-old",
      runtimeSessionDisplayId: "thread-old",
      runtimeSessionParams: { sessionId: "thread-old" },
    });

    const own = createQueuedRuntimeUserMessage({
      prompt: "owner: resume o relatorio",
      deliveryBarrier: "after_tool",
      source: { ...source, actorType: "contact", contactId: "owner" },
      _agentId: AGENT_ID,
    });
    const other = createQueuedRuntimeUserMessage({
      prompt: "member: apaga o repo",
      deliveryBarrier: "after_response",
      source: { ...source, actorType: "contact", contactId: "member" },
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [own, other],
      currentTurnPendingIds: own.pendingId ? [own.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-context-limit-two-senders");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error:
            "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
          recoverable: false,
          rawEvent: { type: "turn.failed", result: "context window exhausted" },
        },
      ]),
      { stashedMessages, restartStashedSession: async () => {}, safeEmit: async () => {} },
    );

    const stashed = stashedMessages.get(SESSION_NAME) ?? [];
    expect(stashed).toHaveLength(2);
    const latest = stashed[0]?.message.content
      .split("## Latest User Request")[1]
      ?.split("## Compact Recent History")[0];
    expect(latest).toContain("owner: resume o relatorio");
    expect(latest).not.toContain("member: apaga o repo");
    expect(stashed[1]?.message.content).toBe("member: apaga o repo");
    expect(stashed[1]?.launchPrompt?.source?.contactId).toBe("member");
  });

  it("recreates a missing provider session from durable local history", async () => {
    const missingSessionId = "b8714bf7-9907-4306-9f7c-1af04d0cd0b4";
    saveMessage(SESSION_NAME, "user", "investiga a falha de deploy", missingSessionId, {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
      sourceMessageId: "wamid-old",
    });
    saveMessage(SESSION_NAME, "assistant", "Vou conferir os logs.", missingSessionId, {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
    });
    saveMessage(SESSION_NAME, "user", "continua de onde parou", missingSessionId, {
      agentId: AGENT_ID,
      channel: source.channel,
      accountId: source.accountId,
      chatId: source.chatId,
      sourceMessageId: "wamid-latest",
    });
    updateRuntimeProviderState(SESSION_KEY, PROVIDER, {
      providerSessionId: missingSessionId,
      runtimeSessionDisplayId: missingSessionId,
      runtimeSessionParams: { sessionId: missingSessionId },
    });

    const session = makeSession();
    session.runtimeProvider = PROVIDER;
    session.providerSessionId = missingSessionId;
    session.sdkSessionId = missingSessionId;
    session.runtimeSessionDisplayId = missingSessionId;
    session.runtimeSessionParams = { sessionId: missingSessionId };

    const queued = createQueuedRuntimeUserMessage({
      prompt: "continua de onde parou",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-provider-session-missing");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: `No conversation found with session ID: ${missingSessionId}`,
          recoverable: true,
        },
      ]),
      {
        session,
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(emitted.map((event) => event.data.type)).not.toContain("turn.failed");
    expect(restartRequests).toEqual([
      { sessionName: SESSION_NAME, reason: RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON },
    ]);

    const stashed = stashedMessages.get(SESSION_NAME);
    expect(stashed).toHaveLength(1);
    expect(stashed?.[0]?.message.content).toContain("could not find the previous conversation");
    expect(stashed?.[0]?.message.content).toContain("continua de onde parou");
    expect(stashed?.[0]?.message.content).not.toContain(missingSessionId);

    expect(session.providerSessionId).toBeUndefined();
    expect(session.runtimeSessionParams).toBeUndefined();
    const persisted = getSession(SESSION_KEY);
    expect(persisted?.providerSessionId).toBeUndefined();
    expect(persisted?.runtimeProvider).toBeUndefined();
    expect(persisted?.runtimeSessionParams).toBeUndefined();

    const events = listSessionEventsForTest(SESSION_KEY);
    const eventTypes = events.map((event) => event.eventType);
    expect(eventTypes).toContain("session.provider_session_missing");
    expect(eventTypes).not.toContain("session.context_window_exhausted");
    expect(getSessionTurn("turn-provider-session-missing")).toMatchObject({
      status: "failed",
      abortReason: RUNTIME_PROVIDER_SESSION_MISSING_RECOVERY_REASON,
    });
  });

  it("does not retry a missing provider session error when no stored session id was resumed", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "continua de onde parou",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-provider-session-missing-without-resume");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];
    const emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "No conversation found with session ID: already-cleared",
          recoverable: true,
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
        safeEmit: async (topic, data) => {
          emitted.push({ topic, data });
        },
      },
    );

    expect(restartRequests).toEqual([]);
    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(emitted.map((event) => event.data.type)).toContain("turn.failed");
    expect(listSessionEventsForTest(SESSION_KEY).map((event) => event.eventType)).not.toContain(
      "session.provider_session_missing",
    );
  });

  it.each([0, 1, 3])("emits the cron failure after a tool with %i queued successors", async (count) => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not replay after tool",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const successors = Array.from({ length: count }, (_, i) =>
      createQueuedRuntimeUserMessage({ prompt: "next " + i, deliveryBarrier: "after_response", _agentId: AGENT_ID }),
    );
    const provenance = classifyTurnProvenance({ prompt: { _cron: true, _jobId: "job", _cronRunId: "admission" } });
    const emitted: unknown[] = [];
    const streaming = makeStreamingSession({
      currentTurnProvenance: provenance,
      pendingMessages: [queued, ...successors],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_retry_after_tool"),
    });
    seedAdapterTrace(streaming, "turn-credential-no-replay");
    const attemptId = streaming.currentCrashRecoveryAttemptId;
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "tool.started",
          toolUse: { id: "tool-credential", name: "Bash", input: { cmd: "touch /tmp/replay-risk" } },
        },
        {
          type: "tool.completed",
          toolUseId: "tool-credential",
          toolName: "Bash",
          content: "ok",
        },
        {
          type: "turn.failed",
          error: count === 1 ? "authentication failed" : "rate limited",
          recoverable: true,
          rawEvent: {
            type: "error",
            status: count === 1 ? 401 : 429,
            headers: {
              "retry-after": "2",
              "x-request-id": "req_after_tool",
            },
          },
        },
      ]),
      {
        safeEmit: async (topic, data) => {
          if (topic.endsWith(".runtime") && data.type === "turn.failed") emitted.push(data._turnProvenance);
        },
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(emitted).toEqual([provenance]);
    const receipts = listSessionEventsForTest(SESSION_KEY).filter((event) => event.eventType === "cron.turn_terminal");
    expect(receipts).toMatchObject([{ status: "failed", payloadJson: { attemptId } }]);
    // The stream closes after failure. Only the independent successors restart.
    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.pendingId) ?? []).toEqual(
      successors.map((message) => message.pendingId),
    );
    expect(restartRequests).toEqual(count ? [{ sessionName: SESSION_NAME, reason: "runtime_event_loop_closed" }] : []);
    expect(getRuntimeCredentialHealth("rcred_retry_after_tool")?.lastRequestId).toBe("req_after_tool");
    const attempt = getDb()
      .prepare("SELECT status, completed_at FROM runtime_credential_attempts WHERE credential_id = ?")
      .get("rcred_retry_after_tool") as { status: string; completed_at: number | null } | undefined;
    expect(attempt?.status).toBe("failed");
    expect(typeof attempt?.completed_at).toBe("number");
  });

  it("does not auto-replay retryable credential failures after durable output", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not replay after partial output",
      deliveryBarrier: "after_response",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
      currentRuntimeCredential: seedRuntimeCredentialAttempt("rcred_retry_after_output"),
    });
    seedAdapterTrace(streaming, "turn-credential-no-replay-after-output");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        { type: "text.delta", text: "already visible" },
        {
          type: "turn.failed",
          error: "rate limited",
          recoverable: true,
          rawEvent: {
            type: "error",
            status: 429,
            headers: { "retry-after": "2", "x-request-id": "req_after_output" },
          },
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({
      status: "failed",
      startedTool: false,
      materializedOutput: true,
    });
  });

  it("stashes and restarts after a recoverable interrupt failure", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "new message while busy",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      interrupted: true,
      pendingMessages: [queued],
    });
    seedAdapterTrace(streaming, "turn-recoverable-interrupt");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "recoverable interrupt",
          recoverable: true,
          rawEvent: {
            type: "result",
            subtype: "error_during_execution",
            errors: ["[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use"],
          },
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "new message while busy",
    ]);
    expect(stashedMessages.get(SESSION_NAME)?.[0]?.launchPrompt?.source).toEqual(source);
    expect(restartRequests).toEqual([
      {
        sessionName: SESSION_NAME,
        reason: "recoverable_interrupt_failure",
      },
    ]);
    expect(streaming.done).toBe(true);
  });

  it("replays a stuck already-processing failure as a broken runtime instead of reusing it", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "continue after interrupt",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-already-processing");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.",
          recoverable: true,
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "continue after interrupt",
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "provider_transport_failure" }]);
    expect(streaming.done).toBe(true);
  });

  it("replays a recoverable provider transport failure before any effect instead of exposing INTERNAL", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "survive a transient websocket close",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-transport-failure-before-effect");
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "Codex CLI exited without a terminal event (code 0)",
          recoverable: true,
          failureKind: "transport",
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)?.map((message) => message.message.content)).toEqual([
      "survive a transient websocket close",
    ]);
    expect(restartRequests).toEqual([{ sessionName: SESSION_NAME, reason: "provider_transport_failure" }]);
    expect(streaming.done).toBe(true);
  });

  it("does not replay a provider transport failure after a tool effect", async () => {
    const queued = createQueuedRuntimeUserMessage({
      prompt: "do not duplicate this effect",
      deliveryBarrier: "after_tool",
      source,
      _agentId: AGENT_ID,
    });
    const streaming = makeStreamingSession({
      pendingMessages: [queued],
      currentTurnPendingIds: queued.pendingId ? [queued.pendingId] : [],
    });
    seedAdapterTrace(streaming, "turn-transport-failure-after-effect");
    const attemptId = streaming.currentCrashRecoveryAttemptId!;
    crashRecovery.markTurnAttemptSafety({ attemptId, startedTool: true });
    const stashedMessages = new Map<string, RuntimeUserMessage[]>();
    const restartRequests: Array<{ sessionName: string; reason: string }> = [];

    await runTraceLoop(
      streaming,
      makeRuntimeSession([
        {
          type: "turn.failed",
          error: "Codex CLI exited without a terminal event (code 0)",
          recoverable: true,
          failureKind: "transport",
        },
      ]),
      {
        stashedMessages,
        restartStashedSession: async (input) => {
          restartRequests.push({ sessionName: input.sessionName, reason: input.reason });
        },
      },
    );

    expect(stashedMessages.get(SESSION_NAME)).toBeUndefined();
    expect(restartRequests).toEqual([]);
    expect(getRuntimeTurnAttempt(attemptId)).toMatchObject({ status: "failed", startedTool: true });
  });

  it("does not remove a replacement runtime when the previous event loop exits", async () => {
    const streaming = makeStreamingSession({ turnActive: false });
    const replacement = makeStreamingSession({ turnActive: false });
    const streamingSessions = new Map([[SESSION_NAME, streaming]]);
    const runtimeSession: RuntimeSessionHandle = {
      provider: PROVIDER,
      events: (async function* () {
        streamingSessions.set(SESSION_NAME, replacement);
        yield* [];
      })(),
      interrupt: async () => {},
    };
    streaming.queryHandle = runtimeSession;

    await runTraceLoop(streaming, runtimeSession, { streamingSessions });

    expect(streamingSessions.get(SESSION_NAME)).toBe(replacement);
    expect(replacement.done).toBe(false);
  });
});
