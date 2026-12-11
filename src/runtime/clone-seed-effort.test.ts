import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { configStore } from "../config-store.js";
import * as pricing from "../costs/pricing-catalog.js";
import { nats } from "../nats.js";
import { dbCreateAgent } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { buildSessionCloneSeedTurn } from "../sessions/clone-seed-turn.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { createRuntimeContext } from "./context-registry.js";
import {
  CLONE_SEED_TURN_EFFORT,
  createQueuedRuntimeUserMessage,
  createRuntimeMessageGenerator,
} from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { buildChannelTurnOrigin } from "./turn-origin.js";
import type { RuntimeProviderId } from "./types.js";

/**
 * 05/12 (`nba-console`): the seed of a cloned session, whose only job is to read the copied history and answer
 * one short line, ran at the session's effort (xhigh, max thinking on Claude) and spent minutes thinking.
 * The seed turn now runs at low effort; every other turn keeps the session's effort.
 */

let stateDir: string | null = null;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-clone-seed-effort-");
  dbCreateAgent({ id: "agent-a", name: "Agent A", cwd: stateDir, provider: "claude", model: "test-model" });
  configStore.refresh();
  getOrCreateSession("agent:agent-a:slack:local:group:C123", "agent-a", stateDir, {
    name: "nba-console",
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

const source = { channel: "slack", accountId: "local", chatId: "C123" };

function idleSession(
  prompts: RuntimeLaunchPrompt[],
  provider: RuntimeProviderId = "claude",
): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:agent-a:slack:local:group:C123",
    agentId: "agent-a",
    queryHandle: { provider, events: (async function* () {})(), async interrupt() {} },
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: prompts.map((prompt) => createQueuedRuntimeUserMessage(prompt)),
    currentSource: source,
    currentModel: "test-model",
    currentEffort: "xhigh",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    agentMode: "active",
    toolEffectFence: "host_write_ahead",
  };
}

async function firstTurnEffort(
  prompts: RuntimeLaunchPrompt[],
  provider: RuntimeProviderId = "claude",
): Promise<string | undefined> {
  const session = idleSession(prompts, provider);
  const generator = createRuntimeMessageGenerator({
    sessionName: "nba-console",
    session,
    stashedMessages: new Map(),
  });
  cleanups.push(() => void generator.return(undefined));
  const first = await generator.next();
  expect(first.done).toBe(false);
  return (first.value as { runtimeOptions?: { effort?: string } }).runtimeOptions?.effort;
}

function seedPrompt(): RuntimeLaunchPrompt {
  return {
    ...(buildSessionCloneSeedTurn({
      agentId: "agent-a",
      sessionKey: "agent:agent-a:slack:local:group:C123",
      sessionName: "nba-console",
      prompt: "[System] Inform: esta sessão é um clone de main",
      source,
      requestedBy: { type: "automation", id: "chat-command:contact:c-luis" },
    }) as unknown as RuntimeLaunchPrompt),
    _agentId: "agent-a",
  };
}

describe("a cloned session's seed turn", () => {
  it("runs at low effort", async () => {
    expect(CLONE_SEED_TURN_EFFORT).toBe("low");
    expect(await firstTurnEffort([seedPrompt()])).toBe("low");
  });

  it("gives each turn of the same session its own effort (the seed low, the next turn the session's)", async () => {
    const session = idleSession([seedPrompt()]);
    const generator = createRuntimeMessageGenerator({
      sessionName: "nba-console",
      session,
      stashedMessages: new Map(),
    });
    cleanups.push(() => void generator.return(undefined));
    const first = await generator.next();
    expect((first.value as { runtimeOptions?: { effort?: string } }).runtimeOptions?.effort).toBe("low");
    session.pendingMessages.push(createQueuedRuntimeUserMessage({ prompt: "oi", source, _agentId: "agent-a" }));
    const second = generator.next();
    session.onTurnComplete?.();
    const next = await second;
    expect(next.done).toBe(false);
    expect((next.value as { runtimeOptions?: { effort?: string } }).runtimeOptions?.effort).toBe("xhigh");
  });

  it("keeps the session's effort on a provider other than Claude (Grok respawns on an effort change)", async () => {
    expect(await firstTurnEffort([seedPrompt()], "grok" as RuntimeProviderId)).toBe("xhigh");
    expect(await firstTurnEffort([seedPrompt()], "codex")).toBe("xhigh");
  });

  it("leaves a person's turn at the session's effort", async () => {
    expect(await firstTurnEffort([{ prompt: "oi", source, _agentId: "agent-a" }])).toBe("xhigh");
  });

  it("leaves another bootstrap (a Slack thread's first turn) at the session's effort", async () => {
    const ceiling = createRuntimeContext({
      kind: "turn-runtime",
      agentId: "agent-a",
      sessionKey: "agent:agent-a:slack:local:group:C123",
      sessionName: "nba-console",
      capabilities: [],
      ttlMs: 60_000,
    });
    const threadBootstrap: RuntimeLaunchPrompt = {
      prompt: "faça o trabalho desta thread",
      source,
      _agentId: "agent-a",
      deliveryBarrier: "after_response",
      _turnOrigin: buildChannelTurnOrigin(
        "session.bootstrap",
        { type: "automation", id: "chat-command:contact:c-luis" },
        ceiling.contextId,
      ),
    };
    expect(await firstTurnEffort([threadBootstrap])).toBe("xhigh");
  });

  it("does not take the seed's effort for a bootstrap that names a context that does not exist", async () => {
    const forged: RuntimeLaunchPrompt = {
      prompt: "faça muita coisa",
      source,
      _agentId: "agent-a",
      deliveryBarrier: "after_response",
      _turnOrigin: buildChannelTurnOrigin(
        "session.bootstrap",
        { type: "automation", id: "chat-command:contact:c-luis" },
        "ctx_missing",
      ),
    };
    expect(await firstTurnEffort([forged])).toBe("xhigh");
  });
});
