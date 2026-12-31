/**
 * A credential whose secret Ravi keeps on this host only (`ravi-secret`, remoteForward=false), through the real
 * turn start: a local agent's provider gets the key in its environment, read from the store with no daemon restart;
 * an agent whose provider runs on another host (SSH or a NATS worker) is refused before anything is sent.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import type { AgentConfig } from "../router/index.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createRuntimeCredential } from "./credential-store.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildRuntimeStartRequest, resolveRuntimePromptSource } from "./runtime-request-builder.js";
import { runtimeSecretConnection, writeRuntimeSecret } from "./runtime-secret-store.js";
import type { RuntimeCapabilities, RuntimeSessionHandle } from "./types.js";

const AGENT_ID = "main";
const PROVIDER_ID = "trace-provider";
const MODEL = "trace-model";
const SECRET = "sk-ant-api03-local-only-secret-value";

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
  supportsRemoteSpawn: true,
};

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-runtime-request-local-secret-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function emptyRuntimeSession(): RuntimeSessionHandle {
  return { provider: PROVIDER_ID, events: (async function* () {})(), interrupt: async () => {} };
}

/** A credential bound only to the runtime secret store, the way `runtime providers claude configure` makes one. */
function localOnlyCredential(): string {
  const id = "rcred_local_only";
  const secretRef = writeRuntimeSecret(runtimeSecretConnection(PROVIDER_ID, id), SECRET);
  createRuntimeCredential({
    id,
    label: "local-only-key",
    runtimeProvider: PROVIDER_ID,
    authMethod: "api-key",
    sourceKind: "ravi-secret",
    agentAllowlist: [AGENT_ID],
    bindings: [
      {
        sourceKind: "ravi-secret",
        targetKind: "env",
        targetName: "ANTHROPIC_API_KEY",
        secretRef,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  return id;
}

async function startTurn(remote: string | undefined) {
  const sessionKey = `agent:${AGENT_ID}:local-secret`;
  getOrCreateSession(sessionKey, AGENT_ID, stateDir!, { name: sessionKey });
  const session = resolveSession(sessionKey);
  if (!session) throw new Error("expected the session to exist");
  const prompt: RuntimeLaunchPrompt = { prompt: "hello" };
  const resolvedSource = resolveRuntimePromptSource(prompt, session);
  const streaming: RuntimeHostStreamingSession = {
    sessionKey,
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
    traceRunId: "run-local-secret",
  };
  let attempt = 0;
  const agent: AgentConfig = {
    id: AGENT_ID,
    cwd: stateDir!,
    provider: PROVIDER_ID,
    settingSources: ["project"],
    ...(remote ? { remote } : {}),
  };
  const { runtimeRequest } = await buildRuntimeStartRequest({
    runId: "run-local-secret",
    sessionName: sessionKey,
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
    dbSessionKey: sessionKey,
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
      startTurnAttempt: () => ({ attemptId: `attempt-local-secret-${++attempt}` }),
      markTurnAttemptSafety: () => undefined,
    } as unknown as RuntimeCrashRecoveryCoordinator,
  });
  return { runtimeRequest, streaming };
}

function attemptStatuses(credentialId: string): string[] {
  return (
    getDb()
      .prepare("SELECT status FROM runtime_credential_attempts WHERE credential_id = ? ORDER BY started_at")
      .all(credentialId) as Array<{ status: string }>
  ).map((row) => row.status);
}

describe("a credential kept on this host only, at the start of a turn", () => {
  it("gives a local agent's provider the key, read from the store with no env and no restart", async () => {
    localOnlyCredential();
    delete process.env.ANTHROPIC_API_KEY;
    const { runtimeRequest, streaming } = await startTurn(undefined);
    expect(runtimeRequest.env?.ANTHROPIC_API_KEY).toBe(SECRET);
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
    streaming.done = true;
    await runtimeRequest.prompt.return(undefined);
  });

  for (const remote of ["operator@remote-host", "worker:remote-worker"]) {
    it(`refuses a provider on another host (${remote}) before anything is sent, and releases the attempt`, async () => {
      const id = localOnlyCredential();
      let thrown: unknown;
      try {
        await startTurn(remote);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toContain("on this host only");
      expect(message).toContain("ANTHROPIC_API_KEY");
      expect(message).not.toContain(SECRET);
      expect(attemptStatuses(id)).toEqual(["abandoned"]);
    });
  }
});
