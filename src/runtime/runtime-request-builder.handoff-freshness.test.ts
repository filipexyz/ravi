/**
 * A reminder or report that waited in the queue, through the real turn start: the turn input says, read
 * at that moment, which of the handoffs it cites already closed.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { acknowledgeHandoffById, declareHandoff } from "../handoffs/service.js";
import { type AgentConfig } from "../router/index.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildRuntimeStartRequest, resolveRuntimePromptSource } from "./runtime-request-builder.js";
import type { RuntimeCapabilities, RuntimeSessionHandle } from "./types.js";

const AGENT_ID = "main";
const PROVIDER_ID = "trace-provider";
const MODEL = "trace-model";
const PARENT = `agent:${AGENT_ID}:main`;
const CHILD = `agent:${AGENT_ID}:thread-a`;

const capabilities: RuntimeCapabilities = {
  runtimeControl: { supported: false, operations: [] },
  dynamicTools: { mode: "none" },
  execution: { mode: "sdk" },
  sessionState: { mode: "provider-session-id" },
  usage: { semantics: "terminal-event" },
  tools: { permissionMode: "ravi-host", accessRequirement: "tool_and_executable", supportsParallelCalls: false },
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

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-runtime-request-handoff-freshness-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function emptyRuntimeSession(): RuntimeSessionHandle {
  return { provider: PROVIDER_ID, events: (async function* () {})(), interrupt: async () => {} };
}

/** Starts the parent's turn the way the host does and returns the text handed to the provider. */
async function firstTurnInput(prompt: RuntimeLaunchPrompt): Promise<string> {
  const session = resolveSession(PARENT);
  if (!session) throw new Error("expected the parent session to exist");
  const resolvedSource = resolveRuntimePromptSource(prompt, session);
  const streaming: RuntimeHostStreamingSession = {
    sessionKey: PARENT,
    agentId: AGENT_ID,
    queryHandle: emptyRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [createQueuedRuntimeUserMessage(prompt)],
    currentSource: resolvedSource,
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
    traceRunId: "run-handoff-freshness",
  };
  let attempt = 0;
  const agent: AgentConfig = { id: AGENT_ID, cwd: stateDir!, provider: PROVIDER_ID, settingSources: ["project"] };
  const { runtimeRequest } = await buildRuntimeStartRequest({
    runId: "run-handoff-freshness",
    sessionName: "main",
    prompt,
    session,
    agent,
    runtimeProviderId: PROVIDER_ID,
    runtimeProvider: {
      id: PROVIDER_ID,
      getCapabilities: () => capabilities,
      startSession: () => emptyRuntimeSession(),
    },
    runtimeCapabilities: capabilities,
    sessionCwd: stateDir!,
    dbSessionKey: PARENT,
    model: MODEL,
    runtimeResolution: {
      options: { model: MODEL },
      sources: { model: "agent_default", effort: null, thinking: null },
      hasTaskRuntimeContext: false,
    },
    storedRuntimeSessionParams: undefined,
    canResumeStoredSession: false,
    resolvedSource,
    streamingSession: streaming,
    stashedMessages: new Map(),
    defaultRuntimeProviderId: "claude",
    crashRecovery: {
      startTurnAttempt: () => ({ attemptId: `attempt-handoff-freshness-${++attempt}` }),
      markTurnAttemptSafety: () => undefined,
    } as unknown as RuntimeCrashRecoveryCoordinator,
  });
  const first = await runtimeRequest.prompt.next();
  streaming.done = true;
  await runtimeRequest.prompt.return(undefined);
  if (first.done) throw new Error("expected a turn");
  return String(first.value.message.content);
}

describe("a queued message that cites handoffs, at the start of the turn that reads it", () => {
  beforeEach(() => {
    getOrCreateSession(PARENT, AGENT_ID, stateDir!, { name: "main" });
    getOrCreateSession(CHILD, AGENT_ID, stateDir!, { name: "thread-a" });
  });

  it("says which cited waits closed while it waited, above the message", async () => {
    const wait = await declareHandoff({ childSessionKey: CHILD, parentSessionKey: PARENT, kind: "merge" });
    const reminder = `[System] Inform: thread-a espera por você há mais de 15 min.\n- thread-a espera merge há 16 min [${wait.id}]`;
    // Written while the wait was open, read after the parent closed it (30/11: acks at 23:10, reminder at 23:15).
    await acknowledgeHandoffById(wait.id, "1121 mergeada em dev");
    const input = await firstTurnInput({ prompt: reminder });
    expect(input).toContain(`${wait.id} já fechou`);
    expect(input).toContain("1121 mergeada em dev");
    expect(input.indexOf("Estado lido agora")).toBeLessThan(input.indexOf("espera por você"));
  });

  it("adds nothing while every cited wait is still open", async () => {
    const wait = await declareHandoff({ childSessionKey: CHILD, parentSessionKey: PARENT, kind: "merge" });
    const input = await firstTurnInput({ prompt: `- thread-a espera merge há 16 min [${wait.id}]` });
    expect(input).not.toContain("Estado lido agora");
  });
});
