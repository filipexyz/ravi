import { describe, expect, it } from "bun:test";
import { RuntimeHostSubscriptions } from "./host-subscriptions.js";
import type { RuntimeControlNatsRequest } from "./control-host.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeControlRequest, RuntimeControlResult } from "./types.js";
import type { RuntimeSessionDispatcher } from "./session-dispatcher.js";

async function* emptyEvents(): AsyncGenerator<never> {}

function streamingSession(
  control: (request: RuntimeControlRequest) => Promise<RuntimeControlResult>,
): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:agent-a:control-fixture",
    agentId: "agent-a",
    queryHandle: { provider: "codex", events: emptyEvents(), interrupt: async () => {}, control },
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [],
    currentModel: "test-model",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: true,
    onTurnComplete: null,
    compacting: false,
    currentToolSafety: null,
    pendingAbort: false,
  };
}

describe("runtime control subscription lanes", () => {
  it("answers other sessions while one session's provider control hangs", async () => {
    const replies: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const calls: string[] = [];
    let releaseStuck: (result: RuntimeControlResult) => void = () => {};
    const stuck = streamingSession(
      (request) =>
        new Promise<RuntimeControlResult>((resolve) => {
          calls.push(`stuck:${request.operation}`);
          releaseStuck = resolve;
        }),
    );
    const healthy = streamingSession(async (request) => {
      calls.push(`healthy:${request.operation}`);
      return { ok: true, operation: request.operation, data: {} };
    });
    const subscriptions = new RuntimeHostSubscriptions({
      isRunning: () => true,
      dispatcher: {
        streamingSessions: new Map([
          ["stuck-session", stuck],
          ["healthy-session", healthy],
        ]),
      } as unknown as RuntimeSessionDispatcher,
      safeEmit: async (topic, data) => {
        replies.push({ topic, data });
      },
    });
    const enqueue = (data: RuntimeControlNatsRequest) =>
      (
        subscriptions as unknown as { enqueueRuntimeControl(data: RuntimeControlNatsRequest): void }
      ).enqueueRuntimeControl(data);

    enqueue({ sessionName: "stuck-session", replyTopic: "reply.stuck.1", request: { operation: "thread.list" } });
    enqueue({ sessionName: "stuck-session", replyTopic: "reply.stuck.2", request: { operation: "thread.read" } });
    enqueue({ sessionName: "healthy-session", replyTopic: "reply.healthy", request: { operation: "thread.list" } });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(replies.find((reply) => reply.topic === "reply.healthy")?.data).toMatchObject({
      result: { ok: true, operation: "thread.list" },
    });
    // Same-session order is kept: the second control waits behind the first.
    expect(calls).toEqual(["stuck:thread.list", "healthy:thread.list"]);

    releaseStuck({ ok: true, operation: "thread.list", data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual(["stuck:thread.list", "healthy:thread.list", "stuck:thread.read"]);

    releaseStuck({ ok: true, operation: "thread.read", data: {} });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replies.find((reply) => reply.topic === "reply.stuck.2")?.data).toMatchObject({
      result: { ok: true, operation: "thread.read" },
    });
  });
});

describe("session queue snapshot answers", () => {
  function subscriptionsWith(replies: Array<{ topic: string; data: Record<string, unknown> }>) {
    const session = {
      sessionKey: "agent:main:q",
      agentId: "main",
      starting: false,
      compacting: false,
      turnActive: true,
      done: false,
      currentTurnPendingIds: ["p1"],
      pendingMessages: [
        { pendingId: "p1", queuedAt: 1 },
        { pendingId: "p2", queuedAt: 5 },
      ],
      lastActivity: 10,
    } as unknown as RuntimeHostStreamingSession;
    return new RuntimeHostSubscriptions({
      isRunning: () => true,
      dispatcher: {
        streamingSessions: new Map([["q-session", session]]),
        pendingStarts: [{ sessionName: "waiting", lane: "background", queuedAt: 3 }],
        credentialWaiter: { snapshot: () => [] },
        getRuntimeSessionPoolSnapshot: () => ({
          type: "runtime.session_pool.gauge",
          active: 1,
          limit: 16,
          pendingStarts: 1,
          interactiveReserved: 4,
          backgroundLimit: 12,
          saturated: false,
          byAgent: {},
          byClass: { task: 0, group: 0, dm: 0, other: 0 },
          timestamp: "",
        }),
      } as unknown as RuntimeSessionDispatcher,
      safeEmit: async (topic, data) => {
        replies.push({ topic, data });
      },
    });
  }

  it("answers the reply topic with the live snapshot", async () => {
    const replies: Array<{ topic: string; data: Record<string, unknown> }> = [];
    await subscriptionsWith(replies).answerSessionQueueSnapshot("ravi._reply.abc");
    expect(replies).toHaveLength(1);
    expect(replies[0]?.topic).toBe("ravi._reply.abc");
    expect(replies[0]?.data).toMatchObject({
      snapshot: {
        pool: { active: 1, limit: 16, backgroundLimit: 12, interactiveReserved: 4, pendingStarts: 1 },
        sessions: [{ sessionName: "q-session", busy: true, activity: "turn", heldMessages: 1 }],
        pendingStarts: [{ sessionName: "waiting", lane: "background", since: 3 }],
        credentialHolds: [],
      },
    });
  });

  it("never answers to a topic outside the reply namespace", async () => {
    const replies: Array<{ topic: string; data: Record<string, unknown> }> = [];
    const subscriptions = subscriptionsWith(replies);
    await subscriptions.answerSessionQueueSnapshot("ravi.session.prompt.main");
    await subscriptions.answerSessionQueueSnapshot(undefined);
    await subscriptions.answerSessionQueueSnapshot(42);
    expect(replies).toEqual([]);
  });
});
