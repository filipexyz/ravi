import { publishBackgroundWake } from "./background-work.js";
import { buildLiveSessionQueueEntry } from "./session-queue-snapshot.js";
import { dbBlockTask, dbCompleteTask, dbCreateTask, dbDispatchTask } from "../tasks/task-db.js";
import { createIsolatedRaviState, cleanupIsolatedRaviState } from "../test/ravi-state.js";
import { openChildRun, closeChildRun } from "../automation/child-runs.js";
import { listSessionEventsForTest } from "../test/session-trace-events.js";
import { describe, expect, it, mock, spyOn } from "bun:test";
import {
  canReleaseRuntimeDeliveryBarrier,
  createQueuedRuntimeUserMessage,
  createRuntimeMessageGenerator,
  getDeliverableRuntimeMessages,
  getRuntimePromptDeliveryBarrier,
  getRuntimeMessagesAfterTurn,
  hasIsolatedRuntimeTurnEnvelope,
  owedRestartAtoms,
  pickRuntimeTurnAuthorityEnvelope,
  prepareRuntimeInterruptSuccessor,
  shouldInterruptRuntimeForIncoming,
  withoutSharedTriggerAuthority,
  withoutTriggerAuthority,
} from "./delivery-queue.js";
import {
  getReplayablePendingRuntimeMessages,
  resolveRuntimeToolEffectFence,
  shutdownRuntimeStreamingSession,
  stashCurrentTurnRuntimeMessages,
  stashPendingRuntimeMessages,
} from "./host-session.js";
import { type RuntimeHostStreamingSession, type RuntimeUserMessage } from "./host-session.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import * as inbox from "./start-admission-inbox.js";
import { runtimeEventAcknowledgesTurn } from "./restart-notice.js";
import { buildChannelTurnOrigin, buildSessionRelayTurnOrigin } from "./turn-origin.js";
import type { RuntimeSessionHandle } from "./types.js";
import { PROVIDER_CAPACITY_EXHAUSTED_MESSAGE, PROVIDER_CAPACITY_EXHAUSTED_REASON } from "./provider-capacity-retry.js";

function makeRuntimeSession(): RuntimeSessionHandle {
  return {
    provider: "codex",
    events: (async function* () {})(),
    interrupt: async () => {},
  };
}

function makeStreamingSession(overrides: Partial<RuntimeHostStreamingSession> = {}): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:main:delivery-queue-fixture",
    agentId: "main",
    queryHandle: makeRuntimeSession(),
    starting: false,
    abortController: new AbortController(),
    pushMessage: null,
    pendingWake: false,
    pendingMessages: [],
    currentModel: "gpt-5.4",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    interrupted: false,
    turnActive: false,
    compacting: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    ...overrides,
  };
}

describe("native task delivery behind a turn", () => {
  for (const kind of ["native_task_finished", "native_task_overdue"] as const) {
    it(`delivers ${kind} once without interrupting or retaining the previous input`, async () => {
      const session = makeStreamingSession({
        pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "original" })],
      });
      const sessionName = "native-task-queue";
      const generator = createRuntimeMessageGenerator({ sessionName, session, stashedMessages: new Map() });
      expect((await generator.next()).value).toMatchObject({ message: { content: "original" } });
      await publishBackgroundWake(sessionName, "notice", { kind, taskIds: ["a"] }, async (name, payload) => {
        const notice = createQueuedRuntimeUserMessage({ ...payload, prompt: String(payload.prompt) });
        expect(
          shouldInterruptRuntimeForIncoming(name, session, getRuntimePromptDeliveryBarrier(notice.launchPrompt!))
            .interrupt,
        ).toBe(false);
        session.pendingMessages.push(notice);
      });
      expect(buildLiveSessionQueueEntry(sessionName, session).heldMessages).toBe(1);
      session.turnActive = false;
      session.onTurnComplete?.();
      expect((await generator.next()).value).toMatchObject({ message: { content: "notice" } });
      expect(buildLiveSessionQueueEntry(sessionName, session).heldMessages).toBe(0);
      session.turnActive = false;
      session.onTurnComplete?.();
      const waiting = generator.next();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(session.pendingMessages).toHaveLength(0);
      expect(session.pushMessage).toBeFunction();
      session.done = true;
      session.pushMessage?.(null);
      await waiting;
    });
  }
});

describe("runtime turn authority cleanup", () => {
  for (const boundary of ["complete", "preparation-failure", "return"] as const) {
    it(`releases the physical turn exactly once on ${boundary}`, async () => {
      const session = makeStreamingSession({ pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "work" })] });
      let released = 0;
      const generator = createRuntimeMessageGenerator({
        sessionName: "authority-cleanup",
        session,
        stashedMessages: new Map(),
        afterTurnEnd: () => {
          released++;
        },
        traceTurnStart: () => {
          if (boundary === "preparation-failure") throw new Error("durable preparation failed");
          return undefined;
        },
      });
      if (boundary === "preparation-failure") {
        await expect(generator.next()).rejects.toThrow("durable preparation failed");
      } else {
        await generator.next();
        expect(released).toBe(0);
        if (boundary === "complete") {
          session.onTurnComplete?.();
          expect(released).toBe(1);
        }
        session.done = true;
        await generator.return(undefined);
      }
      expect(released).toBe(1);
    });
  }
});

// A host-made continuation of the turn keeps who reads it: the operator alone sees a failed turn's cause.
describe("runtime turn reader", () => {
  it("carries the operator-private reader mark only when the dispatcher set it", () => {
    expect(pickRuntimeTurnAuthorityEnvelope({ prompt: "q", _operatorPrivateReader: true })).toEqual({
      _operatorPrivateReader: true,
    });
    expect(pickRuntimeTurnAuthorityEnvelope({ prompt: "q", _operatorPrivateReader: false })).toEqual({});
    expect(pickRuntimeTurnAuthorityEnvelope({ prompt: "q" })).toEqual({});
  });
});

describe("runtime delivery queue", () => {
  it.each(["note carrier", "retained supplement"])(
    "keeps both inputs intact until the provider acknowledges a %s",
    (kind) => {
      const carrier = createQueuedRuntimeUserMessage(channelPrompt("carrier", "first-turn"));
      if (kind === "retained supplement") carrier.retainedSupplement = true;
      else carrier.boundNotes = [channelPrompt("detail", "note")];
      const successor = createQueuedRuntimeUserMessage(channelPrompt("successor", "second-turn"));
      const session = makeStreamingSession({
        pendingMessages: [carrier, successor],
        turnActive: true,
        currentTurnPendingIds: [carrier.pendingId!],
        currentTurnProviderAcknowledged: false,
        currentSource: carrier.launchPrompt?.source,
      });
      expect(prepareRuntimeInterruptSuccessor("queue-fixture", session)).toBeNull();
      expect(session.pendingMessages).toEqual([carrier, successor]);
      session.currentTurnProviderAcknowledged = true;
      expect(prepareRuntimeInterruptSuccessor("queue-fixture", session)?.message).toBe(successor);
      expect(successor.boundNotes).toBeUndefined();
      expect(successor.message.content).toBe("successor");
    },
  );

  for (const acknowledged of [false, true]) {
    it(`a message superseded before the provider acknowledged its turn rides with the successor (acknowledged=${acknowledged})`, async () => {
      const first = createQueuedRuntimeUserMessage(channelPrompt("https://example.test/quota-axi/", "first-turn"));
      const second = createQueuedRuntimeUserMessage(channelPrompt("tente ver agora", "second-turn"));
      const session = makeStreamingSession({ pendingMessages: [first] });
      const generator = createRuntimeMessageGenerator({
        sessionName: "queue-fixture",
        session,
        stashedMessages: new Map(),
        beforeTurnStart: ({ deliverableMessages }) => {
          session.currentSource = deliverableMessages[0]?.launchPrompt?.source;
        },
      });
      await generator.next();
      expect(session.currentTurnProviderAcknowledged).toBe(false);
      if (acknowledged) session.currentTurnProviderAcknowledged = true;
      session.pendingMessages.push(second);

      const successor = prepareRuntimeInterruptSuccessor("queue-fixture", session);
      expect(successor?.message.message.content).toContain("tente ver agora");
      if (acknowledged) {
        expect(successor?.message.message.content).not.toContain("quota-axi");
      } else {
        expect(successor?.message.message.content).toBe("https://example.test/quota-axi/\n\ntente ver agora");
      }
      // The interrupted turn keeps terminalizing its own input; only real successors are coalesced away.
      expect(successor?.coalescedMessages).toEqual([]);
    });
  }

  it("waits only the remaining restored capacity delay and preserves the cohort's spent budget", async () => {
    const cohort = ["first", "second"].map((prompt) => {
      const message = createQueuedRuntimeUserMessage({ prompt });
      message.clientMessageId = "failed-physical-delivery";
      message.replay = true;
      message.providerCapacityRetry = { startedAt: 1_000, retries: 2, notBefore: 13_000 };
      return message;
    });
    const successor = createQueuedRuntimeUserMessage({ prompt: "independent successor" });
    const session = makeStreamingSession({ pendingMessages: [...cohort, successor] });
    let now = 8_000;
    const waits: number[] = [];
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
      capacityRetryRuntime: {
        now: () => now,
        wait: async (delayMs) => {
          waits.push(delayMs);
          expect(session.currentTurnPendingIds).toEqual(cohort.map((message) => message.pendingId!));
          expect(session.turnActive).toBe(true);
          expect(shouldInterruptRuntimeForIncoming("dev", session, "immediate_interrupt").interrupt).toBe(true);
          expect(session.pendingMessages).toEqual([...cohort, successor]);
          expect(cohort[0]?.providerCapacityRetry?.notBefore).toBe(13_000);
          now += delayMs;
        },
      },
    });

    const result = await generator.next();
    expect(waits).toEqual([5_000]);
    expect(result.value).toMatchObject({ message: { content: "first\n\nsecond" }, replay: false });
    expect(result.value?.clientMessageId).not.toBe("failed-physical-delivery");
    expect(cohort.map((message) => message.providerCapacityRetry)).toEqual([
      { startedAt: 1_000, retries: 2 },
      { startedAt: 1_000, retries: 2 },
    ]);
    expect(session.currentTurnPendingIds).toEqual(cohort.map((message) => message.pendingId!));
    expect(successor.providerCapacityRetry).toBeUndefined();
    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  for (const timing of ["before wait", "during wait", "during preparation"] as const) {
    it(`expires a restored capacity retry ${timing} without delivering it or consuming its successor`, async () => {
      const retry = createQueuedRuntimeUserMessage({ prompt: "expired work" });
      retry.providerCapacityRetry = { startedAt: 1_000, retries: 3, notBefore: 13_000 };
      const successor = createQueuedRuntimeUserMessage({ prompt: "fresh successor" });
      const session = makeStreamingSession({
        pendingMessages: [retry, successor],
        currentTraceTurnId: "consumed-previous-trace",
        currentCrashRecoveryAttemptId: "consumed-previous-attempt",
        currentCrashRecoveryTerminal: {
          status: "failed",
          completedAt: 7_000,
          startedTool: false,
          materializedOutput: false,
        },
      });
      let released = 0;
      let now = timing === "before wait" ? 31_000 : 8_000;
      const expired: Array<{ reason: string; error: string; deliverableMessages: RuntimeUserMessage[] }> = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: "dev",
        session,
        stashedMessages: new Map(),
        afterTurnEnd: () => {
          released++;
        },
        capacityRetryRuntime: {
          now: () => now,
          wait: async (delayMs) => {
            now += timing === "during wait" ? 30_000 : delayMs;
          },
        },
        transformTurnPrompt: ({ combinedPrompt }) => {
          if (timing === "during preparation") now = 31_000;
          return combinedPrompt;
        },
        onCapacityRetryExhausted: (input) => {
          expired.push(input);
          expect(session.pendingMessages).toEqual([successor]);
          if (timing !== "during preparation") {
            expect(session.turnActive).toBe(false);
            expect(session.currentTurnPendingIds).toBeUndefined();
            expect(session.currentCrashRecoveryAttemptId).toBeUndefined();
            expect(session.currentTraceTurnId).toBeUndefined();
          }
        },
      });

      const result = await generator.next();
      expect(result.value).toMatchObject({ message: { content: "fresh successor" } });
      expect(released).toBe(timing === "during preparation" ? 1 : 0);
      expect(expired).toHaveLength(1);
      expect(expired[0]).toMatchObject({
        reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
        error: PROVIDER_CAPACITY_EXHAUSTED_MESSAGE,
        deliverableMessages: [retry],
      });
      expect(session.durableTurnPreparationFailed).toBe(false);
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
    });
  }

  it("does not replenish retries after a restored third retry is handed off", async () => {
    const retry = createQueuedRuntimeUserMessage({ prompt: "last permitted attempt" });
    retry.providerCapacityRetry = { startedAt: 1_000, retries: 3, notBefore: 13_000 };
    const session = makeStreamingSession({ pendingMessages: [retry] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
      capacityRetryRuntime: {
        now: () => 14_000,
        wait: async () => {
          throw new Error("must not wait again");
        },
      },
    });
    expect((await generator.next()).done).toBe(false);
    expect(retry.providerCapacityRetry).toEqual({ startedAt: 1_000, retries: 3 });
    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  for (const capacity of [true, false]) {
    it(`checks the deadline after preparing a live retry only for capacity (capacity=${capacity})`, async () => {
      const retry = createQueuedRuntimeUserMessage({ prompt: "retry work" });
      retry.clientMessageId = "failed-live-delivery";
      retry.replay = true;
      if (capacity) retry.providerCapacityRetry = { startedAt: 1_000, retries: 1 };
      const successor = createQueuedRuntimeUserMessage({ prompt: "fresh successor" });
      const session = makeStreamingSession({ pendingMessages: [retry, successor] });
      let now = 2_000;
      let released = 0;
      const expired: RuntimeUserMessage[][] = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: "dev",
        session,
        stashedMessages: new Map(),
        capacityRetryRuntime: { now: () => now },
        afterTurnEnd: () => {
          released++;
        },
        traceTurnStart: async () => {
          now = 31_000;
          return undefined;
        },
        onCapacityRetryExhausted: ({ deliverableMessages, reason }) => {
          expired.push(deliverableMessages);
          expect(reason).toBe(PROVIDER_CAPACITY_EXHAUSTED_REASON);
          expect(session.pendingMessages).toEqual([successor]);
        },
      });
      const result = await generator.next();
      expect(result.value?.message.content).toBe(capacity ? "fresh successor" : "retry work");
      expect(expired).toEqual(capacity ? [[retry]] : []);
      expect(released).toBe(capacity ? 1 : 0);
      expect(successor.providerCapacityRetry).toBeUndefined();
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
    });
  }

  for (const cancellation of ["abort", "supersession"] as const) {
    it(`cancels a restored capacity wait on ${cancellation} without delivering its old cohort`, async () => {
      const retry = createQueuedRuntimeUserMessage({ prompt: "cancelled work" });
      retry.providerCapacityRetry = { startedAt: 1_000, retries: 1, notBefore: 13_000 };
      const successor = createQueuedRuntimeUserMessage({ prompt: "successor" });
      const session = makeStreamingSession({ pendingMessages: [retry, successor] });
      const generator = createRuntimeMessageGenerator({
        sessionName: "dev",
        session,
        stashedMessages: new Map(),
        capacityRetryRuntime: {
          now: () => 8_000,
          wait: async (_delayMs, signal) => {
            if (cancellation === "abort") session.abortController.abort();
            else {
              session.currentTurnSuperseded = true;
              session.interrupted = true;
            }
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener("abort", () => resolve(), { once: true });
            });
          },
        },
      });

      const result = await generator.next();
      expect(session.pendingMessages).toEqual([successor]);
      if (cancellation === "abort") expect(result.done).toBe(true);
      else {
        expect(result.value).toMatchObject({ message: { content: "successor" } });
        expect(session.interrupted).toBe(false);
      }
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
    });
  }

  it("fails closed on malformed persisted retry scheduling and leaves independent input queued", async () => {
    const retry = createQueuedRuntimeUserMessage({ prompt: "malformed retry" });
    retry.providerCapacityRetry = { startedAt: 1_000, retries: 0, notBefore: 13_000 };
    const successor = createQueuedRuntimeUserMessage({ prompt: "successor" });
    const session = makeStreamingSession({ pendingMessages: [retry, successor] });
    const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
    await expect(generator.next()).rejects.toThrow(PROVIDER_CAPACITY_EXHAUSTED_MESSAGE);
    expect(session.pendingMessages).toEqual([successor]);
    expect(session.turnActive).toBe(false);
    expect(session.durableTurnPreparationFailed).not.toBe(true);
  });

  for (const timing of ["during wait", "during preparation"] as const) {
    it(`settles the original channel request on restored retry cancellation ${timing} before continuing`, async () => {
      const retry = createQueuedRuntimeUserMessage(channelPrompt("cancelled work", "cancelled-channel-turn"));
      retry.providerCapacityRetry = { startedAt: 1_000, retries: 1, notBefore: 13_000 };
      const successor = createQueuedRuntimeUserMessage(channelPrompt("successor", "successor-channel-turn"));
      const session = makeStreamingSession({ pendingMessages: [retry, successor] });
      let settled = false;
      let released = 0;
      let now = 8_000;
      const cancelled: RuntimeUserMessage[][] = [];
      const cancel = () => {
        session.currentTurnSuperseded = true;
        session.interrupted = true;
      };
      const generator = createRuntimeMessageGenerator({
        sessionName: "dev",
        session,
        stashedMessages: new Map(),
        capacityRetryRuntime: {
          now: () => now,
          wait: async (delayMs) => {
            now += delayMs;
            if (timing === "during wait") cancel();
          },
        },
        beforeTurnStart: ({ deliverableMessages }) => {
          if (deliverableMessages[0]?.pendingId === successor.pendingId) expect(settled).toBe(true);
        },
        transformTurnPrompt: ({ combinedPrompt }) => {
          if (timing === "during preparation") cancel();
          return combinedPrompt;
        },
        afterTurnEnd: () => {
          released++;
        },
        onCapacityRetryCancelled: async ({ deliverableMessages }) => {
          expect(session.pendingMessages).toEqual([successor]);
          cancelled.push(deliverableMessages);
          await Promise.resolve();
          settled = true;
        },
      });

      const result = await generator.next();
      expect(settled).toBe(true);
      expect(released).toBe(timing === "during preparation" ? 1 : 0);
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]?.[0]?.launchPrompt?._channelBackend?.binding.turnId).toBe("cancelled-channel-turn");
      expect(session.pendingMessages).toEqual([successor]);
      if (timing === "during wait") expect(result.value?.message.content).toBe("successor");
      else expect(result.done).toBe(true);
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
    });
  }

  it("never restores a discarded capacity cohort when cancellation reporting fails", async () => {
    const retry = createQueuedRuntimeUserMessage(channelPrompt("cancelled work", "cancelled-channel-turn"));
    retry.providerCapacityRetry = { startedAt: 1_000, retries: 1, notBefore: 13_000 };
    const successor = createQueuedRuntimeUserMessage({ prompt: "successor" });
    const session = makeStreamingSession({ pendingMessages: [retry, successor] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
      capacityRetryRuntime: {
        now: () => 8_000,
        wait: async () => {
          session.abortController.abort();
        },
      },
      onCapacityRetryCancelled: () => {
        throw new Error("channel ledger unavailable");
      },
    });
    await expect(generator.next()).rejects.toThrow("channel ledger unavailable");
    expect(session.pendingMessages).toEqual([successor]);
    expect(session.durableTurnPreparationFailed).toBe(false);
  });

  for (const interrupted of [false, true]) {
    it(`hands the next provider input to a human behind 64 reports (interrupt=${interrupted})`, async () => {
      const active = createQueuedRuntimeUserMessage(progressPrompt("active report", 0));
      const reports = Array.from({ length: 64 }, (_, index) =>
        createQueuedRuntimeUserMessage(progressPrompt(`report ${index}: evidence-${index}`, index + 1)),
      );
      const questions = Array.from({ length: 4 }, (_, index) =>
        createQueuedRuntimeUserMessage(channelPrompt(`human question ${index}`, `human-${index}`)),
      );
      const session = makeStreamingSession({ pendingMessages: [active] });
      const handoffs: RuntimeUserMessage[][] = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: "queue-fixture",
        session,
        stashedMessages: new Map(),
        beforeTurnStart: ({ deliverableMessages }) => {
          handoffs.push(deliverableMessages);
          session.currentSource = deliverableMessages[0]?.launchPrompt?.source;
        },
      });
      await generator.next();
      session.pendingMessages.push(...reports, ...questions);
      if (interrupted) {
        const successor = prepareRuntimeInterruptSuccessor("queue-fixture", session);
        expect(successor?.message.message.content).toContain("human question 0");
        expect(successor?.message.message.content).not.toContain("evidence-");
        session.interrupted = true;
        session.currentTurnSuperseded = true;
      }
      session.turnActive = false;
      session.onTurnComplete?.();
      const next = await generator.next();
      expect(next.value?.message.content).toContain("human question 0");
      expect(next.value?.message.content).not.toContain("evidence-");
      expect(handoffs[1]?.every((message) => message.launchPrompt?._channelBackend)).toBe(true);
      expect(session.pendingMessages.filter((message) => reports.includes(message))).toHaveLength(64);

      // Drain real generator turns. Every report's full content and pending id
      // must survive batching, and each original atom is acknowledged only once.
      const delivered = [...handoffs[1]!];
      let reportTurns = 0;
      while (session.pendingMessages.length > (session.currentTurnPendingIds?.length ?? 0)) {
        session.turnActive = false;
        session.onTurnComplete?.();
        const turn = await generator.next();
        const batch = handoffs[handoffs.length - 1]!;
        delivered.push(...batch);
        if (batch.some((message) => reports.some((report) => report.pendingId === message.pendingId))) {
          reportTurns++;
          for (const message of batch) expect(turn.value?.message.content).toContain(message.message.content);
        }
      }
      session.done = true;
      session.turnActive = false;
      session.onTurnComplete?.();
      expect((await generator.next()).done).toBe(true);
      expect(session.pendingMessages).toEqual([]);
      for (const report of reports) {
        expect(delivered.filter((message) => message.pendingId === report.pendingId)).toHaveLength(1);
      }
      for (let index = 0; index < 4; index++) {
        expect(delivered.map((message) => message.message.content).join("\n")).toContain(`human question ${index}`);
      }
      expect(reportTurns).toBeLessThanOrEqual(4);
    });
  }

  it("does not consolidate progress across authority, surface, completion or replay boundaries", () => {
    const first = createQueuedRuntimeUserMessage(progressPrompt("first evidence", 1));
    const compatible = createQueuedRuntimeUserMessage(progressPrompt("second evidence", 2));
    expect(
      getDeliverableRuntimeMessages(
        "queue-fixture",
        makeStreamingSession({
          pendingMessages: [first, compatible],
        }),
      ),
    ).toEqual([first, compatible]);
    for (const boundary of ["caller", "surface", "complete", "replay", "principal"] as const) {
      const other = createQueuedRuntimeUserMessage(progressPrompt("separate evidence", 3));
      if (boundary === "caller") other.launchPrompt!._turnOrigin!.callerContextId = "different-context";
      if (boundary === "surface") other.launchPrompt!.source!.threadId = "another-thread";
      if (boundary === "complete") other.launchPrompt!._slackThreadLifecycle!.eventType = "thread.close";
      if (boundary === "principal") other.launchPrompt!._turnOrigin!.principal.id = "other-agent";
      if (boundary === "replay") {
        other.replay = true;
        other.clientMessageId = "existing-attempt";
      }
      expect(
        getDeliverableRuntimeMessages(
          "queue-fixture",
          makeStreamingSession({
            pendingMessages: [first, other, compatible],
          }),
        ),
      ).toEqual([first]);
    }
  });

  it("never promotes a human through ambiguous replay or a different active surface", () => {
    const report = createQueuedRuntimeUserMessage(progressPrompt("pending reconciliation", 1));
    report.replay = true;
    report.clientMessageId = "existing-attempt";
    const human = createQueuedRuntimeUserMessage(channelPrompt("next question", "human"));
    expect(
      getDeliverableRuntimeMessages(
        "queue-fixture",
        makeStreamingSession({
          pendingMessages: [report, human],
        }),
      ),
    ).toEqual([report]);
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: { ...report.launchPrompt!.source!, threadId: "another-thread" },
      currentTurnPendingIds: [report.pendingId!],
      pendingMessages: [report, human],
    });
    expect(prepareRuntimeInterruptSuccessor("queue-fixture", session)).toBeNull();
  });

  it("bounds progress by bytes without dropping a long blocker or acknowledging arrivals during a batch", async () => {
    const first = createQueuedRuntimeUserMessage(progressPrompt("first evidence", 1));
    const second = createQueuedRuntimeUserMessage(progressPrompt("second evidence", 2));
    const blocker = createQueuedRuntimeUserMessage(progressPrompt(`BLOCKER: ${"x".repeat(33 * 1024)}`, 3));
    const session = makeStreamingSession({ pendingMessages: [first, second, blocker] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "queue-fixture",
      session,
      stashedMessages: new Map(),
    });
    const batch = await generator.next();
    expect(batch.value?.message.content).toContain("first evidence");
    expect(batch.value?.message.content).toContain("second evidence");
    expect(batch.value?.message.content).not.toContain("BLOCKER:");
    const arrival = createQueuedRuntimeUserMessage(progressPrompt("new decision during delivery", 4));
    session.pendingMessages.push(arrival);
    session.turnActive = false;
    session.onTurnComplete?.();
    const next = await generator.next();
    expect(next.value?.message.content).toContain(blocker.message.content);
    expect(session.pendingMessages).toEqual([blocker, arrival]);
    session.done = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    await generator.next();
    expect(session.pendingMessages).toEqual([arrival]);
  });

  it("replays the complete original progress batch under its original delivery id", async () => {
    const reports = [1, 2, 3].map((index) =>
      createQueuedRuntimeUserMessage(progressPrompt(`evidence ${index}`, index)),
    );
    const session = makeStreamingSession({ pendingMessages: [...reports] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "queue-fixture",
      session,
      stashedMessages: new Map(),
    });
    const original = (await generator.next()).value!;
    for (const report of reports) report.replay = true;
    const human = createQueuedRuntimeUserMessage(channelPrompt("arrived after ambiguous delivery", "later"));
    session.pendingMessages.push(human);
    session.interrupted = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    const retry = (await generator.next()).value!;
    expect(retry.message.content).toBe(original.message.content);
    expect(retry.clientMessageId).toBe(original.clientMessageId);
    expect(retry.replay).toBe(true);
    expect(session.currentTurnPendingIds).toEqual(reports.map((report) => report.pendingId!));
    session.done = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    await generator.next();
    expect(session.pendingMessages).toEqual([human]);
  });

  for (const restored of [false, true]) {
    for (const humanArrives of [false, true]) {
      it(`retries the complete capacity-rejected report cohort before fresh input (restored=${restored}, human=${humanArrives})`, async () => {
        let reports = [1, 2, 3].map((index) =>
          createQueuedRuntimeUserMessage(progressPrompt(`retry evidence ${index}`, index)),
        );
        let session = makeStreamingSession({ pendingMessages: [...reports] });
        let now = 8_000;
        const waits: number[] = [];
        const createGenerator = () =>
          createRuntimeMessageGenerator({
            sessionName: "queue-fixture",
            session,
            stashedMessages: new Map(),
            capacityRetryRuntime: {
              now: () => now,
              wait: async (delayMs) => {
                waits.push(delayMs);
                now += delayMs;
              },
            },
          });
        let generator = createGenerator();
        const original = (await generator.next()).value!;
        for (const report of reports) {
          report.providerCapacityRetry = {
            startedAt: 1_000,
            retries: 1,
            ...(restored ? { notBefore: 13_000 } : {}),
          };
          report.replay = false;
        }
        const fresh = createQueuedRuntimeUserMessage(progressPrompt("new report after failure", 4));
        const human = createQueuedRuntimeUserMessage(channelPrompt("human after failure", "later"));
        session.pendingMessages.push(fresh, ...(humanArrives ? [human] : []));
        if (restored) {
          await generator.return(undefined);
          // Restart snapshots carry scheduled retries as pending-only work,
          // retaining the prior physical id and explicitly clearing replay.
          session = makeStreamingSession({ pendingMessages: structuredClone(session.pendingMessages) });
          reports = session.pendingMessages.slice(0, reports.length);
          generator = createGenerator();
        } else {
          session.interrupted = true;
          session.turnActive = false;
          session.onTurnComplete?.();
        }

        const retry = (await generator.next()).value!;
        expect(retry.message.content).toBe(original.message.content);
        expect(retry.clientMessageId).not.toBe(original.clientMessageId);
        expect(retry.replay).toBe(false);
        expect(session.currentTurnPendingIds).toEqual(reports.map((report) => report.pendingId!));
        expect(reports.map((report) => report.providerCapacityRetry)).toEqual(
          reports.map(() => ({ startedAt: 1_000, retries: 1 })),
        );
        expect(waits).toEqual(restored ? [5_000] : []);

        session.turnActive = false;
        session.onTurnComplete?.();
        const successor = (await generator.next()).value!;
        expect(successor.message.content).toContain(humanArrives ? "human after failure" : "new report after failure");
        expect(successor.message.content).not.toContain("retry evidence");
        expect(
          session.pendingMessages.some((message) => reports.some((report) => report.pendingId === message.pendingId)),
        ).toBe(false);
        expect(session.pendingMessages.every((message) => message.providerCapacityRetry === undefined)).toBe(true);
        session.done = true;
        session.turnActive = false;
        session.onTurnComplete?.();
        await generator.next();
        expect(session.pendingMessages.map((message) => message.pendingId)).toEqual(
          humanArrives ? [fresh.pendingId!] : [],
        );
      });
    }
  }

  it("keeps a Slack DM turn ahead of a system return addressed to the default DM", () => {
    const active = createQueuedRuntimeUserMessage(surfacePrompt("private DM request", "slack", "D_SOURCE"));
    const notification = createQueuedRuntimeUserMessage({
      ...surfacePrompt("[System] Inform: another thread finished", "slack", "D_DEFAULT"),
      deliveryBarrier: "after_tool",
    });
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: active.launchPrompt!.source,
      currentReplyTarget: active.launchPrompt!.source,
      currentTurnToolStarted: true,
      toolRunning: false,
      pendingMessages: [active, notification],
      currentTurnPendingIds: [active.pendingId!],
    });

    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    expect(session.pendingMessages).toEqual([active, notification]);
    expect(session.currentSource).toEqual(active.launchPrompt!.source);
    expect(session.currentReplyTarget).toEqual(active.launchPrompt!.source);
  });

  for (const boundary of ["source-less", "thread", "account"] as const) {
    for (const barrier of ["after_tool", "immediate_interrupt"] as const) {
      it(`does not cross a ${boundary} boundary for ${barrier} input`, () => {
        const source = {
          channel: "slack",
          accountId: "slack-a",
          instanceId: "instance-a",
          chatId: "D_SOURCE",
        };
        const incomingSource =
          boundary === "source-less"
            ? undefined
            : boundary === "thread"
              ? { ...source, threadId: "thread-1" }
              : { ...source, accountId: "slack-b", instanceId: "instance-b" };
        const active = createQueuedRuntimeUserMessage({ prompt: "private request", source });
        const incoming = createQueuedRuntimeUserMessage({
          prompt: "[System] Inform: other work finished",
          source: incomingSource,
          deliveryBarrier: barrier,
          _turnOrigin: buildSessionRelayTurnOrigin("inform"),
        });
        const session = makeStreamingSession({
          turnActive: true,
          currentSource: source,
          currentReplyTarget: source,
          currentTurnPendingIds: [active.pendingId!],
          pendingMessages: [active, incoming],
        });

        expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
        expect(session.pendingMessages).toEqual([active, incoming]);
        expect(session.currentReplyTarget).toEqual(source);
      });
    }
  }
  it("shares post-interrupt retention without changing pending identity or order", () => {
    const accepted = createQueuedRuntimeUserMessage({ prompt: "accepted request" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "queued successor", deliveryBarrier: "after_task" });
    const session = makeStreamingSession({
      pendingMessages: [accepted, successor],
      currentTurnPendingIds: [accepted.pendingId!],
      interrupted: true,
    });

    const retained = getRuntimeMessagesAfterTurn(session, new Set([accepted.pendingId!]));

    expect(retained).toBe(session.pendingMessages);
    expect(retained).toEqual([accepted, successor]);
    expect(retained[0]).toBe(accepted);
    expect(retained[1]?.deliveryBarrier).toBe("after_task");
    expect(session.interrupted).toBe(true);
    expect(session.currentTurnPendingIds).toEqual([accepted.pendingId!]);
  });

  it("uses live superseded IDs rather than captured normal-completion IDs", () => {
    const accepted = createQueuedRuntimeUserMessage({ prompt: "superseded request" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "replacement request" });
    const session = makeStreamingSession({
      pendingMessages: [accepted, successor],
      currentTurnPendingIds: [accepted.pendingId!],
      currentTurnSuperseded: true,
      interrupted: true,
    });

    expect(getRuntimeMessagesAfterTurn(session, new Set([successor.pendingId!]))).toEqual([successor]);
    expect(session.pendingMessages).toEqual([accepted, successor]);
    expect(session.currentTurnSuperseded).toBe(true);
  });

  it("uses captured yielded IDs for normal completion and keeps unnamed queued atoms", () => {
    const accepted = createQueuedRuntimeUserMessage({ prompt: "completed request" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "later request" });
    const unnamed = { ...createQueuedRuntimeUserMessage({ prompt: "unnamed" }), pendingId: undefined };
    const session = makeStreamingSession({
      pendingMessages: [accepted, successor, unnamed],
      currentTurnPendingIds: [successor.pendingId!],
    });

    expect(getRuntimeMessagesAfterTurn(session, new Set([accepted.pendingId!]))).toEqual([successor, unnamed]);
    expect(session.pendingMessages).toEqual([accepted, successor, unnamed]);
  });

  it("preserves conservative interrupted selection when current-turn IDs are absent", () => {
    const accepted = createQueuedRuntimeUserMessage({ prompt: "unclassified request" });
    const session = makeStreamingSession({
      pendingMessages: [accepted],
      currentTurnSuperseded: true,
      interrupted: true,
    });

    expect(getRuntimeMessagesAfterTurn(session, new Set([accepted.pendingId!]))).toBe(session.pendingMessages);
    expect(session.currentTurnPendingIds).toBeUndefined();
  });

  it.each([false, true])("isolates a cron from adjacent non-cron input on the same surface (bound: %s)", (bound) => {
    const { source, _channelBackend } = channelPrompt("scheduled", "cron-turn");
    const cron = createQueuedRuntimeUserMessage({
      prompt: "scheduled",
      source,
      _cron: true,
      _jobId: "job",
      _cronRunId: "run",
      ...(bound ? { _channelBackend } : {}),
    });
    const other = createQueuedRuntimeUserMessage({ prompt: "independent", source, _heartbeat: true });
    for (const pendingMessages of [
      [cron, other],
      [other, cron],
    ]) {
      const session = makeStreamingSession({ pendingMessages });
      expect(getDeliverableRuntimeMessages("dev", session)).toEqual([pendingMessages[0]]);
    }
  });

  it("keeps admitted cron runs separate and preserves their identity in continuations", () => {
    const first = createQueuedRuntimeUserMessage({
      prompt: "first",
      _cron: true,
      _jobId: "job",
      _cronRunId: "run-1",
      _cronReplyExpected: true,
      _cronReplyMissing: true,
    });
    const second = createQueuedRuntimeUserMessage({
      prompt: "second",
      _cron: true,
      _jobId: "job",
      _cronRunId: "run-2",
    });
    const session = makeStreamingSession({ pendingMessages: [first, second] });
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([first]);
    expect(pickRuntimeTurnAuthorityEnvelope(first.launchPrompt)).toMatchObject({
      _cron: true,
      _jobId: "job",
      _cronRunId: "run-1",
      _cronReplyExpected: true,
      _cronReplyMissing: true,
    });
  });
  describe("trigger fires that lend their owner's authority", () => {
    /** The trigger's own session: the snapshot names it when the fire was sent there. */
    const OWN_SESSION = "agent:dev:trigger:trg_1:own";
    const authority = (
      ownerPrincipal: string,
      ownerIsOperator = false,
      triggerId = "trg_1",
      ownSessionKey: string | null = OWN_SESSION,
    ) => ({ triggerId, ownerPrincipal, ownerIsOperator, ownSessionKey });
    const fire = (text: string, snapshot?: ReturnType<typeof authority>) =>
      createQueuedRuntimeUserMessage({
        prompt: text,
        _trigger: true,
        _triggerId: snapshot?.triggerId ?? "trg_1",
        ...(snapshot ? { _triggerAuthority: snapshot } : {}),
      });

    it("are isolated envelopes only when a person owns the trigger and the fire runs in its own session", () => {
      const isolated = (snapshot?: unknown) =>
        hasIsolatedRuntimeTurnEnvelope({ _triggerAuthority: snapshot } as Parameters<
          typeof hasIsolatedRuntimeTurnEnvelope
        >[0]);
      expect(isolated(authority("operator", true))).toBe(true);
      // An observation notice is always its own turn (N2 on #943).
      expect(
        hasIsolatedRuntimeTurnEnvelope({
          _observationNotice: { bindingId: "ob_1", sourceSessionKey: "agent:a:main" },
        }),
      ).toBe(true);
      expect(isolated(authority("contact:c_ana"))).toBe(true);
      // Nobody to act for.
      expect(isolated(authority("unknown"))).toBe(false);
      expect(isolated(authority("agent:helper"))).toBe(false);
      expect(isolated(undefined)).toBe(false);
      // A person's trigger fired into a session that is not its own lends
      // nothing, so it is delivered as every trigger fire always was.
      expect(isolated(authority("operator", true, "trg_1", null))).toBe(false);
      expect(isolated(authority("contact:c_ana", false, "trg_1", null))).toBe(false);
    });

    it("never throw on a snapshot that is not one", () => {
      for (const malformed of ["operator", 7, true, [], {}, { ownerPrincipal: 3, ownSessionKey: OWN_SESSION }]) {
        const prompt = { prompt: "x", _trigger: true, _triggerId: "trg_1", _triggerAuthority: malformed } as never;
        expect(hasIsolatedRuntimeTurnEnvelope(prompt)).toBe(false);
      }
    });

    it("never share a turn with another trigger's prompt, in either order", () => {
      const theirs = fire("their text", authority("contact:c_ana", false, "trg_ana"));
      const mine = fire("my text", authority("operator", true, "trg_op"));

      // The contact's prompt first: it must not run under the operator's envelope, which would come last.
      const contactFirst = makeStreamingSession({ pendingMessages: [theirs, mine] });
      expect(getDeliverableRuntimeMessages("dev", contactFirst)).toEqual([theirs]);
      const operatorFirst = makeStreamingSession({ pendingMessages: [mine, theirs] });
      expect(getDeliverableRuntimeMessages("dev", operatorFirst)).toEqual([mine]);
    });

    it("never share a turn with a prompt that carries no actor at all", () => {
      const inform = createQueuedRuntimeUserMessage({ prompt: "[System] Inform: a job finished" });
      const mine = fire("my text", authority("operator", true));

      expect(getDeliverableRuntimeMessages("dev", makeStreamingSession({ pendingMessages: [inform, mine] }))).toEqual([
        inform,
      ]);
      expect(getDeliverableRuntimeMessages("dev", makeStreamingSession({ pendingMessages: [mine, inform] }))).toEqual([
        mine,
      ]);
    });

    it("leave fires that lend nothing folding as they always did", () => {
      const first = fire("first", authority("unknown"));
      const second = fire("second");
      // A person's trigger in the agent's main session, or in a chat's: no authority, no isolation.
      const third = fire("third", authority("operator", true, "trg_1", null));
      const session = makeStreamingSession({ pendingMessages: [first, second, third] });
      expect(getDeliverableRuntimeMessages("dev", session)).toEqual([first, second, third]);
    });

    it("lose the snapshot should prompts be folded together anyway", () => {
      type FoldablePrompt = Parameters<typeof createQueuedRuntimeUserMessage>[0];
      const snapshot = authority("operator", true);
      const prompt: FoldablePrompt = { prompt: "x", _trigger: true, _triggerId: "trg_1", _triggerAuthority: snapshot };
      expect(withoutSharedTriggerAuthority(prompt, 1)).toBe(prompt);
      expect(withoutSharedTriggerAuthority(prompt, 0)).toBe(prompt);
      const folded = withoutSharedTriggerAuthority(prompt, 2);
      expect({ ...folded }).toEqual({ prompt: "x", _trigger: true, _triggerId: "trg_1" });
      expect(folded).not.toHaveProperty("_triggerAuthority");
      const bare: FoldablePrompt = { prompt: "y" };
      expect(withoutSharedTriggerAuthority(bare, 5)).toBe(bare);
    });

    it("lose the snapshot for text that is not the fire's own, however many prompts it came from", () => {
      type FoldablePrompt = Parameters<typeof createQueuedRuntimeUserMessage>[0];
      const prompt: FoldablePrompt = {
        prompt: "x",
        _trigger: true,
        _triggerId: "trg_1",
        _triggerAuthority: authority("operator", true),
      };
      const stripped = withoutTriggerAuthority(prompt);
      expect({ ...stripped }).toEqual({ prompt: "x", _trigger: true, _triggerId: "trg_1" });
      expect(stripped).not.toHaveProperty("_triggerAuthority");
      // The prompt it was given is left as it was, and one with no snapshot is returned as is.
      expect(prompt._triggerAuthority).toEqual(authority("operator", true));
      const bare: FoldablePrompt = { prompt: "y", _trigger: true, _triggerId: "trg_1" };
      expect(withoutTriggerAuthority(bare)).toBe(bare);
      expect(withoutTriggerAuthority({})).toEqual({});
    });
  });

  it("keeps the trigger owner a turn was fired with in its continuations", () => {
    const authority = {
      triggerId: "trg_1",
      ownerPrincipal: "contact:c_ana",
      ownerIsOperator: false,
      ownSessionKey: "agent:dev:trigger:trg_1:own",
    };
    const fired = createQueuedRuntimeUserMessage({
      prompt: "row created",
      _trigger: true,
      _triggerId: "trg_1",
      _triggerAuthority: authority,
    });
    const envelope = pickRuntimeTurnAuthorityEnvelope(fired.launchPrompt);
    expect(envelope).toEqual({ _trigger: true, _triggerId: "trg_1", _triggerAuthority: authority });
    expect(envelope._triggerAuthority).not.toBe(authority);
    // A prompt that is not a trigger's never carries one.
    expect(pickRuntimeTurnAuthorityEnvelope({ prompt: "x", _triggerAuthority: authority })).toEqual({});
    // A background MCP call's delivery keeps its automation marker on a continuation.
    const mcpCall = { id: "mc_01jd8x00000000000000000000", server: "console", tool: "publish", status: "ok" };
    expect(pickRuntimeTurnAuthorityEnvelope({ prompt: "result", _mcpCall: mcpCall })).toEqual({ _mcpCall: mcpCall });
  });

  it("distinguishes host write-ahead from Codex and Pi asynchronous tool observation", () => {
    expect(resolveRuntimeToolEffectFence("claude", "ravi-host")).toBe("host_write_ahead");
    expect(resolveRuntimeToolEffectFence("grok", "ravi-host")).toBe("host_write_ahead");
    expect(resolveRuntimeToolEffectFence("codex", "ravi-host")).toBe("provider_event_only");
    expect(resolveRuntimeToolEffectFence("pi", "provider-native")).toBe("provider_event_only");
    expect(resolveRuntimeToolEffectFence("pi", "ravi-host")).toBe("provider_event_only");
  });

  it("refreshes lastActivity when a new turn starts on a reused session", async () => {
    const staleActivityAt = Date.now() - 15 * 60 * 1000;
    const queuedMessage = createQueuedRuntimeUserMessage({ prompt: "continua" });
    const session = makeStreamingSession({
      pendingMessages: [queuedMessage],
      lastActivity: staleActivityAt,
      durableTurnPreparationFailed: true,
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    const result = await generator.next();

    expect(result.done).toBe(false);
    expect(result.value).toMatchObject({
      type: "user",
      message: { role: "user", content: "continua" },
    });
    expect(session.turnActive).toBe(true);
    expect(session.durableTurnPreparationFailed).toBe(false);
    expect(session.lastActivity).toBeGreaterThan(staleActivityAt);

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("yields the session's current model, effort and thinking with each turn", async () => {
    const session = makeStreamingSession({
      pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "task turn" })],
      currentEffort: "low",
      currentThinking: "verbose",
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
      beforeTurnStart: () => {
        session.currentModel = "task-model";
        session.currentEffort = "xhigh";
      },
    });

    const result = await generator.next();

    expect(result.value).toMatchObject({
      runtimeOptions: { model: "task-model", effort: "xhigh", thinking: "verbose" },
    });
    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("cancels idle session eviction when a new turn starts", async () => {
    const idleTimer = setTimeout(() => {}, 60_000);
    const queuedMessage = createQueuedRuntimeUserMessage({ prompt: "voltei" });
    const session = makeStreamingSession({
      pendingMessages: [queuedMessage],
      idleSessionEvictionTimer: idleTimer,
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    await generator.next();

    expect(session.idleSessionEvictionTimer).toBeUndefined();

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("fails closed before provider delivery when durable turn preparation fails", async () => {
    const queuedMessage = createQueuedRuntimeUserMessage({ prompt: "must stay durable" });
    const session = makeStreamingSession({
      pendingMessages: [queuedMessage],
      currentCrashRecoveryAttemptId: "stale-attempt",
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
      traceTurnStart: () => {
        throw new Error("ledger unavailable");
      },
    });

    await expect(generator.next()).rejects.toThrow("ledger unavailable");
    expect(session.pendingMessages).toEqual([queuedMessage]);
    expect(session.turnActive).toBe(false);
    expect(session.currentTurnPendingIds).toBeUndefined();
    expect(session.currentTraceTurnId).toBeUndefined();
    expect(session.currentCrashRecoveryAttemptId).toBeUndefined();
    expect(session.durableTurnPreparationFailed).toBe(true);
    expect(session.onTurnComplete).toBeNull();
  });

  it("retains a terminal latch until the next physical handoff begins", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "already complete" });
    const successor = createQueuedRuntimeUserMessage({ prompt: "next turn" });
    const session = makeStreamingSession({ pendingMessages: [active] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    expect((await generator.next()).value).toMatchObject({
      message: { content: "already complete" },
    });
    session.pendingMessages.push(successor);
    session.currentCrashRecoveryTerminal = {
      status: "complete",
      completedAt: Date.now(),
      startedTool: false,
      materializedOutput: false,
    };

    const nextTurn = generator.next();
    session.onTurnComplete?.();

    // Snapshot code may run synchronously in this exact terminal->drain gap.
    expect(session.currentCrashRecoveryTerminal?.status).toBe("complete");
    expect((await nextTurn).value).toMatchObject({
      message: { content: "next turn" },
    });
    expect(session.currentCrashRecoveryTerminal).toBeUndefined();

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("clears idle session eviction timer during runtime shutdown", () => {
    const idleTimer = setTimeout(() => {}, 60_000);
    const session = makeStreamingSession({
      idleSessionEvictionTimer: idleTimer,
    });

    shutdownRuntimeStreamingSession(session, "test");

    expect(session.idleSessionEvictionTimer).toBeUndefined();
    expect(session.done).toBe(true);
  });

  it("keeps the original launch prompt envelope on queued messages", () => {
    const queuedMessage = createQueuedRuntimeUserMessage({
      prompt: "continua",
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
      taskBarrierTaskId: "task-1",
      source: {
        channel: "whatsapp",
        accountId: "main",
        chatId: "group:1",
        sourceMessageId: "wamid-1",
      },
      context: {
        channelId: "whatsapp",
        channelName: "WhatsApp",
        accountId: "main",
        chatId: "group:1",
        messageId: "wamid-1",
        senderId: "user-1",
        isGroup: true,
        timestamp: 1,
      },
      _agentId: "e2-filipe",
    });

    expect(queuedMessage.launchPrompt).toMatchObject({
      prompt: "continua",
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
      taskBarrierTaskId: "task-1",
      source: {
        channel: "whatsapp",
        accountId: "main",
        chatId: "group:1",
        sourceMessageId: "wamid-1",
      },
      context: {
        messageId: "wamid-1",
        senderId: "user-1",
      },
      _agentId: "e2-filipe",
    });
    expect(queuedMessage.deliveryBarrierSource).toBe("default");
  });

  it("does not request provider interrupt while the runtime is between turns", () => {
    const session = makeStreamingSession({
      turnActive: false,
      pushMessage: null,
      pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "continua" })],
    });

    expect(shouldInterruptRuntimeForIncoming("dev", session, "after_tool")).toEqual({
      interrupt: false,
      reason: "idle_gap",
    });
  });

  it("still requests provider interrupt for active text generation", () => {
    const session = makeStreamingSession({
      turnActive: true,
      pushMessage: null,
    });

    expect(shouldInterruptRuntimeForIncoming("dev", session, "after_tool")).toEqual({
      interrupt: true,
      reason: "response",
    });
  });

  it("queues behind a short tool and interrupts behind a long one", () => {
    const shortTool = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      currentToolSafety: "unsafe",
      currentToolName: "bash",
      toolStartTime: Date.now() - 2_000,
    });
    // 2s: enfileirar é melhor, porque a tool termina e a mensagem entra em seguida.
    expect(shouldInterruptRuntimeForIncoming("dev", shortTool, "after_tool")).toEqual({
      interrupt: false,
      reason: "tool",
    });

    const longTool = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      currentToolSafety: "unsafe",
      currentToolName: "bash",
      toolStartTime: Date.now() - 30_000,
    });
    // 30s e unsafe: ainda assim interrompe. A mensagem da pessoa não fica presa
    // atrás de um `sleep 100`.
    expect(shouldInterruptRuntimeForIncoming("dev", longTool, "after_tool")).toEqual({
      interrupt: true,
      reason: "long_running_tool",
    });
  });

  it("keeps an end-of-turn follow-up queued behind a long tool and active text", () => {
    const longTool = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      currentToolSafety: "unsafe",
      currentToolName: "bash",
      toolStartTime: Date.now() - 30_000,
    });
    expect(shouldInterruptRuntimeForIncoming("dev", longTool, "after_response")).toEqual({
      interrupt: false,
      reason: "tool",
    });

    const generating = makeStreamingSession({ turnActive: true, pushMessage: null });
    expect(shouldInterruptRuntimeForIncoming("dev", generating, "after_response")).toEqual({
      interrupt: false,
      reason: "response",
    });
  });

  it("keeps a cloud return pending behind a human tool and the next ready contact input", () => {
    const target = { channel: "custom", accountId: "a", chatId: "c" };
    const cloud = createQueuedRuntimeUserMessage({
      prompt: "run result",
      source: { ...target, actorType: "system" },
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
    });
    const contact = createQueuedRuntimeUserMessage({
      prompt: "follow-up",
      source: { ...target, actorType: "contact", contactId: "person" },
    });
    const active = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      toolStartTime: Date.now() - 60000,
      pendingMessages: [cloud],
    });
    expect(shouldInterruptRuntimeForIncoming("main", active, cloud.deliveryBarrier!).interrupt).toBe(false);
    active.pendingMessages.push(contact);
    active.toolRunning = false;
    active.turnActive = false;
    expect(getDeliverableRuntimeMessages("main", active)).toEqual([contact]);
    expect(active.pendingMessages).toEqual([cloud, contact]);
    active.pendingMessages = getRuntimeMessagesAfterTurn(active, new Set([contact.pendingId!]));
    expect(getDeliverableRuntimeMessages("main", active)).toEqual([cloud]);
  });

  it("never lets a default system notice interrupt a running turn", () => {
    // 24/11: o retorno `thread.closed` saía com after_tool e cortava a ferramenta
    // do main; o modelo lia "the user doesn't want to proceed" sem ninguém ter recusado.
    const systemSource = {
      channel: "slack",
      accountId: "ravi-slack",
      chatId: "D0C8BEV8QUR",
      actorType: "system",
    } as const;
    const closedNotice = createQueuedRuntimeUserMessage({
      prompt: "[System] Inform: thread concluída",
      source: systemSource,
      deliveryBarrier: "after_tool",
      deliveryBarrierSource: "default",
    });
    expect(closedNotice.deliveryBarrier).toBe("after_response");
    for (const barrier of ["after_tool", "immediate_interrupt"] as const) {
      expect(getRuntimePromptDeliveryBarrier({ prompt: "x", source: systemSource, deliveryBarrier: barrier })).toBe(
        "after_response",
      );
    }
    expect(getRuntimePromptDeliveryBarrier({ prompt: "x", source: systemSource })).toBe("after_response");

    const longTool = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      currentToolName: "bash",
      toolStartTime: Date.now() - 30_000,
    });
    expect(shouldInterruptRuntimeForIncoming("main", longTool, closedNotice.deliveryBarrier!)).toEqual({
      interrupt: false,
      reason: "tool",
    });
    const betweenTools = makeStreamingSession({ turnActive: true, pushMessage: null });
    expect(shouldInterruptRuntimeForIncoming("main", betweenTools, closedNotice.deliveryBarrier!)).toEqual({
      interrupt: false,
      reason: "response",
    });
  });

  it("keeps explicit system interrupts and human steering untouched", () => {
    const systemSource = { channel: "slack", accountId: "a", chatId: "c", actorType: "system" } as const;
    expect(
      getRuntimePromptDeliveryBarrier({
        prompt: "x",
        source: systemSource,
        deliveryBarrier: "immediate_interrupt",
        deliveryBarrierSource: "explicit",
      }),
    ).toBe("immediate_interrupt");
    const humanSource = { channel: "slack", accountId: "a", chatId: "c", actorType: "contact" } as const;
    expect(getRuntimePromptDeliveryBarrier({ prompt: "x", source: humanSource })).toBe("after_tool");
    expect(getRuntimePromptDeliveryBarrier({ prompt: "x" })).toBe("after_tool");
  });

  it("lets an explicit interrupt win over a running tool", () => {
    const session = makeStreamingSession({
      turnActive: true,
      toolRunning: true,
      currentToolSafety: "unsafe",
      currentToolName: "bash",
      toolStartTime: Date.now() - 500,
    });

    // 500ms de tool: curto demais para o limiar, mas o pedido é explícito.
    expect(shouldInterruptRuntimeForIncoming("dev", session, "immediate_interrupt")).toEqual({
      interrupt: true,
      reason: "explicit_interrupt",
    });
  });

  it("keeps every interrupt lane closed while a provider tool callback is being delivered", () => {
    const session = makeStreamingSession({
      turnActive: true,
      toolRunning: false,
      currentToolSafety: "safe",
      toolResultDeliveryPending: true,
    });

    for (const barrier of ["immediate_interrupt", "after_tool", "after_response", "after_task"] as const) {
      expect(canReleaseRuntimeDeliveryBarrier("dev", session, barrier, undefined, false)).toBe(false);
    }
    expect(shouldInterruptRuntimeForIncoming("dev", session, "immediate_interrupt")).toEqual({
      interrupt: false,
      reason: "tool_result_delivery",
    });
    expect(shouldInterruptRuntimeForIncoming("dev", session, "after_tool")).toEqual({
      interrupt: false,
      reason: "tool_result_delivery",
    });
  });

  it("delivers the steering prompt next instead of replaying the superseded channel turn", async () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("implement the old plan", "turn-a"));
    const steering = createQueuedRuntimeUserMessage(channelPrompt("stop and use the new plan", "turn-b"));
    const session = makeStreamingSession({
      pendingMessages: [active],
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    const first = await generator.next();
    expect(first.value).toMatchObject({
      message: { content: "implement the old plan" },
    });

    session.pendingMessages.push(steering);
    session.currentTurnSuperseded = true;
    session.interrupted = true;
    session.turnActive = false;
    session.onTurnComplete?.();

    const second = await generator.next();
    expect(second.value).toMatchObject({
      message: { content: "stop and use the new plan" },
    });
    expect(session.pendingMessages).toEqual([steering]);

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("wakes the generator and drains after_tool FIFO after a fatal tool barrier clears", async () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "run bash", deliveryBarrier: "after_tool" });
    const first = createQueuedRuntimeUserMessage({ prompt: "first follow-up", deliveryBarrier: "after_tool" });
    const second = createQueuedRuntimeUserMessage({ prompt: "second follow-up", deliveryBarrier: "after_tool" });
    const session = makeStreamingSession({
      pendingMessages: [active],
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    expect((await generator.next()).value).toMatchObject({
      message: { content: "run bash" },
    });

    session.toolRunning = true;
    session.pendingMessages.push(first, second);
    expect(canReleaseRuntimeDeliveryBarrier("dev", session, "after_tool")).toBe(false);
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([]);

    session.toolRunning = false;
    session.turnActive = false;
    expect(canReleaseRuntimeDeliveryBarrier("dev", session, "after_tool")).toBe(true);
    session.onTurnComplete?.();

    expect((await generator.next()).value).toMatchObject({
      message: { content: "first follow-up\n\nsecond follow-up" },
    });
    expect(session.pendingMessages.map((message) => message.message.content)).toEqual([
      "first follow-up",
      "second follow-up",
    ]);

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("coalesces a compatible channel backlog behind the latest interrupting prompt", async () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
    const queued = createQueuedRuntimeUserMessage(channelPrompt("first steering detail", "turn-b"));
    const latest = createQueuedRuntimeUserMessage(channelPrompt("latest steering direction", "turn-c"));
    const session = makeStreamingSession({ pendingMessages: [active] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    expect((await generator.next()).value).toMatchObject({
      message: { content: "old active work" },
    });
    // The provider is already streaming the active turn, so its input is not carried forward.
    session.currentTurnProviderAcknowledged = true;
    session.pendingMessages.push(queued, latest);

    const prepared = prepareRuntimeInterruptSuccessor("dev", session);

    expect(prepared?.coalescedMessages).toEqual([queued]);
    expect(session.pendingMessages).toHaveLength(2);
    expect(session.pendingMessages[0]).toBe(active);
    expect(session.pendingMessages[1]).toMatchObject({
      pendingId: latest.pendingId,
      message: { content: "first steering detail\n\nlatest steering direction" },
      launchPrompt: {
        prompt: "first steering detail\n\nlatest steering direction",
        _channelBackend: { binding: { turnId: "turn-c" } },
      },
    });

    session.currentTurnSuperseded = true;
    session.interrupted = true;
    session.turnActive = false;
    session.onTurnComplete?.();

    expect((await generator.next()).value).toMatchObject({
      message: { content: "first steering detail\n\nlatest steering direction" },
    });

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("preserves FIFO instead of combining or reordering different actors", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("active", "turn-a"));
    const otherActor = createQueuedRuntimeUserMessage(channelPrompt("other actor", "turn-b", "user-b"));
    const latest = createQueuedRuntimeUserMessage(channelPrompt("latest", "turn-c", "user-a"));
    const session = makeStreamingSession({
      turnActive: true,
      pendingMessages: [active, otherActor, latest],
      currentTurnPendingIds: [active.pendingId!],
    });

    const prepared = prepareRuntimeInterruptSuccessor("dev", session);

    expect(prepared?.coalescedMessages).toEqual([]);
    expect(prepared?.message).toBe(otherActor);
    expect(session.pendingMessages.map((message) => message.message.content)).toEqual([
      "active",
      "other actor",
      "latest",
    ]);
  });

  it("keeps different queued threads behind the active reply surface", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("active", "turn-a"));
    const firstThread = createQueuedRuntimeUserMessage(channelPrompt("thread one", "turn-b", "user-a", "thread-1"));
    const secondThread = createQueuedRuntimeUserMessage(channelPrompt("thread two", "turn-c", "user-a", "thread-2"));
    const session = makeStreamingSession({
      turnActive: true,
      pendingMessages: [active, firstThread, secondThread],
      currentTurnPendingIds: [active.pendingId!],
    });

    const prepared = prepareRuntimeInterruptSuccessor("dev", session);

    expect(prepared).toBeNull();
    expect(session.pendingMessages).toEqual([active, firstThread, secondThread]);
  });

  it("does not fold Ravi Commands into conversational steering", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("active", "turn-a"));
    const command = createQueuedRuntimeUserMessage({
      ...channelPrompt("#deploy", "turn-b"),
      commands: [
        {
          id: "deploy",
          scope: "agent",
          sourcePath: "/commands/deploy.md",
          originalText: "#deploy",
          arguments: "",
          renderedPromptSha256: "a".repeat(64),
        },
      ],
    });
    const steering = createQueuedRuntimeUserMessage(channelPrompt("after command", "turn-c"));
    const session = makeStreamingSession({
      turnActive: true,
      pendingMessages: [active, command, steering],
      currentTurnPendingIds: [active.pendingId!],
    });

    const prepared = prepareRuntimeInterruptSuccessor("dev", session);

    expect(prepared?.coalescedMessages).toEqual([]);
    expect(prepared?.message).toBe(command);
    expect(session.pendingMessages).toEqual([active, command, steering]);
  });

  it("replays an active prompt marked for provider reconciliation", async () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("keep this work", "turn-a"));
    const session = makeStreamingSession({
      pendingMessages: [active],
    });
    const generator = createRuntimeMessageGenerator({
      sessionName: "dev",
      session,
      stashedMessages: new Map(),
    });

    const first = await generator.next();
    expect(first.value).toMatchObject({
      clientMessageId: expect.stringContaining("ravi:"),
      replay: false,
    });
    active.replay = true;
    session.interrupted = true;
    session.turnActive = false;
    session.onTurnComplete?.();

    const replay = await generator.next();
    expect(replay.value).toMatchObject({
      message: { content: "keep this work" },
      clientMessageId: first.value?.clientMessageId,
      replay: true,
    });
    expect(session.pendingMessages).toEqual([active]);

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("keeps later messages out of a stashed delivery attempt", () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "original" });
    active.clientMessageId = "ravi:original";
    active.replay = true;
    const later = createQueuedRuntimeUserMessage({ prompt: "later" });
    const session = makeStreamingSession({
      pendingMessages: [active, later],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([active]);
  });

  it("never folds queued messages from different senders into one turn", () => {
    const source = { channel: "whatsapp", accountId: "wa", chatId: "group:1" };
    const stranger = createQueuedRuntimeUserMessage({
      prompt: "stranger",
      source: { ...source, actorType: "unknown", normalizedSenderId: "5511900000001" },
    });
    const owner = createQueuedRuntimeUserMessage({
      prompt: "owner",
      source: { ...source, actorType: "contact", contactId: "owner" },
    });
    const ownerAgain = createQueuedRuntimeUserMessage({
      prompt: "owner again",
      source: { ...source, actorType: "contact", contactId: "owner" },
    });
    const anonymous = createQueuedRuntimeUserMessage({
      prompt: "anonymous",
      source: { ...source, actorType: "unknown" },
    });

    expect(getDeliverableRuntimeMessages("dev", makeStreamingSession({ pendingMessages: [stranger, owner] }))).toEqual([
      stranger,
    ]);
    expect(
      getDeliverableRuntimeMessages("dev", makeStreamingSession({ pendingMessages: [owner, ownerAgain, stranger] })),
    ).toEqual([owner, ownerAgain]);
    expect(
      getDeliverableRuntimeMessages("dev", makeStreamingSession({ pendingMessages: [anonymous, anonymous] })),
    ).toEqual([anonymous]);
  });

  it("keeps a prior delivery attempt out of a fresh unassigned batch", () => {
    const fresh = createQueuedRuntimeUserMessage({ prompt: "fresh" });
    const priorAttempt = createQueuedRuntimeUserMessage({ prompt: "prior attempt" });
    priorAttempt.clientMessageId = "ravi:prior";
    priorAttempt.replay = true;
    const session = makeStreamingSession({
      pendingMessages: [fresh, priorAttempt],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([fresh]);
  });

  it("keeps intentional restarts mergeable even when the old turn had a delivery id", () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "original" });
    active.clientMessageId = "ravi:original";
    const later = createQueuedRuntimeUserMessage({ prompt: "later" });
    const session = makeStreamingSession({
      pendingMessages: [active, later],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([active, later]);
  });

  it("never combines queued messages from different reply surfaces", () => {
    const slack = createQueuedRuntimeUserMessage(surfacePrompt("from Slack", "slack", "chat-a"));
    const whatsapp = createQueuedRuntimeUserMessage(surfacePrompt("from WhatsApp", "whatsapp", "chat-b"));
    const session = makeStreamingSession({ pendingMessages: [slack, whatsapp] });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([slack]);
    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([whatsapp]);
  });

  it("keeps adjacent messages from the same reply surface in one turn", () => {
    const first = createQueuedRuntimeUserMessage(surfacePrompt("first", "slack", "chat-a"));
    const second = createQueuedRuntimeUserMessage(surfacePrompt("second", "slack", "chat-a"));
    const session = makeStreamingSession({ pendingMessages: [first, second] });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([first, second]);
  });

  for (const suppressed of [false, true]) {
    it(`uses the bound output for a source-less resumed turn (suppressed=${suppressed})`, () => {
      const active = createQueuedRuntimeUserMessage({ prompt: "CLI resume" });
      const human = createQueuedRuntimeUserMessage(surfacePrompt("human steering", "whatsapp", "chat-a"));
      const session = makeStreamingSession({
        turnActive: true,
        currentReplyTarget: human.launchPrompt!.source,
        suppressChatEmit: suppressed,
        pendingMessages: [active, human],
        currentTurnPendingIds: [active.pendingId!],
      });
      const prepared = prepareRuntimeInterruptSuccessor("dev", session);
      if (suppressed) expect(prepared).toBeNull();
      else expect(prepared?.message.pendingId).toBe(human.pendingId);
    });
  }

  for (const blocked of [false, true]) {
    it(`handles a cron without canonical identity before human steering (different account=${blocked})`, () => {
      const active = createQueuedRuntimeUserMessage(surfacePrompt("active", "whatsapp", "chat-a"));
      const source = active.launchPrompt!.source!;
      const cron = createQueuedRuntimeUserMessage({
        prompt: "scheduled followup",
        deliveryBarrier: "after_response",
        source: {
          channel: source.channel,
          accountId: blocked ? "another-account" : source.accountId,
          chatId: source.chatId,
          suppressPresence: true,
        },
      });
      const human = createQueuedRuntimeUserMessage(surfacePrompt("human steering", "whatsapp", "chat-a"));
      const session = makeStreamingSession({
        turnActive: true,
        currentSource: source,
        pendingMessages: [active, cron, human],
        currentTurnPendingIds: [active.pendingId!],
      });
      const prepared = prepareRuntimeInterruptSuccessor("dev", session);
      if (blocked) {
        expect(prepared).toBeNull();
        expect(session.pendingMessages).toEqual([active, cron, human]);
      } else {
        expect(prepared?.message.pendingId).toBe(human.pendingId);
        expect(prepared?.coalescedMessages).not.toContain(cron);
        expect(session.pendingMessages).toContain(cron);
      }
    });
  }

  it("keeps a different reply surface queued without creating a continuation", () => {
    const active = createQueuedRuntimeUserMessage(surfacePrompt("active", "slack", "chat-a"));
    const otherSurface = createQueuedRuntimeUserMessage(surfacePrompt("wait", "whatsapp", "chat-b"));
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: active.launchPrompt?.source,
      pendingMessages: [active, otherSurface],
      currentTurnPendingIds: [active.pendingId!],
    });

    active.clientMessageId = "ravi:already-delivered";
    const prepared = prepareRuntimeInterruptSuccessor("dev", session);

    expect(prepared).toBeNull();
    expect(session.pendingMessages).toEqual([active, otherSurface]);
    expect(active.clientMessageId).toBe("ravi:already-delivered");
  });

  it("keeps the active turn's authority, backend and model intact while another thread waits", () => {
    const original = {
      ...channelPrompt("original work", "turn-original", "original-actor", "thread-original"),
      _runtimeModel: "original-model",
      _modelBrokerTurnId: "consumed-model-broker-plan",
      _runtimePrompt: "model-facing original work",
      taskBarrierTaskId: "original-task",
    };
    const active = createQueuedRuntimeUserMessage(original);
    const incoming = createQueuedRuntimeUserMessage(channelPrompt("new work", "turn-new", "other-actor", "thread-new"));
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: original.source,
      currentTurnPendingIds: [active.pendingId!],
      pendingMessages: [active, incoming],
    });

    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    expect(session.pendingMessages).toEqual([active, incoming]);
    expect(active.launchPrompt).toMatchObject({
      source: original.source,
      context: original.context,
      _channelBackend: original._channelBackend,
      _runtimeModel: "original-model",
      taskBarrierTaskId: "original-task",
    });
    expect(active.message.content).toBe("model-facing original work");
    expect(active.launchPrompt?._modelBrokerTurnId).toBe("consumed-model-broker-plan");
    expect(session.currentSource).toEqual(original.source);
  });

  it("finishes the active channel turn before draining another channel after a tool", async () => {
    const active = createQueuedRuntimeUserMessage(surfacePrompt("original WhatsApp work", "whatsapp", "wa"));
    const incoming = createQueuedRuntimeUserMessage(surfacePrompt("Slack request", "slack", "slack"));
    const session = makeStreamingSession({ pendingMessages: [active] });
    const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
    await generator.next();
    session.currentSource = active.launchPrompt!.source;
    session.currentTurnToolStarted = true;
    session.pendingMessages.push(incoming);
    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    expect(getDeliverableRuntimeMessages("dev", session)).not.toContain(incoming);
    expect(session.pendingMessages).toEqual([active, incoming]);

    session.turnActive = false;
    session.onTurnComplete?.();
    expect((await generator.next()).value?.message.content).toBe("Slack request");
    session.currentSource = incoming.launchPrompt!.source;
    expect(session.pendingMessages).toEqual([incoming]);
    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();

    session.done = true;
    session.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("does not mutate the queue while an interrupt is already in flight", () => {
    const active = createQueuedRuntimeUserMessage(surfacePrompt("active", "whatsapp", "wa"));
    const incoming = createQueuedRuntimeUserMessage(surfacePrompt("incoming", "slack", "slack"));
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: active.launchPrompt!.source,
      currentTurnPendingIds: [active.pendingId!],
      pendingMessages: [active, incoming],
    });
    session.currentTurnSuperseded = true;
    session.interrupted = true;
    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    expect(session.pendingMessages).toEqual([active, incoming]);
  });

  it("keeps repeated cross-chat interrupt attempts from duplicating the original request", () => {
    const active = createQueuedRuntimeUserMessage(surfacePrompt("original", "whatsapp", "wa"));
    const incoming = createQueuedRuntimeUserMessage(surfacePrompt("first", "slack", "slack"));
    const session = makeStreamingSession({
      turnActive: true,
      currentSource: active.launchPrompt!.source,
      currentTurnPendingIds: [active.pendingId!],
      pendingMessages: [active, incoming],
    });
    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    const later = createQueuedRuntimeUserMessage(surfacePrompt("second", "slack", "slack"));
    session.pendingMessages.push(later);
    expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
    expect(session.pendingMessages).toEqual([active, incoming, later]);
  });

  for (const state of [
    { name: "thinking", toolRunning: false },
    { name: "short tool", toolRunning: true, toolAgeMs: 0 },
    { name: "long tool", toolRunning: true, toolAgeMs: 60_000 },
    { name: "pending result", toolResultDeliveryPending: true },
    { name: "compaction", compacting: true },
  ]) {
    it(`serializes different reply surfaces while the active turn is ${state.name}`, () => {
      const active = createQueuedRuntimeUserMessage(surfacePrompt("original", "whatsapp", "wa"));
      const incoming = createQueuedRuntimeUserMessage(surfacePrompt("incoming", "slack", "slack"));
      const session = makeStreamingSession({
        ...state,
        toolStartTime: Date.now() - (state.toolAgeMs ?? 0),
        turnActive: true,
        currentSource: active.launchPrompt!.source,
        currentTurnPendingIds: [active.pendingId!],
        pendingMessages: [active, incoming],
      });
      expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
      expect(session.pendingMessages).toEqual([active, incoming]);
    });
  }

  for (const barrier of ["after_tool", "after_response", "immediate_interrupt"] as const) {
    it(`does not let a later same-surface interrupt bypass an earlier different surface (${barrier})`, () => {
      const active = createQueuedRuntimeUserMessage(surfacePrompt("active", "slack", "chat-a"));
      const otherSurface = createQueuedRuntimeUserMessage({
        ...surfacePrompt("other surface first", "whatsapp", "chat-b"),
        deliveryBarrier: barrier,
      });
      const sameSurface = createQueuedRuntimeUserMessage(surfacePrompt("same surface later", "slack", "chat-a"));
      const session = makeStreamingSession({
        turnActive: true,
        currentSource: active.launchPrompt?.source,
        pendingMessages: [active, otherSurface, sameSurface],
        currentTurnPendingIds: [active.pendingId!],
      });

      expect(prepareRuntimeInterruptSuccessor("dev", session)).toBeNull();
      expect(session.pendingMessages).toEqual([active, otherSurface, sameSurface]);
    });
  }

  it("marks only the active delivery as ambiguous when stashing inactivity recovery", () => {
    const active = createQueuedRuntimeUserMessage({ prompt: "active" });
    const later = createQueuedRuntimeUserMessage({ prompt: "later" });
    const session = makeStreamingSession({
      pendingMessages: [active, later],
      currentTurnPendingIds: [active.pendingId!],
    });
    const stash = new Map<string, RuntimeUserMessage[]>();

    stashPendingRuntimeMessages("dev", session, stash, { reconcileCurrentTurn: true });

    expect(stash.get("dev")?.map((message) => message.replay)).toEqual([true, undefined]);
    expect(stash.get("dev")?.[0]?.terminalReplayAllowed).toBe(true);
  });

  it("stashes the successors queued behind a turn that will be re-run, in order, marking only the turn", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("current work", "turn-a"));
    const instruction = createQueuedRuntimeUserMessage({
      prompt: "[System] Execute: [from: parent] next step",
      deliveryBarrier: "after_response",
    });
    const later = createQueuedRuntimeUserMessage(channelPrompt("later question", "turn-c"));
    const session = makeStreamingSession({
      pendingMessages: [active, instruction, later],
      currentTurnPendingIds: [active.pendingId!],
    });

    // A credential retry restarts the session around the turn: the queue behind it must survive.
    const retry = new Map<string, RuntimeUserMessage[]>();
    expect(stashCurrentTurnRuntimeMessages("dev", session, retry)).toBe(3);
    expect(retry.get("dev")?.map((message) => message.pendingId)).toEqual([
      active.pendingId,
      instruction.pendingId,
      later.pendingId,
    ]);
    expect(retry.get("dev")?.map((message) => message.replay)).toEqual([undefined, undefined, undefined]);

    // Recovery of a turn that never ended reconciles the turn itself and keeps the queue behind it untouched.
    const reconcile = new Map<string, RuntimeUserMessage[]>();
    expect(stashCurrentTurnRuntimeMessages("dev", session, reconcile, { reconcileCurrentTurn: true })).toBe(3);
    expect(reconcile.get("dev")?.map((message) => message.replay)).toEqual([true, undefined, undefined]);
    expect(reconcile.get("dev")?.map((message) => message.pendingId)).toEqual([
      active.pendingId,
      instruction.pendingId,
      later.pendingId,
    ]);
  });

  it("restores a retried turn apart from the follow-up queued behind it, which still waits for the retried answer", async () => {
    // Ordinary channel messages from one sender on one surface: nothing isolates either turn, so only the
    // stash can keep the `after_response` follow-up out of the retried request's prompt.
    const source = {
      channel: "whatsapp",
      accountId: "wa",
      chatId: "dm:owner",
      actorType: "contact" as const,
      contactId: "owner",
    };
    const request = createQueuedRuntimeUserMessage({ prompt: "Analyze this change", source });
    request.clientMessageId = "ravi:failed-attempt";
    const followUp = createQueuedRuntimeUserMessage({
      prompt: "After answering, summarize your conclusion",
      source,
      deliveryBarrier: "after_response",
    });
    const failed = makeStreamingSession({
      pendingMessages: [request, followUp],
      currentTurnPendingIds: [request.pendingId!],
    });

    // A credential retry stashes the turn and what is queued behind it. The turn is marked as a cohort of its
    // own, and not as a replay: nothing was delivered, so the provider has nothing to reconcile.
    const stash = new Map<string, RuntimeUserMessage[]>();
    expect(stashCurrentTurnRuntimeMessages("dev", failed, stash)).toBe(2);
    expect(stash.get("dev")?.map((message) => message.retainsInputCohort)).toEqual([true, undefined]);
    expect(stash.get("dev")?.map((message) => message.replay)).toEqual([undefined, undefined]);

    // The restart restores both into an idle session through the real generator.
    const restored = makeStreamingSession();
    const generator = createRuntimeMessageGenerator({ sessionName: "dev", session: restored, stashedMessages: stash });
    const retried = await generator.next();
    expect(retried.value?.message.content).toContain("Analyze this change");
    expect(retried.value?.message.content).not.toContain("summarize your conclusion");
    expect(retried.value?.replay).toBe(false);

    // The follow-up runs only after the answer to the retried request.
    restored.turnActive = false;
    restored.onTurnComplete?.();
    const next = await generator.next();
    expect(next.value?.message.content).toContain("summarize your conclusion");
    expect(next.value?.message.content).not.toContain("Analyze this change");
    restored.done = true;
    restored.turnActive = false;
    restored.onTurnComplete?.();
    await generator.return(undefined);
  });

  it("stashes only the successor when an interrupted turn was intentionally superseded", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("old work", "turn-a"));
    const steering = createQueuedRuntimeUserMessage(channelPrompt("new direction", "turn-b"));
    const session = makeStreamingSession({
      pendingMessages: [active, steering],
      currentTurnPendingIds: [active.pendingId!],
      currentTurnSuperseded: true,
    });
    const pendingStash = new Map();
    const currentTurnStash = new Map();

    stashPendingRuntimeMessages("dev", session, pendingStash);
    expect(pendingStash.get("dev")).toEqual([
      { ...steering, restoredFor: { sessionKey: session.sessionKey, agentId: session.agentId } },
    ]);
    expect(stashCurrentTurnRuntimeMessages("dev", session, currentTurnStash)).toBe(1);
    expect(currentTurnStash.get("dev")).toEqual([
      { ...steering, restoredFor: { sessionKey: session.sessionKey, agentId: session.agentId } },
    ]);
  });

  it("does not replay a provider-native current turn before its asynchronous tool event can arrive", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("may already have run a tool", "turn-a"));
    const successor = createQueuedRuntimeUserMessage(channelPrompt("independent successor", "turn-b"));
    const session = makeStreamingSession({
      pendingMessages: [active, successor],
      currentTraceTurnId: "turn-provider-native",
      currentCrashRecoveryAttemptId: "attempt-provider-native",
      currentTurnPendingIds: [active.pendingId!],
      toolEffectFence: "provider_event_only",
    });
    const crashRecovery = {
      acceptingDeliveries: true,
      getActiveTurnAttempt: () => ({ startedTool: false, materializedOutput: false }),
    } as unknown as RuntimeCrashRecoveryCoordinator;
    const stash = new Map<string, RuntimeUserMessage[]>();

    expect(stashPendingRuntimeMessages("dev", session, stash, { crashRecovery })).toBe(1);
    expect(stash.get("dev")).toEqual([
      { ...successor, restoredFor: { sessionKey: session.sessionKey, agentId: session.agentId } },
    ]);

    const reconciliationStash = new Map<string, RuntimeUserMessage[]>();
    expect(
      stashPendingRuntimeMessages("dev", session, reconciliationStash, {
        crashRecovery,
        reconcileCurrentTurn: true,
      }),
    ).toBe(2);
    expect(reconciliationStash.get("dev")?.[0]).toMatchObject({
      replay: true,
      terminalReplayAllowed: false,
    });
    expect(reconciliationStash.get("dev")?.[1]?.replay).toBeUndefined();
  });

  it("never replays a completed physical turn while preserving its independent successors", () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("already complete", "turn-a"));
    const successor = createQueuedRuntimeUserMessage(channelPrompt("independent successor", "turn-b"));
    const session = makeStreamingSession({
      pendingMessages: [active, successor],
      currentTurnPendingIds: [active.pendingId!],
      currentCrashRecoveryTerminal: {
        status: "complete",
        completedAt: Date.now(),
        startedTool: false,
        materializedOutput: false,
      },
      toolEffectFence: "host_write_ahead",
    });
    const beforeDrain = new Map<string, RuntimeUserMessage[]>();

    expect(stashPendingRuntimeMessages("dev", session, beforeDrain)).toBe(1);
    expect(beforeDrain.get("dev")).toEqual([
      { ...successor, restoredFor: { sessionKey: session.sessionKey, agentId: session.agentId } },
    ]);

    session.pendingMessages = [successor];
    session.currentTurnPendingIds = undefined;
    const afterDrain = new Map<string, RuntimeUserMessage[]>();

    expect(stashPendingRuntimeMessages("dev", session, afterDrain)).toBe(1);
    expect(afterDrain.get("dev")).toEqual([
      { ...successor, restoredFor: { sessionKey: session.sessionKey, agentId: session.agentId } },
    ]);
  });

  it("settles the restart receipt of every atom folded into one steering turn", async () => {
    const state = await createIsolatedRaviState("ravi-fold-receipts-");
    try {
      const { registerRestartHandoff, acknowledgeRestartHandoffs } = await import("./restart-handoff.js");
      const { restartLedgerDelivered } = await import("./start-admission-inbox.js");
      const active = createQueuedRuntimeUserMessage(channelPrompt("already answered", "active"));
      const questions = Array.from({ length: 3 }, (_, i) =>
        createQueuedRuntimeUserMessage(channelPrompt(`request ${i}`, `question-${i}`)),
      );
      const session = makeStreamingSession({ pendingMessages: [active] });
      const generator = createRuntimeMessageGenerator({
        sessionName: "queue-fixture",
        session,
        stashedMessages: new Map(),
        beforeTurnStart: ({ deliverableMessages }) => {
          session.currentSource = deliverableMessages[0]?.launchPrompt?.source;
        },
      });
      await generator.next();
      for (const question of questions) registerRestartHandoff(session.sessionKey, question.pendingId!, "epoch-fold");
      const receipt = (pendingId: string) =>
        restartLedgerDelivered({ sessionKey: session.sessionKey, restartEpoch: "epoch-fold", pendingId });
      session.pendingMessages.push(...questions);
      session.turnActive = false;
      session.onTurnComplete?.();

      const next = await generator.next();
      expect(next.value?.message.content).toContain("do not repeat completed actions");
      // The newest atom carries the turn and the older ones are folded into it, each keeping its own ID.
      expect(session.currentTurnPendingIds).toEqual([questions[2]!.pendingId!]);
      // Handing the turn over writes no receipt: the provider has not taken it yet.
      for (const question of questions) expect(receipt(question.pendingId!)).toBe(false);
      // The provider's acknowledgement settles all three together.
      acknowledgeRestartHandoffs(session);
      for (const question of questions) expect(receipt(question.pendingId!)).toBe(true);
      session.done = true;
      session.turnActive = false;
      session.onTurnComplete?.();
      await generator.next();
    } finally {
      await cleanupIsolatedRaviState(state);
    }
  });

  describe("restart receipts and a note carrier sharing one provider turn", () => {
    const setup = async () => {
      const state = await createIsolatedRaviState("ravi-carrier-receipts-");
      const { registerRestartHandoff, acknowledgeRestartHandoffs } = await import("./restart-handoff.js");
      const { restartLedgerDelivered } = await import("./start-admission-inbox.js");
      const { upsertLocalInboxItem, recordLocalInboxSystemEvent, ensureLocalInboxSchema, listLocalInboxEvents } =
        await import("../inbox/local-db.js");
      const { getDb } = await import("../router/router-db.js");
      const { boundNotes, heldNoteId, bootstrapBinding } = await import("./message-types.js");
      ensureLocalInboxSchema();
      const root = upsertLocalInboxItem({
        sourceDomain: "system",
        sourceType: "runtime_start_rejected",
        sourceId: "root",
        dedupeKey: "root-carrier-fixture",
        status: "open",
      }).item;
      recordLocalInboxSystemEvent(root.id, "bootstrap_notes_waiting", { ids: ["note-1"] });
      const note = {
        prompt: "note one",
        [heldNoteId]: "note-1",
        [bootstrapBinding]: { original: { prompt: "note one" }, dependency: root.id },
      };
      const carrier = createQueuedRuntimeUserMessage({
        prompt: "carrier",
        [boundNotes]: { notes: [note], parts: [null, "carrier"], refresh: () => false },
      } as never);
      const ordinary = createQueuedRuntimeUserMessage({ prompt: "ordinary" });
      const session = makeStreamingSession({ pendingMessages: [ordinary, carrier] });
      for (const message of [ordinary, carrier]) registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
      const delivered = (message: RuntimeUserMessage) =>
        restartLedgerDelivered({ sessionKey: session.sessionKey, restartEpoch: "e1", pendingId: message.pendingId! });
      const waiting = () =>
        listLocalInboxEvents(root.id)
          .filter((event) => event.eventType === "bootstrap_notes_waiting")
          .at(-1)?.payload;
      const generator = createRuntimeMessageGenerator({
        sessionName: "queue-fixture",
        session,
        stashedMessages: new Map(),
      });
      return { state, ordinary, carrier, session, delivered, waiting, generator, getDb, acknowledgeRestartHandoffs };
    };

    it("transfers the note at the handoff and settles both receipts only at the provider's acknowledgement", async () => {
      const t = await setup();
      try {
        const next = await t.generator.next();
        expect(next.value?.message.content).toContain("ordinary");
        expect(next.value?.message.content).toContain("carrier");
        // Handed over, not yet taken: the note moved with the carrier and no input has a receipt.
        expect(t.waiting()).toEqual({ ids: [] });
        expect(t.delivered(t.ordinary)).toBe(false);
        expect(t.delivered(t.carrier)).toBe(false);
        t.acknowledgeRestartHandoffs(t.session);
        expect(t.delivered(t.ordinary)).toBe(true);
        expect(t.delivered(t.carrier)).toBe(true);
      } finally {
        t.session.done = true;
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("keeps the registrations and the turn alive when the receipt write is refused at the acknowledgement", async () => {
      const t = await setup();
      try {
        await t.generator.next();
        t.getDb().exec(`CREATE TRIGGER refuse_event BEFORE INSERT ON inbox_item_events
          WHEN NEW.event_type = 'bootstrap_restart_yielded' BEGIN SELECT RAISE(ABORT, 'write refused'); END`);
        // The running turn is not failed by a missing receipt.
        expect(() => t.acknowledgeRestartHandoffs(t.session)).not.toThrow();
        expect(t.delivered(t.ordinary)).toBe(false);
        expect(t.delivered(t.carrier)).toBe(false);
        // The ids were consumed with that acknowledgement, but a later settle still finds the registrations.
        t.getDb().exec("DROP TRIGGER refuse_event");
        const { settleRestartHandoffs } = await import("./restart-handoff.js");
        settleRestartHandoffs(t.session.sessionKey, [t.ordinary.pendingId, t.carrier.pendingId]);
        expect(t.delivered(t.ordinary)).toBe(true);
        expect(t.delivered(t.carrier)).toBe(true);
      } finally {
        t.getDb().exec("DROP TRIGGER IF EXISTS refuse_event");
        t.session.done = true;
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("leaves no receipt for a turn the provider never acknowledged", async () => {
      const t = await setup();
      try {
        await t.generator.next();
        // A stop here is the window between the handoff and the provider's first event.
        expect(t.delivered(t.ordinary)).toBe(false);
        expect(t.delivered(t.carrier)).toBe(false);
        expect(new Set(t.session.restartReceiptPendingIds)).toEqual(
          new Set([t.ordinary.pendingId, t.carrier.pendingId]),
        );
      } finally {
        t.session.done = true;
        await cleanupIsolatedRaviState(t.state);
      }
    });
  });

  describe("a restored input reaches the provider once", () => {
    const fixture = async () => {
      const state = await createIsolatedRaviState("ravi-restored-once-");
      const handoff = await import("./restart-handoff.js");
      const { restartLedgerDelivered } = await import("./start-admission-inbox.js");
      const delivered = (sessionKey: string, message: RuntimeUserMessage, epoch = "e1") =>
        restartLedgerDelivered({ sessionKey, restartEpoch: epoch, pendingId: message.pendingId! });
      return { state, handoff, delivered };
    };
    const copy = (message: RuntimeUserMessage): RuntimeUserMessage => JSON.parse(JSON.stringify(message));
    const finish = (session: RuntimeHostStreamingSession) => {
      session.turnActive = false;
      session.onTurnComplete?.();
    };
    // The next pull ends the drained turn first: a message queued before it shares the yielded ID and is
    // dropped with the turn. A copy that arrives later, once the queue is empty, is the one under test.
    const arriveLater = async (
      session: RuntimeHostStreamingSession,
      generator: AsyncGenerator<RuntimeUserMessage | { message: { content: string } }, void, unknown>,
      ...messages: RuntimeUserMessage[]
    ) => {
      const next = generator.next();
      await new Promise((resolve) => setTimeout(resolve, 5));
      session.pendingMessages.push(...messages);
      session.pushMessage?.(null);
      return next;
    };

    it("B1: two inputs folded by an interruption each get a receipt", async () => {
      const t = await fixture();
      try {
        const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
        const first = createQueuedRuntimeUserMessage(channelPrompt("first steering detail", "turn-b"));
        const second = createQueuedRuntimeUserMessage(channelPrompt("latest steering direction", "turn-c"));
        const session = makeStreamingSession({ pendingMessages: [active] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        session.currentTurnProviderAcknowledged = true;
        session.pendingMessages.push(first, second);
        for (const message of [first, second])
          t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        expect(prepareRuntimeInterruptSuccessor("dev", session)?.coalescedMessages).toEqual([first]);
        // The first input left the queue: only the folded ID remembers it.
        expect(session.pendingMessages.map((message) => message.pendingId)).toEqual([
          active.pendingId,
          second.pendingId,
        ]);
        expect(session.pendingMessages.at(-1)?.foldedPendingIds).toEqual([first.pendingId!]);
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(session.sessionKey, first)).toBe(true);
        expect(t.delivered(session.sessionKey, second)).toBe(true);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B1: a copy of an input that a queued composed atom already stands for is the same input", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage({ prompt: "first" });
        const composed = { ...createQueuedRuntimeUserMessage({ prompt: "second" }), foldedPendingIds: [a.pendingId!] };
        const { restartInputIds } = await import("./delivery-queue.js");
        expect(restartInputIds(composed)).toEqual([composed.pendingId!, a.pendingId!]);
        // The composed atom is delivered and acknowledged: both IDs are owed a receipt and get one.
        const session = makeStreamingSession({ pendingMessages: [composed] });
        for (const id of restartInputIds(composed)) t.handoff.registerRestartHandoff(session.sessionKey, id, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(session.sessionKey, a)).toBe(true);
        expect(t.delivered(session.sessionKey, composed)).toBe(true);
        finish(session);
        // A late copy of the first input alone is vetoed even though the queue no longer has its ID as an atom.
        const independent = createQueuedRuntimeUserMessage({ prompt: "independent" });
        expect((await arriveLater(session, generator, copy(a), independent)).value?.message.content).toBe(
          "independent",
        );
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B3: a competing consumer prepared before the first pull is vetoed and its survivors still run", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const winner = makeStreamingSession({ pendingMessages: [copy(x)] });
        const loser = makeStreamingSession({ pendingMessages: [copy(x), y] });
        t.handoff.registerRestartHandoff(winner.sessionKey, x.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: winner,
          stashedMessages: new Map(),
        });
        let raced = false;
        const second = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: loser,
          stashedMessages: new Map(),
          traceTurnStart: async () => {
            if (!raced) {
              raced = true;
              // The other consumer takes the input while this one is still preparing it.
              expect((await first.next()).value?.message.content).toBe("restored");
            }
            return undefined;
          },
        });
        const next = await second.next();
        expect(next.value?.message.content).toBe("independent");
        expect(loser.pendingMessages.some((message) => message.pendingId === x.pendingId)).toBe(false);
        winner.done = true;
        loser.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B3: a stale prepared copy that arrives after the provider took the input is vetoed", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await generator.next()).value?.message.content).toBe("restored");
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        // The drained queue accepts the late copy prepared before the first pull.
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        expect((await arriveLater(session, generator, copy(x), y)).value?.message.content).toBe("independent");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("never vetoes the replay of a retained attempt of an input the provider already took", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const retry = { ...copy(x), providerCapacityRetry: { startedAt: Date.now(), retries: 1 } };
        expect((await arriveLater(session, generator, retry)).value?.message.content).toBe("restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N1: the same input listed by E2 after E1 was acknowledged is delivered again and owes only its own receipt", async () => {
      const t = await fixture();
      try {
        const { getDb } = await import("../router/router-db.js");
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        const key = session.sessionKey;
        const receipts = (epoch: string) =>
          (
            getDb()
              .prepare(
                `SELECT COUNT(*) AS n FROM inbox_item_events e JOIN inbox_items i ON i.id = e.item_id
                 WHERE i.dedupe_key = ? AND e.event_type = 'bootstrap_restart_yielded'`,
              )
              .get(`restart-input-ledger:${JSON.stringify([key, epoch])}`) as { n: number }
          ).n;
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await generator.next()).value?.message.content).toBe("restored");
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        expect(receipts("e1")).toBe(1);

        // A later restart lists the same input: a legitimate new delivery in the same process and session. A copy
        // prepared for E1 that was still suspended is not that delivery.
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e2");
        const independent = createQueuedRuntimeUserMessage({ prompt: "independent" });
        expect(
          (await arriveLater(session, generator, { ...copy(x), restartEpoch: "e1" }, independent)).value?.message
            .content,
        ).toBe("independent");
        finish(session);
        expect((await arriveLater(session, generator, { ...copy(x), restartEpoch: "e2" })).value?.message.content).toBe(
          "restored",
        );
        // Nothing is recorded for E2 before the provider takes it, and E1 is never written again.
        expect(t.delivered(key, x, "e2")).toBe(false);
        expect(receipts("e2")).toBe(0);
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(key, x, "e2")).toBe(true);
        expect(receipts("e1")).toBe(1);
        expect(receipts("e2")).toBe(1);
        finish(session);

        // A late copy of E1 is still the same delivery: the ledger of E1 stops it before it registers again.
        expect(t.delivered(key, x, "e1")).toBe(true);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("A and B restored, folded by an interruption with a new C, redelivered in between: one turn, one text, one receipt each", async () => {
      const t = await fixture();
      try {
        const { appendUniqueRuntimeMessages } = await import("./session-dispatcher.js");
        const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
        const a = createQueuedRuntimeUserMessage(channelPrompt("A restored first", "turn-ra"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B restored second", "turn-rb"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C new while stopped", "turn-c"));
        const d = createQueuedRuntimeUserMessage(channelPrompt("D new after", "turn-d"));
        const session = makeStreamingSession({ pendingMessages: [active] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        const pulls: string[] = [];
        pulls.push((await generator.next()).value!.message.content as string);
        session.currentTurnProviderAcknowledged = true;
        for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        session.pendingMessages.push(a, b, c);

        // The interruption folds them in contract order into one atom that keeps every ID.
        expect(prepareRuntimeInterruptSuccessor("dev", session)?.coalescedMessages.length).toBe(2);
        const atom = session.pendingMessages.at(-1)!;
        expect(atom.message.content).toBe("A restored first\n\nB restored second\n\nC new while stopped");
        expect(atom.foldedPendingIds).toEqual([a.pendingId!, b.pendingId!]);

        // The wake is delivered again between the interruption and the turn: nothing is queued twice.
        const before = session.pendingMessages.length;
        appendUniqueRuntimeMessages(session.pendingMessages, [copy(a), copy(b)]);
        expect(session.pendingMessages).toHaveLength(before);

        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        pulls.push((await generator.next()).value!.message.content as string);
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(session.sessionKey, a)).toBe(true);
        expect(t.delivered(session.sessionKey, b)).toBe(true);
        // C was never restored: it is not in the ledger.
        expect(t.delivered(session.sessionKey, c)).toBe(false);
        finish(session);

        // After the drain a late redelivery of A and B finds nothing owed: only the new D reaches the provider.
        pulls.push((await arriveLater(session, generator, copy(a), copy(b), d)).value!.message.content as string);
        expect(pulls).toEqual([
          "old active work",
          "A restored first\n\nB restored second\n\nC new while stopped",
          "D new after",
        ]);
        // One event per restored ID and epoch, none for C or D, and nothing is left queued.
        t.handoff.acknowledgeRestartHandoffs(session);
        const { getDb } = await import("../router/router-db.js");
        const events = (
          getDb()
            .prepare(
              `SELECT json_extract(e.payload_json, '$.pendingId') AS id, COUNT(*) AS n FROM inbox_item_events e
               JOIN inbox_items i ON i.id = e.item_id
               WHERE i.dedupe_key = ? AND e.event_type = 'bootstrap_restart_yielded' GROUP BY 1`,
            )
            .all(`restart-input-ledger:${JSON.stringify([session.sessionKey, "e1"])}`) as { id: string; n: number }[]
        ).sort((x, y) => x.id.localeCompare(y.id));
        expect(events).toEqual([a.pendingId!, b.pendingId!].sort().map((id) => ({ id, n: 1 })));
        finish(session);
        const idle = await Promise.race([
          generator.next().then(() => "pulled"),
          new Promise((resolve) => setTimeout(() => resolve("idle"), 300)),
        ]);
        expect(idle).toBe("idle");
        expect(session.pendingMessages).toEqual([]);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("a group saved before this change carries no folded IDs: it is restored as one input, as before", async () => {
      const t = await fixture();
      try {
        // An atom composed by an older run: its text holds two inputs, its record knows one ID.
        const legacy = createQueuedRuntimeUserMessage(channelPrompt("A old\n\nB old", "turn-legacy"));
        expect(legacy.foldedPendingIds).toBeUndefined();
        const { restartInputIds } = await import("./delivery-queue.js");
        expect(restartInputIds(legacy)).toEqual([legacy.pendingId!]);
        const session = makeStreamingSession({ pendingMessages: [legacy] });
        t.handoff.registerRestartHandoff(session.sessionKey, legacy.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await generator.next()).value?.message.content).toBe("A old\n\nB old");
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(session.sessionKey, legacy)).toBe(true);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B3: a capacity-retry copy restored from a snapshot is a second copy, not the retry of the delivered attempt", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        // The second hydration of the same snapshot was cloned before the first delivery, with the retry schedule.
        const hydrated = { ...copy(x), providerCapacityRetry: { startedAt: Date.now(), retries: 1 } };
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        expect((await arriveLater(session, generator, hydrated, y)).value?.message.content).toBe("independent");
        // The reason is on the trace, with the IDs and never the text.
        const dropped = listSessionEventsForTest(session.sessionKey).filter(
          (event) => event.eventType === "dispatch.restart_input_dropped",
        );
        expect(dropped.at(-1)?.payloadJson).toMatchObject({
          reason: "restart_input_already_delivered",
          pendingIds: [x.pendingId],
        });
        expect(JSON.stringify(dropped.at(-1)?.payloadJson)).not.toContain("restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("CR2: an interruption never folds an input another turn already holds into an independent one", async () => {
      const t = await fixture();
      try {
        const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
        const held = createQueuedRuntimeUserMessage(channelPrompt("already out", "turn-x"));
        const fresh = createQueuedRuntimeUserMessage(channelPrompt("independent request", "turn-y"));
        const holder = makeStreamingSession({ pendingMessages: [copy(held)] });
        t.handoff.registerRestartHandoff(holder.sessionKey, held.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: holder,
          stashedMessages: new Map(),
        });
        await first.next();
        const session = makeStreamingSession({ pendingMessages: [active] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        session.currentTurnProviderAcknowledged = true;
        session.pendingMessages.push(copy(held), fresh);
        const prepared = prepareRuntimeInterruptSuccessor("dev", session);
        expect(prepared?.coalescedMessages ?? []).toEqual([]);
        expect(JSON.stringify(session.pendingMessages.map((message) => message.message.content))).not.toContain(
          "already out\\n\\nindependent",
        );
        holder.done = true;
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    // CR2: S2 composes a group while a winner takes one of its inputs during S2's own preparation. Only the inputs
    // still owed may reach the provider, once and in order, and nothing the winner delivered goes out again.
    const composeWhileTaken = async (
      t: Awaited<ReturnType<typeof fixture>>,
      order: "A first" | "B first" | "both restored",
      take: "claimed" | "acknowledged",
    ) => {
      const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
      const a = createQueuedRuntimeUserMessage(channelPrompt("A restored", "turn-ra"));
      const b = createQueuedRuntimeUserMessage(
        channelPrompt(order === "both restored" ? "B restored" : "B new", "turn-rb"),
      );
      const d = createQueuedRuntimeUserMessage(channelPrompt("D new after", "turn-d"));
      const winner = makeStreamingSession({ pendingMessages: [] });
      const loser = makeStreamingSession({ pendingMessages: [active] });
      const restored = order === "both restored" ? [a, b] : [a];
      for (const message of restored) t.handoff.registerRestartHandoff(loser.sessionKey, message.pendingId!, "e1");
      const taking = order === "both restored" ? [copy(a), copy(b)] : [copy(a)];
      let raced = false;
      const winnerGen = createRuntimeMessageGenerator({
        sessionName: "dev",
        session: winner,
        stashedMessages: new Map(),
      });
      const loserGen = createRuntimeMessageGenerator({
        sessionName: "dev",
        session: loser,
        stashedMessages: new Map(),
        traceTurnStart: async ({ deliverableMessages }) => {
          if (raced || !deliverableMessages.some((message) => message.message.content.includes("A restored"))) return;
          raced = true;
          // The winner takes the input while the loser is still preparing the composed text.
          winner.pendingMessages.push(...taking);
          expect((await winnerGen.next()).value?.message.content).toContain("A restored");
          if (take === "acknowledged") t.handoff.acknowledgeRestartHandoffs(winner);
          return undefined;
        },
      });
      const pulls: string[] = [];
      pulls.push((await loserGen.next()).value!.message.content as string);
      loser.currentTurnProviderAcknowledged = true;
      loser.pendingMessages.push(...(order === "B first" ? [b, a] : [a, b]), d);
      finish(loser);
      // The composed text carries A (and B, the independent D follows on its own turn). Each pull is recorded.
      for (let i = 0; i < 3 && !loser.done; i++) {
        const next = await Promise.race([
          loserGen.next(),
          new Promise<{ value: undefined }>((resolve) => setTimeout(() => resolve({ value: undefined }), 400)),
        ]);
        if (!next.value) break;
        pulls.push(next.value.message.content as string);
        t.handoff.acknowledgeRestartHandoffs(loser);
        finish(loser);
      }
      winner.done = true;
      loser.done = true;
      return { pulls, a, b };
    };

    it("CR2: A taken after A+B were composed leaves B once, and A was delivered once", async () => {
      for (const take of ["claimed", "acknowledged"] as const) {
        const t = await fixture();
        try {
          const { pulls } = await composeWhileTaken(t, "A first", take);
          // B and D were queued together, so they are composed again without A: one turn, B once, then D.
          expect(pulls).toHaveLength(2);
          expect(pulls[1]!.split("\n\n[queued messages]")[0]).toBe("B new\n\nD new after");
          expect(pulls[1]).not.toContain("A restored");
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      }
    });

    it("CR2: the same race in the reverse order leaves B once", async () => {
      for (const take of ["claimed", "acknowledged"] as const) {
        const t = await fixture();
        try {
          const { pulls } = await composeWhileTaken(t, "B first", take);
          expect(pulls).toHaveLength(2);
          expect(pulls[1]!.split("\n\n[queued messages]")[0]).toBe("B new\n\nD new after");
          expect(pulls[1]).not.toContain("A restored");
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      }
    });

    it("CR2: every input of the group taken by the winner leaves nothing of the group, only D", async () => {
      for (const take of ["claimed", "acknowledged"] as const) {
        const t = await fixture();
        try {
          const { pulls } = await composeWhileTaken(t, "both restored", take);
          expect(pulls.slice(1)).toEqual(["D new after"]);
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      }
    });

    it("CR 4996509103: a host replay of an acknowledged composed turn keeps its identity for every folded part", async () => {
      const t = await fixture();
      try {
        const active = createQueuedRuntimeUserMessage(channelPrompt("old active work", "turn-a"));
        const a = createQueuedRuntimeUserMessage(channelPrompt("A restored", "turn-ra"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B restored", "turn-rb"));
        const session = makeStreamingSession({ pendingMessages: [active] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        session.pendingMessages.push(a, b);
        finish(session);
        const out = await generator.next();
        expect(out.value?.message.content).toContain("A restored");
        // What the host stashes for a replay is a clone of the delivered carrier.
        const carrier = copy(session.pendingMessages.find((message) => message.foldedFrom?.length)!);
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const replay = { ...carrier, silentTurnReplays: 1 };
        const again = await arriveLater(session, generator, replay);
        expect(again.value?.message.content).toContain("A restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B1 (review f2d1a135): a watchdog replay folded under a new carrier is judged by its own host mark", async () => {
      const t = await fixture();
      try {
        const w = createQueuedRuntimeUserMessage({ prompt: "restored W" });
        const session = makeStreamingSession({ pendingMessages: [w] });
        t.handoff.registerRestartHandoff(session.sessionKey, w.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        // The provider took the turn (the epoch is settled) and then went silent: the watchdog stashes a replay.
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const replay = { ...copy(w), silentTurnReplays: 1 };
        expect((await arriveLater(session, generator, replay)).value?.message.content).toBe("restored W");
        // Before the replayed turn has an event, a compatible message interrupts and carries the replay forward.
        const delivered = copy(session.pendingMessages.find((message) => message.pendingId === w.pendingId) ?? replay);
        const s = createQueuedRuntimeUserMessage(channelPrompt("S arrives", "turn-s"));
        const carrier: RuntimeUserMessage = {
          ...copy(s),
          message: { ...s.message, content: "restored W\n\nS arrives" },
          foldedFrom: [delivered, copy(s)],
        };
        finish(session);
        const again = await arriveLater(session, generator, carrier);
        expect(again.value?.message.content).toContain("restored W");
        expect(again.value?.message.content).toContain("S arrives");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N1 (review e019b5e): a late acknowledgement of an older attempt neither confirms nor frees the newer one", async () => {
      const t = await fixture();
      try {
        const key = "late-ack";
        const older = {};
        const newer = {};
        t.handoff.registerRestartHandoff(key, "xx", "e1");
        t.handoff.claimRestartHandoffs(key, ["xx"], older, "a-old");
        (older as { done?: boolean }).done = true;
        t.handoff.claimRestartHandoffs(key, ["xx"], newer, "a-new");
        // The older turn's ACK arrives after the newer turn took the input.
        t.handoff.settleRestartHandoffs(key, ["xx"], "a-old");
        const carried = { restartEpoch: "e1", replay: true, attempt: "a-new", requireUnconfirmed: true };
        expect(t.handoff.isRestartHandoffTaken(key, "xx", carried)).toBe(false);
        // The newer turn still holds the input: an ordinary copy of another epoch is still refused.
        expect(t.handoff.isRestartHandoffTaken(key, "xx", { restartEpoch: "e2", replay: false })).toBe(true);
        // The newer turn's own ACK confirms its attempt: the carried copy is then taken.
        t.handoff.settleRestartHandoffs(key, ["xx"], "a-new");
        expect(t.handoff.isRestartHandoffTaken(key, "xx", carried)).toBe(true);
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B4 (review f2d1a135): a composed group restored for a later epoch is delivered once, then only what is new", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A in group", "turn-ga"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B in group", "turn-gb"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C in group", "turn-gc"));
        const d = createQueuedRuntimeUserMessage(channelPrompt("D is new", "turn-gd"));
        const session = makeStreamingSession({ pendingMessages: [] });
        for (const message of [a, b, c]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e2");
        // What the second restoration builds: every input of the group, the parts too, restored for the same epoch.
        const group = (): RuntimeUserMessage => ({
          ...copy(c),
          restartEpoch: "e2",
          foldedPendingIds: [a.pendingId!, b.pendingId!],
          message: { ...c.message, content: "A in group\n\nB in group\n\nC in group" },
          foldedFrom: [a, b, c].map((message) => ({ ...copy(message), restartEpoch: "e2" })),
        });
        session.pendingMessages.push(group());
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        const first = await generator.next();
        expect(first.value?.message.content).toContain("A in group");
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        // A second copy of the group was prepared before the first event and arrives after the queue drained.
        const again = await arriveLater(session, generator, group(), d);
        expect(again.value?.message.content).toBe("D is new");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B5 (review f2d1a135): a part carried under a new carrier is dropped once the provider confirmed its attempt", async () => {
      const t = await fixture();
      try {
        const w = createQueuedRuntimeUserMessage({ prompt: "restored W" });
        const session = makeStreamingSession({ pendingMessages: [w] });
        t.handoff.registerRestartHandoff(session.sessionKey, w.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const replay = { ...copy(w), silentTurnReplays: 1 };
        expect((await arriveLater(session, generator, replay)).value?.message.content).toBe("restored W");
        // The interruption composed the replay with S; then the provider confirmed the replayed attempt.
        const delivered = copy(session.pendingMessages.find((message) => message.pendingId === w.pendingId) ?? replay);
        const s = createQueuedRuntimeUserMessage(channelPrompt("S arrives", "turn-s2"));
        const carrier: RuntimeUserMessage = {
          ...copy(s),
          message: { ...s.message, content: "restored W\n\nS arrives" },
          foldedFrom: [delivered, copy(s)],
        };
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const again = await arriveLater(session, generator, carrier);
        expect(again.value?.message.content).toBe("S arrives");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it.each([
      { interruptions: 1, confirmLast: false },
      { interruptions: 2, confirmLast: false },
      { interruptions: 3, confirmLast: false },
      { interruptions: 2, confirmLast: true },
    ])(
      "B1 variant (review e019b5e): a watchdog replay carried through $interruptions interruptions, last confirmed=$confirmLast",
      async ({ interruptions, confirmLast }) => {
        const t = await fixture();
        try {
          const w = createQueuedRuntimeUserMessage(channelPrompt("restored W", "turn-w"));
          const session = makeStreamingSession({ pendingMessages: [w] });
          t.handoff.registerRestartHandoff(session.sessionKey, w.pendingId!, "e1");
          const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
          await generator.next();
          // The provider took the turn and went silent: the watchdog stashes a replay of the same input.
          t.handoff.acknowledgeRestartHandoffs(session);
          finish(session);
          const replay = { ...copy(w), silentTurnReplays: 1 };
          const first = await arriveLater(session, generator, replay);
          expect(first.value?.message.content).toContain("restored W");
          let last = first.value?.message.content ?? "";
          for (let n = 1; n <= interruptions; n++) {
            // Each message arrives before the replayed turn has any event and interrupts it.
            session.currentTurnProviderAcknowledged = false;
            // The turn is being streamed: nothing waits for a wake-up.
            session.pushMessage = null;
            const next = createQueuedRuntimeUserMessage(channelPrompt(`S${n} arrives`, `turn-s${n}`));
            session.pendingMessages.push(next);
            expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
            session.currentTurnSuperseded = true;
            session.interrupted = true;
            finish(session);
            if (confirmLast && n === interruptions) t.handoff.acknowledgeRestartHandoffs(session);
            const out = await generator.next();
            last = out.value?.message.content ?? "";
          }
          const count = (text: string) => last.split(text).length - 1;
          if (confirmLast) {
            // The provider took the last attempt that held the replay: it is not handed over again.
            expect(count("restored W")).toBe(0);
          } else {
            expect(count("restored W")).toBe(1);
          }
          for (let n = 1; n <= interruptions; n++) expect(count(`S${n} arrives`)).toBe(1);
          // The inputs keep their order: the replay first, the interruptions after it.
          if (!confirmLast) {
            expect(last.indexOf("restored W")).toBeLessThan(last.indexOf("S1 arrives"));
            for (let n = 2; n <= interruptions; n++)
              expect(last.indexOf(`S${n - 1} arrives`)).toBeLessThan(last.indexOf(`S${n} arrives`));
          }
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it.each([
      { interruptions: 1, confirmed: false },
      { interruptions: 1, confirmed: true },
      { interruptions: 2, confirmed: false },
      { interruptions: 2, confirmed: true },
    ])(
      "B5 group (review e019b5e): a group replayed by the watchdog and interrupted $interruptions time(s), confirmed=$confirmed",
      async ({ interruptions, confirmed }) => {
        const t = await fixture();
        try {
          const x = createQueuedRuntimeUserMessage(channelPrompt("X active", "turn-gx"));
          const a = createQueuedRuntimeUserMessage(channelPrompt("A in group", "turn-ga"));
          const b = createQueuedRuntimeUserMessage(channelPrompt("B in group", "turn-gb"));
          const stash = new Map<string, RuntimeUserMessage[]>();
          const session = makeStreamingSession({ pendingMessages: [x] });
          const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: stash });
          await generator.next();
          // Two restored inputs fold into one group by a real interruption of an active turn.
          for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
          session.currentTurnProviderAcknowledged = true;
          session.pushMessage = null;
          session.pendingMessages.push(a, b);
          expect(prepareRuntimeInterruptSuccessor("dev", session)?.coalescedMessages).toEqual([a]);
          session.currentTurnSuperseded = true;
          session.interrupted = true;
          finish(session);
          expect((await generator.next()).value?.message.content).toContain("A in group");
          // The provider took the group (a receipt per input) and went silent: the host stashes the turn to replay it.
          t.handoff.acknowledgeRestartHandoffs(session);
          session.currentTurnSuperseded = false;
          session.interrupted = false;
          stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
          const replayed = (stash.get("dev") ?? []).filter((message) => message.pendingId === b.pendingId);
          expect(replayed).toHaveLength(1);
          stash.delete("dev");
          finish(session);
          const first = await arriveLater(session, generator, ...replayed);
          expect(first.value?.message.content).toContain("A in group");
          let out = "";
          for (let n = 1; n <= interruptions; n++) {
            // Before the replayed turn has any event, a compatible message interrupts it.
            session.currentTurnProviderAcknowledged = false;
            session.pushMessage = null;
            session.pendingMessages.push(
              createQueuedRuntimeUserMessage(channelPrompt(`C${n} interrupts`, `turn-gc${n}`)),
            );
            expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
            session.currentTurnSuperseded = true;
            session.interrupted = true;
            finish(session);
            if (confirmed && n === interruptions) t.handoff.acknowledgeRestartHandoffs(session);
            out = (await generator.next()).value?.message.content ?? "";
          }
          const count = (text: string) => out.split(text).length - 1;
          expect(count(`C${interruptions} interrupts`)).toBe(1);
          // Before the provider confirmed the replayed attempt the group goes along once, in order; after it, never.
          expect(count("A in group")).toBe(confirmed ? 0 : 1);
          expect(count("B in group")).toBe(confirmed ? 0 : 1);
          // Each input of the group has its receipt, and a dropped copy is on the trace with its IDs and no text.
          expect(t.delivered(session.sessionKey, a)).toBe(true);
          expect(t.delivered(session.sessionKey, b)).toBe(true);
          const dropped = listSessionEventsForTest(session.sessionKey).filter(
            (event) => event.eventType === "dispatch.restart_input_dropped",
          );
          if (confirmed) {
            expect(dropped.at(-1)?.payloadJson).toMatchObject({ reason: "restart_input_already_delivered" });
            expect(dropped.at(-1)?.payloadJson).toMatchObject({
              pendingIds: expect.arrayContaining([a.pendingId, b.pendingId]),
            });
            expect(JSON.stringify(dropped.at(-1)?.payloadJson)).not.toContain("in group");
          } else {
            expect(dropped).toHaveLength(0);
          }
          if (!confirmed) {
            expect(out.indexOf("A in group")).toBeLessThan(out.indexOf("B in group"));
            expect(out.indexOf("B in group")).toBeLessThan(out.indexOf("C1 interrupts"));
            if (interruptions === 2) expect(out.indexOf("C1 interrupts")).toBeLessThan(out.indexOf("C2 interrupts"));
          }
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it.each([
      { mark: "retainsInputCohort", interruptions: 1, confirmed: false },
      { mark: "retainsInputCohort", interruptions: 1, confirmed: true },
      { mark: "retainsInputCohort", interruptions: 2, confirmed: false },
      { mark: "retainsInputCohort", interruptions: 2, confirmed: true },
    ])(
      "N1 (review 1461553): an input re-run after a failure ($mark) carried through $interruptions interruption(s), confirmed=$confirmed",
      async ({ interruptions, confirmed }) => {
        const t = await fixture();
        try {
          const w = createQueuedRuntimeUserMessage(channelPrompt("restored W", "turn-nw"));
          const stash = new Map<string, RuntimeUserMessage[]>();
          const session = makeStreamingSession({ pendingMessages: [w] });
          t.handoff.registerRestartHandoff(session.sessionKey, w.pendingId!, "e1");
          const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: stash });
          expect((await generator.next()).value?.message.content).toContain("restored W");
          // The provider took the turn, then the turn failed before any effect: the host stashes it to run again.
          t.handoff.acknowledgeRestartHandoffs(session);
          session.durableTurnPreparationFailed = true;
          expect(stashCurrentTurnRuntimeMessages("dev", session, stash)).toBe(1);
          const rerun = stash.get("dev")!.filter((message) => message.pendingId === w.pendingId);
          expect(rerun[0]?.retainsInputCohort).toBe(true);
          stash.delete("dev");
          finish(session);
          const first = await arriveLater(session, generator, ...rerun);
          expect(first.value?.message.content).toContain("restored W");
          let out = "";
          for (let n = 1; n <= interruptions; n++) {
            session.currentTurnProviderAcknowledged = false;
            session.pushMessage = null;
            session.pendingMessages.push(
              createQueuedRuntimeUserMessage(channelPrompt(`Y${n} interrupts`, `turn-ny${n}`)),
            );
            expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
            session.currentTurnSuperseded = true;
            session.interrupted = true;
            finish(session);
            if (confirmed && n === interruptions) t.handoff.acknowledgeRestartHandoffs(session);
            out = (await generator.next()).value?.message.content ?? "";
          }
          const count = (text: string) => out.split(text).length - 1;
          expect(count(`Y${interruptions} interrupts`)).toBe(1);
          expect(count("restored W")).toBe(confirmed ? 0 : 1);
          if (!confirmed) expect(out.indexOf("restored W")).toBeLessThan(out.indexOf("Y1 interrupts"));
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it("CR 5005092572: the turn counts as replayed when only an older folded input goes back", async () => {
      const {
        countSilentTurnReplays,
        currentTurnInputIds,
        stashPendingRuntimeMessages: stashMessages,
      } = await import("./host-session.js");
      const old = { ...createQueuedRuntimeUserMessage({ prompt: "A" }), silentTurnReplays: 1 };
      const fresh = createQueuedRuntimeUserMessage({ prompt: "C" });
      const carrier: RuntimeUserMessage = {
        ...fresh,
        foldedFrom: [old, { ...fresh, foldedPendingIds: undefined }],
        foldedPendingIds: [old.pendingId!],
      };
      const session = makeStreamingSession({ pendingMessages: [carrier], currentTurnPendingIds: [fresh.pendingId!] });
      expect([...currentTurnInputIds(session)].sort()).toEqual([fresh.pendingId!, old.pendingId!].sort());
      // The watchdog finds the turn's input in the stash by these IDs: the group came back as C alone, still one of them.
      const stash = new Map<string, RuntimeUserMessage[]>();
      stashMessages("dev", session, stash, { replaySilentTurn: true });
      const ids = currentTurnInputIds(session);
      expect(
        (stash.get("dev") ?? []).some((message) => message.pendingId !== undefined && ids.has(message.pendingId)),
      ).toBe(true);
      // The watchdog never asks for a group whose every input is spent (the budget is the least-replayed input).
      const spentOnly = {
        ...carrier,
        foldedFrom: [old, { ...fresh, silentTurnReplays: 1, foldedPendingIds: undefined }],
      };
      expect(
        countSilentTurnReplays(
          makeStreamingSession({ pendingMessages: [spentOnly], currentTurnPendingIds: [fresh.pendingId!] }),
        ),
      ).toBe(1);
    });

    it("N2 (review 1461553): the replay budget is each input's, and a folded group is as spent as its freshest input", async () => {
      const { countSilentTurnReplays } = await import("./host-session.js");
      const spent = { ...createQueuedRuntimeUserMessage({ prompt: "A" }), silentTurnReplays: 1 };
      const fresh = createQueuedRuntimeUserMessage({ prompt: "C" });
      const group = (parts: RuntimeUserMessage[]): RuntimeUserMessage => ({
        ...fresh,
        foldedFrom: parts,
        foldedPendingIds: parts.map((part) => part.pendingId!).filter((id) => id !== fresh.pendingId),
      });
      const count = (message: RuntimeUserMessage) =>
        countSilentTurnReplays(
          makeStreamingSession({ pendingMessages: [message], currentTurnPendingIds: [fresh.pendingId!] }),
        );
      // An input with budget left keeps the group replayable; every input spent does not.
      expect(count(group([spent, { ...fresh, foldedPendingIds: undefined }]))).toBe(0);
      expect(count(group([spent, { ...spent, pendingId: fresh.pendingId }]))).toBe(1);
      expect(count(fresh)).toBe(0);
    });

    it("B6 (review 1461553): after a second silence only the input with budget left runs again, once", async () => {
      const { countSilentTurnReplays } = await import("./host-session.js");
      const { decideSilentTurnReplay } = await import("./turn-liveness.js");
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage(channelPrompt("X active", "turn-6x"));
        const a = createQueuedRuntimeUserMessage(channelPrompt("A in group", "turn-6a"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B in group", "turn-6b"));
        const stash = new Map<string, RuntimeUserMessage[]>();
        const session = makeStreamingSession({ pendingMessages: [x] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: stash });
        await generator.next();
        for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(a, b);
        expect(prepareRuntimeInterruptSuccessor("dev", session)?.coalescedMessages).toEqual([a]);
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        expect((await generator.next()).value?.message.content).toContain("A in group");
        // First silence: the provider took the group, then went quiet; the group is replayed once.
        const silence = () => {
          t.handoff.acknowledgeRestartHandoffs(session);
          session.currentTurnSuperseded = false;
          session.interrupted = false;
          const decision = decideSilentTurnReplay({
            liveness: { toolGate: "durable_before_execute" } as never,
            safety: { startedTool: false, materializedOutput: false, inputMutated: false, durableBinding: "active" },
            volatileToolStarted: false,
            volatileInputMutated: false,
            priorReplays: countSilentTurnReplays(session),
          });
          return decision;
        };
        const first = silence();
        expect(first.replay).toBe(true);
        stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
        const replayed = (stash.get("dev") ?? []).filter((message) => message.pendingId === b.pendingId);
        stash.delete("dev");
        finish(session);
        expect((await arriveLater(session, generator, ...replayed)).value?.message.content).toContain("A in group");
        // C arrives before the replayed turn has any event and interrupts it without confirmation.
        session.currentTurnProviderAcknowledged = false;
        session.pushMessage = null;
        session.pendingMessages.push(createQueuedRuntimeUserMessage(channelPrompt("C interrupts", "turn-6c")));
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        const third = (await generator.next()).value?.message.content ?? "";
        expect(third).toContain("A in group");
        expect(third).toContain("C interrupts");
        // Second silence: A and B already had their one replay, C had none. Only C may run again.
        const second = silence();
        expect(second.replay).toBe(true);
        stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
        const again = stash.get("dev") ?? [];
        stash.delete("dev");
        expect(again.map((message) => message.message.content)).toEqual([expect.stringContaining("C interrupts")]);
        expect(JSON.stringify(again)).not.toContain("A in group");
        finish(session);
        const fourth = (await arriveLater(session, generator, ...again)).value?.message.content ?? "";
        expect(fourth).toContain("C interrupts");
        expect(fourth).not.toContain("A in group");
        expect(fourth).not.toContain("B in group");
        // Third silence: nothing has budget left.
        const last = silence();
        expect(last).toEqual({ replay: false, reason: "replay_budget_spent" });
        // One receipt for each restored input.
        expect(t.delivered(session.sessionKey, a)).toBe(true);
        expect(t.delivered(session.sessionKey, b)).toBe(true);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it.each([{ interruptions: 1 }, { interruptions: 2 }])(
      "B6 W+S (review 1461553): a replayed input folded under $interruptions new message(s) is not replayed twice",
      async ({ interruptions }) => {
        const { countSilentTurnReplays } = await import("./host-session.js");
        const { decideSilentTurnReplay } = await import("./turn-liveness.js");
        const t = await fixture();
        try {
          const w = createQueuedRuntimeUserMessage(channelPrompt("restored W", "turn-6w"));
          const stash = new Map<string, RuntimeUserMessage[]>();
          const session = makeStreamingSession({ pendingMessages: [w] });
          t.handoff.registerRestartHandoff(session.sessionKey, w.pendingId!, "e1");
          const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: stash });
          await generator.next();
          const silence = () => {
            t.handoff.acknowledgeRestartHandoffs(session);
            session.currentTurnSuperseded = false;
            session.interrupted = false;
            return decideSilentTurnReplay({
              liveness: { toolGate: "durable_before_execute" } as never,
              safety: { startedTool: false, materializedOutput: false, inputMutated: false, durableBinding: "active" },
              volatileToolStarted: false,
              volatileInputMutated: false,
              priorReplays: countSilentTurnReplays(session),
            });
          };
          expect(silence().replay).toBe(true);
          stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
          const replayed = (stash.get("dev") ?? []).filter((message) => message.pendingId === w.pendingId);
          stash.delete("dev");
          finish(session);
          expect((await arriveLater(session, generator, ...replayed)).value?.message.content).toContain("restored W");
          let out = "";
          for (let n = 1; n <= interruptions; n++) {
            session.currentTurnProviderAcknowledged = false;
            session.pushMessage = null;
            session.pendingMessages.push(createQueuedRuntimeUserMessage(channelPrompt(`S${n} arrives`, `turn-6s${n}`)));
            expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
            session.currentTurnSuperseded = true;
            session.interrupted = true;
            finish(session);
            out = (await generator.next()).value?.message.content ?? "";
          }
          expect(out).toContain("restored W");
          // Second silence: W already had its replay, the new messages had none.
          expect(silence().replay).toBe(true);
          stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
          const again = stash.get("dev") ?? [];
          stash.delete("dev");
          expect(JSON.stringify(again)).not.toContain("restored W");
          expect(again).toHaveLength(interruptions);
          finish(session);
          // The messages may go in one turn or one after the other: read until every one of them was sent.
          let next = (await arriveLater(session, generator, ...again)).value?.message.content ?? "";
          for (let pulls = 1; pulls < interruptions; pulls++) {
            finish(session);
            next += (await generator.next()).value?.message.content ?? "";
          }
          expect(next).not.toContain("restored W");
          for (let n = 1; n <= interruptions; n++) expect(next.split(`S${n} arrives`).length - 1).toBe(1);
          expect(silence()).toEqual({ replay: false, reason: "replay_budget_spent" });
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it("N6 (review 1461553): a fresh input folded with a restored one is given back alone, with its budget, once the restored one was taken", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage(channelPrompt("X active", "turn-n6x"));
        const a = createQueuedRuntimeUserMessage(channelPrompt("A restored", "turn-n6a"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B fresh", "turn-n6b"));
        const stash = new Map<string, RuntimeUserMessage[]>();
        const session = makeStreamingSession({ pendingMessages: [x] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: stash });
        await generator.next();
        // Only A was restored from a snapshot: B is a new message with no entry in the ledger.
        t.handoff.registerRestartHandoff(session.sessionKey, a.pendingId!, "e1");
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(a, b);
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        expect((await generator.next()).value?.message.content).toContain("A restored");
        t.handoff.acknowledgeRestartHandoffs(session);
        session.currentTurnSuperseded = false;
        session.interrupted = false;
        stashPendingRuntimeMessages("dev", session, stash, { replaySilentTurn: true });
        const replayed = (stash.get("dev") ?? []).filter((message) => message.pendingId === b.pendingId);
        stash.delete("dev");
        finish(session);
        expect((await arriveLater(session, generator, ...replayed)).value?.message.content).toContain("A restored");
        // C interrupts the replayed turn, and the provider confirms the replay while C is being composed.
        session.currentTurnProviderAcknowledged = false;
        session.pushMessage = null;
        session.pendingMessages.push(createQueuedRuntimeUserMessage(channelPrompt("C interrupts", "turn-n6c")));
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        t.handoff.acknowledgeRestartHandoffs(session);
        const first = (await generator.next()).value?.message.content ?? "";
        // A, the restored input the provider took, does not go again. B and C each go once: B alone keeps the
        // replay it already used, so it is not composed with C (a documented exception to "grouping is unchanged").
        expect(first).not.toContain("A restored");
        const all = [first];
        if (!first.includes("C interrupts") || !first.includes("B fresh")) {
          finish(session);
          all.push((await generator.next()).value?.message.content ?? "");
        }
        const joined = all.join("\n");
        expect(joined.split("B fresh").length - 1).toBe(1);
        expect(joined.split("C interrupts").length - 1).toBe(1);
        expect(joined).not.toContain("A restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("B7 (review 190e1c8): an input is in an interrupting composition once, even when the carried-forward active one is also folded in a queued group", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-b7a"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B text", "turn-b7b"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-b7c"));
        const session = makeStreamingSession({ pendingMessages: [a] });
        const generator = createRuntimeMessageGenerator({
          sessionName: "dev",
          session,
          stashedMessages: new Map(),
        });
        await generator.next();
        // B interrupts A before the provider emitted anything: A goes along with B in a group. The turn is not yet
        // superseded for the loop (it has not yielded), so C arrives while A is still active and G(A,B) is queued.
        for (const next of [b, c]) {
          session.currentTurnProviderAcknowledged = false;
          session.pushMessage = null;
          session.pendingMessages.push(next);
          expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        }
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        const out = (await generator.next()).value?.message.content ?? "";
        for (const text of ["A text", "B text", "C text"]) expect(out.split(text).length - 1).toBe(1);
        expect(out.indexOf("A text")).toBeLessThan(out.indexOf("B text"));
        expect(out.indexOf("B text")).toBeLessThan(out.indexOf("C text"));
        const carrier = session.pendingMessages.find((message) => message.foldedFrom?.length);
        expect(carrier?.foldedFrom?.map((part) => part.pendingId)).toEqual([a.pendingId, b.pendingId, c.pendingId]);
        expect(new Set(carrier?.foldedPendingIds).size).toBe((carrier?.foldedPendingIds ?? []).length);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it.each(["part then group", "group then part"] as const)(
      "B7 (review 190e1c8): %s of the same epoch are queued once, and an interruption sends each input once",
      async (order) => {
        const t = await fixture();
        try {
          const { appendUniqueRuntimeMessages } = await import("./session-dispatcher.js");
          const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-b7qa"));
          const b = createQueuedRuntimeUserMessage(channelPrompt("B text", "turn-b7qb"));
          const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-b7qc"));
          // The group is made by a real interruption of A by B, before the provider acknowledged A.
          const scratch = makeStreamingSession({ pendingMessages: [copy(a)] });
          const first = createRuntimeMessageGenerator({
            sessionName: "dev",
            session: scratch,
            stashedMessages: new Map(),
          });
          await first.next();
          scratch.currentTurnProviderAcknowledged = false;
          scratch.pushMessage = null;
          scratch.pendingMessages.push(copy(b));
          expect(prepareRuntimeInterruptSuccessor("dev", scratch)).not.toBeNull();
          const group = copy(scratch.pendingMessages.find((message) => message.foldedFrom?.length)!);
          scratch.done = true;
          const stamp = (message: RuntimeUserMessage): RuntimeUserMessage => ({
            ...message,
            restartEpoch: "e1",
            foldedFrom: message.foldedFrom?.map((part) => ({ ...part, restartEpoch: "e1" })),
          });
          const copies = order === "part then group" ? [stamp(copy(a)), stamp(group)] : [stamp(group), stamp(copy(a))];
          const queue = appendUniqueRuntimeMessages([], copies);
          // Every input is queued once: the group is not put back whole next to the part it has.
          const ids = queue.flatMap((message) => (message.foldedFrom ?? [message]).map((part) => part.pendingId));
          expect(ids.sort()).toEqual([a.pendingId, b.pendingId].sort());
          const text = queue.map((message) => message.message.content).join("|");
          expect(text.split("A text").length - 1).toBe(1);
          expect(text.split("B text").length - 1).toBe(1);

          const session = makeStreamingSession({ pendingMessages: queue });
          for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
          const generator = createRuntimeMessageGenerator({
            sessionName: "dev",
            session,
            stashedMessages: new Map(),
          });
          await generator.next();
          // C interrupts the turn before the provider emitted anything: the unacknowledged active input is carried.
          session.currentTurnProviderAcknowledged = false;
          session.pushMessage = null;
          session.pendingMessages.push(c);
          expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
          session.currentTurnSuperseded = true;
          session.interrupted = true;
          finish(session);
          const out = (await generator.next()).value?.message.content ?? "";
          for (const part of ["A text", "B text", "C text"]) expect(out.split(part).length - 1).toBe(1);
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it.each([
      { order: "part then group" as const, taken: false },
      { order: "group then part" as const, taken: false },
      { order: "part then group" as const, taken: true },
      { order: "group then part" as const, taken: true },
    ])(
      "B8 (review 428d1f3): $order restored, only a start signal from the provider ($taken: took the turn) before C interrupts and the process stops again",
      async ({ order, taken }) => {
        const t = await fixture();
        try {
          const { appendUniqueRuntimeMessages } = await import("./session-dispatcher.js");
          const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-b8a"));
          const b = createQueuedRuntimeUserMessage(channelPrompt("B text", "turn-b8b"));
          const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-b8c"));
          const scratch = makeStreamingSession({ pendingMessages: [copy(a)] });
          const first = createRuntimeMessageGenerator({
            sessionName: "dev",
            session: scratch,
            stashedMessages: new Map(),
          });
          await first.next();
          scratch.currentTurnProviderAcknowledged = false;
          scratch.pushMessage = null;
          scratch.pendingMessages.push(copy(b));
          expect(prepareRuntimeInterruptSuccessor("dev", scratch)).not.toBeNull();
          const group = copy(scratch.pendingMessages.find((message) => message.foldedFrom?.length)!);
          scratch.done = true;
          const stamp = (message: RuntimeUserMessage): RuntimeUserMessage => ({
            ...message,
            restartEpoch: "e1",
            foldedFrom: message.foldedFrom?.map((part) => ({ ...part, restartEpoch: "e1" })),
          });
          const copies = order === "part then group" ? [stamp(copy(a)), stamp(group)] : [stamp(group), stamp(copy(a))];
          const queue = appendUniqueRuntimeMessages([], copies);
          const session = makeStreamingSession({ pendingMessages: queue });
          for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
          const generator = createRuntimeMessageGenerator({
            sessionName: "dev",
            session,
            stashedMessages: new Map(),
          });
          await generator.next();
          // The provider emitted its start signal (no text, item, tool or terminal): the host takes the turn as
          // acknowledged, but the ledger does not yet hold a receipt for the restored input.
          expect(runtimeEventAcknowledgesTurn("provider.raw")).toBe(false);
          expect(runtimeEventAcknowledgesTurn("turn.started")).toBe(false);
          session.currentTurnProviderAcknowledged = true;
          if (taken) t.handoff.acknowledgeRestartHandoffs(session);
          session.pushMessage = null;
          session.pendingMessages.push(c);
          expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
          session.currentTurnSuperseded = true;
          // The process stops now, during the interruption: what is kept for the next start is what the stash saves.
          const snapshot = getReplayablePendingRuntimeMessages(session);
          const saved = snapshot.flatMap((message) => (message.foldedFrom ?? [message]).map((part) => part.pendingId));
          expect(saved).toContain(c.pendingId);
          if (taken) {
            expect(saved).not.toContain(a.pendingId);
            expect(saved).not.toContain(b.pendingId);
          } else {
            // Neither restored input may be left out of the snapshot: neither has a receipt.
            expect(saved).toContain(a.pendingId);
            expect(saved).toContain(b.pendingId);
            const text = snapshot.map((message) => message.message.content).join("|");
            for (const part of ["A text", "B text", "C text"]) expect(text.split(part).length - 1).toBe(1);
          }
          session.done = true;
        } finally {
          await cleanupIsolatedRaviState(t.state);
        }
      },
    );

    it("N17 (review 03a4ec7): consumption seen in memory with a refused receipt write belongs to its own turn only", async () => {
      const t = await fixture();
      try {
        // The retained input of a superseded turn goes alone: B waits behind it as its own turn.
        const a = { ...createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-n17a")), retainsInputCohort: true };
        const b = createQueuedRuntimeUserMessage(channelPrompt("B text", "turn-n17b"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-n17c"));
        const session = makeStreamingSession({ pendingMessages: [a, b] });
        for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await generator.next()).value?.message.content).toContain("A text");
        expect(session.restartTurnTaken).toBe(false);
        // The provider took A's turn but the ledger refused the write: consumption is a fact of this process only.
        const refusing = spyOn(inbox, "commitRestartLedgerReceipts").mockImplementation(() => {
          throw new Error("ledger write refused");
        });
        t.handoff.acknowledgeRestartHandoffs(session);
        refusing.mockRestore();
        expect(session.restartTurnTaken).toBe(true);
        expect(t.delivered(session.sessionKey, a)).toBe(false);
        session.currentTurnProviderAcknowledged = true;
        // A's turn ends and B's begins: B's turn has not been taken by anything.
        finish(session);
        expect((await generator.next()).value?.message.content).toContain("B text");
        expect(session.restartTurnTaken).toBe(false);
        // B's provider only signalled its start. C interrupts: B is still owed and goes with the successor; A is not.
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        session.currentTurnSuperseded = true;
        const saved = getReplayablePendingRuntimeMessages(session)
          .map((message) => message.message.content)
          .join("|");
        expect(saved).toContain("B text");
        expect(saved).toContain("C text");
        expect(saved).not.toContain("A text");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N17 (review 03a4ec7): a refused receipt write after consumption does not make the interruption repeat the input", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-n17ca"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-n17cc"));
        const session = makeStreamingSession({ pendingMessages: [a] });
        t.handoff.registerRestartHandoff(session.sessionKey, a.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await generator.next()).value?.message.content).toContain("A text");
        // The provider emitted text (consumption) but the ledger refused the write: the claim stays held.
        const refusing = spyOn(inbox, "commitRestartLedgerReceipts").mockImplementation(() => {
          throw new Error("ledger write refused");
        });
        t.handoff.acknowledgeRestartHandoffs(session);
        refusing.mockRestore();
        expect(t.delivered(session.sessionKey, a)).toBe(false);
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        const successor = session.pendingMessages.find((message) => message.pendingId === c.pendingId)!;
        // A was taken by the provider: the successor holds C alone, and what the next turn sends has no A.
        expect(successor.message.content).not.toContain("A text");
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        const next = (await generator.next()).value?.message.content ?? "";
        expect(next).toContain("C text");
        expect(next).not.toContain("A text");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N18 (review f6b6278): what an interrupted turn still owes and the interruption could not carry goes next, under its own authority", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-n18a"));
        const b = createQueuedRuntimeUserMessage(channelPrompt("B text", "turn-n18b"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-n18c", "user-b"));
        // The group G(A,B) of one contact is the restored active turn.
        const scratch = makeStreamingSession({ pendingMessages: [a] });
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: scratch,
          stashedMessages: new Map(),
        });
        await first.next();
        scratch.currentTurnProviderAcknowledged = false;
        scratch.pushMessage = null;
        scratch.pendingMessages.push(b);
        expect(prepareRuntimeInterruptSuccessor("dev", scratch)).not.toBeNull();
        const group = scratch.pendingMessages.find((message) => message.foldedFrom?.length)!;
        scratch.done = true;
        const session = makeStreamingSession({ pendingMessages: [copy(group)] });
        for (const message of [a, b]) t.handoff.registerRestartHandoff(session.sessionKey, message.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        const active = (await generator.next()).value?.message.content ?? "";
        expect(active).toContain("A text");
        expect(active).toContain("B text");
        // Only a start signal. Another participant of the conversation interrupts: its successor cannot carry G.
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        const successor = session.pendingMessages.find((message) => message.pendingId === c.pendingId)!;
        expect(successor.message.content).not.toContain("A text");
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        // The interrupted turn's inputs were not taken: they go next as their own delivery, then C with its own sender.
        const next = (await generator.next()).value;
        expect(next?.message.content).toContain("A text");
        expect(next?.message.content).toContain("B text");
        expect(next?.message.content).not.toContain("C text");
        const senderOfTurn = () =>
          session.pendingMessages.find((message) => message.pendingId === session.currentTurnPendingIds?.at(-1))
            ?.launchPrompt?.source?.contactId;
        expect(senderOfTurn()).toBe("user-a");
        finish(session);
        const last = (await generator.next()).value;
        expect(last?.message.content).toContain("C text");
        expect(last?.message.content).not.toContain("A text");
        expect(senderOfTurn()).toBe("user-b");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N18 (review f6b6278): an active input that never came from a snapshot is not kept (the provider is assumed to have it)", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A fresh text", "turn-n18fa"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-n18fc", "user-b"));
        const session = makeStreamingSession({ pendingMessages: [a] });
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        session.currentTurnProviderAcknowledged = true;
        session.pushMessage = null;
        session.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor("dev", session)).not.toBeNull();
        session.currentTurnSuperseded = true;
        session.interrupted = true;
        finish(session);
        const next = (await generator.next()).value;
        expect(next?.message.content).toContain("C text");
        expect(next?.message.content).not.toContain("A fresh text");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N17 residual (review 6ce53d8): a recovery stash with a retained input next to the group that folded it sends it once, even with the ledger refusing the write", async () => {
      const t = await fixture();
      try {
        const a = createQueuedRuntimeUserMessage(channelPrompt("A text", "turn-n17ra"));
        const c = createQueuedRuntimeUserMessage(channelPrompt("C text", "turn-n17rc"));
        const first = makeStreamingSession({ pendingMessages: [a] });
        t.handoff.registerRestartHandoff(first.sessionKey, a.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: first,
          stashedMessages: new Map(),
        });
        expect((await generator.next()).value?.message.content).toContain("A text");
        // A start signal only; the same contact interrupts, and the successor G(A,C) carries A forward.
        first.pushMessage = null;
        first.pendingMessages.push(c);
        expect(prepareRuntimeInterruptSuccessor("dev", first)).not.toBeNull();
        expect(first.pendingMessages.some((message) => message.foldedFrom?.length)).toBe(true);
        first.currentTurnSuperseded = true;
        first.interrupted = true;
        first.toolEffectFence = "host_write_ahead";
        // The recoverable failure moves the real queue to the recovery stash: the retained turn and the group.
        const stashed = new Map<string, RuntimeUserMessage[]>();
        expect(
          stashPendingRuntimeMessages("dev", first, stashed, { keepSupersededTurnWithoutEffects: true }),
        ).toBeGreaterThan(0);
        const inStash = stashed.get("dev") ?? [];
        expect(inStash.map((message) => message.retainsInputCohort === true)).toContain(true);
        expect(inStash.some((message) => message.foldedFrom?.length)).toBe(true);
        first.done = true;

        // A new session of the same process takes the stash as it is, no deduplication of the test's own.
        const second = makeStreamingSession({ pendingMessages: [] });
        const refusing = spyOn(inbox, "commitRestartLedgerReceipts").mockImplementation(() => {
          throw new Error("ledger write refused");
        });
        try {
          const resumed = createRuntimeMessageGenerator({
            sessionName: "dev",
            session: second,
            stashedMessages: stashed,
          });
          const sent: string[] = [];
          for (let pull = 0; pull < 2; pull++) {
            sent.push((await resumed.next()).value?.message.content ?? "");
            // The provider takes the turn (its text is output) and the receipt write is refused.
            second.currentTurnProviderAcknowledged = true;
            t.handoff.acknowledgeRestartHandoffs(second);
            finish(second);
          }
          const text = sent.join("\n");
          expect(text.split("A text").length - 1).toBe(1);
          expect(text.split("C text").length - 1).toBe(1);
          expect(
            second.pendingMessages.some((message) =>
              (message.foldedFrom ?? [message]).some((part) => part.pendingId === a.pendingId),
            ),
          ).toBe(false);
          second.done = true;
        } finally {
          refusing.mockRestore();
        }
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("CR 4996509106: the parts a composed atom gives back are fenced like the carrier when the hook is on", async () => {
      const { fenceRestoredMessages } = await import("./session-dispatcher.js");
      const part = createQueuedRuntimeUserMessage({ prompt: "second of two [app x] typed fence" });
      const carrier = {
        ...createQueuedRuntimeUserMessage({ prompt: "first of two\n\nsecond of two [app x] typed fence" }),
        foldedFrom: [createQueuedRuntimeUserMessage({ prompt: "first of two" }), part],
      };
      const [fenced] = fenceRestoredMessages([carrier]);
      for (const folded of fenced!.foldedFrom!) {
        const raw = [...carrier.foldedFrom].find((other) => other.pendingId === folded.pendingId)!;
        expect(folded.message.content).not.toBe(raw.message.content);
      }
    });

    it("CR 4996509109: a pre-handoff failure keeps the replay nonce, so the host's retry still runs", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        const delivered = x.restartAttempt;
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const replay = { ...copy(x), silentTurnReplays: 1 };
        let failed = false;
        const failing = createRuntimeMessageGenerator({
          sessionName: "dev",
          session,
          stashedMessages: new Map(),
          traceTurnStart: async () => {
            if (failed) return undefined;
            failed = true;
            throw new Error("trace write refused");
          },
        });
        session.pendingMessages.push(replay);
        await expect(failing.next()).rejects.toThrow("trace write refused");
        // The atom is still queued and still carries the attempt that took the input.
        expect(session.pendingMessages.find((message) => message.pendingId === x.pendingId)?.restartAttempt).toBe(
          delivered,
        );
        const retry = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        expect((await retry.next()).value?.message.content).toBe("restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N20: a snapshot keeps the reconciliation replay of a confirmed attempt, as the live queue delivers it", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "second" });
        const session = makeStreamingSession({ pendingMessages: [x, y] });
        const key = session.sessionKey;
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e1");
        t.handoff.registerRestartHandoff(key, y.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const e1 = (message: RuntimeUserMessage): RuntimeUserMessage => ({ ...copy(message), restartEpoch: "e1" });
        const ids = (atoms: RuntimeUserMessage[]) => atoms.map((atom) => atom.pendingId);

        // The watchdog stashed the stalled turn for a replay that reuses the delivery ID; a stop before the next
        // session pulls it must not drop the input the host still wants reconciled.
        expect(ids(owedRestartAtoms(key, [{ ...e1(x), replay: true }]))).toEqual([x.pendingId]);
        expect(ids(owedRestartAtoms(key, [{ ...e1(x), silentTurnReplays: 1 }]))).toEqual([x.pendingId]);
        // A copy that is not a replay of the attempt is the consumed input again.
        expect(owedRestartAtoms(key, [e1(x)])).toEqual([]);
        expect(owedRestartAtoms(key, [{ ...e1(x), replay: true, restartAttempt: "another-attempt" }])).toEqual([]);

        // Under a new carrier the same holds for a part the host marked, until the provider confirms the attempt
        // that carried it; a carrier that is itself a replay lends its nonce.
        const carrier = (parts: RuntimeUserMessage[]): RuntimeUserMessage => ({
          ...createQueuedRuntimeUserMessage({ prompt: "carrier" }),
          foldedFrom: parts,
          foldedPendingIds: parts.map((part) => part.pendingId!),
          restartAttempt: x.restartAttempt,
        });
        expect(
          ids(
            owedRestartAtoms(key, [{ ...carrier([e1(x), e1(y)]), replay: true }]).flatMap((a) => a.foldedFrom ?? [a]),
          ),
        ).toEqual([x.pendingId, y.pendingId]);
        expect(owedRestartAtoms(key, [carrier([e1(x), e1(y)])])).toEqual([]);
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("CR 4996509111: a replay of an input whose receipts exist releases its claim at the acknowledgement", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        const key = session.sessionKey;
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        // The host replays it: claimed again, with every receipt already written.
        const replay = { ...copy(x), silentTurnReplays: 1 };
        expect((await arriveLater(session, generator, replay)).value?.message.content).toBe("restored");
        t.handoff.acknowledgeRestartHandoffs(session);
        // The session stays alive. A later restart lists the input again: that copy is not held by a stale claim.
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e2");
        expect(t.handoff.isRestartHandoffTaken(key, x.pendingId, { restartEpoch: "e2", replay: false })).toBe(false);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("CR 4996509116: a queued composed atom is known by the epoch of each part it holds", async () => {
      const { appendUniqueRuntimeMessages } = await import("./session-dispatcher.js");
      const restored = { ...createQueuedRuntimeUserMessage({ prompt: "A restored" }), restartEpoch: "e1" };
      const fresh = createQueuedRuntimeUserMessage({ prompt: "C new" });
      // The carrier takes the newest input's identity: no epoch, while A inside it was restored for e1.
      const carrier = {
        ...fresh,
        message: { ...fresh.message, content: "A restored\n\nC new" },
        foldedPendingIds: [restored.pendingId!],
        foldedFrom: [restored, fresh],
      };
      const queue = [carrier];
      appendUniqueRuntimeMessages(queue, [{ ...restored }]);
      expect(queue).toHaveLength(1);
      appendUniqueRuntimeMessages(queue, [{ ...restored, restartEpoch: "e2" }]);
      expect(queue).toHaveLength(2);
    });

    it("N6: two hydrations of a snapshot with a reconciliation replay and its persisted delivery ID: the second is dropped, the replay runs", async () => {
      const t = await fixture();
      try {
        const base = {
          ...createQueuedRuntimeUserMessage({ prompt: "restored" }),
          replay: true,
          clientMessageId: "ravi:persisted",
        };
        const first = copy(base);
        const second = copy(base);
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const session = makeStreamingSession({ pendingMessages: [first] });
        t.handoff.registerRestartHandoff(session.sessionKey, base.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        const out = await generator.next();
        expect(out.value?.message.content).toBe("restored");
        // The persisted delivery ID is reused by the replay, but the host's attempt nonce is new in this process.
        expect(out.value?.clientMessageId).toBe("ravi:persisted");
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(t.delivered(session.sessionKey, base)).toBe(true);
        finish(session);
        const pullsOfX: string[] = [out.value!.message.content as string];
        // The second hydration carries the same persisted delivery ID and the replay mark, and is a second copy.
        const afterSecond = (await arriveLater(session, generator, second, y)).value!.message.content as string;
        expect(afterSecond).toBe("independent");
        pullsOfX.push(afterSecond);
        // The provider took X once, the reason is on the trace and the ledger holds one event for X and E1.
        expect(pullsOfX.filter((text) => text === "restored")).toHaveLength(1);
        const dropped = listSessionEventsForTest(session.sessionKey).filter(
          (event) => event.eventType === "dispatch.restart_input_dropped",
        );
        expect(dropped.at(-1)?.payloadJson).toMatchObject({
          reason: "restart_input_already_delivered",
          pendingIds: [base.pendingId],
        });
        finish(session);
        // Control: the host's own replay of the delivered attempt, a clone made after the handoff, still runs.
        expect((await arriveLater(session, generator, copy(first))).value?.message.content).toBe("restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N7: a live turn that holds an input keeps it when another turn delivers it whole", async () => {
      const t = await fixture();
      try {
        const key = "agent:dev:n7";
        const holder = { done: false };
        const other = { done: false };
        const copyOf = (attempt: string) => ({ restartEpoch: "e1", replay: true, attempt });
        t.handoff.registerRestartHandoff(key, "xx", "e1");
        t.handoff.claimRestartHandoffs(key, ["xx"], holder, "attempt-holder");
        t.handoff.claimRestartHandoffs(key, ["xx"], other, "attempt-other");
        expect(t.handoff.isRestartHandoffTaken(key, "xx", copyOf("attempt-holder"))).toBe(false);
        expect(t.handoff.isRestartHandoffTaken(key, "xx", copyOf("attempt-other"))).toBe(true);
        // Once the holder has ended, the next turn that delivers the input takes it.
        holder.done = true;
        t.handoff.claimRestartHandoffs(key, ["xx"], other, "attempt-other");
        expect(t.handoff.isRestartHandoffTaken(key, "xx", copyOf("attempt-other"))).toBe(false);
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N1: a claim of a session that ended without releasing it never blocks a re-run in its replacement", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const dead = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(dead.sessionKey, x.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({ sessionName: "dev", session: dead, stashedMessages: new Map() });
        await first.next();
        // The provider stalled before its first event. The old generator never resumes, so its finally never runs.
        dead.done = true;
        const live = makeStreamingSession({ pendingMessages: [copy(x)] });
        const second = createRuntimeMessageGenerator({ sessionName: "dev", session: live, stashedMessages: new Map() });
        expect((await second.next()).value?.message.content).toBe("restored");
        // The late acknowledgement of the dead session settles an entry that is already taken: no second receipt.
        t.handoff.acknowledgeRestartHandoffs(live);
        t.handoff.acknowledgeRestartHandoffs(dead);
        expect(t.delivered(live.sessionKey, x)).toBe(true);
        live.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N1: a claim of a session that is still alive vetoes the same input in another session", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const holder = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(holder.sessionKey, x.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: holder,
          stashedMessages: new Map(),
        });
        await first.next();
        const other = makeStreamingSession({ pendingMessages: [copy(x), y] });
        const second = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: other,
          stashedMessages: new Map(),
        });
        expect((await second.next()).value?.message.content).toBe("independent");
        holder.done = true;
        other.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N3: a flagged copy restored into another consumer is a second copy, not the replay of the first", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const y = createQueuedRuntimeUserMessage({ prompt: "independent" });
        const winner = makeStreamingSession({ pendingMessages: [{ ...copy(x), retainsInputCohort: true }] });
        t.handoff.registerRestartHandoff(winner.sessionKey, x.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: winner,
          stashedMessages: new Map(),
        });
        await first.next();
        t.handoff.acknowledgeRestartHandoffs(winner);
        // The snapshot kept the flag: another consumer restores the same input flagged, after the provider took it.
        const other = makeStreamingSession({ pendingMessages: [{ ...copy(x), retainsInputCohort: true }, y] });
        const second = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: other,
          stashedMessages: new Map(),
        });
        expect((await second.next()).value?.message.content).toBe("independent");
        winner.done = true;
        other.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("a watchdog replay of an input the provider already took is not vetoed", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        t.handoff.acknowledgeRestartHandoffs(session);
        finish(session);
        const replay = { ...copy(x), silentTurnReplays: 1 };
        expect((await arriveLater(session, generator, replay)).value?.message.content).toBe("restored");
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("a taken input is dropped before it can be composed with an independent one", async () => {
      const t = await fixture();
      try {
        const taken = createQueuedRuntimeUserMessage(channelPrompt("already out", "turn-x"));
        const other = createQueuedRuntimeUserMessage(channelPrompt("independent request", "turn-y"));
        const holder = makeStreamingSession({ pendingMessages: [copy(taken)] });
        const loser = makeStreamingSession({ pendingMessages: [copy(taken), other] });
        t.handoff.registerRestartHandoff(holder.sessionKey, taken.pendingId!, "e1");
        const first = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: holder,
          stashedMessages: new Map(),
        });
        await first.next();
        const second = createRuntimeMessageGenerator({
          sessionName: "dev",
          session: loser,
          stashedMessages: new Map(),
        });
        const next = await second.next();
        expect(next.value?.message.content).toBe("independent request");
        expect(next.value?.message.content).not.toContain("already out");
        holder.done = true;
        loser.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("keeps the pending IDs when the receipt write is refused, so a later event or the turn end can settle them", async () => {
      const t = await fixture();
      try {
        const { getDb } = await import("../router/router-db.js");
        const { ensureLocalInboxSchema } = await import("../inbox/local-db.js");
        ensureLocalInboxSchema();
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const session = makeStreamingSession({ pendingMessages: [x] });
        t.handoff.registerRestartHandoff(session.sessionKey, x.pendingId!, "e1");
        const generator = createRuntimeMessageGenerator({ sessionName: "dev", session, stashedMessages: new Map() });
        await generator.next();
        getDb().exec(`CREATE TRIGGER refuse_receipt BEFORE INSERT ON inbox_item_events
          WHEN NEW.event_type = 'bootstrap_restart_yielded' BEGIN SELECT RAISE(ABORT, 'write refused'); END`);
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(session.restartReceiptPendingIds).toEqual([x.pendingId]);
        expect(t.delivered(session.sessionKey, x)).toBe(false);
        getDb().exec("DROP TRIGGER refuse_receipt");
        t.handoff.acknowledgeRestartHandoffs(session);
        expect(session.restartReceiptPendingIds).toBeUndefined();
        expect(t.delivered(session.sessionKey, x)).toBe(true);
        session.done = true;
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });

    it("N1: a settle writes the receipt of every epoch that listed the input", async () => {
      const t = await fixture();
      try {
        const x = createQueuedRuntimeUserMessage({ prompt: "restored" });
        const key = "agent:dev:overlap";
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e1");
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e2");
        t.handoff.settleRestartHandoffs(key, [x.pendingId]);
        expect(t.delivered(key, x, "e1")).toBe(true);
        expect(t.delivered(key, x, "e2")).toBe(true);
        expect(t.delivered(key, x, "e3")).toBe(false);
        // A later restart listing the same input again is a new delivery with its own receipt.
        t.handoff.registerRestartHandoff(key, x.pendingId!, "e3");
        expect(t.handoff.isRestartHandoffTaken(key, x.pendingId, { restartEpoch: "e3", replay: false })).toBe(false);
        expect(t.handoff.isRestartHandoffTaken(key, x.pendingId, { restartEpoch: "e1", replay: false })).toBe(true);
        t.handoff.settleRestartHandoffs(key, [x.pendingId]);
        expect(t.delivered(key, x, "e3")).toBe(true);
      } finally {
        await cleanupIsolatedRaviState(t.state);
      }
    });
  });

  it("folds human steering after a surface boundary kept it behind a long turn", async () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("already answered", "active"));
    const relay = createQueuedRuntimeUserMessage({
      prompt: "internal event",
      deliveryBarrier: "after_response",
      _turnOrigin: buildSessionRelayTurnOrigin("inform", { agentId: "worker", sessionKey: "agent:worker:main" }),
    });
    const questions = Array.from({ length: 9 }, (_, i) =>
      createQueuedRuntimeUserMessage(channelPrompt(`request ${i}`, `question-${i}`)),
    );
    const reports = questions.map((_, i) => createQueuedRuntimeUserMessage(progressPrompt("progress", i)));
    const fresh = createQueuedRuntimeUserMessage(channelPrompt("new request", "fresh"));
    const session = makeStreamingSession({ pendingMessages: [active] });
    const closed: RuntimeUserMessage[] = [];
    const generator = createRuntimeMessageGenerator({
      sessionName: "queue-fixture",
      session,
      stashedMessages: new Map(),
      beforeTurnStart: ({ deliverableMessages }) => {
        session.currentSource = deliverableMessages[0]?.launchPrompt?.source;
      },
      onSteeringFold: (older) => {
        closed.push(...older);
        // A new arrival while closing earlier bindings is outside the frozen cohort.
        session.pendingMessages.push(fresh);
      },
    });
    await generator.next();
    session.pendingMessages.push(relay, ...questions.flatMap((question, i) => [reports[i]!, question]));
    expect(prepareRuntimeInterruptSuccessor("queue-fixture", session)).toBeNull();
    session.turnActive = false;
    session.onTurnComplete?.();

    const next = await generator.next();
    expect(next.value?.message.content.split("\n\n[queued messages]")[0]).toBe(
      questions.map((q) => q.message.content).join("\n\n"),
    );
    expect(next.value?.message.content).toContain("do not repeat completed actions");
    expect(next.value?.message.content).not.toContain("new request");
    expect(session.currentSource?.sourceMessageId).toBe("message-question-8");
    expect(session.currentTurnPendingIds).toEqual([questions[8]!.pendingId!]);
    expect(closed).toEqual(questions.slice(0, -1));
    session.turnActive = false;
    session.onTurnComplete?.();
    expect((await generator.next()).value?.message.content).toBe("new request");
    expect(session.pendingMessages).toEqual([relay, ...reports, fresh]);
    session.done = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    await generator.next();
    expect(session.pendingMessages).toEqual([relay, ...reports]);
  });

  it("drains nine interleaved requests once each, in order, never mixing sender, conversation or approval scope", async () => {
    const active = createQueuedRuntimeUserMessage(channelPrompt("already answered", "active"));
    const relay = createQueuedRuntimeUserMessage({
      prompt: "internal event",
      deliveryBarrier: "after_response",
      _turnOrigin: buildSessionRelayTurnOrigin("inform", { agentId: "worker", sessionKey: "agent:worker:main" }),
    });
    const scopes = ["a", "a", "other", "a", "a", "thread", "approval", "a", "a"] as const;
    const questions = scopes.map((scope, i) => {
      const base = channelPrompt(
        `request ${i}`,
        `q-${i}`,
        scope === "other" ? "user-b" : "user-a",
        scope === "thread" ? "t-2" : undefined,
      );
      return createQueuedRuntimeUserMessage(
        scope === "approval" ? { ...base, _approvalSource: channelPrompt("", "approval").source } : base,
      );
    });
    const reports = questions.map((_, i) => createQueuedRuntimeUserMessage(progressPrompt("progress", i)));
    const session = makeStreamingSession({ pendingMessages: [active] });
    const closed: RuntimeUserMessage[] = [];
    const generator = createRuntimeMessageGenerator({
      sessionName: "queue-fixture",
      session,
      stashedMessages: new Map(),
      onSteeringFold: (older) => {
        closed.push(...older);
      },
    });
    expect((await generator.next()).value?.message.content).toBe("already answered");
    session.pendingMessages.push(relay, ...questions.flatMap((question, i) => [reports[i]!, question]));
    expect(prepareRuntimeInterruptSuccessor("queue-fixture", session)).toBeNull();

    const turns: number[][] = [];
    for (let guard = 0; turns.flat().length < questions.length && guard < questions.length; guard++) {
      session.turnActive = false;
      session.onTurnComplete?.();
      const content: string = (await generator.next()).value?.message.content ?? "";
      expect(content).not.toContain("already answered");
      turns.push(
        content
          .split("\n\n[queued messages]")[0]!
          .split("\n\n")
          .map((part: string) => Number(/^request (\d)$/.exec(part)?.[1] ?? Number.NaN)),
      );
    }

    expect(turns.flat()).toEqual(questions.map((_, i) => i));
    for (const turn of turns) expect(new Set(turn.map((i) => scopes[i]!)).size).toBe(1);
    expect(turns).toContainEqual([2]);
    expect(turns).toContainEqual([5]);
    expect(turns).toContainEqual([6]);
    const yieldedFirst = new Set(turns.map((turn) => turn.at(-1)!));
    expect(closed.every((message) => !yieldedFirst.has(questions.indexOf(message)))).toBe(true);
    expect(closed).toHaveLength(questions.length - turns.length);
    session.done = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    await generator.next();
    expect(session.pendingMessages).toEqual([relay, ...reports]);
  });

  it("stops the terminal fold at incompatible input and never skips it to reach another question", async () => {
    const other = () => createQueuedRuntimeUserMessage(channelPrompt("boundary", "b"));
    for (const boundary of [
      createQueuedRuntimeUserMessage(channelPrompt("different sender", "b", "other")),
      createQueuedRuntimeUserMessage(channelPrompt("different thread", "b", "user-a", "thread")),
      createQueuedRuntimeUserMessage({ prompt: "unknown" }),
      { ...other(), replay: true, clientMessageId: "attempt" },
      { ...other(), retainsInputCohort: true },
      { ...other(), yieldedRequest: "unfinished" },
      { ...other(), deliveryBarrier: "after_response" as const },
      { ...other(), taskBarrierTaskId: "bound" },
      createQueuedRuntimeUserMessage({
        ...channelPrompt("edit", "b"),
        context: { ...channelPrompt("", "b").context, isEditedMessage: true },
      }),
      createQueuedRuntimeUserMessage({
        ...channelPrompt("approval", "b"),
        _approvalSource: channelPrompt("", "b").source,
      }),
      createQueuedRuntimeUserMessage({
        ...channelPrompt("command", "b"),
        commands: [
          {
            id: "action",
            scope: "agent",
            sourcePath: "action",
            originalText: "action",
            arguments: "",
            renderedPromptSha256: "hash",
          },
        ],
      }),
      createQueuedRuntimeUserMessage(channelPrompt("ü".repeat(16384), "large")),
    ]) {
      const first = createQueuedRuntimeUserMessage(channelPrompt("first", "a"));
      const last = createQueuedRuntimeUserMessage(channelPrompt("last", "c"));
      const session = makeStreamingSession({ pendingMessages: [first, boundary, last] });
      const generator = createRuntimeMessageGenerator({
        sessionName: "queue-fixture",
        session,
        stashedMessages: new Map(),
      });
      expect((await generator.next()).value?.message.content).toBe("first");
      expect(session.pendingMessages).toEqual([first, boundary, last]);
      await generator.return(undefined);
    }
  });

  it("bounds a terminal batch and keeps the combined prompt intact for replay", async () => {
    const requests = Array.from({ length: 17 }, (_, i) =>
      createQueuedRuntimeUserMessage(channelPrompt(`q${i}`, `t${i}`)),
    );
    const session = makeStreamingSession({ pendingMessages: [...requests] });
    const generator = createRuntimeMessageGenerator({
      sessionName: "queue-fixture",
      session,
      stashedMessages: new Map(),
    });
    const first = await generator.next();
    expect(first.value?.message.content.split("\n\n[queued messages]")[0]).toBe(
      requests
        .slice(0, 16)
        .map((q) => q.message.content)
        .join("\n\n"),
    );
    expect(session.pendingMessages).toHaveLength(2);
    const combined = session.pendingMessages[0]!;
    expect(combined.launchPrompt?._runtimePrompt).toBe(first.value?.message.content);
    expect(combined.launchPrompt?.prompt).not.toContain("[queued messages]");
    combined.replay = true;
    session.interrupted = true;
    session.turnActive = false;
    session.onTurnComplete?.();
    const retry = await generator.next();
    expect(retry.value?.clientMessageId).toBe(first.value?.clientMessageId);
    expect(retry.value?.message.content).toBe(first.value?.message.content);
    session.turnActive = false;
    session.onTurnComplete?.();
    expect((await generator.next()).value?.message.content).toBe("q16");
    await generator.return(undefined);
  });

  it("delivers at most one channel backend message in a local runtime turn", () => {
    const first = createQueuedRuntimeUserMessage(channelPrompt("first", "turn-a"));
    const second = createQueuedRuntimeUserMessage(channelPrompt("second", "turn-b"));
    const session = makeStreamingSession({
      pendingMessages: [first, second],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([first]);
  });

  it("preserves normal message batching boundaries around channel backend turns", () => {
    const normalBefore = createQueuedRuntimeUserMessage({ prompt: "normal before" });
    const backend = createQueuedRuntimeUserMessage(channelPrompt("backend", "turn-a"));
    const normalAfter = createQueuedRuntimeUserMessage({ prompt: "normal after" });
    const session = makeStreamingSession({
      pendingMessages: [normalBefore, backend, normalAfter],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([normalBefore]);

    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([backend]);

    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([normalAfter]);
  });

  it("isolates typed internal origins from surrounding external messages", () => {
    const externalBefore = createQueuedRuntimeUserMessage({ prompt: "external before" });
    const internal = createQueuedRuntimeUserMessage({
      prompt: "internal",
      _turnOrigin: buildSessionRelayTurnOrigin("inform", {
        agentId: "origin-agent",
        sessionKey: "agent:origin-agent:main",
      }),
    });
    const externalAfter = createQueuedRuntimeUserMessage({ prompt: "external after" });
    const session = makeStreamingSession({
      pendingMessages: [externalBefore, internal, externalAfter],
    });

    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([externalBefore]);

    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([internal]);

    session.pendingMessages.shift();
    expect(getDeliverableRuntimeMessages("dev", session)).toEqual([externalAfter]);
  });
});

function progressPrompt(prompt: string, index: number) {
  const source = channelPrompt("", "unused").source;
  return {
    prompt,
    deliveryBarrier: "after_tool" as const,
    source: {
      ...source,
      actorType: "system",
      contactId: undefined,
      normalizedSenderId: undefined,
      sourceMessageId: "report-thread",
      suppressPresence: true,
    },
    _turnOrigin: buildChannelTurnOrigin("session.return", { type: "agent", id: "worker" }, "producer-context"),
    _slackThreadLifecycle: {
      eventType: "thread.report",
      eventId: `report-${index}`,
      requestId: "request-a",
      parentSessionKey: "parent",
      childSessionKey: "child",
      childSessionName: "child",
      providerThreadId: "thread-a",
    },
  };
}

function channelPrompt(prompt: string, turnId: string, senderId = "user-a", threadId?: string) {
  return {
    prompt,
    deliveryBarrier: "after_tool" as const,
    source: {
      channel: "custom",
      accountId: "connection-a",
      instanceId: "channel-instance-a",
      chatId: "conversation-a",
      ...(threadId ? { threadId } : {}),
      canonicalChatId: "chat-a",
      actorType: "contact" as const,
      contactId: senderId,
      normalizedSenderId: senderId,
      sourceMessageId: `message-${turnId}`,
    },
    context: {
      channelId: "custom",
      channelName: "Custom",
      accountId: "connection-a",
      instanceId: "channel-instance-a",
      chatId: "conversation-a",
      canonicalChatId: "chat-a",
      messageId: `message-${turnId}`,
      senderId,
      isGroup: true,
      timestamp: 1,
      actorType: "contact" as const,
      contactId: senderId,
      normalizedSenderId: senderId,
    },
    _agentId: "agent-a",
    _channelBackend: {
      protocol: "ravi.channel.backend" as const,
      schemaVersion: 1 as const,
      ingressRequestId: `request-${turnId}`,
      correlationId: `correlation-${turnId}`,
      binding: {
        channelInstanceId: "channel-instance-a",
        agentId: "agent-a",
        chatId: "chat-a",
        messageId: `message-${turnId}`,
        sessionId: "session-a",
        turnId,
      },
      target: {
        channelKind: "custom",
        connectionId: "connection-a",
        conversationId: "conversation-a",
      },
    },
  };
}

function surfacePrompt(prompt: string, channel: string, canonicalChatId: string, threadId?: string) {
  return {
    prompt,
    deliveryBarrier: "after_tool" as const,
    source: {
      channel,
      accountId: `${channel}-account`,
      instanceId: `${channel}-instance`,
      chatId: canonicalChatId,
      canonicalChatId,
      ...(threadId ? { threadId } : {}),
    },
  };
}

describe("retained supplements and active tasks", () => {
  it.each(["dispatched", "blocked"])(
    "lets eligible input advance a %s task before an after_task supplement",
    async (status) => {
      const state = await createIsolatedRaviState("ravi-task-supplement-");
      try {
        const sessionName = "child";
        const assignment = { sessionName, agentId: "main", assignedBy: "test" };
        const { task } = dbCreateTask({ title: "Run assignment", instructions: "Wait for input" });
        const relay = {
          ...createQueuedRuntimeUserMessage({ prompt: "relay", deliveryBarrier: "after_task" }),
          retainedSupplement: true as const,
        };
        const session = makeStreamingSession({ pendingMessages: [relay] });
        dbDispatchTask(task.id, assignment);
        if (status === "blocked") dbBlockTask(task.id, { ...assignment, message: "waiting" });
        const progress = createQueuedRuntimeUserMessage(
          status === "blocked"
            ? {
                prompt: "human",
                source: { channel: "test", accountId: "a", chatId: "c", actorType: "contact" },
                deliveryBarrier: "after_response",
              }
            : { prompt: "assignment", deliveryBarrier: "after_task", taskBarrierTaskId: task.id },
        );
        session.pendingMessages.push(progress);
        expect(getDeliverableRuntimeMessages(sessionName, session).map((m) => m.pendingId)).toEqual([
          progress.pendingId,
        ]);
        // The same task exemption applies when the later input was also retained.
        progress.retainedSupplement = true;
        expect(getDeliverableRuntimeMessages(sessionName, session)).toEqual([progress]);
        expect(session.pendingMessages.pop()).toBe(progress);
        expect(getDeliverableRuntimeMessages(sessionName, session)).toEqual([]);
        dbCompleteTask(task.id, { ...assignment, message: "done" });
        expect(getDeliverableRuntimeMessages(sessionName, session)).toEqual([relay]);
      } finally {
        await cleanupIsolatedRaviState(state);
      }
    },
  );
});

it.each([false, true])(
  "keeps only the scheduled next attempt through repeated paused boots and a live stop during backoff, expired=%s",
  async (expired) => {
    const { createIsolatedRaviState, cleanupIsolatedRaviState } = await import("../test/ravi-state.js");
    const dir = await createIsolatedRaviState("ravi-paused-retry-");
    try {
      const { getOrCreateSession } = await import("../router/sessions.js");
      const { applyWorkControl, reconcilePausedSnapshot, drainReleasedWork } = await import("./work-pause.js");
      const key = "agent:main:retry";
      getOrCreateSession(key, "main", dir, { name: "retry" });
      const pause = applyWorkControl(key, "owner", "stop", "!pause all", 100);
      const actor = {
        actorType: "contact" as const,
        contactId: "owner",
        accountId: "main",
        instanceId: "main",
        chatId: "D123",
      };
      const fresh: import("./message-types.js").RuntimeLaunchPrompt = {
        prompt: "fresh",
        source: { ...actor, channel: "slack", sourceMessageId: "new" },
        context: {
          ...actor,
          senderId: "U1",
          messageId: "new",
          channelId: "slack",
          channelName: "Slack",
          isGroup: false,
          timestamp: 200,
        },
      };

      const atom = createQueuedRuntimeUserMessage(fresh);
      atom.clientMessageId = "consumed";
      atom.providerCapacityRetry = { startedAt: 1000, retries: 2, notBefore: 13000 };
      const spent = createQueuedRuntimeUserMessage({ ...fresh, prompt: "spent" });
      spent.clientMessageId = "old";
      spent.providerCapacityRetry = { startedAt: 1000, retries: 1 };
      const boot = () =>
        reconcilePausedSnapshot("epoch", key, () => [atom, spent], [atom.pendingId, spent.pendingId], true);
      expect(boot()).toBeTrue();
      const pending: RuntimeUserMessage[] = [];
      const drain = () =>
        drainReleasedWork(async (_name, prompt) => {
          pending.push(createQueuedRuntimeUserMessage(prompt));
        });
      await drain();
      expect(boot()).toBeTrue();
      await drain();
      expect(pending.map((m) => m.pendingId)).toEqual([atom.pendingId]);
      applyWorkControl(key, "owner", "resume", `!resume ${pause.id}`);
      const { RuntimeSessionDispatcher } = await import("./session-dispatcher.js");
      const dispatcher = new RuntimeSessionDispatcher({
        instanceId: "test",
        maxConcurrentSessions: 10,
        interactiveReservedSessions: 0,
        safeEmit: async () => {},
        notifyRuntimeRecoveryExhausted: async () => {},
        getConfigModel: () => "test-model",
        crashRecovery: { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator,
      });
      const live = makeStreamingSession({
        sessionKey: key,
        pendingMessages: pending.splice(0),
        currentTurnHandedOff: true,
      });
      dispatcher.streamingSessions.set("retry", live);
      let secondId: string | undefined;
      const interrupted = createRuntimeMessageGenerator({
        sessionName: "retry",
        session: live,
        stashedMessages: dispatcher.stashedMessages,
        capacityRetryRuntime: {
          now: () => 8000,
          wait: async (ms, signal) => {
            expect(ms).toBe(5000);
            const second = applyWorkControl(key, "owner", "stop-again", "!pause", 8000);
            secondId = second.id;
            dispatcher.stopPausedWork(second.stopped!);
            if (!signal.aborted) throw new Error("live retry was not interrupted");
          },
        },
      });
      expect((await interrupted.next()).done).toBeTrue();
      expect(secondId).toBeTruthy();
      expect(live.abortController.signal.aborted).toBeTrue();
      await drain();
      expect(pending).toHaveLength(0);
      applyWorkControl(key, "owner", "release-again", `!resume ${secondId}`, 9000);
      await Promise.all([drain(), drain()]);
      expect(pending.map((m) => m.pendingId)).toEqual([atom.pendingId]);
      expect(pending[0]?.providerCapacityRetry).toEqual(atom.providerCapacityRetry);
      expect(pending[0]?.clientMessageId).toBe("consumed");
      let now = expired ? 31000 : 9000;
      const waits: number[] = [];
      const session = makeStreamingSession({ sessionKey: key, pendingMessages: pending });
      let exhausted = 0;
      const generator = createRuntimeMessageGenerator({
        sessionName: "retry",
        session,
        stashedMessages: new Map(),
        capacityRetryRuntime: {
          now: () => now,
          wait: async (ms) => {
            waits.push(ms);
            now += ms;
          },
        },
        onCapacityRetryExhausted: () => {
          exhausted++;
          session.done = true;
        },
      });
      const result = await generator.next();
      expect(result.done).toBe(expired);
      expect(exhausted).toBe(expired ? 1 : 0);
      expect(waits).toEqual(expired ? [] : [4000]);
      if (!expired) {
        expect(now).toBe(13000);
        expect(result.value?.clientMessageId).not.toBe("consumed");
        expect(pending[0]?.providerCapacityRetry).toEqual({ startedAt: 1000, retries: 2 });
      }
      session.done = true;
      session.onTurnComplete?.();
      await generator.return(undefined);
      await drain();
      expect(pending).toHaveLength(1);
    } finally {
      await cleanupIsolatedRaviState(dir);
    }
  },
);

it("drops a resumed task completed inside asynchronous delivery preparation", async () => {
  const { createIsolatedRaviState, cleanupIsolatedRaviState } = await import("../test/ravi-state.js");
  const dir = await createIsolatedRaviState("ravi-paused-task-");
  try {
    const { getOrCreateSession } = await import("../router/sessions.js");
    const { dbCreateTask, dbDispatchTask, dbCompleteTask } = await import("../tasks/task-db.js");
    const { prepareTaskDispatch, admitTaskDispatch } = await import("../tasks/dispatch-admission.js");
    const { task } = dbCreateTask({ title: "Late completion", instructions: "compute" });
    const key = `agent:main:thread:${task.threadId}`;
    getOrCreateSession(key, "main", dir, { name: "compute" });
    const { assignment } = dbDispatchTask(task.id, { agentId: "main", sessionName: "compute" });
    const prompt = prepareTaskDispatch(task, assignment, "compute");
    await admitTaskDispatch("compute", prompt, async () => {});
    let prepared = 0;
    await admitTaskDispatch(
      "compute",
      prompt,
      async (frozen) => {
        const session = makeStreamingSession({
          sessionKey: key,
          pendingMessages: [createQueuedRuntimeUserMessage(frozen)],
        });
        const generator = createRuntimeMessageGenerator({
          sessionName: "compute",
          session,
          stashedMessages: new Map(),
          transformTurnPrompt: async ({ combinedPrompt }) => {
            await Promise.resolve();
            dbCompleteTask(task.id, { message: "already completed" });
            prepared++;
            return combinedPrompt;
          },
        });
        expect((await generator.next()).done).toBeTrue();
        expect(session.currentTurnHandedOff).not.toBeTrue();
        expect(session.pendingMessages).toHaveLength(0);
      },
      "resume_admitted",
    );
    expect(prepared).toBe(1);
  } finally {
    await cleanupIsolatedRaviState(dir);
  }
});

it("a pause during asynchronous turn preparation stops the provider handoff", async () => {
  const { applyWorkControl } = await import("./work-pause.js");
  const session = makeStreamingSession({
    sessionKey: "agent:test:pause-race",
    pendingMessages: [createQueuedRuntimeUserMessage({ prompt: "queued" })],
  });
  let released = 0;
  const generator = createRuntimeMessageGenerator({
    sessionName: "pause-race",
    session,
    stashedMessages: new Map(),
    afterTurnEnd: () => {
      released++;
    },
    transformTurnPrompt: async ({ combinedPrompt }) => {
      await Promise.resolve();
      applyWorkControl(session.sessionKey, "owner", "race", "!pause");
      return combinedPrompt;
    },
  });
  expect((await generator.next()).done).toBeTrue();
  expect(released).toBe(1);
  expect(session.turnActive).toBeFalse();
  expect(session.pendingMessages).toHaveLength(0);
});

describe("terminal automation at live handoff", () => {
  for (const kind of ["bound", "legacy-job", "legacy-cron"])
    for (const closed of [true, false]) {
      it(kind + " live handoff after trace preparation, closed=" + closed, async () => {
        const dir = await createIsolatedRaviState("live-run-close-");
        try {
          const run = openChildRun({
            id: "live",
            originKind: "cron",
            originId: "fixture",
            originName: "fixture",
            agentId: "main",
            parentSessionKey: "agent:main:parent",
            parentSessionName: "parent",
            childSessionKey: "agent:main:cron:fixture:run:live",
            childSessionName: "main-run-live",
          });
          const session = makeStreamingSession({
            sessionKey: run.childSessionKey,
            turnActive: false,
            pendingMessages: [
              createQueuedRuntimeUserMessage({
                prompt: "live input",
                ...(kind === "bound"
                  ? { _automationChildRunId: run.id }
                  : kind === "legacy-job"
                    ? { _jobOutcome: { jobId: "old", status: "succeeded" } }
                    : { _cron: true, _jobId: run.originId, _cronRunId: run.id }),
              }),
            ],
          });
          const sealed = mock(async () => {});
          const generator = createRuntimeMessageGenerator({
            sessionName: run.childSessionName,
            session,
            stashedMessages: new Map(),
            traceTurnStart: async () => {
              session.currentCrashRecoveryAttemptId = "synthetic-attempt";
              if (closed) await closeChildRun(run, null);
              return undefined;
            },
            onBootstrapCancelled: sealed,
          });
          try {
            const result = await generator.next();
            expect(result.done).toBe(closed);
            if (closed) {
              expect(sealed).toHaveBeenCalledWith("synthetic-attempt", "automation_child_run_closed");
              expect(session.pendingMessages).toHaveLength(0);
            } else {
              expect(result.value?.message.content).toBe("live input");
              expect(sealed).not.toHaveBeenCalled();
            }
          } finally {
            session.done = true;
            session.onTurnComplete?.();
            await generator.return(undefined);
          }
        } finally {
          await cleanupIsolatedRaviState(dir);
        }
      });
    }
});
