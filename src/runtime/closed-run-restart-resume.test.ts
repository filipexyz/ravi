// A closed automation child run (a cron or trigger run whose turn ended and returned) must never be resumed by
// a daemon restart. On 11/12 22:54Z a supervised restart cold-started seven `main-run-*` sessions that had
// closed hours before: the cron runner's close-run abort (`automation_child_run_closed`) had stashed the job
// notices queued behind each run's last turn, the stash waited in memory until the restart, and the restart
// snapshot turned it into a "Continue de onde parou." resume. A closed run drops what is queued behind it.
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dbListEligibleDaemonRestartSessionSnapshots, dbUpsertDaemonRestartEpoch } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { CLOSED_CHILD_RUN_ABORT_REASON, abortDropsQueuedMessages } from "./abort-reasons.js";
import type { RuntimeCrashRecoveryCoordinator } from "./crash-recovery.js";
import { deliverDaemonRestartSessionEvent } from "./daemon-restart-resume.js";
import { createQueuedRuntimeUserMessage } from "./delivery-queue.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { RuntimeSessionDispatcher } from "./session-dispatcher.js";

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-closed-run-restart-resume-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function createDispatcher(): RuntimeSessionDispatcher {
  return new RuntimeSessionDispatcher({
    instanceId: "test",
    maxConcurrentSessions: 10,
    interactiveReservedSessions: 0,
    safeEmit: async () => {},
    notifyRuntimeRecoveryExhausted: async () => {},
    getConfigModel: () => "test-model",
    crashRecovery: { acceptingDeliveries: true } as unknown as RuntimeCrashRecoveryCoordinator,
  });
}

function jobNotice(text: string) {
  return createQueuedRuntimeUserMessage({ prompt: text } as never);
}

/** A run's live runtime still finishing its last turn, with job notices queued behind it. */
function busyRunSession(overrides: Partial<RuntimeHostStreamingSession> = {}): RuntimeHostStreamingSession {
  return {
    sessionKey: "agent:main:cron:job:run:closed",
    agentId: "main",
    queryHandle: { provider: "claude", events: (async function* () {})(), interrupt: async () => {} },
    abortController: new AbortController(),
    pendingMessages: [jobNotice("current turn"), jobNotice("[System] Job job_1 terminou (succeeded, exit 0).")],
    currentModel: "test-model",
    toolRunning: false,
    lastActivity: Date.now(),
    done: false,
    starting: false,
    compacting: false,
    interrupted: false,
    turnActive: true,
    pushMessage: null,
    pendingWake: false,
    onTurnComplete: null,
    currentToolSafety: null,
    pendingAbort: false,
    toolEffectFence: "provider_event_only",
    ...overrides,
  } as RuntimeHostStreamingSession;
}

/**
 * Abort the run the way the cron runner closes it, let its runtime go, record the restart snapshot, and run the
 * daemon's restart delivery over every eligible snapshot. Returns what the restart published to the run.
 */
async function closeRunThenRestart(input: {
  reason: string;
  session?: Partial<RuntimeHostStreamingSession>;
  /** A stash an earlier abort of the same run left behind. */
  earlierStash?: boolean;
}): Promise<{
  dispatcher: RuntimeSessionDispatcher;
  live: RuntimeHostStreamingSession;
  published: RuntimeLaunchPrompt[];
  snapshots: number;
}> {
  const now = Date.now();
  const sessionKey = "agent:main:cron:job:run:closed";
  const sessionName = "main-run-closed";
  const restartEpoch = `epoch-${input.reason}-${input.session ? "deferred" : "immediate"}-${input.earlierStash ? "stash" : "fresh"}`;
  getOrCreateSession(sessionKey, "main", stateDir!, { name: sessionName });
  dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "supervised_restart", createdAt: now });
  const dispatcher = createDispatcher();
  const live = busyRunSession(input.session);
  dispatcher.streamingSessions.set(sessionName, live);
  if (input.earlierStash) {
    dispatcher.stashedMessages.set(sessionName, [jobNotice("[System] Job job_0 terminou (succeeded, exit 0).")]);
  }

  expect(
    dispatcher.abortSession(sessionName, {
      reason: input.reason,
      source: "cron-runner",
      action: "close-run",
      actor: "system",
    } as never),
  ).toBe(true);
  // The run's provider process is gone by the time the daemon restarts, hours later.
  dispatcher.streamingSessions.delete(sessionName);

  dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "supervised_restart", stoppedAt: now });
  const snapshots = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 });
  const published: RuntimeLaunchPrompt[] = [];
  for (const snapshot of snapshots) {
    await deliverDaemonRestartSessionEvent(
      {
        restartEpoch,
        reason: "supervised_restart",
        sessionName: snapshot.sessionName,
        sessionKey: snapshot.sessionKey,
        kind: "active",
        snapshot,
      },
      {
        hasDelivery: () => false,
        markDelivered: () => undefined,
        isTerminalTaskSession: () => false,
        publish: async (_name, payload) => {
          published.push(payload);
        },
        resolveSource: () => undefined,
      },
    );
  }
  return { dispatcher, live, published, snapshots: snapshots.length };
}

describe("a closed child run is never resumed by a daemon restart", () => {
  it("the close-run abort drops the queued job notices: no snapshot, no restart prompt, no cold start", async () => {
    const { dispatcher, live, published, snapshots } = await closeRunThenRestart({
      reason: CLOSED_CHILD_RUN_ABORT_REASON,
    });

    expect(dispatcher.stashedMessages.get("main-run-closed")).toBeUndefined();
    expect(live.pendingMessages).toEqual([]);
    expect(snapshots).toBe(0);
    expect(published).toEqual([]);
  }, 20_000);

  it("the deferred close-run abort (tool result still being delivered) drops them too", async () => {
    const { dispatcher, live, published, snapshots } = await closeRunThenRestart({
      reason: CLOSED_CHILD_RUN_ABORT_REASON,
      session: { toolRunning: true, toolResultDeliveryPending: true, currentToolSafety: "safe" },
    });

    expect(live.pendingAbort).toBe(true);
    expect(live.internalAbortReason).toBe(`${CLOSED_CHILD_RUN_ABORT_REASON}_deferred`);
    // Nothing is left on the runtime for the event loop to stash when the tool barrier releases.
    expect(live.pendingMessages).toEqual([]);
    expect(dispatcher.stashedMessages.get("main-run-closed")).toBeUndefined();
    expect(snapshots).toBe(0);
    expect(published).toEqual([]);
  }, 20_000);

  it("a stash left by an earlier abort of the same run is dropped when the run closes", async () => {
    const { dispatcher, published, snapshots } = await closeRunThenRestart({
      reason: CLOSED_CHILD_RUN_ABORT_REASON,
      earlierStash: true,
    });
    expect(dispatcher.stashedMessages.has("main-run-closed")).toBe(false);
    expect(snapshots).toBe(0);
    expect(published).toEqual([]);
  }, 20_000);

  it("control: an abort that does not close the run still keeps its queue for the restart to resume", async () => {
    const { dispatcher, published, snapshots } = await closeRunThenRestart({ reason: "explicit_abort" });

    expect(dispatcher.stashedMessages.get("main-run-closed")?.length ?? 0).toBeGreaterThan(0);
    expect(snapshots).toBe(1);
    expect(published).toHaveLength(1);
    expect(String(published[0]?.prompt ?? "")).toContain("Continue de onde parou");
  }, 20_000);

  it("classifies only the closed-run reason and its deferred form as dropping the queue", () => {
    expect(abortDropsQueuedMessages(CLOSED_CHILD_RUN_ABORT_REASON)).toBe(true);
    expect(abortDropsQueuedMessages(`${CLOSED_CHILD_RUN_ABORT_REASON}_deferred`)).toBe(true);
    for (const reason of [
      "explicit_abort",
      "supervised_restart",
      "task_terminal_release",
      "stuck_session_reclaim",
      undefined,
    ]) {
      expect(abortDropsQueuedMessages(reason)).toBe(false);
    }
  });
});

describe("a close-run abort by name never touches another session's buffers", () => {
  it("a session that now goes by the run's old name keeps its stash", async () => {
    const dispatcher = createDispatcher();
    getOrCreateSession("agent:main:other:owner", "main", stateDir!, { name: "reused-name" });
    dispatcher.stashedMessages.set("reused-name", [jobNotice("someone else's queued message")]);

    dispatcher.abortSession(
      { sessionName: "reused-name", sessionKey: "agent:main:cron:job:run:gone" } as never,
      {
        reason: CLOSED_CHILD_RUN_ABORT_REASON,
      } as never,
    );

    expect(dispatcher.stashedMessages.get("reused-name")).toHaveLength(1);
  });

  it("control: the run's own session (same key) loses its stash on close", async () => {
    const dispatcher = createDispatcher();
    getOrCreateSession("agent:main:cron:job:run:own", "main", stateDir!, { name: "own-run" });
    dispatcher.stashedMessages.set("own-run", [jobNotice("[System] Job job_2 terminou.")]);

    dispatcher.abortSession(
      { sessionName: "own-run", sessionKey: "agent:main:cron:job:run:own" } as never,
      {
        reason: CLOSED_CHILD_RUN_ABORT_REASON,
      } as never,
    );

    expect(dispatcher.stashedMessages.has("own-run")).toBe(false);
  });
});
