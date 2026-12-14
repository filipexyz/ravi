import { getDb } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { nats } from "../nats.js";
import { reviewThreadKey } from "../handoffs/review-dispatch.js";
import { reviewFallbackKey, reconcileReviewLiveness } from "../handoffs/review-liveness.js";
import { buildReviewLivenessPorts, finalizeSlackThreadCreation } from "../channels/slack/thread-lifecycle.js";
import {
  createSlackThreadLifecycle,
  markSlackThreadRootDelivered,
  getSlackThreadLifecycle,
} from "../channels/slack/thread-lifecycle-store.js";
import { admitReviewBootstrap } from "../channels/slack/thread-review-admission.js";
import { slackThreadRequestIdForKey } from "../channels/slack/thread-request-identity.js";
import { RuntimePromptSubscription } from "./prompt-subscription.js";
import { listRetainedStarts } from "./start-admission-resume.js";
import { configStore } from "../config-store.js";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { querySessionTrace } from "../session-trace/query.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import * as launcher from "./session-launcher.js";
import { RuntimeStartCapacityError } from "./start-admission.js";
import { DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS, resolveRuntimePendingStartTimeoutMs } from "./session-pool.js";

let stateDir: string;
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-start-admission-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});

function dispatcher(max = 2, reserved = 0) {
  return new RuntimeSessionDispatcher({
    instanceId: "test",
    maxConcurrentSessions: max,
    interactiveReservedSessions: reserved,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test",
    idleSessionTtlMs: 0,
    crashRecovery: { acceptingDeliveries: true } as RuntimeCrashRecoveryCoordinator,
  });
}
function session(overrides: Partial<RuntimeHostStreamingSession> = {}): RuntimeHostStreamingSession {
  return {
    agentId: "test",
    done: false,
    starting: false,
    turnActive: false,
    compacting: false,
    toolRunning: false,
    pendingWake: false,
    pendingMessages: [],
    lastActivity: Date.now(),
    abortController: new AbortController(),
    queryHandle: { provider: "codex", interrupt: async () => {}, events: (async function* () {})() },
    ...overrides,
  } as RuntimeHostStreamingSession;
}
function reserve(d: RuntimeSessionDispatcher, name: string, prompt: RuntimeLaunchPrompt = { prompt: "hello" }) {
  return (
    d as unknown as {
      reserveRuntimeSessionStart(name: string, prompt: RuntimeLaunchPrompt): Promise<boolean>;
    }
  ).reserveRuntimeSessionStart(name, prompt);
}

describe("immediate runtime admission", () => {
  it("evicts the least recently active idle session even when idle TTL is disabled", async () => {
    const d = dispatcher();
    const older = session({ lastActivity: Date.now() - 50 });
    const newer = session();
    d.streamingSessions.set("older", older);
    d.streamingSessions.set("newer", newer);
    expect(await reserve(d, "incoming")).toBe(true);
    expect(older.done).toBe(true);
    expect(newer.done).toBe(false);
    expect(d.streamingSessions.has("older")).toBe(false);
    expect(d.startReservations.has("incoming")).toBe(true);
    expect(d.pendingStarts).toHaveLength(0);
  });

  it.each([
    { turnActive: true },
    { starting: true },
    { toolRunning: true },
    { compacting: true },
    { toolResultDeliveryPending: true },
    { pendingWake: true },
    { pendingMessages: [{}] as RuntimeHostStreamingSession["pendingMessages"] },
  ])("does not evict serving work: %j", async (state) => {
    const d = dispatcher(1);
    const busy = session(state);
    d.streamingSessions.set("busy", busy);
    await expect(reserve(d, "incoming")).rejects.toBeInstanceOf(RuntimeStartCapacityError);
    expect(busy.done).toBe(false);
    expect(d.pendingStarts).toHaveLength(0);
  });

  it("reclaims enough idle entries to open the background lane, preserving the interactive reserve", async () => {
    const d = dispatcher(3, 1);
    d.streamingSessions.set("working", session({ turnActive: true }));
    d.streamingSessions.set("idle1", session());
    d.streamingSessions.set("idle2", session());
    expect(await reserve(d, "background", { prompt: "tick", _cron: true })).toBe(true);
    expect(d.streamingSessions.size).toBe(1);
    await expect(reserve(d, "background2", { prompt: "tick", _cron: true })).rejects.toMatchObject({
      capacity: { reason: "interactive_reserved_capacity" },
    });
    expect(await reserve(d, "human")).toBe(true);
    expect(d.startReservations.size).toBe(2);
  });

  it("preserves idle sessions when reclaiming every candidate cannot admit the background lane", async () => {
    const d = dispatcher(3, 1);
    d.streamingSessions.set("working", session({ turnActive: true }));
    d.startReservations.add("starting");
    const idle = session();
    d.streamingSessions.set("idle", idle);
    await expect(reserve(d, "background", { prompt: "tick", _cron: true })).rejects.toBeInstanceOf(
      RuntimeStartCapacityError,
    );
    expect(idle.done).toBe(false);
    expect(d.streamingSessions.has("idle")).toBe(true);
    expect(d.startReservations.has("background")).toBe(false);
  });

  it("starts B and C independently while A's cold start is blocked; reservations bound concurrency", async () => {
    const d = dispatcher(3);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const calls: string[] = [];
    const launch = spyOn(launcher, "startRuntimeSession").mockImplementation(async ({ sessionName }) => {
      calls.push(sessionName);
      if (sessionName === "A") await gate;
      d.streamingSessions.set(sessionName, session({ turnActive: true }));
    });
    const a = d.startStreamingSession("A", { prompt: "A" });
    try {
      await Promise.all([d.startStreamingSession("B", { prompt: "B" }), d.startStreamingSession("C", { prompt: "C" })]);
      expect(calls).toEqual(["A", "B", "C"]);
      expect(d.startingSessions.has("A")).toBe(true);
      await expect(d.startStreamingSession("D", { prompt: "D" })).rejects.toBeInstanceOf(RuntimeStartCapacityError);
      expect(calls).toHaveLength(3);
    } finally {
      release();
      await a;
      launch.mockRestore();
    }
  });

  it("restores held context and deferred bootstrap when admission is refused", async () => {
    configStore.refresh();
    const d = dispatcher(1);
    d.streamingSessions.set("busy", session({ turnActive: true }));
    const bootstrap = { prompt: "group context" };
    d.heldSkipTurnMessages.set("incoming", ["remembered note"]);
    d.deferredBootstraps.set("incoming", bootstrap);
    await expect(d.handlePromptImmediate("incoming", { prompt: "new request" })).rejects.toBeInstanceOf(
      RuntimeStartCapacityError,
    );
    expect(d.heldSkipTurnMessages.get("incoming")).toEqual(["remembered note"]);
    expect(d.deferredBootstraps.get("incoming")).toEqual(bootstrap);
  });

  it("drains remaining waiters FIFO and reserves every free slot without waiting for a launch", () => {
    const d = dispatcher(2);
    const order: string[] = [];
    d.streamingSessions.set("busy1", session({ turnActive: true }));
    d.streamingSessions.set("busy2", session({ turnActive: true }));
    for (const name of ["first", "second", "third"])
      d.pendingStarts.push({
        sessionName: name,
        prompt: { prompt: name },
        resolve: () => {
          order.push(name);
        },
        reject: () => {},
      });
    d.drainPendingStarts();
    expect(order).toEqual([]);
    d.streamingSessions.clear();
    d.drainPendingStarts();
    expect(order).toEqual(["first", "second"]);
    expect([...d.startReservations]).toEqual(["first", "second"]);
    expect(d.pendingStarts.map((p) => p.sessionName)).toEqual(["third"]);
  });

  it("uses an independent 30s queue watchdog, regardless of idle TTL", () => {
    const previous = process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
    const previousQueue = process.env.RAVI_RUNTIME_PENDING_START_TIMEOUT_MS;
    try {
      delete process.env.RAVI_RUNTIME_PENDING_START_TIMEOUT_MS;
      for (const ttl of ["0", "1", "3600000"]) {
        process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = ttl;
        expect(resolveRuntimePendingStartTimeoutMs()).toBe(DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS);
      }
      process.env.RAVI_RUNTIME_PENDING_START_TIMEOUT_MS = "12345";
      expect(resolveRuntimePendingStartTimeoutMs()).toBe(12345);
    } finally {
      if (previous === undefined) delete process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS;
      else process.env.RAVI_RUNTIME_IDLE_SESSION_TTL_MS = previous;
      if (previousQueue === undefined) delete process.env.RAVI_RUNTIME_PENDING_START_TIMEOUT_MS;
      else process.env.RAVI_RUNTIME_PENDING_START_TIMEOUT_MS = previousQueue;
    }
  });

  it("rejects a timed-out waiter back to its durable caller, with position and occupants", async () => {
    const d = dispatcher(1);
    d.streamingSessions.set("busy", session({ turnActive: true }));
    const original = { prompt: "must survive", source: { channel: "slack", accountId: "test", chatId: "C1" } };
    const completion = new Promise<void>((resolve, reject) => {
      d.pendingStarts.push({
        sessionName: "waiting",
        prompt: original,
        resolve,
        reject,
        lane: "interactive",
        queuedAt: Date.now() - 31_000,
      });
    });
    d.reclaimNonServingRuntimeSessions();
    await expect(completion).rejects.toMatchObject({
      capacity: {
        reason: "pending_start_timeout",
        queuePosition: 1,
        occupants: [{ sessionName: "busy", state: "running" }],
      },
    });
    expect(d.pendingStarts).toHaveLength(0);
    const trace = querySessionTrace({ sessionKey: "waiting", only: "dispatch" });
    expect(trace.events.find((e) => e.eventType === "dispatch.start_timeout")?.payloadJson).toMatchObject({
      retryable: true,
      queuePosition: 1,
    });
    expect(original.prompt).toBe("must survive");
  });
});

describe("review replacement during capacity recovery", () => {
  it.each(["normal", "retire fails", "open fails"])(
    "only the current attempt starts when a slot opens before retire, %s",
    async (scenario) => {
      const failRetire = scenario === "retire fails";
      const parent = "agent:main:main";
      getOrCreateSession(parent, "main", stateDir, { name: "main", chatType: "dm" });
      configStore.refresh();
      const sha = "a".repeat(40);
      const original = slackThreadRequestIdForKey(parent, reviewThreadKey({ repo: "filipexyz/ravi", pr: 42, sha }));
      const fallback = slackThreadRequestIdForKey(parent, reviewFallbackKey(original));
      const roots = new Map<string, { name: string; prompt: RuntimeLaunchPrompt }>();
      const deps = {
        publishPrompt: async (name: string, payload: Record<string, unknown>) => {
          const prompt = payload as unknown as RuntimeLaunchPrompt;
          const meta = prompt._slackThreadLifecycle;
          if (meta?.eventType === "thread.created") roots.set(meta.requestId, { name, prompt });
        },
        publishEvent: async () => {},
      };
      const open = async (requestId: string, initialPrompt: string, providerThreadId: string) => {
        createSlackThreadLifecycle({
          requestId,
          initialPrompt,
          createdAt: requestId === original ? Date.now() - 9 * 60_000 : Date.now(),
          parentSessionKey: parent,
          parentSessionName: "main",
          initiatorSessionKey: parent,
          initiatorSessionName: "main",
          accountId: "test",
          instanceId: "test",
          platformChatId: "D123",
        });
        markSlackThreadRootDelivered({ requestId, providerThreadId });
        await finalizeSlackThreadCreation(requestId, deps);
      };
      await open(
        original,
        `Revisão independente: filipexyz/ravi #42 @ aaaaaaa\nVOCÊ É A REVISORA desta PR\n- SHA a revisar: ${sha}`,
        "1713000000.000100",
      );
      const now = Date.now();
      // Capture the same snapshot as a real tick. A capacity refusal can commit after this read.
      const ports = await buildReviewLivenessPorts({ ...deps, now: () => now });
      const d = dispatcher(1);
      d.streamingSessions.set("busy", session({ turnActive: true }));
      const starts: string[] = [];
      const launch = spyOn(launcher, "startRuntimeSession").mockImplementation(async ({ sessionName }) => {
        starts.push(sessionName);
      });
      const emit = spyOn(nats, "emit").mockImplementation(async () => {});
      const subscription = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => d.streamingSessions.size,
        markConsumerReady: () => {},
        startCapacityRetryDelaysMs: [],
        handlePrompt: (name, prompt) => d.handlePrompt(name, prompt),
      });
      const deliver = async (id: string, seq: number) => {
        const { name, prompt } = roots.get(id)!;
        let ack = false;
        await (subscription as any).dispatchPrompt(name, structuredClone(prompt), {
          info: { stream: "SESSION_PROMPTS", streamSequence: seq },
          subject: `ravi.session.${name}.prompt`,
          ack: () => {
            ack = true;
          },
          nak: () => {},
        });
        expect(ack).toBe(true);
      };
      try {
        await deliver(original, 1);
        expect(listRetainedStarts()).toHaveLength(1);
        expect(starts).toEqual([]);
        if (failRetire)
          getDb().exec(`CREATE TEMP TRIGGER refuse_retire BEFORE UPDATE OF status ON slack_thread_lifecycle
        WHEN OLD.request_id='${original}' AND NEW.status='closed' BEGIN SELECT RAISE(ABORT,'fixture retire failed'); END`);
        ports.authorRuntime = () => ({ provider: "codex", model: "writer" });
        // Only replace the external root delivery. The coordinator, stop, database, resume pass, admission
        // lane, pool reservation and retire are real. Measure launches while the old row is still OPEN.
        let during: string[] | undefined;
        let recovery: ReturnType<typeof subscription.resumeRetainedStarts> | undefined;
        let early: ReturnType<typeof admitReviewBootstrap> | undefined;
        ports.openFallback = async ({ message, idempotencyKey }) => {
          const id = slackThreadRequestIdForKey(parent, idempotencyKey);
          d.streamingSessions.delete("busy");
          if (scenario === "open fails") {
            recovery = subscription.resumeRetainedStarts();
            return null;
          }
          // Enter the actual admission owner synchronously before the successor row exists. This
          // separate delivery can only learn the outcome of open by waiting for the coordinator.
          const old = roots.get(original)!;
          early = admitReviewBootstrap(old.name, structuredClone(old.prompt), (prompt) =>
            d.handlePrompt(old.name, prompt),
          );
          await open(id, message, "1713000001.000200");
          recovery = subscription.resumeRetainedStarts();
          await recovery;
          await deliver(id, 2);
          if (getSlackThreadLifecycle(original)?.status === "open") during = [...starts];
          return { requestId: id };
        };
        const result = await reconcileReviewLiveness(ports);
        expect(recovery).toBeDefined();
        if (scenario === "open fails") {
          expect(result.failures).toBe(1);
          expect((await recovery!)?.[0]?.outcome).toBe("resumed");
          expect(getSlackThreadLifecycle(original)?.status).toBe("open");
          expect(getSlackThreadLifecycle(fallback)).toBeNull();
          await deliver(original, 3);
          expect(starts).toEqual([roots.get(original)!.name]);
          return;
        }
        const current = roots.get(fallback)!.name;
        expect(result.fallbacks).toBe(1);
        expect(result.failures).toBe(failRetire ? 1 : 0);
        expect(getSlackThreadLifecycle(original)?.status).toBe(failRetire ? "open" : "closed");
        expect(during).toEqual([current]);
        expect(await early).toBe("superseded");
        expect((await recovery!)?.[0]?.outcome).toBe("superseded");
        // A replay with a different transport identity must still belong to the same attempt.
        await deliver(original, 3);
        await deliver(fallback, 4);
        if (failRetire) {
          getDb().exec("DROP TRIGGER refuse_retire");
          const retry = await reconcileReviewLiveness(await buildReviewLivenessPorts({ ...deps, now: () => now }));
          expect(retry.fallbacks).toBe(0);
          expect(getSlackThreadLifecycle(original)?.status).toBe("closed");
        }
        expect(getSlackThreadLifecycle(fallback)?.status).toBe("open");
        expect(starts).toEqual([current]);
      } finally {
        launch.mockRestore();
        emit.mockRestore();
        d.stopPoolReclaimer();
      }
    },
  );
});
