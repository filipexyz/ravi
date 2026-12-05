import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { configStore } from "../config-store.js";
import * as pricing from "../costs/pricing-catalog.js";
import { nats } from "../nats.js";
import { dbCreateAgent, getDb } from "../router/router-db.js";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
import { buildSessionCloneSeedTurn } from "../sessions/clone-seed-turn.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { createQueuedRuntimeUserMessage, shouldInterruptRuntimeForIncoming } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import type { RuntimeProviderId } from "./types.js";

/**
 * 05/12 incident (session `nba-console`, a clone of `main`): the clone's seed turn was thinking when the
 * person's first message arrived. The dispatcher interrupted it; Claude Code answered
 * `error_during_execution`, the runtime restarted, re-ran the seed first, and at the seed's first tool the
 * message interrupted it again: two restarts, 2 min 28 s before the message became a turn.
 *
 * A clone's seed on Claude Code is no longer cut by an ordinary message; the message waits for the seed's
 * end. Every other case is the dev behavior, each one a line below (the reproductions of the 7e26d37 review).
 */

let stateDir: string | null = null;
const cleanups: Array<() => void> = [];
const SESSION_KEY = "agent:agent-a:slack:local:group:C123";
const SESSION_NAME = "nba-console";
const source = { channel: "slack", accountId: "local", instanceId: "local", chatId: "C123" };

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-clone-seed-interrupt-");
  dbCreateAgent({ id: "agent-a", name: "Agent A", cwd: stateDir, provider: "claude", model: "test-model" });
  // Another test file in the same process may have cached a config without this agent.
  configStore.refresh();
  getOrCreateSession(SESSION_KEY, "agent-a", stateDir, {
    name: SESSION_NAME,
    channel: "slack",
    accountId: "local",
    chatType: "group",
    lastChannel: "slack",
    lastAccountId: "local",
    lastTo: "C123",
  });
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

function seedPrompt(): RuntimeLaunchPrompt {
  return {
    ...(buildSessionCloneSeedTurn({
      agentId: "agent-a",
      sessionKey: SESSION_KEY,
      sessionName: SESSION_NAME,
      prompt: "[System] Inform: esta sessão é um clone de main",
      source,
      requestedBy: { type: "automation", id: "chat-command:contact:c-luis" },
    }) as unknown as RuntimeLaunchPrompt),
    _agentId: "agent-a",
  };
}

const ordinaryTurnPrompt: RuntimeLaunchPrompt = {
  prompt: "faz o relatório",
  source,
  _agentId: "agent-a",
  deliveryBarrier: "after_tool",
};

type TurnShape = { turn?: "seed" | "ordinary"; provider?: RuntimeProviderId } & Partial<RuntimeHostStreamingSession>;

function runningTurn(shape: TurnShape = {}) {
  const { turn = "seed", provider = "claude", ...overrides } = shape;
  const interrupts: number[] = [];
  const streaming: RuntimeHostStreamingSession = {
    sessionKey: SESSION_KEY,
    agentId: "agent-a",
    queryHandle: {
      provider,
      events: (async function* () {})(),
      async interrupt() {
        interrupts.push(Date.now());
      },
    },
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [createQueuedRuntimeUserMessage(turn === "seed" ? seedPrompt() : ordinaryTurnPrompt)],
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
    // The provider took the turn (it was thinking).
    currentTurnProviderAcknowledged: true,
    ...overrides,
  };
  streaming.currentTurnPendingIds = streaming.pendingMessages.map((message) => message.pendingId!).filter(Boolean);
  return { streaming, interrupts };
}

function newDispatcher() {
  return new RuntimeSessionDispatcher({
    instanceId: "clone-seed-interrupt-test",
    maxConcurrentSessions: 4,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test-model",
    crashRecovery: { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator,
  });
}

function dispatchEvents(eventType: string): Array<Record<string, unknown>> {
  return (
    getDb()
      .prepare(
        "SELECT payload_json FROM session_events WHERE (session_key = ? OR session_name = ?) AND event_type = ? ORDER BY id",
      )
      .all(SESSION_KEY, SESSION_NAME, eventType) as Array<{ payload_json: string }>
  ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);
}

/** A message from the person reaches the running turn through the dispatcher's real live-session path. */
async function personMessage(shape: TurnShape = {}, text = "e aí, como está o console da NBA?") {
  const session = resolveSession(SESSION_KEY)!;
  const dispatcher = newDispatcher();
  const live = runningTurn(shape);
  dispatcher.streamingSessions.set(session.name!, live.streaming);
  await dispatcher.handlePromptImmediate(session.name!, {
    prompt: text,
    source,
    _agentId: "agent-a",
    deliveryBarrier: "after_tool",
  });
  return live;
}

function expectQueuedBehindSeed(live: { streaming: RuntimeHostStreamingSession; interrupts: number[] }) {
  expect(live.interrupts).toEqual([]);
  expect(live.streaming.interrupted).toBe(false);
  expect(live.streaming.currentTurnSuperseded).not.toBe(true);
  expect(live.streaming.pendingMessages).toHaveLength(2);
  expect(dispatchEvents("dispatch.interrupt_requested")).toEqual([]);
  expect(dispatchEvents("dispatch.queued_busy").map((event) => event.reason)).toEqual(["clone_seed_turn"]);
}

function expectInterruptedAsDev(live: { interrupts: number[] }) {
  expect(live.interrupts).toHaveLength(1);
  expect(dispatchEvents("dispatch.interrupt_requested").map((event) => event.reason)).toEqual(["response"]);
}

describe("nba-console: the person's message while the clone's seed runs on Claude", () => {
  it("waits for the seed while it thinks (no cut, no restart, no re-run of the seed)", async () => {
    expectQueuedBehindSeed(await personMessage());
  });

  it("keeps waiting after the seed started a tool (the second cut of 05/12 does not happen)", async () => {
    expectQueuedBehindSeed(await personMessage({ currentTurnToolStarted: true }));
  });

  it("is not released at the seed's tool barrier either", () => {
    const { streaming } = runningTurn({ currentTurnToolStarted: true });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool")).toEqual({
      interrupt: false,
      reason: "clone_seed_turn",
    });
  });
});

describe("every other case interrupts exactly as dev (review 7e26d37 reproductions)", () => {
  it("B1: a person's 'pare' on an ordinary Claude turn that is only thinking cuts it", async () => {
    expectInterruptedAsDev(await personMessage({ turn: "ordinary" }, "pare"));
  });

  it("B1: an explicit stop (immediate_interrupt) cuts the seed at once", () => {
    const { streaming } = runningTurn();
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "immediate_interrupt")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("B2: an ordinary Claude turn whose tool completed without a start event is cut", async () => {
    expectInterruptedAsDev(await personMessage({ turn: "ordinary", currentTurnToolStarted: false }));
  });

  it("B3: a seed still waiting on a capacity retry is superseded", () => {
    const { streaming } = runningTurn({
      pendingCapacityRetry: { notBefore: Date.now() + 5_000 } as RuntimeHostStreamingSession["pendingCapacityRetry"],
    });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("B4: a Grok seed is cut (only Claude changes)", () => {
    const { streaming } = runningTurn({ provider: "grok" as RuntimeProviderId });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("a Codex or Pi seed is cut (provider_event_only)", () => {
    const { streaming } = runningTurn({ provider: "codex", toolEffectFence: "provider_event_only" });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("a Claude seed without host-fenced tools is cut (its interrupt is not the restart path)", () => {
    const { streaming } = runningTurn({ toolEffectFence: "provider_event_only" });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("a seed the provider has not taken yet is superseded (its input travels with the message)", () => {
    const { streaming } = runningTurn({ currentTurnProviderAcknowledged: false });
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("a turn mixing the seed with another message is cut", () => {
    const { streaming } = runningTurn();
    streaming.pendingMessages.push(createQueuedRuntimeUserMessage(ordinaryTurnPrompt));
    streaming.currentTurnPendingIds = streaming.pendingMessages.map((message) => message.pendingId!);
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });

  it("a bootstrap that only claims to be a seed (missing context) is cut", () => {
    const { streaming } = runningTurn({ turn: "ordinary" });
    const forged = createQueuedRuntimeUserMessage({
      ...seedPrompt(),
      _turnOrigin: {
        ...seedPrompt()._turnOrigin!,
        callerContextId: "ctx_missing",
      } as RuntimeLaunchPrompt["_turnOrigin"],
    });
    streaming.pendingMessages = [forged];
    streaming.currentTurnPendingIds = [forged.pendingId!];
    expect(shouldInterruptRuntimeForIncoming(SESSION_NAME, streaming, "after_tool").interrupt).toBe(true);
  });
});
