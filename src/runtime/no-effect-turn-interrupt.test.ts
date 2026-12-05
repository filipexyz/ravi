import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { configStore } from "../config-store.js";
import * as pricing from "../costs/pricing-catalog.js";
import { nats } from "../nats.js";
import { dbCreateAgent, getDb } from "../router/router-db.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage, shouldInterruptRuntimeForIncoming } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";

/**
 * 05/12 incident (session `nba-console`, a clone of `main`): the clone's seed turn was thinking (no tool, no
 * output) when the person's first message arrived. The dispatcher interrupted it; Claude Code answered
 * `error_during_execution`, the runtime restarted, re-ran the seed first (a superseded turn with no effect is
 * kept) and the message waited behind it, then interrupted it again at its first tool: two restarts and
 * 2 min 25 s before the message became a turn. A turn with no effect yet is no longer interrupted for a newer
 * message; it reaches its first tool or its end, and the message follows without the restart.
 */

let stateDir: string | null = null;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-no-effect-turn-");
  dbCreateAgent({ id: "agent-a", name: "Agent A", cwd: stateDir, provider: "claude", model: "test-model" });
  // Another test file in the same process may have cached a config without this agent.
  configStore.refresh();
  const emit = spyOn(nats, "emit").mockImplementation(async () => {});
  const prewarm = spyOn(pricing, "prewarmPricingCatalog").mockImplementation(() => {});
  cleanups.push(
    () => emit.mockRestore(),
    () => prewarm.mockRestore(),
  );
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const source = { channel: "slack", accountId: "local", instanceId: "local", chatId: "C123" };

function liveTurn(overrides: Partial<RuntimeHostStreamingSession> = {}) {
  const interrupts: number[] = [];
  const streaming: RuntimeHostStreamingSession = {
    sessionKey: "agent:agent-a:slack:local:group:C123",
    agentId: "agent-a",
    queryHandle: {
      provider: "claude",
      events: (async function* () {})(),
      async interrupt() {
        interrupts.push(Date.now());
      },
    },
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [
      createQueuedRuntimeUserMessage({
        prompt: "[System] Inform: esta sessão é um clone",
        source,
        _agentId: "agent-a",
        deliveryBarrier: "after_response",
      }),
    ],
    currentSource: source,
    currentModel: "test-model",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: true,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: "active",
    // claude + ravi-host permissions, as resolveRuntimeToolEffectFence gives in production.
    toolEffectFence: "host_write_ahead",
    ...overrides,
  };
  streaming.currentTurnPendingIds = streaming.pendingMessages.map((message) => message.pendingId!).filter(Boolean);
  return { streaming, interrupts };
}

function newDispatcher() {
  return new RuntimeSessionDispatcher({
    instanceId: "no-effect-turn-test",
    maxConcurrentSessions: 4,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test-model",
    crashRecovery: { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator,
  });
}

function dispatchEvents(sessionKey: string, eventType: string): Array<Record<string, unknown>> {
  return (
    getDb()
      .prepare(
        "SELECT payload_json FROM session_events WHERE (session_key = ? OR session_name = 'nba-console') AND event_type = ? ORDER BY id",
      )
      .all(sessionKey, eventType) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
}

async function personMessageOnLiveTurn(overrides: Partial<RuntimeHostStreamingSession> = {}) {
  const sessionKey = "agent:agent-a:slack:local:group:C123";
  getOrCreateSession(sessionKey, "agent-a", stateDir!, {
    name: "nba-console",
    channel: "slack",
    accountId: "local",
    chatType: "group",
    lastChannel: "slack",
    lastAccountId: "local",
    lastTo: "C123",
  });
  const session = resolveSession(sessionKey)!;
  const dispatcher = newDispatcher();
  const live = liveTurn(overrides);
  dispatcher.streamingSessions.set(session.name!, live.streaming);
  await dispatcher.handlePromptImmediate(session.name!, {
    prompt: "e aí, como está o console da NBA?",
    source,
    _agentId: "agent-a",
    deliveryBarrier: "after_tool",
  });
  return { sessionKey, ...live };
}

describe("a person's message while a Claude turn has had no effect yet", () => {
  it("queues behind the turn instead of interrupting it (no restart, no re-run of the turn)", async () => {
    const f = await personMessageOnLiveTurn();

    expect(f.interrupts).toEqual([]);
    expect(f.streaming.interrupted).toBe(false);
    expect(f.streaming.currentTurnSuperseded).not.toBe(true);
    expect(f.streaming.pendingMessages).toHaveLength(2);
    expect(dispatchEvents(f.sessionKey, "dispatch.interrupt_requested")).toEqual([]);
    expect(dispatchEvents(f.sessionKey, "dispatch.queued_busy").map((event) => event.reason)).toEqual([
      "no_effect_turn",
    ]);
  });

  it("interrupts as before once the turn started a tool (the turn is cut, not re-run)", async () => {
    const f = await personMessageOnLiveTurn({ currentTurnToolStarted: true });

    expect(f.interrupts).toHaveLength(1);
    expect(dispatchEvents(f.sessionKey, "dispatch.interrupt_requested").map((event) => event.reason)).toEqual([
      "response",
    ]);
  });

  it("interrupts as before once the turn materialized output", async () => {
    const f = await personMessageOnLiveTurn({ currentTurnMaterializedOutput: true });

    expect(f.interrupts).toHaveLength(1);
    expect(dispatchEvents(f.sessionKey, "dispatch.interrupt_requested").map((event) => event.reason)).toEqual([
      "response",
    ]);
  });

  it("interrupts as before on a provider whose interrupt does not restart the runtime (Codex, Pi)", async () => {
    const f = await personMessageOnLiveTurn({ toolEffectFence: "provider_event_only" });

    expect(f.interrupts).toHaveLength(1);
    expect(dispatchEvents(f.sessionKey, "dispatch.interrupt_requested").map((event) => event.reason)).toEqual([
      "response",
    ]);
  });
});

describe("shouldInterruptRuntimeForIncoming on a turn with no effect yet", () => {
  it("still lets an explicit stop cut it at once", () => {
    const { streaming } = liveTurn();
    expect(shouldInterruptRuntimeForIncoming("nba-console", streaming, "immediate_interrupt")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("holds an ordinary message", () => {
    const { streaming } = liveTurn();
    expect(shouldInterruptRuntimeForIncoming("nba-console", streaming, "after_tool")).toEqual({
      interrupt: false,
      reason: "no_effect_turn",
    });
  });

  it("cuts the turn after its input was mutated (the turn is no longer re-run)", () => {
    const { streaming } = liveTurn({ currentTurnInputMutated: true });
    expect(shouldInterruptRuntimeForIncoming("nba-console", streaming, "after_tool").interrupt).toBe(true);
  });
});

describe("the event loop marks a turn's first output in memory", () => {
  it("sets currentTurnMaterializedOutput on the first text delta, so a later message cuts the turn", async () => {
    const { runRuntimeEventLoop } = await import("./host-event-loop.js");
    const { dbGetAgent } = await import("../router/router-db.js");
    const sessionKey = "agent:agent-a:slack:local:group:C123";
    getOrCreateSession(sessionKey, "agent-a", stateDir!, {
      name: "nba-console",
      channel: "slack",
      accountId: "local",
      chatType: "group",
      lastChannel: "slack",
      lastAccountId: "local",
      lastTo: "C123",
    });
    const session = resolveSession(sessionKey)!;
    const dispatcher = newDispatcher();
    const { streaming } = liveTurn();
    dispatcher.streamingSessions.set(session.name!, streaming);
    const runtimeSession = {
      provider: "claude" as const,
      events: (async function* () {
        yield { type: "text.delta" as const, text: "oi" };
        yield {
          type: "turn.complete" as const,
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheCreationTokens: 0 },
        };
      })(),
      async interrupt() {},
    };
    streaming.queryHandle = runtimeSession;
    expect(streaming.currentTurnMaterializedOutput).not.toBe(true);
    expect(shouldInterruptRuntimeForIncoming(session.name!, streaming, "after_tool").interrupt).toBe(false);

    let markedBeforeTerminal = false;
    await runRuntimeEventLoop({
      runId: "run-materialized",
      sessionName: session.name!,
      session,
      agent: dbGetAgent("agent-a")!,
      streaming,
      runtimeSession,
      runtimeCapabilities: {
        runtimeControl: { supported: false, operations: [] },
        dynamicTools: { mode: "none" },
        execution: { mode: "sdk" },
        sessionState: { mode: "provider-session-id" },
        usage: { semantics: "terminal-event" },
        tools: { permissionMode: "ravi-host", accessRequirement: "tool_and_executable", supportsParallelCalls: false },
        systemPrompt: { mode: "append" },
        terminalEvents: { guarantee: "adapter" },
        skillVisibility: { availability: "none", loadedState: "none" },
        supportsSessionResume: false,
        supportsSessionFork: false,
        supportsPartialText: true,
        supportsToolHooks: false,
        supportsHostSessionHooks: false,
        supportsPlugins: false,
        supportsMcpServers: false,
        supportsRemoteSpawn: false,
      },
      model: "test-model",
      instanceId: "no-effect-turn-test",
      defaultRuntimeProviderId: "claude",
      streamingSessions: dispatcher.streamingSessions,
      stashedMessages: dispatcher.stashedMessages,
      safeEmit: async () => {},
      restartStashedSession: async () => {},
      drainPendingStarts() {},
    } as Parameters<typeof runRuntimeEventLoop>[0]).catch(() => {});
    markedBeforeTerminal = streaming.currentTurnMaterializedOutput === true;

    expect(markedBeforeTerminal).toBe(true);
  });
});
