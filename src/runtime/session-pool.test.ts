import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import {
  DEFAULT_RUNTIME_INTERACTIVE_RESERVED_SLOTS,
  DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS,
  DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS,
  DEFAULT_RUNTIME_SESSION_POOL_MAX,
  buildRuntimeSessionPoolSnapshot,
  classifyRuntimeSessionStartLane,
  isObserverRuntimeStart,
  resolveRuntimeIdleSessionTtlMs,
  resolveRuntimeInteractiveReservedSlots,
  resolveRuntimePendingStartTimeoutMs,
  resolveRuntimeSessionPoolMax,
  resolveRuntimeStreamingSession,
  resolveRuntimeTurnInactivityMs,
} from "./session-pool.js";
import { promptLane } from "./start-admission-resume.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-runtime-session-pool-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function createStreamingSession(agentId: string, overrides: Partial<RuntimeHostStreamingSession> = {}) {
  return {
    agentId,
    queryHandle: { provider: "codex", events: (async function* () {})(), interrupt: async () => {} },
    abortController: new AbortController(),
    pendingMessages: [],
    currentModel: "test-model",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    starting: false,
    compacting: false,
    interrupted: false,
    turnActive: false,
    pushMessage: null,
    pendingWake: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    ...overrides,
  } as RuntimeHostStreamingSession;
}

describe("runtime session pool", () => {
  it("resolves the pool limit from env-compatible values", () => {
    expect(DEFAULT_RUNTIME_SESSION_POOL_MAX).toBe(12);
    expect(resolveRuntimeSessionPoolMax("")).toBe(DEFAULT_RUNTIME_SESSION_POOL_MAX);
    expect(resolveRuntimeSessionPoolMax("72")).toBe(72);
    expect(resolveRuntimeSessionPoolMax("0")).toBe(DEFAULT_RUNTIME_SESSION_POOL_MAX);
    expect(resolveRuntimeSessionPoolMax("nope")).toBe(DEFAULT_RUNTIME_SESSION_POOL_MAX);
  });

  it("resolves interactive reserved slots within the pool limit", () => {
    expect(resolveRuntimeInteractiveReservedSlots(undefined, 60)).toBe(DEFAULT_RUNTIME_INTERACTIVE_RESERVED_SLOTS);
    expect(resolveRuntimeInteractiveReservedSlots("2", 60)).toBe(2);
    expect(resolveRuntimeInteractiveReservedSlots("999", 5)).toBe(4);
    expect(resolveRuntimeInteractiveReservedSlots("0", 5)).toBe(0);
    expect(resolveRuntimeInteractiveReservedSlots("-1", 5)).toBe(4);
    expect(resolveRuntimeInteractiveReservedSlots(undefined, 1)).toBe(0);
  });

  it("resolves idle runtime session TTL from env-compatible values", () => {
    expect(DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS).toBe(5 * 60 * 1000);
    expect(resolveRuntimeIdleSessionTtlMs("")).toBe(DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS);
    expect(resolveRuntimeIdleSessionTtlMs("60000")).toBe(60_000);
    expect(resolveRuntimeIdleSessionTtlMs("0")).toBe(0);
    expect(resolveRuntimeIdleSessionTtlMs("-1")).toBe(DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS);
    expect(resolveRuntimeIdleSessionTtlMs("nope")).toBe(DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS);
  });

  it("classifies runtime starts into interactive and background lanes", () => {
    expect(classifyRuntimeSessionStartLane("main:group:123", { prompt: "hello" })).toBe("interactive");
    expect(classifyRuntimeSessionStartLane("task-123-work", { prompt: "work" })).toBe("background");
    expect(classifyRuntimeSessionStartLane("obs:abc123:proactive-followup", { prompt: "follow up" })).toBe(
      "background",
    );
    expect(isObserverRuntimeStart("obs:abc123:proactive-followup")).toBe(true);
    expect(isObserverRuntimeStart("demo-group")).toBe(false);
    expect(
      classifyRuntimeSessionStartLane("main", {
        prompt: "observe",
        _observation: {
          sourceSessionKey: "agent:main:main",
          sourceSessionName: "main",
          bindingId: "binding-1",
          ruleId: "rule-1",
          role: "observer",
          mode: "observe",
          eventIds: [],
        },
      }),
    ).toBe("background");
    expect(classifyRuntimeSessionStartLane("main", { prompt: "task", taskBarrierTaskId: "task-1" })).toBe("background");
    expect(classifyRuntimeSessionStartLane("main", { prompt: "cron", _cron: true })).toBe("background");
    expect(classifyRuntimeSessionStartLane("main", { prompt: "trigger", _trigger: true })).toBe("background");
    expect(classifyRuntimeSessionStartLane("main", { prompt: "heartbeat", _heartbeat: true })).toBe("background");
    expect(
      classifyRuntimeSessionStartLane("main", {
        prompt: "system",
        source: { channel: "cli", accountId: "local", chatId: "system", actorType: "system" },
      }),
    ).toBe("background");
    // A cloud result keeps the interactive lane it had before it was marked system; a task binding still wins.
    const cloudSource = { channel: "slack", accountId: "a", chatId: "c", actorType: "system" as const };
    expect(
      classifyRuntimeSessionStartLane("main", {
        prompt: "run result",
        source: cloudSource,
        _cloudDeliveryItemId: "cloud-delivery:x",
      }),
    ).toBe("interactive");
    expect(
      classifyRuntimeSessionStartLane("main", {
        prompt: "run result",
        source: cloudSource,
        _cloudDeliveryItemId: "cloud-delivery:x",
        taskBarrierTaskId: "task-1",
      }),
    ).toBe("background");
    expect(
      classifyRuntimeSessionStartLane("demo-agent:whatsapp:group:test-group-1", {
        prompt: "hello from the group",
        source: {
          channel: "whatsapp",
          accountId: "demo",
          chatId: "group:test-group-1",
          actorType: "contact",
        },
      }),
    ).toBe("interactive");
    expect(
      classifyRuntimeSessionStartLane("demo-agent:whatsapp:group:test-group-1", {
        prompt: "[System] Inform: group created",
        source: {
          channel: "whatsapp",
          accountId: "demo",
          chatId: "group:test-group-1",
          actorType: "system",
        },
      }),
    ).toBe("background");
    const groupIntro = {
      prompt: "[System] Inform: group created",
      _interactiveStart: true,
      _turnOrigin: buildChannelTurnOrigin("session.bootstrap", {
        type: "automation" as const,
        id: "channels:session.bootstrap",
      }),
      source: {
        channel: "whatsapp" as const,
        accountId: "demo",
        chatId: "group:test-group-1",
        actorType: "system" as const,
      },
    };
    expect(classifyRuntimeSessionStartLane("demo-agent:whatsapp:group:test-group-1", groupIntro)).toBe("interactive");
    expect(classifyRuntimeSessionStartLane("obs:abc123:proactive-followup", groupIntro)).toBe("background");
    expect(classifyRuntimeSessionStartLane("task-123-work", groupIntro)).toBe("background");
    expect(
      classifyRuntimeSessionStartLane("demo-agent:whatsapp:group:test-group-1", {
        ...groupIntro,
        _interactiveStart: true,
        _turnOrigin: undefined,
      }),
    ).toBe("background");
  });

  it("puts a turn a person waits for on the interactive lane, and only a session-relay send's", () => {
    const waiting = {
      prompt: "[voice surface] This turn came from a voice call.",
      _interactiveWait: true as const,
      _turnOrigin: buildSessionRelayTurnOrigin("send", { contextId: "ctx_device" }),
    };
    // A session relay alone is a system turn: background, like any relay. The person on the line is not.
    expect(classifyRuntimeSessionStartLane("ravi-voice", { ...waiting, _interactiveWait: undefined })).toBe(
      "background",
    );
    expect(classifyRuntimeSessionStartLane("ravi-voice", waiting)).toBe("interactive");
    // A plain `sessions send` of the same relay kind gets no priority from the flag's absence.
    expect(classifyRuntimeSessionStartLane("ravi-voice", { prompt: "x", _turnOrigin: waiting._turnOrigin })).toBe(
      "background",
    );
    // Every other relay action keeps the regular classification, flag or not.
    for (const action of ["ask", "answer", "execute", "inform"] as const) {
      expect(
        classifyRuntimeSessionStartLane("ravi-voice", {
          ...waiting,
          _turnOrigin: buildSessionRelayTurnOrigin(action, { contextId: "ctx_device" }),
        }),
      ).toBe("background");
    }
    // The field opens the interactive lane to nothing else.
    const bootstrap = buildChannelTurnOrigin("session.bootstrap", {
      type: "automation" as const,
      id: "channels:session.bootstrap",
    });
    expect(classifyRuntimeSessionStartLane("ravi-voice", { ...waiting, _turnOrigin: bootstrap })).toBe("background");
    expect(classifyRuntimeSessionStartLane("ravi-voice", { ...waiting, _turnOrigin: undefined, _cron: true })).toBe(
      "background",
    );
    expect(classifyRuntimeSessionStartLane("task-123-work", waiting)).toBe("background");
    expect(classifyRuntimeSessionStartLane("obs:abc123:proactive-followup", waiting)).toBe("background");
    // Another adapter's relay is classified the same way: the core reads no call data.
    expect(
      classifyRuntimeSessionStartLane("other-surface", {
        prompt: "from another adapter",
        _interactiveWait: true,
        _turnOrigin: buildSessionRelayTurnOrigin("send", { contextId: "ctx_other" }),
      }),
    ).toBe("interactive");
  });

  it("separates the pending-start watchdog from idle TTL and keeps the 15m turn inactivity default", () => {
    expect(resolveRuntimePendingStartTimeoutMs("")).toBe(DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS);
    expect(resolveRuntimePendingStartTimeoutMs("0")).toBe(DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS);
    expect(resolveRuntimePendingStartTimeoutMs("45000")).toBe(45_000);
    expect(resolveRuntimeTurnInactivityMs("")).toBe(15 * 60 * 1000);
    expect(resolveRuntimeTurnInactivityMs("0")).toBe(15 * 60 * 1000);
    expect(resolveRuntimeTurnInactivityMs("120000")).toBe(120_000);
  });

  it("resolves a live runtime session by session key even when the map is keyed by name", () => {
    getOrCreateSession("agent:dev:test:session-pool", "dev", stateDir ?? "/tmp", {
      name: "session-pool-work",
    });
    const streamingSessions = new Map<string, RuntimeHostStreamingSession>([
      ["session-pool-work", createStreamingSession("dev")],
    ]);

    const resolved = resolveRuntimeStreamingSession(streamingSessions, {
      sessionKey: "agent:dev:test:session-pool",
    });

    expect(resolved?.name).toBe("session-pool-work");
    expect(resolved?.session.agentId).toBe("dev");
  });

  it("builds an operational gauge grouped by agent and runtime session class", () => {
    const streamingSessions = new Map<string, RuntimeHostStreamingSession>([
      ["task-123-work", createStreamingSession("knowledge-engineer-sonnet", { currentTaskBarrierTaskId: "task-123" })],
      ["main:group:123", createStreamingSession("main")],
    ]);

    const snapshot = buildRuntimeSessionPoolSnapshot(streamingSessions, {
      limit: 2,
      pendingStarts: 3,
    });

    expect(snapshot).toMatchObject({
      type: "runtime.session_pool.gauge",
      active: 2,
      limit: 2,
      pendingStarts: 3,
      interactiveReserved: 0,
      backgroundLimit: 2,
      saturated: true,
      byAgent: {
        "knowledge-engineer-sonnet": 1,
        main: 1,
      },
      byClass: {
        task: 1,
        group: 1,
        dm: 0,
        other: 0,
      },
    });
  });
});

it("keeps the interactive reserve for fresh human work during recovery", () => {
  const fresh = {
    prompt: "request",
    source: { channel: "slack", accountId: "a", chatId: "c", actorType: "user" as const },
  };
  expect(classifyRuntimeSessionStartLane("s", fresh)).toBe("interactive");
  expect(classifyRuntimeSessionStartLane("s", { ...fresh, _daemonRestartResume: { restartEpoch: "boot" } })).toBe(
    "background",
  );
  const intro = {
    ...fresh,
    _interactiveStart: true,
    _turnOrigin: buildChannelTurnOrigin("session.bootstrap", { type: "automation", id: "channels:session.bootstrap" }),
  };
  const system = { ...fresh, source: { ...fresh.source, actorType: "system" as const } };
  for (const classify of [
    promptLane,
    (prompt: Parameters<typeof promptLane>[0]) => classifyRuntimeSessionStartLane("s", prompt),
  ]) {
    expect(classify({ ...fresh, _resumeStashedMessages: true })).toBe("background");
    expect(classify(intro)).toBe("interactive");
    expect(classify({ ...intro, _daemonRestartResume: { restartEpoch: "boot" } })).toBe("background");
    expect(classify(system)).toBe("background");
    expect(classify({ ...system, _cloudDeliveryItemId: "cloud-delivery:x" })).toBe("interactive");
  }
});
