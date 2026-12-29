import { boundTaskPublisher, readNativeWake, reconcileNativeWakes } from "../runtime/background-task-target.js";
import { watchNativeTasks } from "../runtime/native-task-watch.js";
import { ClaudeBackgroundTasks } from "../runtime/claude-background-tasks.js";
// Contract: a closed automation child run (cron or trigger) never starts another turn (filipexyz/ravi#1454).
// Adapted from the independent review's probes (Codex, 11/12): a cron run fires, a job is queued for it, the run
// returns once to its parent and closes, and whatever reaches the run afterwards (a job notice published after
// the close, a stash an earlier abort left, a notice still in the debounce buffer, the restart snapshot) starts
// nothing. Open runs and other sessions keep their queue and are resumed by a restart as before.
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { getOrCreateSession, getSession, renameSessionName, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { RuntimeCrashRecoveryCoordinator } from "../runtime/crash-recovery.js";
import type { RuntimeHostStreamingSession } from "../runtime/host-session.js";
import type { RuntimeSessionDispatcher as RuntimeSessionDispatcherType } from "../runtime/session-dispatcher.js";

afterAll(() => mock.restore());

const emittedEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];
const publishCalls: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];

mock.module("../nats.js", () => ({
  connectNats: mock(async () => {}),
  closeNats: mock(async () => {}),
  ensureConnected: mock(async () => ({})),
  getNats: mock(() => ({})),
  isExplicitConnect: mock(() => false),
  publish: mock(async (topic: string, data: Record<string, unknown>) => {
    emittedEvents.push({ topic, data });
  }),
  subscribe: mock(async function* () {}),
  nats: {
    emit: mock(async (topic: string, data: Record<string, unknown>) => {
      emittedEvents.push({ topic, data });
    }),
    subscribe: mock(() => (async function* () {})()),
    close: mock(async () => {}),
  },
}));

// The shard shares the first module's export table. Keep the real
// predicates used by restart recovery, replacing only transport I/O.
const sessionStream = await import("../omni/session-stream.js");
mock.module("../omni/session-stream.js", () => ({
  ...sessionStream,
  publishSessionPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
    publishCalls.push({ sessionName, payload });
  }),
}));

const { CronRunner } = await import("./runner.js");
const { dbCreateCronJob } = await import("./cron-db.js");
const { closeChildRun, getChildRun, openChildRun, pruneClosedChildRuns } = await import("../automation/child-runs.js");

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-cron-thread-test-");
  emittedEvents.length = 0;
  publishCalls.length = 0;
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

const PARENT_KEY = "agent:test-agent:whatsapp:main:group:120363000000000000";

function createParent(key = PARENT_KEY, agentId = "test-agent", name = "grupo-updates") {
  return getOrCreateSession(key, agentId, stateDir!, { name });
}

function createThreadJob(overrides: Partial<Parameters<typeof dbCreateCronJob>[0]> = {}) {
  return dbCreateCronJob({
    name: `updates-${Math.random().toString(36).slice(2, 8)}`,
    schedule: { type: "every", every: 60_000 },
    message: "read the blog and post what matters",
    agentId: "test-agent",
    sessionTarget: "thread",
    replySession: PARENT_KEY,
    ownerPrincipal: "operator",
    ...overrides,
  });
}

/** The run prompt the runner published, the last one for that job. */
function runDispatch(jobId: string) {
  const call = [...publishCalls].reverse().find((entry) => entry.payload._jobId === jobId);
  if (!call) throw new Error(`no run dispatched for ${jobId}`);
  return { sessionName: call.sessionName, runId: String(call.payload._cronRunId), payload: call.payload };
}

function parentReturns() {
  return publishCalls.filter((call) => call.payload._automationChildRun !== undefined);
}

async function endTurn(runner: InstanceType<typeof CronRunner>, jobId: string, type: string, extra = {}) {
  const run = runDispatch(jobId);
  await runner.handleRuntimeEvent({
    topic: `ravi.session.${run.sessionName}.runtime`,
    data: {
      type,
      ...extra,
      _turnProvenance: {
        origin: "cron",
        background: true,
        automationOriginated: true,
        automationId: `cron:${jobId}`,
        cronRunId: run.runId,
        reason: "prompt._cron",
      },
    },
  });
  return run;
}

function createDispatcher(maxConcurrentSessions = 10): RuntimeSessionDispatcherType {
  return new RuntimeSessionDispatcher({
    instanceId: "test",
    maxConcurrentSessions,
    interactiveReservedSessions: 0,
    isRuntimeCredentialAvailable: async () => true,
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
function busyRunSession(
  overrides: Partial<RuntimeHostStreamingSession> & { sessionKey: string },
): RuntimeHostStreamingSession {
  const owner = getSession(overrides.sessionKey)!;
  return {
    sessionCreatedAt: owner.createdAt,
    sessionAgentId: owner.agentId,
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

const { JobsRunner } = await import("../jobs/runner.js");
const { dbCreateJob, dbFinishJob } = await import("../jobs/store.js");
const { configStore } = await import("../config-store.js");
const {
  dbRecordDaemonRestartSessionSnapshot,
  dbListEligibleDaemonRestartSessionSnapshots,
  dbUpsertDaemonRestartEpoch,
  dbGetDaemonRestartPendingMessages,
} = await import("../router/router-db.js");
const { buildDaemonRestartResumePrompt, deliverDaemonRestartSessionEvent } = await import(
  "../runtime/daemon-restart-resume.js"
);
const { createQueuedRuntimeUserMessage } = await import("../runtime/delivery-queue.js");
const { RuntimeSessionDispatcher } = await import("../runtime/session-dispatcher.js");
const CLOSED_MODES = ["queued", "empty", "late", "stashOnly", "debounce"] as const;
const OPEN_MODES = ["live", "liveCron", "manual", "channel"] as const;
type Mode = (typeof CLOSED_MODES)[number] | (typeof OPEN_MODES)[number];

// Debounce now belongs to a live transport receipt. Exercise the subscription
// so the timer, the lane and the acknowledgement stay attached to one input.
async function bufferNotice(
  dispatcher: RuntimeSessionDispatcherType,
  name: string,
  prompt: Parameters<RuntimeSessionDispatcherType["handlePrompt"]>[1],
) {
  const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
  const subscription = new RuntimePromptSubscription({
    isRunning: () => true,
    canAcceptPrompt: () => true,
    getStreamingSessionCount: () => dispatcher.streamingSessions.size,
    markConsumerReady: () => {},
    handlePrompt: (target, input, receipt, supplement, defer) =>
      dispatcher.handlePrompt(target, { ...input, _workReceipt: receipt }, supplement, defer),
  });
  const events: string[] = [];
  await (
    subscription as unknown as {
      dispatchPrompt(name: string, input: typeof prompt, msg: unknown): Promise<void>;
    }
  ).dispatchPrompt(name, prompt, {
    info: { stream: "buffered", streamSequence: 1, timestampNanos: 1 },
    subject: "ravi.session." + name + ".prompt",
    ack: () => events.push("ack"),
    nak: () => events.push("nak"),
    working: () => {},
  });
  expect(events).toEqual([]);
  return events;
}

async function scenario(mode: Mode, options: { stashAfterClose?: boolean } = {}) {
  const config = configStore.getConfig();
  const cfg = spyOn(configStore, "getConfig").mockReturnValue({
    ...config,
    defaultAgent: "main",
    agents: {
      ...config.agents,
      main: {
        ...config.agents.main,
        id: "main",
        provider: "claude",
        model: "test-model",
        debounceMs: mode === "debounce" ? 60_000 : 0,
      },
    },
  } as never);
  try {
    createParent(PARENT_KEY, "main");
    const cron = createThreadJob({ agentId: "main" });
    const runner = new CronRunner();
    await runner.triggerJob(cron.id);
    const fire = runDispatch(cron.id);
    expect(fire.payload._automationChildRunId).toBe(fire.runId);
    const row = getChildRun(fire.runId)!;
    const name =
      mode === "channel"
        ? createParent("agent:main:slack:group:synthetic", "main", "review-channel").name!
        : row.childSessionName;
    const key = resolveSession(name)!.sessionKey;
    const dispatcher = createDispatcher();
    const starts: Array<{ name: string; prompt: Record<string, unknown> }> = [];
    dispatcher.startStreamingSession = (async (n: string, p: Record<string, unknown>) => {
      starts.push({ name: n, prompt: p });
    }) as never;
    const job = dbCreateJob({
      sessionName: name,
      agentId: "main",
      command: "unused",
      logPath: `${stateDir!}/absent`,
      origin: "cli",
    });
    const deliverJob = async () => {
      dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
      await new JobsRunner().handleJobFinished(job.id);
      const notice = publishCalls.find((c) => (c.payload._jobOutcome as { jobId?: string })?.jobId === job.id)!;
      expect(notice.sessionName).toBe(name);
      return notice.payload;
    };
    const before = mode === "late" || mode === "empty" ? undefined : await deliverJob();
    const live = busyRunSession({
      sessionKey: key,
      currentTurnAuthority: mode === "liveCron" ? (fire.payload as never) : undefined,
      pendingMessages: before && mode !== "debounce" ? [createQueuedRuntimeUserMessage(before as never)] : [],
    });
    dispatcher.streamingSessions.set(name, live);
    let buffered: string[] | undefined;
    if (mode === "debounce") {
      buffered = await bufferNotice(dispatcher, name, before as never);
      expect(dispatcher.debounceStates.get(name)?.messages.length).toBe(1);
    }
    if (mode === "stashOnly" || mode === "manual" || mode === "channel") {
      expect(
        dispatcher.abortSession(name, { reason: mode === "channel" ? "channel_runtime_interrupt" : "explicit_abort" }),
      ).toBe(true);
      expect(dispatcher.stashedMessages.get(name)?.length).toBe(1);
    }
    if ((CLOSED_MODES as readonly string[]).includes(mode)) {
      await closeChildRun(row, { kind: "result", text: "retorno-sintetico" });
      await endTurn(runner, cron.id, "turn.complete");
      expect(getChildRun(row.id)?.status).toBe("closed");
      // The run returned to its parent exactly once, with its text.
      expect(parentReturns().map((x) => x.sessionName)).toEqual(["grupo-updates"]);
      expect(String(parentReturns()[0].payload.prompt)).toContain("retorno-sintetico");
      const abort = emittedEvents.find((x) => x.topic === "ravi.session.abort" && x.data.sessionKey === key)!.data;
      expect(abort.reason).toBe("automation_child_run_closed");
      dispatcher.abortSession(abort as never, abort as never);
      expect(dispatcher.streamingSessions.has(name)).toBe(false);
    }
    if (mode === "late") {
      // B1: the job finishes after the run closed; its notice reaches the run's name.
      await dispatcher.handlePrompt(name, (await deliverJob()) as never);
    }
    if (options.stashAfterClose) {
      // Whatever path leaves something for a closed run, the restart snapshot does not record it.
      dispatcher.stashedMessages.set(name, [createQueuedRuntimeUserMessage({ prompt: "late stash" } as never)]);
    }
    const now = Date.now();
    const restartEpoch = `epoch-gate-${mode}${options.stashAfterClose ? "-stash" : ""}`;
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "supervised_restart", createdAt: now });
    dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "supervised_restart", stoppedAt: now });
    const snapshots = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1_000 });
    const decisions: Array<{ mode: string }> = [];
    const replayed: Array<Record<string, unknown>> = [];
    for (const snapshot of snapshots) {
      const outcome = await deliverDaemonRestartSessionEvent(
        { restartEpoch, reason: "supervised_restart", kind: "active", sessionKey: key, sessionName: name, snapshot },
        {
          hasDelivery: () => false,
          markDelivered: () => {},
          isTerminalTaskSession: () => false,
          resolveSource: () => undefined,
          publish: async (n, p) => {
            p._daemonRestartResume!.destinationAgentId = "main";
            replayed.push(p as never);
            const next = createDispatcher();
            next.startStreamingSession = (async (sn: string, sp: Record<string, unknown>) => {
              starts.push({ name: sn, prompt: sp });
            }) as never;
            await next.handlePrompt(n, p);
          },
        },
      );
      if ("decision" in outcome) decisions.push(outcome.decision as never);
    }
    if (mode === "debounce") {
      // B3: the buffer's own timer fires after the close.
      await dispatcher.flushDebounce(name);
      expect(buffered).toEqual(["ack"]);
    }
    return { snapshots: snapshots.length, decisions, replayed, starts, jobId: job.id, key, restartEpoch };
  } finally {
    cfg.mockRestore();
  }
}

describe("a closed automation run starts no turn", () => {
  for (const mode of CLOSED_MODES) {
    it(`closed run (${mode}): no restart snapshot, no restart prompt, no start`, async () => {
      const outcome = await scenario(mode);
      expect({ snapshot: outcome.snapshots, prompt: outcome.replayed.length, start: outcome.starts.length }).toEqual({
        snapshot: 0,
        prompt: 0,
        start: 0,
      });
    }, 20_000);
  }
});

describe("the restart snapshot never records a closed run", () => {
  it("a stash that reaches a closed run after the close is not snapshotted, published or started", async () => {
    const outcome = await scenario("queued", { stashAfterClose: true });
    expect({ snapshot: outcome.snapshots, prompt: outcome.replayed.length, start: outcome.starts.length }).toEqual({
      snapshot: 0,
      prompt: 0,
      start: 0,
    });
  }, 20_000);
});

describe("open runs and other sessions keep their queue across a restart (non-regression)", () => {
  for (const mode of OPEN_MODES) {
    it(`open (${mode}): one snapshot, resumed with the job notice`, async () => {
      const outcome = await scenario(mode);
      expect(outcome.snapshots).toBe(1);
      expect(outcome.replayed).toHaveLength(1);
      expect(outcome.starts).toHaveLength(1);
      expect(JSON.stringify(dbGetDaemonRestartPendingMessages(outcome.restartEpoch, outcome.key))).toContain(
        outcome.jobId,
      );
      if (mode === "liveCron") {
        expect(outcome.decisions[0]?.mode).toBe("pending_only");
        expect(String(outcome.starts[0]?.prompt.prompt)).not.toContain("Continue de onde parou");
      } else {
        expect(String(outcome.replayed[0]?.prompt)).toContain("Continue de onde parou");
      }
      expect(String(outcome.starts[0]?.prompt.prompt)).toContain(outcome.jobId);
    }, 20_000);
  }
});

const { RuntimeHostSubscriptions } = await import("../runtime/host-subscriptions.js");
const planning = await import("../runtime/model-broker-planning.js");
function fixture(id: string, visible = false, originKind: "cron" | "trigger" = "cron") {
  const parent = createParent(PARENT_KEY, "main");
  const key = visible ? "agent:main:chat:visible:" + id : "agent:main:" + originKind + ":fixture:run:" + id;
  const name = "main-run-" + id;
  createParent(key, "main", name);
  return openChildRun({
    id,
    originKind,
    originId: "fixture",
    originName: "synthetic",
    agentId: "main",
    parentSessionKey: parent.sessionKey,
    parentSessionName: parent.name!,
    childSessionKey: key,
    childSessionName: name,
    ...(visible ? { surface: "slack-thread" as const, surfaceRef: "automation-run:" + id } : {}),
  });
}

function capture(dispatcher: RuntimeSessionDispatcherType, restartEpoch: string) {
  const now = Date.now();
  dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "supervised_restart", createdAt: now });
  dispatcher.recordDaemonRestartSnapshot({ restartEpoch, reason: "supervised_restart", stoppedAt: now });
  return dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: now + 1000 });
}

function observeStarts() {
  const dispatcher = createDispatcher();
  const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
  return { dispatcher, starts };
}

function deliver(snapshot: ReturnType<typeof capture>[number], dispatcher: RuntimeSessionDispatcherType) {
  return deliverDaemonRestartSessionEvent(
    {
      restartEpoch: snapshot.restartEpoch,
      reason: "supervised_restart",
      kind: "active",
      sessionKey: snapshot.sessionKey,
      sessionName: snapshot.sessionName,
      snapshot,
    },
    {
      hasDelivery: () => false,
      markDelivered: () => {},
      isTerminalTaskSession: () => false,
      resolveSource: () => undefined,
      publish: async (name, prompt) => {
        prompt._daemonRestartResume!.destinationAgentId = "main";
        await dispatcher.handlePrompt(name, prompt);
      },
    },
  );
}

describe("admission follows execution identity through asynchronous boundaries", () => {
  beforeEach(() => {
    const config = configStore.getConfig();
    spyOn(configStore, "getConfig").mockReturnValue({
      ...config,
      defaultAgent: "main",
      agents: {
        ...config.agents,
        main: { ...config.agents.main, id: "main", provider: "claude", model: "test-model", debounceMs: 0 },
      },
    } as never);
  });
  afterEach(() => mock.restore());

  it("26 closed before snapshot, 32 late outcomes on 17 runs and 9 original prompts, plus an authorized trigger", async () => {
    const { dispatcher, starts } = observeStarts();
    const runs = [];
    for (let i = 0; i < 26; i++) {
      const run = fixture("boot-" + i);
      runs.push(run);
      const pending =
        i < 17
          ? Array.from({ length: i < 15 ? 2 : 1 }, (_, j) =>
              createQueuedRuntimeUserMessage({
                prompt: "job completed",
                _jobOutcome: { jobId: "job-" + i + "-" + j, status: "succeeded" },
              }),
            )
          : [
              createQueuedRuntimeUserMessage({
                prompt: "original cron prompt",
                _cron: true,
                _cronRunId: run.id,
                _jobId: run.originId,
              }),
            ];
      dispatcher.stashedMessages.set(run.childSessionName, pending);
    }
    const before = capture(dispatcher, "before-close");
    expect(before).toHaveLength(26);
    expect(before.reduce((total, snapshot) => total + snapshot.pendingMessageCount, 0)).toBe(41);
    for (const [i, run] of runs.entries())
      await closeChildRun(run, i < 17 ? null : { kind: "error", text: "ENOTFOUND" });
    for (const entry of before) expect((await deliver(entry, dispatcher)).status).toBe("skipped_closed_run");
    expect(starts).not.toHaveBeenCalled();
    expect(capture(dispatcher, "closed-only")).toHaveLength(0);
    const open = fixture("open", false, "trigger");
    dispatcher.stashedMessages.set(open.childSessionName, [jobNotice("authorized")]);
    const snapshots = capture(dispatcher, "with-trigger");
    expect(snapshots.map((s) => s.sessionKey)).toEqual([open.childSessionKey]);
    await deliver(snapshots[0]!, dispatcher);
    expect(starts).toHaveBeenCalledTimes(1);
  }, 20000);

  it("pre-existing queued snapshots after closure: 41 distinct pending IDs, no publication or final admission", async () => {
    // Model the old writer directly. Using today's capture here would suppress the very rows under test.
    const restartEpoch = "legacy-closed";
    const reason = "supervised_restart";
    const saved = [];
    for (let i = 0; i < 26; i++) {
      const run = fixture("legacy-" + i);
      const pendingMessages = Array.from({ length: i < 15 ? 2 : 1 }, (_, j) => ({
        ...createQueuedRuntimeUserMessage(
          i < 17
            ? { prompt: "job " + i, _jobOutcome: { jobId: "job-" + i + "-" + j, status: "succeeded" } }
            : { prompt: "scheduled " + i, _cron: true, _cronRunId: run.id, _jobId: run.originId },
        ),
        pendingId: "pending-" + i + "-" + j,
      }));
      await closeChildRun(run, i < 17 ? null : { kind: "error", text: "ENOTFOUND" });
      const closedAt = getChildRun(run.id)!.closedAt!;
      for (const input of pendingMessages) expect(input.queuedAt!).toBeLessThanOrEqual(closedAt);
      saved.push({ run, pendingMessages, closedAt });
    }
    const stoppedAt = Date.now() + 1;
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason, createdAt: stoppedAt });
    for (const { run, pendingMessages, closedAt } of saved) {
      expect(closedAt).toBeLessThan(stoppedAt);
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch,
        sessionKey: run.childSessionKey,
        sessionName: run.childSessionName,
        activity: "queued",
        nonIdle: true,
        metadata: { stashed: true, reason },
        lastActivityAt: closedAt,
        stoppedAt,
        recordedAt: stoppedAt,
        pendingMessages,
      });
    }
    const { dispatcher, starts } = observeStarts();
    const publish = spyOn(dispatcher, "handlePrompt");
    const snapshots = dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch, now: stoppedAt + 1 });
    expect(snapshots).toHaveLength(26);
    const jobs = new Set<string>();
    const originals = new Set<string>();
    const ids = new Set<string>();
    let jobCount = 0;
    let originalCount = 0;
    for (const snapshot of snapshots) {
      const { sessionKey, sessionName } = snapshot;
      expect((await deliver(snapshot, dispatcher)).status).toBe("skipped_closed_run");
      // Simulate a wake already in transit, then independently inject the original atoms past intake.
      const wake = buildDaemonRestartResumePrompt({ restartEpoch, reason, sessionKey, mode: "continue" });
      wake._daemonRestartResume!.destinationAgentId = "main";
      await dispatcher.handlePromptImmediate(sessionName, wake);
      const pending = dbGetDaemonRestartPendingMessages(restartEpoch, sessionKey) as ReturnType<typeof jobNotice>[];
      for (const atom of pending) {
        const prompt = atom.launchPrompt!;
        expect(prompt._automationChildRunId).toBeUndefined();
        ids.add(atom.pendingId!);
        if (prompt._jobOutcome) {
          jobs.add(sessionKey);
          jobCount++;
        } else {
          expect(prompt._cron).toBe(true);
          expect(getChildRun(prompt._cronRunId!)!.childSessionKey).toBe(sessionKey);
          originals.add(sessionKey);
          originalCount++;
        }
        await dispatcher.handlePromptImmediate(sessionName, prompt);
      }
      expect(dbGetDaemonRestartPendingMessages(restartEpoch, sessionKey)).toEqual(pending);
    }
    expect(jobCount).toBe(32);
    expect(originalCount).toBe(9);
    expect(jobs.size).toBe(17);
    expect(originals.size).toBe(9);
    expect(ids).toEqual(new Set(saved.flatMap(({ pendingMessages }) => pendingMessages.map((m) => m.pendingId))));
    expect(ids.size).toBe(41);
    expect(publish).not.toHaveBeenCalled();
    expect(starts).not.toHaveBeenCalled();
    expect(dispatcher.stashedMessages.size).toBe(0);
  }, 20000);

  it("a legacy snapshot for an open automation still admits its stored work once", async () => {
    const run = fixture("legacy-open");
    const { dispatcher, starts } = observeStarts();
    const restartEpoch = "old-open";
    const stoppedAt = Date.now();
    dbUpsertDaemonRestartEpoch({ restartEpoch, reason: "supervised_restart", createdAt: stoppedAt });
    const snapshot = dbRecordDaemonRestartSessionSnapshot({
      restartEpoch,
      sessionKey: run.childSessionKey,
      sessionName: run.childSessionName,
      activity: "queued",
      nonIdle: true,
      metadata: { stashed: true, reason: "supervised_restart" },
      lastActivityAt: stoppedAt,
      stoppedAt,
      pendingMessages: [
        createQueuedRuntimeUserMessage({
          prompt: "stored job notice",
          _jobOutcome: { jobId: "open-job", status: "succeeded" },
        }),
      ],
    });
    expect((await deliver(snapshot, dispatcher)).status).toBe("delivered");
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].prompt).toContain("stored job notice");
  });

  for (const turnActive of [true, false]) {
    it("automation release protects only an active contact turn, active=" + turnActive, async () => {
      const run = fixture("contact-release", true);
      const { dispatcher } = observeStarts();
      await closeChildRun(run, null);
      const session = busyRunSession({
        sessionKey: run.childSessionKey,
        turnActive,
        currentTurnProvenance: { origin: "human" } as RuntimeHostStreamingSession["currentTurnProvenance"],
      });
      dispatcher.streamingSessions.set(run.childSessionName, session);
      expect(
        dispatcher.abortSession(
          { sessionKey: run.childSessionKey, sessionName: run.childSessionName },
          { reason: "automation_child_run_closed" },
        ),
      ).toBe(!turnActive);
      expect(dispatcher.streamingSessions.has(run.childSessionName)).toBe(turnActive);
    });
  }

  it("fences both a stored snapshot and a wake already published before close", async () => {
    const run = fixture("transport");
    const { dispatcher, starts } = observeStarts();
    dispatcher.stashedMessages.set(run.childSessionName, [jobNotice("held")]);
    const [snapshot] = capture(dispatcher, "race");
    const transport = spyOn(dispatcher, "handlePrompt").mockResolvedValue(undefined);
    await deliver(snapshot!, dispatcher);
    const [name, prompt] = transport.mock.calls[0]!;
    transport.mockRestore();
    await closeChildRun(run, null);
    expect((await deliver(snapshot!, dispatcher)).status).toBe("skipped_closed_run");
    await dispatcher.handlePrompt(name, prompt);
    expect(starts).not.toHaveBeenCalled();
  });

  it("COR-N2 keeps visible job outcomes fenced with and without a wire ID across pruning", async () => {
    const { getDb } = await import("../router/router-db.js");
    const { acceptsRunInput } = await import("../automation/run-admission.js");
    const { dbGetJob } = await import("../jobs/store.js");
    const run = fixture("visible-jobs", true);
    const key = run.childSessionKey;
    const name = run.childSessionName;
    const create = () =>
      dbCreateJob({ sessionName: name, command: "unused", logPath: stateDir! + "/unused", agentId: "main" });
    const early = create();
    await closeChildRun(run, null);
    const late = create();
    expect(late.childRunId).toBe(run.id);
    const { dbCreateContext } = await import("../router/router-db.js");
    const contextId = crypto.randomUUID();
    dbCreateContext({
      contextId,
      contextKey: crypto.randomUUID(),
      kind: "turn-runtime",
      sessionKey: key,
      sessionName: name,
    });
    const legacy = create();
    getDb()
      .query("UPDATE jobs SET child_run_id=NULL, child_run_checked=0, context_id=? WHERE id=?")
      .run(contextId, legacy.id);
    const { dispatcher, starts } = observeStarts();
    const check = async () => {
      for (const job of [early, late, legacy]) {
        for (const id of [run.id, undefined]) {
          await dispatcher.handlePrompt(name, {
            prompt: "late completion",
            _automationChildRunId: id,
            _jobOutcome: { jobId: job.id, status: "succeeded" },
          });
        }
      }
      expect(starts).not.toHaveBeenCalled();
      expect(acceptsRunInput(key, { prompt: "human", source: person })).toBeTrue();
    };
    await check();
    expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
    expect(dbGetJob(legacy.id)?.childRunId).toBe(run.id);
    await check();
    dbFinishJob(late.id, { status: "succeeded", exitCode: 0, signal: null });
    await new JobsRunner().handleJobFinished(late.id);
    const published = publishCalls.find((c) => c.payload._jobOutcome)!;
    expect(published.payload._automationChildRunId).toBe(run.id);
    await dispatcher.handlePrompt(name, published.payload as never);
    expect(starts).not.toHaveBeenCalled();
    const fresh = create();
    expect(fresh.childRunId).toBeUndefined();
    await dispatcher.handlePrompt(name, {
      prompt: "independent",
      _jobOutcome: { jobId: fresh.id, status: "succeeded" },
    });
    expect(starts).toHaveBeenCalledTimes(1);
  });

  it("5039064433 never assigns a recycled name's independent job to a visible run", async () => {
    const { dbCreateContext, getDb } = await import("../router/router-db.js");
    const { dbGetJob } = await import("../jobs/store.js");
    const run = fixture("round-trip-name", true);
    const name = run.childSessionName;
    const key = run.childSessionKey;
    const ordinary = "agent:main:chat:ordinary";
    createParent(ordinary, "main", "ordinary-jobs");
    await closeChildRun(run, null);
    const context = (sessionKey: string) => {
      const contextId = crypto.randomUUID();
      dbCreateContext({
        contextId,
        contextKey: crypto.randomUUID(),
        kind: "turn-runtime",
        sessionKey,
        sessionName: name,
      });
      return contextId;
    };
    const original = context(key);
    renameSessionName(key, "away");
    renameSessionName(ordinary, name);
    const foreign = context(ordinary);
    const create = () =>
      dbCreateJob({ sessionName: name, command: "unused", logPath: stateDir! + "/unused", agentId: "main" });
    const independent = create();
    expect(independent.childRunId).toBeUndefined();
    const lateRegistration = create();
    const db = getDb();
    db.query("UPDATE jobs SET context_id=? WHERE id=?").run(original, lateRegistration.id);
    const legacy = (contextId: string | null) => {
      const job = create();
      db.query("UPDATE jobs SET child_run_checked=0,context_id=? WHERE id=?").run(contextId, job.id);
      return job;
    };
    const unrelated = legacy(foreign);
    const unknown = legacy(null);
    renameSessionName(ordinary, "ordinary-jobs");
    renameSessionName(key, name);
    expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
    for (const job of [independent, lateRegistration, unrelated, unknown]) {
      expect(dbGetJob(job.id)?.childRunId).toBeUndefined();
    }
    // Give the original job its legitimate destination again before completion.
    renameSessionName(key, "away");
    renameSessionName(ordinary, name);
    dbFinishJob(independent.id, { status: "succeeded", exitCode: 0, signal: null });
    await new JobsRunner().handleJobFinished(independent.id);
    const notice = publishCalls.find((c) => c.payload._jobOutcome)!;
    expect(notice.payload._automationChildRunId).toBeUndefined();
    const { dispatcher, starts } = observeStarts();
    await dispatcher.handlePrompt(name, notice.payload as never);
    expect(starts).toHaveBeenCalledTimes(1);
  });

  for (const prune of [false, true])
    it(
      prune ? "pruned job cannot recreate a session" : "old job cannot capture a recycled name or clear its new stash",
      async () => {
        const old = fixture("former");
        const name = old.childSessionName;
        const job = dbCreateJob({
          sessionName: name,
          command: "unused",
          logPath: stateDir! + "/unused",
          agentId: "main",
        });
        expect(job.childRunId).toBe(old.id);
        await closeChildRun(old, null);
        const { dispatcher, starts } = observeStarts();
        if (prune) {
          expect(pruneClosedChildRuns("cron", "fixture", 0)).toContain(old.childSessionKey);
        } else {
          renameSessionName(old.childSessionKey, "previous-run");
          const next = fixture("current");
          renameSessionName(next.childSessionKey, name);
          dispatcher.stashedMessages.set(name, [jobNotice("new owner")]);
          dispatcher.abortSession(
            { sessionName: name, sessionKey: old.childSessionKey },
            { reason: "automation_child_run_closed" },
          );
          expect(capture(dispatcher, "new-owner").map((s) => s.sessionKey)).toEqual([next.childSessionKey]);
        }
        dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
        await new JobsRunner().handleJobFinished(job.id);
        const late = publishCalls.find((c) => c.payload._jobOutcome)!;
        expect(late.payload._automationChildRunId).toBe(old.id);
        await dispatcher.handlePrompt(name, late.payload as never);
        expect(starts).not.toHaveBeenCalled();
        if (prune) expect(resolveSession(name)).toBeFalsy();
        else {
          expect(dispatcher.stashedMessages.get(name)).toHaveLength(1);
          await dispatcher.handlePrompt(name, { prompt: "authorized" } as never);
          expect(starts).toHaveBeenCalledTimes(1);
        }
      },
    );

  for (const closed of [true, false]) {
    it("broker preflight yields before start, closed=" + closed, async () => {
      const run = fixture("preflight");
      const { dispatcher, starts } = observeStarts();
      const plan = spyOn(planning, "planRuntimeModelBrokerRoute").mockImplementation(async () => {
        if (closed) await closeChildRun(run, null);
        return undefined;
      });
      await dispatcher.handlePromptImmediate(run.childSessionName, {
        prompt: "job",
        _jobOutcome: { jobId: "j", status: "succeeded" },
      } as never);
      expect(plan).toHaveBeenCalled();
      expect(starts).toHaveBeenCalledTimes(closed ? 0 : 1);
    });
    for (const route of ["after_task", "credential"])
      it(route + " release, closed=" + closed, async () => {
        const run = fixture(route, false, "trigger");
        const name = run.childSessionName;
        const { dispatcher, starts } = observeStarts();
        if (route === "after_task")
          dispatcher.deferredAfterTaskStarts.set(name, [
            { prompt: { prompt: "held", deliveryBarrier: "after_task" } as never },
          ]);
        else {
          dispatcher.stashedMessages.set(name, [jobNotice("held")]);
          dispatcher.credentialWaiter.arm(name, { runtimeProvider: "claude", model: "test-model", agentId: "main" });
        }
        try {
          if (closed) await closeChildRun(run, null);
          if (route === "after_task")
            await new RuntimeHostSubscriptions({
              dispatcher,
              isRunning: () => true,
              safeEmit: async () => {},
            }).handleTaskEventForRuntime({ type: "task.done", assigneeSessionName: name });
          else await dispatcher.credentialWaiter.check(name);
          expect(starts).toHaveBeenCalledTimes(closed ? 0 : 1);
        } finally {
          dispatcher.credentialWaiter.stop();
        }
      });
  }

  const person = {
    actorType: "contact",
    contactId: "test-person",
    channel: "test",
    accountId: "a",
    chatId: "c",
  } as const;

  for (const inTransit of [false, true]) {
    it("contact survives close after mixed capture, wake already published=" + inTransit, async () => {
      const run = fixture("mixed-contact", true);
      const { dispatcher, starts } = observeStarts();
      dispatcher.stashedMessages.set(run.childSessionName, [
        createQueuedRuntimeUserMessage({
          prompt: "obsolete job",
          _automationChildRunId: run.id,
          _jobOutcome: { jobId: "j", status: "succeeded" },
        }),
        createQueuedRuntimeUserMessage({ prompt: "keep this contact", source: person }),
      ]);
      const [snapshot] = capture(dispatcher, "contact-race");
      expect(snapshot?.metadata?.automationChildRunId).toBe(run.id);
      dispatcher.stashedMessages.clear();
      const transport = spyOn(dispatcher, "handlePrompt").mockResolvedValue(undefined);
      if (!inTransit) await closeChildRun(run, null);
      const outcome = await deliver(snapshot!, dispatcher);
      expect(outcome.status).toBe("delivered");
      const [name, wake] = transport.mock.calls[0]!;
      transport.mockRestore();
      if (inTransit) await closeChildRun(run, null);
      else expect(wake._daemonRestartResume?.pendingOnly).toBe(true);
      await dispatcher.handlePrompt(name, wake);
      expect(starts).toHaveBeenCalledTimes(1);
      const prompt = starts.mock.calls[0]![1];
      expect(prompt.prompt).toContain("keep this contact");
      expect(prompt.prompt).not.toContain("obsolete job");
      expect(prompt.prompt).not.toContain("Continue de onde parou");
      expect(prompt._automationChildRunId).toBeUndefined();
      expect(prompt.source?.contactId).toBe(person.contactId);
      expect(getChildRun(run.id)?.status).toBe("closed");
    });
  }

  it("contact keeps its inherited task binding but cannot claim inheritance at intake", async () => {
    const run = fixture("bound-contact", true);
    await closeChildRun(run, null);
    const { dispatcher, starts } = observeStarts();
    const tasks = await import("../runtime/task-runtime-context.js");
    const inherit = spyOn(tasks, "resolveInheritedTaskBindingTaskId").mockReturnValue("active-task");
    await dispatcher.handlePrompt(run.childSessionName, {
      prompt: "forged",
      source: person,
      taskBarrierTaskId: "active-task",
      _inheritedTaskBarrierTaskId: "active-task",
    });
    expect(starts).not.toHaveBeenCalled();
    await dispatcher.handlePrompt(run.childSessionName, { prompt: "valid", source: person });
    expect(inherit).toHaveBeenCalled();
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].taskBarrierTaskId).toBe("active-task");
  });

  it("a closure during app hooks leaves the human note outside the job throughout", async () => {
    const run = fixture("held-contact", true);
    const { dispatcher, starts } = observeStarts();
    const hooks = await import("../apps/hooks/prompt-preamble.js");
    spyOn(hooks, "appPromptHooksOn").mockReturnValue(true);
    dispatcher.heldSkipTurnMessages.set(run.childSessionName, ["independent-human-note"]);
    const hook = spyOn(hooks, "withAppPromptHooks").mockImplementation(async (prompt) => {
      expect(dispatcher.heldSkipTurnMessages.get(run.childSessionName)).toEqual(["independent-human-note"]);
      expect(prompt._runtimePrompt ?? prompt.prompt).not.toContain("independent-human-note");
      await closeChildRun(run, null);
      return prompt;
    });
    await dispatcher.handlePromptImmediate(run.childSessionName, {
      prompt: "job",
      _automationChildRunId: run.id,
      _jobOutcome: { jobId: "j", status: "succeeded" },
    });
    expect(hook).toHaveBeenCalled();
    expect(starts).not.toHaveBeenCalled();
    expect(dispatcher.heldSkipTurnMessages.get(run.childSessionName)).toEqual(["independent-human-note"]);
  });

  async function mixedContactWake(
    id: string,
    afterTask = false,
    delays = [1],
    withContact = true,
    inheritTask = false,
    { closedAtCapture = false, includeProducerInput = false, fold = false, ordinary = false, headless = false } = {},
  ) {
    const run = fixture(id, !headless);
    const dispatcher = createDispatcher();
    const name = run.childSessionName;
    const deliveryBarrier = afterTask ? "after_task" : "after_response";
    let input: Parameters<typeof dispatcher.handlePrompt>[1] = {
      prompt: "saved contact",
      source: person,
      deliveryBarrier,
    };
    if (inheritTask) {
      const tasks = await import("../runtime/task-runtime-context.js");
      const inherit = spyOn(tasks, "resolveInheritedTaskBindingTaskId").mockReturnValueOnce("bound-task");
      const start = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      await dispatcher.handlePrompt(name, input);
      input = start.mock.calls[0]![1];
      start.mockRestore();
      inherit.mockRestore();
      expect(input._inheritedTaskBarrierTaskId).toBe("bound-task");
      expect(input.taskBarrierTaskId).toBe("bound-task");
    }
    const contact = createQueuedRuntimeUserMessage(input);
    const newer = createQueuedRuntimeUserMessage({ ...input, prompt: "second contact" });
    const { mergeRuntimeSteeringCohort } = await import("../runtime/delivery-queue.js");
    const carrier = fold ? mergeRuntimeSteeringCohort([contact, newer], newer) : contact;
    if (ordinary) {
      await closeChildRun(run, null);
      expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(run.childSessionKey);
      carrier.restartTarget = {
        sessionKey: run.childSessionKey,
        createdAt: getSession(run.childSessionKey)!.createdAt,
      };
    }
    dispatcher.stashedMessages.set(
      name,
      ordinary
        ? [carrier]
        : [
            createQueuedRuntimeUserMessage({
              prompt: "obsolete job",
              deliveryBarrier,
              _automationChildRunId: run.id,
              _jobOutcome: { jobId: "obsolete", status: "succeeded" },
            }),
            ...(includeProducerInput
              ? [createQueuedRuntimeUserMessage({ prompt: "producer input", _automationChildRunId: run.id })]
              : []),
            ...(withContact ? [carrier] : []),
          ],
    );
    if (closedAtCapture) await closeChildRun(run, null);
    const [snapshot] = capture(dispatcher, id);
    dispatcher.stashedMessages.clear();
    const transport = spyOn(dispatcher, "handlePrompt").mockResolvedValue(undefined);
    await deliver(snapshot!, dispatcher);
    const [, wake] = transport.mock.calls[0]!;
    transport.mockRestore();
    expect(wake._automationChildRunId).toBe(closedAtCapture || ordinary ? undefined : run.id);
    const events: string[] = [];
    const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
    const subscription = new RuntimePromptSubscription({
      isRunning: () => true,
      canAcceptPrompt: () => true,
      getStreamingSessionCount: () => 0,
      markConsumerReady: () => {},
      handlePrompt: (target, prompt) => dispatcher.handlePrompt(target, prompt),
      releasedWaitExpiry: {
        due: (name, prompt) => dispatcher.releasedWaitDue(name, prompt),
        settle: (name, prompt, key) => dispatcher.settleReleasedWait(name, prompt, key),
        agentAvailable: (agentId) => dispatcher.releasedAgentAvailable(agentId),
      },
      startCapacityRetryDelaysMs: delays,
      retainedStartResumeIntervalMs: 0,
    });
    const dispatch = (
      payload: Parameters<typeof dispatcher.handlePrompt>[1] = wake,
      seq = 1,
      observe?: (outcome: "ack" | "nak", delay?: number) => void,
    ) =>
      (
        subscription as unknown as {
          dispatchPrompt: (
            name: string,
            payload: Parameters<typeof dispatcher.handlePrompt>[1],
            msg: unknown,
          ) => Promise<void>;
        }
      ).dispatchPrompt(name, structuredClone(payload), {
        info: { stream: "synthetic", streamSequence: seq, timestampNanos: seq },
        subject: "ravi.session." + name + ".prompt",
        ack: () => {
          events.push("ack");
          observe?.("ack");
        },
        nak: (delay?: number) => {
          events.push("nak");
          observe?.("nak", delay);
        },
        working: () => {},
      });
    const ids = () => dispatcher.stashedMessages.get(name)?.map((m) => m.pendingId) ?? [];
    return { run, dispatcher, name, contact, newer, wake, dispatch, events, ids, subscription, snapshot: snapshot! };
  }

  it("mixed restart closing in broker planning transfers the contact before ACK, even on redelivery", async () => {
    const { run, dispatcher, name, contact, dispatch, events, ids, snapshot } = await mixedContactWake("close-in-plan");
    const plan = spyOn(planning, "planRuntimeModelBrokerRoute")
      .mockResolvedValue(undefined)
      .mockImplementationOnce(async () => {
        await closeChildRun(run, null);
        return undefined;
      });
    const starts = spyOn(dispatcher, "startStreamingSession").mockImplementation(async () => {
      events.push("accepted");
      // Admission now owns the queue. Simulate a lost ACK before it drains.
      dispatcher.pendingStartSessions.add(name);
    });
    await dispatch();
    await dispatch();
    // A pending slot is not a verified runtime. The second delivery has to retry.
    expect(events).toEqual(["accepted", "ack", "nak"]);
    expect(ids()).toEqual([contact.pendingId]);
    const { bindRestartContact, commitRestartContacts, restartContactConsumed } = await import(
      "../automation/run-admission.js"
    );
    // Inspect a fresh copy. The adapter can retry the very same handed-off object.
    bindRestartContact(contact, run.childSessionKey, snapshot.restartEpoch);
    expect(restartContactConsumed(contact, run.childSessionKey)).toBe(false);
    commitRestartContacts(dispatcher.stashedMessages.get(name)!, run.childSessionKey);
    expect(restartContactConsumed(contact, run.childSessionKey)).toBe(true);
    dispatcher.stashedMessages.delete(name);
    dispatcher.pendingStartSessions.delete(name);
    await dispatch();
    expect(events).toEqual(["accepted", "ack", "nak", "ack"]);
    expect(plan.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(starts).toHaveBeenCalledTimes(1);
    const prompt = starts.mock.calls[0]![1];
    expect(prompt.source?.contactId).toBe(person.contactId);
    expect(prompt._automationChildRunId).toBeUndefined();
    expect(prompt._daemonRestartResume?.pendingOnly).toBe(true);
    expect(prompt.prompt).toContain("saved contact");
    expect(prompt.prompt).not.toContain("obsolete job");
    expect(prompt.prompt).not.toContain("Continue de onde parou");
    expect(ids()).toEqual([]);
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  for (const capacity of [false, true, "inbox"] as const) {
    it(
      "failed contact successor retains cold and new contacts in order through retry, capacity=" + capacity,
      async () => {
        const { run, dispatcher, name, contact, dispatch, events, ids, subscription } = await mixedContactWake(
          "failed-successor-" + capacity,
          false,
          capacity === "inbox" ? [] : [1],
        );
        const { RuntimeStartCapacityError } = await import("../runtime/start-admission.js");
        const failure = capacity
          ? new RuntimeStartCapacityError({
              lane: "interactive",
              reason: "concurrency_limit",
              active: 1,
              reserved: 0,
              max: 1,
              backgroundLimit: 0,
              queuePosition: null,
              occupants: [],
              largestConsumer: null,
            })
          : new Error("synthetic successor failure");
        const fresh = createQueuedRuntimeUserMessage({ prompt: "during reservation", source: person });
        const launcher = await import("../runtime/session-launcher.js");
        const provider = spyOn(launcher, "startRuntimeSession").mockResolvedValue(undefined);
        const release = spyOn(
          dispatcher as unknown as { releaseRuntimeSessionStartReservation(name: string): void },
          "releaseRuntimeSessionStartReservation",
        );
        const start = dispatcher.startStreamingSession.bind(dispatcher);
        const launches = spyOn(dispatcher, "startStreamingSession")
          .mockImplementation(async () => {
            events.push("accepted");
          })
          .mockImplementationOnce(async (...args) => {
            const pending = start(...args);
            dispatcher.stashedMessages.get(name)!.push(fresh);
            await closeChildRun(run, null);
            await pending;
          })
          .mockImplementationOnce(async () => {
            events.push("failure");
            throw failure;
          });
        await dispatch();
        const retained = ids();
        if (!capacity) await dispatch();
        if (capacity === "inbox") {
          expect(events).toEqual(["failure", "ack"]);
          expect(launches).toHaveBeenCalledTimes(2);
          expect((await subscription.resumeRetainedStarts()).map((d) => d.outcome)).toEqual(["resumed"]);
          expect(await subscription.resumeRetainedStarts()).toEqual([]);
          expect(events).toEqual(["failure", "ack", "accepted"]);
        } else {
          expect(events).toEqual(capacity ? ["failure", "accepted", "ack"] : ["failure", "nak", "accepted", "ack"]);
        }
        expect(launches).toHaveBeenCalledTimes(3);
        for (const [, prompt] of launches.mock.calls.slice(1)) {
          expect(prompt.source?.contactId).toBe(person.contactId);
          expect(prompt._automationChildRunId).toBeUndefined();
          expect(prompt.prompt).not.toContain("obsolete job");
        }
        expect(provider).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
        expect(release).toHaveBeenCalledWith(name);
        expect(dispatcher.startReservations.has(name)).toBe(false);
        expect(getChildRun(run.id)?.status).toBe("closed");
        expect({ retained, retried: ids() }).toEqual({
          retained: [contact.pendingId, fresh.pendingId],
          retried: [contact.pendingId, fresh.pendingId],
        });
      },
    );
  }

  it("NAK, another contact drains the stash, then the same restart cannot deliver it again", async () => {
    const { run, dispatcher, name, contact, dispatch, events, ids, wake } = await mixedContactWake("interleaved");
    dispatcher.stashedMessages.set(name, [contact]);
    const [other] = capture(dispatcher, "another-epoch");
    dispatcher.stashedMessages.clear();
    const launcher = await import("../runtime/session-launcher.js");
    spyOn(launcher, "startRuntimeSession").mockResolvedValue(undefined);
    const start = dispatcher.startStreamingSession.bind(dispatcher);
    const live = busyRunSession({ sessionKey: run.childSessionKey, pendingMessages: [], turnActive: false });
    const starts = spyOn(dispatcher, "startStreamingSession")
      .mockImplementation(async (_name, prompt) => {
        if (!prompt._resumeStashedMessages) live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
        dispatcher.streamingSessions.set(name, live);
      })
      .mockImplementationOnce(async (...args) => {
        const pending = start(...args);
        await closeChildRun(run, null);
        await pending;
      })
      .mockRejectedValueOnce(new Error("before adapter admission"));
    await dispatch();
    expect(events).toEqual(["nak"]);
    expect(ids()).toEqual([contact.pendingId]);
    await dispatch({ prompt: "another arrival", source: person, deliveryBarrier: "after_response" }, 2);
    expect(events).toEqual(["nak", "ack"]);
    expect(starts).toHaveBeenCalledTimes(3);
    const second = live.pendingMessages[0]!;
    if (!contact.pendingId || !second.pendingId) throw new Error("Both test contacts need pending IDs");
    const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
    const generator = createRuntimeMessageGenerator({
      sessionName: name,
      session: live,
      stashedMessages: dispatcher.stashedMessages,
      traceTurnStart: async () => undefined,
    });
    const pull = await generator.next();
    expect(pull.done).toBe(false);
    const output = JSON.stringify(pull.value);
    expect(output).toContain("saved contact");
    expect(output).toContain("another arrival");
    expect(output).not.toContain("obsolete job");
    expect(output).not.toContain("Continue de onde parou");
    expect(live.currentTurnPendingIds).toEqual([contact.pendingId, second.pendingId]);
    for (const atom of live.pendingMessages) expect(atom.launchPrompt?._automationChildRunId).toBeUndefined();
    live.done = true;
    live.onTurnComplete?.();
    expect((await generator.next()).done).toBe(true);
    live.done = false;
    live.turnActive = false;
    expect(live.pendingMessages).toHaveLength(0);
    expect(ids()).toEqual([]);
    await dispatch();
    expect(events).toEqual(["nak", "ack", "ack"]);
    expect(starts).toHaveBeenCalledTimes(3);
    expect(live.pendingMessages).toHaveLength(0);
    expect(ids()).toEqual([]);
    // A later capture of the same logical input has a different receipt scope.
    await dispatch(
      { ...wake, _daemonRestartResume: { ...wake._daemonRestartResume!, restartEpoch: other!.restartEpoch } },
      3,
    );
    expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([contact.pendingId]);
    expect(events).toEqual(["nak", "ack", "ack", "ack"]);
  });

  for (const timing of ["before flush", "after flush", "still open"] as const) {
    it("keeps a human note separate from a debounced job, producer " + timing, async () => {
      const run = fixture("debounce-note-" + timing.replace(" ", "-"), true);
      const name = run.childSessionName;
      const { dispatcher, starts } = observeStarts();
      const config = configStore.getConfig();
      spyOn(configStore, "getConfig").mockReturnValue({
        ...config,
        agents: { ...config.agents, main: { ...config.agents.main, debounceMs: 60000, groupDebounceMs: 60000 } },
      } as never);
      dispatcher.streamingSessions.set(name, busyRunSession({ sessionKey: run.childSessionKey, pendingMessages: [] }));
      const buffered = await bufferNotice(dispatcher, name, {
        prompt: "obsolete outcome",
        _jobOutcome: { jobId: "note-job", status: "succeeded" },
      });
      const command = {
        id: "summary",
        scope: "agent" as const,
        sourcePath: "commands/summary.md",
        originalText: "#summary x",
        arguments: "x",
        renderedPromptSha256: "a".repeat(64),
      };
      await dispatcher.handlePrompt(name, {
        prompt: "human note",
        source: person,
        _skipTurn: true,
        commands: [command],
      });
      expect(dispatcher.debounceStates.get(name)?.messages).toHaveLength(1);
      if (timing === "before flush") await closeChildRun(run, null);
      await dispatcher.flushDebounce(name);
      expect(buffered).toEqual(["ack"]);
      expect(starts).not.toHaveBeenCalled();
      if (timing !== "before flush") {
        const job = dispatcher.streamingSessions.get(name)!.pendingMessages;
        expect(job).toHaveLength(1);
        expect(JSON.stringify(job[0]!.message.content)).toContain("obsolete outcome");
        expect(JSON.stringify(job[0]!.message.content)).not.toContain("human note");
        expect(job[0]!.commands ?? []).toEqual([]);
      }
      if (timing === "after flush") await closeChildRun(run, null);
      dispatcher.streamingSessions.delete(name);
      const ownCommand = { ...command, id: "continue" };
      await dispatcher.handlePrompt(name, { prompt: "continue", source: person, commands: [ownCommand] });
      await dispatcher.handlePrompt(name, { prompt: "another turn", source: person });
      expect(starts).toHaveBeenCalledTimes(2);
      const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
      // The persisted user text excludes held notes. Check the actual adapter inputs.
      for (const [index, [, prompt]] of starts.mock.calls.entries()) {
        const live = busyRunSession({
          sessionKey: run.childSessionKey,
          pendingMessages: [createQueuedRuntimeUserMessage(prompt)],
          turnActive: false,
        });
        if (index === 0 && timing === "after flush") {
          const { applyWorkControl, holdPausedAtom, drainReleasedWork } = await import("../runtime/work-pause.js");
          const key = run.childSessionKey;
          const pause = applyWorkControl(key, "owner", "pause", "!pause");
          expect(holdPausedAtom(key, live.pendingMessages.shift()!)).toBe(true);
          applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
          await drainReleasedWork(async (_, released) => {
            live.pendingMessages.push(createQueuedRuntimeUserMessage(released));
          });
          expect(live.pendingMessages).toHaveLength(1);
        }
        const traced: unknown[] = [];
        const generator = createRuntimeMessageGenerator({
          sessionName: name,
          session: live,
          stashedMessages: dispatcher.stashedMessages,
          traceTurnStart: async ({ deliverableMessages }) => {
            traced.push(...deliverableMessages.flatMap((m) => m.commands ?? []));
            return undefined;
          },
        });
        const pull = await generator.next();
        expect(pull.done).toBe(false);
        expect(prompt.commands ?? []).toEqual(index === 0 ? [ownCommand] : []);
        expect(live.pendingMessages[0]?.launchPrompt?.commands ?? []).toEqual(index === 0 ? [ownCommand] : []);
        expect(traced).toEqual(index === 0 ? [command, ownCommand] : []);
        const content = JSON.stringify(pull.value);
        expect(content).toContain(index === 0 ? "continue" : "another turn");
        expect(content.match(/human note/g) ?? []).toHaveLength(index === 0 ? 1 : 0);
        expect(content).not.toContain("obsolete outcome");
        live.done = true;
        live.onTurnComplete?.();
        expect((await generator.next()).done).toBe(true);
      }
    });
  }
  for (const stage of [
    "planning",
    "live",
    "already-live",
    "pruned",
    "old",
    "old-pending",
    "old-launch",
    "proven-pending",
    "old-lane",
    "old-plan",
    "proven-lane",
    "proven-plan",
    "reservation",
    "capacity",
  ] as const) {
    const legacy = stage.startsWith("old");
    const closeInLane = stage.endsWith("-lane");
    const closeInPlan = stage.endsWith("-plan");
    const forceWait = stage.endsWith("-pending") || stage === "old-launch";
    const title =
      stage === "already-live"
        ? "B6 preserves the original inherited contact queued on an existing session through pause"
        : forceWait
          ? "N1 pool wake outside the release lane, " + stage
          : closeInLane || closeInPlan
            ? "B4 closes during release with " + stage
            : stage === "old"
              ? "N11 records an unproven pre-update hold after reopen without accepting it"
              : stage === "reservation"
                ? "records refusal when retention removes the run inside the reservation"
                : stage === "pruned"
                  ? "records late refusal when the visible run is pruned during release planning"
                  : "releases an ordinary inherited contact once through the subscription after pause during " + stage;
    it(title, async () => {
      const run = fixture("ordinary-hold-" + stage, true);
      if (!forceWait && !closeInLane && !closeInPlan) await closeChildRun(run, null);
      const key = run.childSessionKey;
      const name = run.childSessionName;
      const dispatcher = createDispatcher(forceWait || stage === "capacity" ? 1 : undefined);
      const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
      const { applyWorkControl, ReleasedContactRejected } = await import("../runtime/work-pause.js");
      const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
      const { getDb, closeRouterDb } = await import("../router/router-db.js");
      const { closeSessionStore } = await import("../router/sessions.js");
      const tasks = await import("../runtime/task-runtime-context.js");
      const messageTypes = await import("../runtime/message-types.js");
      type Prompt = Parameters<typeof dispatcher.handlePrompt>[1];
      const input: Prompt = { prompt: "ordinary contact", source: person, deliveryBarrier: "after_response" };
      const events: string[] = [];
      const receipts: string[] = [];
      const sub = new RuntimePromptSubscription({
        isRunning: () => true,
        canAcceptPrompt: () => true,
        getStreamingSessionCount: () => dispatcher.streamingSessions.size,
        markConsumerReady: () => {},
        startCapacityRetryDelaysMs: [],
        retainedStartResumeIntervalMs: 0,
        handlePrompt: async (target, prompt, receipt, supplement) => {
          if (receipt) receipts.push(receipt);
          return dispatcher.handlePrompt(target, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement);
        },
      }) as unknown as {
        dispatchPrompt(name: string, prompt: Prompt, msg: unknown): Promise<void>;
        drainReleased(): Promise<void>;
        runInSessionLane(name: string, work: () => Promise<void>): Promise<void>;
      };
      const dispatch = (payload: Prompt = input, seq = 1) =>
        sub.dispatchPrompt(name, structuredClone(payload), {
          info: { stream: "ordinary", streamSequence: seq, timestampNanos: seq },
          subject: "ravi.session." + name + ".prompt",
          ack: () => events.push("ack"),
          nak: () => events.push("nak"),
          working: () => {},
        });
      const drain = () => sub.drainReleased();
      const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
      const realStart = dispatcher.startStreamingSession.bind(dispatcher);
      const starts = spyOn(dispatcher, "startStreamingSession").mockImplementation(async (_target, prompt) => {
        dispatcher.streamingSessions.set(name, live);
        live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
      });
      const inherit = spyOn(tasks, "resolveInheritedTaskBindingTaskId").mockReturnValueOnce("ordinary-task");
      const pause = () => applyWorkControl(key, "owner", "pause", "!pause").id;
      let pauseId: string | undefined;
      const plan = spyOn(planning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
      if (stage === "planning")
        plan.mockImplementationOnce(async () => {
          pauseId = pause();
          return undefined;
        });
      if (stage === "already-live") dispatcher.streamingSessions.set(name, live);
      await dispatch();
      if (stage === "already-live") expect(starts).not.toHaveBeenCalled();
      expect(events).toEqual(["ack"]);
      expect(inherit).toHaveBeenCalled();
      expect(receipts).toHaveLength(1);
      // Before queue allocation the transport receipt is the only assigned ID.
      let expectedId = receipts[0]!;
      if (stage !== "planning") {
        const queued = live.pendingMessages[0]!;
        expect(queued.launchPrompt?._inheritedTaskBarrierTaskId).toBe("ordinary-task");
        expect(queued[messageTypes.restartContact]).toBeUndefined();
        expectedId = queued.pendingId!;
        pauseId = pause();
        dispatcher.stopPausedWork([key]);
        dispatcher.streamingSessions.delete(name);
      }
      expect(pauseId).toBeTruthy();
      expect(live.pendingMessages).toHaveLength(0);
      starts.mockClear();
      const held = () =>
        getDb()
          .query(
            "SELECT state, json_extract(payload,'$._inheritedTaskBarrierTaskId') AS task, json_extract(payload,'$.savedRestartContact') AS restart FROM work_pause_inputs WHERE session_key=? AND receipt=?",
          )
          .get(key, receipts[0]!);
      const payload = () =>
        (
          getDb().query("SELECT payload FROM work_pause_inputs WHERE receipt=?").get(receipts[0]!) as {
            payload: string;
          }
        ).payload;
      if (legacy) {
        // Emulate the prior writer (2f8f584df). It saved the plain prompt,
        // without a transport receipt inside the JSON or any host binding.
        const previous = JSON.stringify({
          ...input,
          taskBarrierTaskId: "ordinary-task",
          _inheritedTaskBarrierTaskId: "ordinary-task",
        });
        getDb().query("DELETE FROM work_pause_inputs WHERE receipt=?").run(receipts[0]!);
        getDb().exec("ALTER TABLE work_pause_inputs DROP COLUMN inherited_run_id");
        getDb()
          .query(`INSERT INTO work_pause_inputs(receipt,pause_id,session_key,payload,state,admitted,session_created_at)
          VALUES(?,?,?,?,'waiting',1,(SELECT created_at FROM sessions WHERE session_key=?))`)
          .run(receipts[0]!, pauseId!, key, previous, key);
      }
      const saved = payload();
      expect(JSON.parse(saved).savedInheritedContact !== undefined).toBe(!legacy);
      closeSessionStore();
      closeRouterDb();
      expect(payload()).toBe(saved);
      expect(getDb().query("SELECT inherited_run_id FROM work_pause_inputs WHERE receipt=?").get(receipts[0]!)).toEqual(
        { inherited_run_id: legacy ? null : run.id },
      );
      expect(held()).toEqual({ state: "waiting", task: "ordinary-task", restart: null });
      const pool = dispatcher as unknown as {
        releaseRuntimeSessionStartReservation(name: string): void;
        reserveRuntimeSessionStart(name: string, prompt: Prompt): Promise<boolean>;
      };
      const reserve = pool.reserveRuntimeSessionStart.bind(pool);
      if (stage === "capacity") {
        // Real pool pressure rejects to the durable row, never a detached start.
        dispatcher.startReservations.add("occupant");
        starts.mockImplementationOnce(realStart);
      }
      if (stage === "reservation") {
        starts.mockImplementationOnce(realStart);
        spyOn(pool, "reserveRuntimeSessionStart").mockImplementationOnce(async (...args) => {
          const acquired = await reserve(...args);
          getDb().query("DELETE FROM automation_child_runs WHERE id=?").run(run.id);
          return acquired;
        });
      }
      if (stage === "pruned")
        plan.mockImplementationOnce(async () => {
          // Visible retention drops the execution row and keeps the conversation.
          getDb().query("DELETE FROM automation_child_runs WHERE id=?").run(run.id);
          return undefined;
        });
      expect(applyWorkControl(key, "owner", "resume", "!resume " + pauseId).resumed).toBe(true);
      if (closeInPlan) {
        plan.mockImplementationOnce(async () => {
          expect(held()).toMatchObject({ state: "claimed" });
          expect(getChildRun(run.id)?.status).toBe("open");
          await closeChildRun(run, null);
          return undefined;
        });
      }
      if (forceWait) {
        // Simulate a pre-existing waiter. Production admission no longer
        // creates one. Keep the real promise chain from the lane to launch.
        const launcher = await import("../runtime/session-launcher.js");
        const launch = launcher.startRuntimeSession;
        const launchSpy = spyOn(launcher, "startRuntimeSession").mockImplementation(async (options) => {
          if (stage === "old-launch") {
            await closeChildRun(run, null);
            return launch(options);
          }
          dispatcher.streamingSessions.set(name, live);
          live.pendingMessages.push(createQueuedRuntimeUserMessage(options.prompt));
        });
        dispatcher.startReservations.add("occupant");
        let parked!: () => void;
        const queued = new Promise<void>((resolve) => {
          parked = resolve;
        });
        spyOn(pool, "reserveRuntimeSessionStart").mockImplementationOnce(
          (target, prompt) =>
            new Promise<boolean>((resolve, reject) => {
              dispatcher.pendingStarts.push({ sessionName: target, prompt, resolve: () => resolve(true), reject });
              parked();
            }),
        );
        let refusal: unknown;
        starts.mockImplementationOnce(async (...args) => {
          try {
            await realStart(...args);
          } catch (error) {
            refusal = error;
            throw error;
          }
        });
        const releasing = drain();
        await Promise.race([queued, releasing]);
        expect(dispatcher.pendingStarts.map((item) => item.sessionName)).toEqual([name]);
        expect(dispatcher.pendingStartSessions.has(name)).toBe(true);
        expect(held()).toMatchObject({ state: "claimed" });
        expect(launchSpy).not.toHaveBeenCalled();
        const next = mock(() => {});
        if (legacy) {
          dispatcher.pendingStarts.push({
            sessionName: "other-owner",
            prompt: { prompt: "other" },
            lane: "background",
            resolve: next,
            reject: (error) => {
              throw error;
            },
          });
        }
        if (stage !== "old-launch") await closeChildRun(run, null);
        // The pool wakes the waiter from outside the drain. Its continuation
        // still belongs to the original caller until the reservation settles.
        pool.releaseRuntimeSessionStartReservation("occupant");
        await releasing;
        expect(dispatcher.pendingStarts).toHaveLength(0);
        expect(dispatcher.pendingStartSessions.has(name)).toBe(false);
        expect(dispatcher.startingSessions.has(name)).toBe(false);
        expect(dispatcher.startReservations.has(name)).toBe(false);
        if (legacy) {
          expect(next).toHaveBeenCalledTimes(1);
          expect([...dispatcher.startReservations]).toEqual(["other-owner"]);
          pool.releaseRuntimeSessionStartReservation("other-owner");
        }
        expect(dispatcher.startReservations.size).toBe(0);
        expect(launchSpy).toHaveBeenCalledTimes(stage === "old-pending" ? 0 : 1);
        if (legacy) {
          expect(refusal).toBeInstanceOf(ReleasedContactRejected);
          expect(dispatcher.streamingSessions.has(name)).toBe(false);
          expect(held()).toMatchObject({ state: "recorded" });
        } else expect(refusal).toBeUndefined();
      } else if (closeInLane) {
        // Selection happens synchronously. The prior lane item closes the
        // producer after selection and before this release can claim the row.
        const prior = sub.runInSessionLane(name, async () => {
          expect(held()).toMatchObject({ state: "waiting" });
          expect(getChildRun(run.id)?.status).toBe("open");
          await closeChildRun(run, null);
        });
        await Promise.all([prior, drain()]);
      } else await drain();
      if (closeInLane || closeInPlan) {
        expect(getChildRun(run.id)?.status).toBe("closed");
        expect(payload()).toBe(saved);
      }
      if (stage === "pruned" || legacy || stage === "reservation") {
        if (legacy) expect(getChildRun(run.id)?.status).toBe("closed");
        else expect(getChildRun(run.id)).toBeFalsy();
        await drain();
        await dispatch();
        expect(events).toEqual(["ack", "ack"]);
        expect(receipts).toHaveLength(1);
        expect(starts).toHaveBeenCalledTimes(stage === "reservation" || forceWait ? 1 : 0);
        expect(dispatcher.startReservations.has(name)).toBe(false);
        expect(live.pendingMessages).toHaveLength(0);
        expect(dispatcher.stashedMessages.get(name) ?? []).toEqual([]);
        expect(payload()).toBe(saved);
        expect(held()).toEqual({ state: "recorded", task: "ordinary-task", restart: null });
        return;
      }
      if (stage === "capacity") {
        expect(held()).toEqual({ state: "waiting", task: "ordinary-task", restart: null });
        expect(dispatcher.startReservations.has(name)).toBe(false);
        expect(live.pendingMessages).toHaveLength(0);
        expect(dispatcher.pendingStarts).toHaveLength(0);
        expect(dispatcher.pendingStartSessions.has(name)).toBe(false);
        pool.releaseRuntimeSessionStartReservation("occupant");
        starts.mockClear();
        await drain();
      }
      expect({ held: held(), ids: live.pendingMessages.map((m) => m.pendingId) }).toEqual({
        held: { state: "accepted", task: "ordinary-task", restart: null },
        ids: [expectedId],
      });
      const restored = live.pendingMessages[0]!;
      expect(restored[messageTypes.restartContact]).toBeUndefined();
      expect(restored.launchPrompt?._automationChildRunId).toBeUndefined();
      expect(restored.launchPrompt?.source?.contactId).toBe(person.contactId);
      expect(restored.launchPrompt?.taskBarrierTaskId).toBe("ordinary-task");
      expect(restored.launchPrompt?._inheritedTaskBarrierTaskId).toBe("ordinary-task");
      const generator = createRuntimeMessageGenerator({
        sessionName: name,
        session: live,
        stashedMessages: dispatcher.stashedMessages,
        traceTurnStart: async () => undefined,
      });
      const pull = await generator.next();
      expect(pull.done).toBe(false);
      expect(JSON.stringify(pull.value)).toContain("ordinary contact");
      expect(live.currentTurnPendingIds).toEqual([expectedId]);
      live.done = true;
      live.onTurnComplete?.();
      expect((await generator.next()).done).toBe(true);
      live.done = false;
      live.turnActive = false;
      await drain();
      await dispatch();
      expect(events).toEqual(["ack", "ack"]);
      expect(receipts).toHaveLength(1);
      expect(payload()).toBe(saved);
      await dispatch({ ...input, taskBarrierTaskId: "ordinary-task" }, 2);
      await dispatch({ ...input, taskBarrierTaskId: "ordinary-task", _inheritedTaskBarrierTaskId: "ordinary-task" }, 3);
      await dispatch(
        { prompt: "old job", _automationChildRunId: run.id, _jobOutcome: { jobId: "old", status: "succeeded" } },
        4,
      );
      expect(starts).toHaveBeenCalledTimes(1);
      expect(live.pendingMessages).toHaveLength(0);
      expect(dispatcher.stashedMessages.get(name) ?? []).toEqual([]);
      expect(getChildRun(run.id)?.status).toBe("closed");
    });
  }

  for (const paused of [false, true]) {
    it("B5 COR-N7 consumes the contact once after pruning in transit — " + (paused ? "paused" : "free"), async () => {
      const { run, dispatcher, name, contact, wake, dispatch, ids, snapshot, events, subscription } =
        await mixedContactWake("pruned-contact-" + paused, false, [1], true, true, { closedAtCapture: true });
      const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
      const { applyWorkControl } = await import("../runtime/work-pause.js");
      const { bindRestartContact, restartContactConsumed } = await import("../automation/run-admission.js");
      const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
      const { acknowledgeRestartHandoffs } = await import("../runtime/restart-handoff.js");
      const key = run.childSessionKey;
      const epoch = snapshot.restartEpoch;
      const owner = getSession(key)!;
      expect(snapshot.metadata?.humanContinuation).toBe(true);
      expect(snapshot.metadata?.automationChildRunId).toBeUndefined();
      expect(wake._automationChildRunId).toBeUndefined();
      expect(wake._daemonRestartResume?.pendingOnly).toBe(true);
      expect(contact.pendingId).toBeTruthy();
      expect(dbGetDaemonRestartPendingMessages(epoch, key)).toMatchObject([{ pendingId: contact.pendingId }]);
      dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
      expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
      expect(getChildRun(run.id)).toBeFalsy();
      expect(getSession(key)).toMatchObject({ name, agentId: owner.agentId, createdAt: owner.createdAt });

      const db = getDb();
      const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
      const starts = spyOn(dispatcher, "startStreamingSession").mockImplementation(async (_target, prompt) => {
        if (!prompt._resumeStashedMessages) live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
        dispatcher.streamingSessions.set(name, live);
      });
      const drain = () => (subscription as unknown as { drainReleased(): Promise<void> }).drainReleased();
      const pause = paused ? applyWorkControl(key, "owner", "pause", "!pause") : undefined;
      const atAck: unknown[] = [];
      await dispatch(undefined, 1, (outcome) => {
        atAck.push({
          outcome,
          inTransaction: db.inTransaction,
          claim: db
            .query("SELECT 1 AS held FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
            .get(epoch, key),
          rows: db
            .query(`SELECT state, json_extract(payload,'$.savedRestartContact.pendingId') AS id,
            json_extract(payload,'$.reason') AS reason FROM work_pause_inputs WHERE session_key=?
            AND (state='waiting' OR json_extract(payload,'$.reason') IS NOT NULL)`)
            .all(key),
        });
      });
      if (pause) {
        expect(starts).not.toHaveBeenCalled();
        expect(ids()).toEqual([]);
        applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
        await drain();
      }
      const queued = [...(dispatcher.stashedMessages.get(name) ?? []), ...live.pendingMessages];
      expect({ atAck, starts: starts.mock.calls.length, queued: queued.map((m) => m.pendingId) }).toEqual({
        atAck: [
          {
            outcome: "ack",
            inTransaction: false,
            claim: paused ? { held: 1 } : null,
            rows: paused ? [{ state: "waiting", id: contact.pendingId, reason: null }] : [],
          },
        ],
        starts: 1,
        queued: [contact.pendingId],
      });
      const restored = queued[0]!.launchPrompt!;
      expect(restored.source?.contactId).toBe(person.contactId);
      expect(restored.taskBarrierTaskId).toBe("bound-task");
      expect(restored._inheritedTaskBarrierTaskId).toBe("bound-task");
      expect(restored._automationChildRunId).toBeUndefined();
      expect(starts.mock.calls[0]![1]._automationChildRunId).toBeUndefined();
      // Inspect the original separately, leaving the restored atom untouched.
      bindRestartContact(contact, key, epoch);
      expect(restartContactConsumed(contact, key)).toBe(false);
      const generator = createRuntimeMessageGenerator({
        sessionName: name,
        session: live,
        stashedMessages: dispatcher.stashedMessages,
        traceTurnStart: async () => undefined,
      });
      const pull = await generator.next();
      expect(pull.done).toBe(false);
      expect(JSON.stringify(pull.value)).toContain("saved contact");
      expect(JSON.stringify(pull.value)).not.toContain("obsolete job");
      expect(JSON.stringify(pull.value)).not.toContain("Continue de onde parou");
      expect(live.currentTurnPendingIds).toEqual([contact.pendingId!]);
      if (paused) expect(restartContactConsumed(contact, key)).toBe(true);
      acknowledgeRestartHandoffs(live);
      live.done = true;
      live.onTurnComplete?.();
      expect((await generator.next()).done).toBe(true);
      live.done = false;
      live.turnActive = false;
      await drain();
      await dispatch();
      await dispatch(undefined, 2);
      await drain();
      expect(events).toEqual(["ack", "ack", "ack"]);
      expect(starts).toHaveBeenCalledTimes(1);
      expect(live.pendingMessages).toHaveLength(0);
      expect(ids()).toEqual([]);
      expect(getChildRun(run.id)).toBeFalsy();
    });
  }

  it("COR-N7 waits for the pruned contact's generation and skips an explicit task in the same fold", async () => {
    const { run, dispatcher, dispatch, events, snapshot, subscription, newer } = await mixedContactWake(
      "pruned-contact-scope",
      false,
      [1],
      true,
      false,
      { closedAtCapture: true, fold: true },
    );
    const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const key = run.childSessionKey;
    const epoch = snapshot.restartEpoch;
    const db = getDb();
    dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
    expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const saved = dbGetDaemonRestartPendingMessages(epoch, key);
    const replace = db.query(`UPDATE daemon_restart_session_snapshots SET pending_messages_json=json_set(
      json(?),'$[0].foldedFrom[0].launchPrompt.taskBarrierTaskId','explicit-task')
      WHERE restart_epoch=? AND session_key=?`);
    const [carrier] = saved as { restartTarget: unknown }[];
    replace.run(JSON.stringify([{ ...carrier, restartTarget: undefined }]), epoch, key);
    await dispatch();
    expect(events).toEqual([]);
    expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();

    replace.run(JSON.stringify(saved), epoch, key);
    subscription.retryPendingRestarts();
    expect(events).toEqual(["ack"]);
    expect(
      db
        .query(`SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id
      FROM work_pause_inputs WHERE session_key=? AND state='waiting'`)
        .all(key),
    ).toEqual([{ id: newer.pendingId }]);
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    await subscription["drainReleased"]();
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].prompt).toContain("second contact");
    expect(starts.mock.calls[0]![1].prompt).not.toContain("saved contact");
  });

  for (const [timing, failure] of [
    ["before publication"],
    ["in transit"],
    ["in transit after closed capture"],
    ["after dispatch"],
    ["in transit", "database or disk is full"],
    ["in transit", "disk I/O error"],
    ["in transit", "SQLITE_NOMEM"],
    ["in transit", "paused transfer failed"],
  ] as const) {
    it(
      failure
        ? "B7 retries before ACK and releases the original contact exactly once after " + failure
        : "B5 releases an inherited restart contact exactly once through dispatcher intake with the producer closed and pause " +
            timing,
      async () => {
        const closedAtCapture = timing === "in transit after closed capture";
        const inTransit = timing === "in transit" || closedAtCapture;
        const { run, dispatcher, name, contact, wake, dispatch, ids, snapshot, events, subscription } =
          await mixedContactWake("paused-inherited-" + timing.replaceAll(" ", "-"), false, [1], true, true, {
            closedAtCapture,
          });
        const { applyWorkControl, drainReleasedWork } = await import("../runtime/work-pause.js");
        const { bindRestartContact, restartContactConsumed } = await import("../automation/run-admission.js");
        const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
        const { getDb } = await import("../router/router-db.js");
        const key = run.childSessionKey;
        const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
        if (closedAtCapture) {
          expect(snapshot.metadata?.automationChildRunId).toBeUndefined();
          expect(snapshot.metadata?.humanContinuation).toBe(true);
          expect(snapshot.pendingMessageCount).toBe(1);
        } else await closeChildRun(run, null);
        if (timing === "after dispatch") {
          await dispatch();
          expect(ids()).toEqual([contact.pendingId]);
        }
        const pause = applyWorkControl(key, "owner", "pause", "!pause");
        expect(pause.id).toBeTruthy();
        if (timing === "before publication") expect((await deliver(snapshot, dispatcher)).status).toBe("paused");
        else if (inTransit) {
          // The daemon has published the wake. Pause before subscription intake.
          const db = getDb();
          const { runtimeStartReceiptKey } = await import("../runtime/start-admission.js");
          const { workInputRecorded } = await import("../runtime/work-pause.js");
          const receipt = runtimeStartReceiptKey(name, wake, "synthetic:1:1");
          const observed: unknown[] = [];
          // Capture at the transport boundary. An assertion thrown by ack itself could be swallowed.
          const observe = (outcome: "ack" | "nak", delay?: number) => {
            observed.push({
              outcome,
              delay,
              inTransaction: db.inTransaction,
              receipt: workInputRecorded(receipt),
              claim: db
                .query("SELECT 1 AS held FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
                .get(snapshot.restartEpoch, key),
              rows: db
                .query(`SELECT state, json_extract(payload,'$.savedRestartContact.pendingId') AS id
                FROM work_pause_inputs WHERE session_key=? ORDER BY rowid`)
                .all(key),
            });
          };
          if (failure) {
            db.exec(`CREATE TEMP TRIGGER fail_transfer BEFORE INSERT ON work_pause_inputs
              WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
              BEGIN SELECT RAISE(ABORT, '${failure}'); END`);
            try {
              await dispatch(undefined, 1, observe);
            } finally {
              db.exec("DROP TRIGGER fail_transfer");
            }
            expect(observed).toEqual([]);
            expect(db.inTransaction).toBe(false);
            expect(workInputRecorded(receipt)).toBe(false);
            expect(
              db
                .query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
                .get(snapshot.restartEpoch, key),
            ).toBeNull();
            expect(db.query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(key)).toEqual([]);
            expect(emittedEvents.some(({ data }) => data.type === "turn.failed")).toBe(false);
            expect(starts).not.toHaveBeenCalled();
            // #1503 keeps the delivery pending and retries the snapshot itself.
            // The snapshot claim is durable before the original ACK. Later copies
            // see that claim and skip the envelope as well as the transfer.
            subscription.retryPendingRestarts();
          }
          await dispatch(undefined, 1, observe);
          await dispatch(undefined, 1, observe);
          const committed = {
            outcome: "ack",
            delay: undefined,
            inTransaction: false,
            receipt: true,
            claim: { held: 1 },
            rows: [
              ...(closedAtCapture ? [] : [{ state: "recorded", id: null }]),
              { state: "waiting", id: contact.pendingId },
              { state: "recorded", id: null },
            ],
          };
          const retried = { ...committed, receipt: false, rows: committed.rows.slice(0, -1) };
          // Normal admission writes a wake receipt. A transfer-only retry owns
          // no envelope and all three ACKs must see the same committed rows.
          expect(observed).toEqual(failure ? [retried, retried, retried] : [committed, committed]);
          expect(starts).not.toHaveBeenCalled();
        } else dispatcher.stopPausedWork([key]);
        expect(ids()).toEqual([]);
        const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
        starts.mockClear();
        starts.mockImplementation(async (_target, prompt) => {
          dispatcher.streamingSessions.set(name, live);
          live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
        });
        const held = () =>
          getDb()
            .query(
              "SELECT state FROM work_pause_inputs WHERE session_key=? AND json_extract(payload,'$.savedRestartContact.pendingId')=?",
            )
            .all(key, contact.pendingId!);
        expect(held()).toEqual([{ state: "waiting" }]);
        applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
        const drain = () =>
          inTransit
            ? (subscription as unknown as { drainReleased(): Promise<void> }).drainReleased()
            : drainReleasedWork(async (target, prompt, admitted, heldKey) => {
                expect(heldKey).toBe(key);
                expect(target).toBe(name);
                expect(admitted).toBe(true);
                if (prompt.source?.contactId === person.contactId) {
                  expect(prompt.taskBarrierTaskId).toBe("bound-task");
                  expect(prompt._inheritedTaskBarrierTaskId).toBe("bound-task");
                }
                await dispatcher.handlePrompt(target, prompt);
              });
        await drain();
        expect({ held: held(), ids: live.pendingMessages.map((m) => m.pendingId) }).toEqual({
          held: [{ state: "accepted" }],
          ids: [contact.pendingId],
        });
        expect(starts).toHaveBeenCalledTimes(1);
        const restored = live.pendingMessages[0]!.launchPrompt!;
        expect(restored._automationChildRunId).toBeUndefined();
        expect(restored.source?.contactId).toBe(person.contactId);
        expect(restored.taskBarrierTaskId).toBe("bound-task");
        expect(restored._inheritedTaskBarrierTaskId).toBe("bound-task");
        bindRestartContact(contact, key, snapshot.restartEpoch);
        expect(restartContactConsumed(contact, key)).toBe(false);
        const generator = createRuntimeMessageGenerator({
          sessionName: name,
          session: live,
          stashedMessages: dispatcher.stashedMessages,
          traceTurnStart: async () => undefined,
        });
        const pull = await generator.next();
        expect(pull.done).toBe(false);
        expect(JSON.stringify(pull.value)).toContain("saved contact");
        expect(JSON.stringify(pull.value)).not.toContain("obsolete job");
        expect(live.currentTurnPendingIds).toEqual([contact.pendingId!]);
        expect(restartContactConsumed(contact, key)).toBe(true);
        live.done = true;
        live.onTurnComplete?.();
        expect((await generator.next()).done).toBe(true);
        live.done = false;
        live.turnActive = false;
        await drain();
        await dispatch();
        if (inTransit) {
          await dispatch(undefined, 2);
          expect(events).toEqual([...(failure ? ["ack"] : []), "ack", "ack", "ack", "ack"]);
          expect(held()).toEqual([{ state: "accepted" }]);
        }
        expect(live.pendingMessages).toHaveLength(0);
        expect(ids()).toEqual([]);
        expect(starts).toHaveBeenCalledTimes(1);
        expect(getChildRun(run.id)?.status).toBe("closed");
      },
    );
  }

  it("B7 propagates a paused transfer failure during request preparation after releasing the launch", async () => {
    const { run, dispatcher, name, dispatch, events, ids, contact, subscription } =
      await mixedContactWake("late-pause-transfer");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const builder = await import("../runtime/runtime-request-builder.js");
    const key = run.childSessionKey;
    const config = configStore.getConfig();
    spyOn(configStore, "getConfig").mockReturnValue({
      ...config,
      agents: { ...config.agents, main: { ...config.agents.main!, cwd: stateDir! } },
    });
    spyOn(planning, "planRuntimeModelBrokerRoute").mockResolvedValue(undefined);
    await closeChildRun(run, null);
    const fresh = createQueuedRuntimeUserMessage({ prompt: "queued during preparation", source: person });
    const provider = mock((): never => {
      throw new Error("Unexpected provider start");
    });
    const build = spyOn(builder, "buildRuntimeStartRequest").mockImplementation(async (options) => {
      spyOn(options.runtimeProvider, "startSession").mockImplementation(provider);
      options.streamingSession.pendingMessages.push(fresh);
      applyWorkControl(key, "owner", "pause", "!pause");
      return { runtimeRequest: {} as never, toolContext: {} };
    });
    const db = getDb();
    db.exec(`CREATE TEMP TRIGGER late_transfer BEFORE INSERT ON work_pause_inputs
      WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    try {
      await dispatch();
    } finally {
      db.exec("DROP TRIGGER late_transfer");
    }
    expect(build).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
    expect(dispatcher.streamingSessions.has(name)).toBe(false);
    expect(dispatcher.startReservations.has(name)).toBe(false);
    expect(ids()).toEqual([]);
    const waiting = () =>
      db
        .query(`SELECT json_extract(payload,'$.prompt') AS text,
      json_extract(payload,'$.savedRestartContact.pendingId') AS id FROM work_pause_inputs
      WHERE session_key=? AND state='waiting' ORDER BY rowid`)
        .all(key);
    const separate = { text: "queued during preparation", id: null };
    expect(waiting()).toEqual([separate]);
    subscription.retryPendingRestarts();
    expect(events).toEqual(["ack"]);
    await dispatch();
    expect(events).toEqual(["ack", "ack"]);
    expect(waiting()).toEqual([separate, { text: contact.launchPrompt!.prompt, id: contact.pendingId }]);
    expect(provider).not.toHaveBeenCalled();
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  it("B7 keeps terminal capacity handling for unrelated paused input", async () => {
    const { run, dispatcher, dispatch, events } = await mixedContactWake("ordinary-paused-capacity");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    applyWorkControl(run.childSessionKey, "owner", "pause", "!pause");
    const db = getDb();
    db.exec(`CREATE TEMP TRIGGER fail_ordinary BEFORE INSERT ON work_pause_inputs
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`);
    try {
      await dispatch({ prompt: "ordinary input", source: person });
    } finally {
      db.exec("DROP TRIGGER fail_ordinary");
    }
    expect(events).toEqual(["ack"]);
    expect(emittedEvents.filter(({ data }) => data.type === "turn.failed").map(({ data }) => data.recoverable)).toEqual(
      [false],
    );
    expect(starts).not.toHaveBeenCalled();
  });

  it("keeps another owner's stash when the only local producer closes", async () => {
    const run = fixture("stash-foreign", true);
    const { dispatcher, starts } = observeStarts();
    const foreign = {
      ...createQueuedRuntimeUserMessage({ prompt: "another conversation", source: person }),
      restoredFor: { sessionKey: "another-session", agentId: "main" },
    };
    const stale = createQueuedRuntimeUserMessage({ prompt: "stale", _automationChildRunId: run.id });
    await closeChildRun(run, null);
    dispatcher.stashedMessages.set(run.childSessionName, [foreign, stale]);
    await dispatcher["restartStashedSession"](run.childSessionName, "provider_change");
    expect(starts).not.toHaveBeenCalled();
    expect(dispatcher.stashedMessages.get(run.childSessionName)).toEqual([foreign]);
  });

  for (const loss of ["pruned", "deleted", "recreated", "reassigned"] as const) {
    it("COR-N6 records permanent restart loss before ACK — " + loss, async () => {
      const { run, dispatch, wake, events, subscription, snapshot, contact } = await mixedContactWake("n6-" + loss);
      const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
      const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
      const { applyWorkControl } = await import("../runtime/work-pause.js");
      const { loadRestartTransfers, saveRestartTransfer } = await import("../runtime/restart-transfer-store.js");
      const db = getDb();
      const key = run.childSessionKey;
      const epoch = snapshot.restartEpoch;
      // A real queued capture binds each atom, without a live executor on the snapshot.
      expect(snapshot.metadata?.queueOwner).toBeUndefined();
      expect(snapshot.metadata?.automationChildRunId).toBe(run.id);
      expect(snapshot.agentId).toBe("main");
      dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
      expect(dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: epoch })).toEqual([]);
      const original = dbGetDaemonRestartPendingMessages(epoch, key);
      const excluded = (original as { pendingId: string }[]).find((atom) => atom.pendingId !== contact.pendingId)!;
      const scope = ["main", excluded.pendingId];
      const identity = JSON.stringify([epoch, key, ...scope]);
      const payload = {
        ...wake,
        _daemonRestartResume: { ...wake._daemonRestartResume!, excludePendingIds: [excluded.pendingId] },
      };
      await closeChildRun(run, null);
      applyWorkControl(key, "owner", "pause", "!pause");
      db.exec(`CREATE TEMP TRIGGER fail_n6 BEFORE INSERT ON work_pause_inputs
        WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
          OR json_extract(NEW.payload,'$.restartTransfer') IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
      const records = () =>
        db
          .query(`SELECT state, admitted, json_extract(payload,'$.reason') AS reason,
          json_extract(payload,'$.runId') AS runId FROM work_pause_inputs
          WHERE json_extract(payload,'$.restartTransfer')=?`)
          .all(identity);
      const reason = {
        pruned: "execution_gone",
        deleted: "session_gone",
        recreated: "session_replaced",
        reassigned: "agent_changed",
      }[loss];
      const terminal = [{ state: "recorded", admitted: 0, reason, runId: run.id }];
      const receipts: unknown[] = [];
      try {
        await dispatch(payload, 61, () => receipts.push(records()));
        expect(loadRestartTransfers()).toEqual([[epoch, key, { runId: run.id }, ...scope]]);
        if (loss === "pruned") {
          expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
          expect(getSession(key)).toBeTruthy();
        } else if (loss === "deleted") {
          const { deleteSession } = await import("../router/sessions.js");
          expect(deleteSession(key)).toBeTrue();
        } else if (loss === "recreated") {
          db.query("UPDATE sessions SET created_at=created_at+1000 WHERE session_key=?").run(key);
        } else {
          db.query("UPDATE sessions SET agent_id='other' WHERE session_key=?").run(key);
        }
        await dispatch(payload, 62, () => receipts.push(records()));
        subscription.retryPendingRestarts();
        const interruptedBoot = new RuntimePromptSubscription(subscription["options"]);
        interruptedBoot.recoverPendingRestarts();
        expect(interruptedBoot["pendingRestarts"].size).toBe(1);
        expect(records()).toEqual([]);
        expect(
          db.query("SELECT 1 FROM work_pause_inputs WHERE retained_pending_id=?").get(contact.pendingId!),
        ).toBeNull();
        expect(events).toEqual([]);
        expect(loadRestartTransfers()).toEqual([[epoch, key, { runId: run.id }, ...scope]]);
      } finally {
        db.exec("DROP TRIGGER fail_n6");
      }
      subscription.retryPendingRestarts();
      expect(receipts).toEqual([terminal, terminal]);
      expect(events).toEqual(["ack", "ack"]);
      expect(subscription["pendingRestarts"].size).toBe(0);
      expect(loadRestartTransfers()).toEqual([]);
      // A crash between commit and unlink leaves a pointer. Replay after the
      // original agent returns must still observe the same terminal receipt.
      if (loss === "reassigned") db.query("UPDATE sessions SET agent_id='main' WHERE session_key=?").run(key);
      saveRestartTransfer(identity);
      const boot = new RuntimePromptSubscription(subscription["options"]);
      boot.recoverPendingRestarts();
      boot.recoverPendingRestarts();
      expect(boot["pendingRestarts"].size).toBe(0);
      await dispatch(payload, 63);
      expect(events).toEqual(["ack", "ack", "ack"]);
      expect(records()).toEqual(terminal);
      if (loss === "reassigned") {
        expect(
          db
            .query(
              "SELECT retained_pending_id FROM work_pause_inputs WHERE retained_pending_id IS NOT NULL AND session_key=?",
            )
            .all(key),
        ).toEqual([{ retained_pending_id: contact.pendingId }]);
      }
      expect(loadRestartTransfers()).toEqual([]);
      expect(dbGetDaemonRestartPendingMessages(epoch, key)).toEqual(original);
      expect(db.query("SELECT 1 FROM work_pause_inputs WHERE state='waiting' AND session_key=?").get(key)).toBeNull();
    });
  }

  for (const mode of ["immediate", "failed write", "missing proof"] as const) {
    it("records a pruned execution on first paused delivery before ACK — " + mode, async () => {
      const { run, dispatch, wake, events, subscription, snapshot, contact, dispatcher } = await mixedContactWake(
        "pruned-first-" + mode.replaceAll(" ", "-"),
      );
      const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
      const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
      const { applyWorkControl } = await import("../runtime/work-pause.js");
      const { loadRestartTransfers, saveRestartTransfer } = await import("../runtime/restart-transfer-store.js");
      const db = getDb();
      const key = run.childSessionKey;
      const epoch = snapshot.restartEpoch;
      const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      expect(wake._automationChildRunId).toBe(run.id);
      dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
      const saved = dbGetDaemonRestartPendingMessages(epoch, key);
      const excluded = (saved as { pendingId: string }[]).find(
        (atom) => atom.pendingId !== contact.pendingId,
      )!.pendingId;
      const payload = {
        ...wake,
        _daemonRestartResume: { ...wake._daemonRestartResume!, excludePendingIds: [excluded] },
      };
      const pointer: ReturnType<typeof loadRestartTransfers>[number] = [
        epoch,
        key,
        { runId: run.id },
        "main",
        excluded,
      ];
      const identity = JSON.stringify([epoch, key, "main", excluded]);
      const records = () =>
        db
          .query(`SELECT state,admitted,json_extract(payload,'$.reason') AS reason,
        json_extract(payload,'$.runId') AS runId FROM work_pause_inputs
        WHERE session_key=? AND json_extract(payload,'$.restartTransfer')=?`)
          .all(key, identity);
      const terminal = [{ state: "recorded", admitted: 0, reason: "execution_gone", runId: run.id }];
      const seen: unknown[] = [];
      const observe = () => seen.push([db.inTransaction, records()]);
      await closeChildRun(run, null);
      applyWorkControl(key, "owner", "pause", "!pause");
      expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
      expect(getSession(key)).toBeTruthy();
      expect(dbListEligibleDaemonRestartSessionSnapshots({ restartEpoch: epoch })).toEqual([]);
      if (mode === "failed write")
        db.exec(`CREATE TEMP TRIGGER fail_first_loss BEFORE INSERT ON work_pause_inputs
          WHEN json_extract(NEW.payload,'$.restartTransfer') IS NOT NULL
          BEGIN SELECT RAISE(ABORT,'disk I/O error'); END`);
      if (mode === "missing proof")
        db.query(`UPDATE daemon_restart_session_snapshots
        SET metadata_json=json_remove(metadata_json,'$.automationChildRunId') WHERE restart_epoch=?`).run(epoch);
      try {
        await dispatch(payload, 101, observe);
        await dispatch(payload, 102, observe);
        if (mode !== "immediate") {
          subscription.retryPendingRestarts();
          const boot = new RuntimePromptSubscription(subscription["options"]);
          boot.recoverPendingRestarts();
          expect(boot["pendingRestarts"].size).toBe(1);
          expect(loadRestartTransfers()).toEqual([pointer]);
          expect(events).toEqual([]);
          expect(seen).toEqual([]);
          expect(records()).toEqual([]);
          expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
        }
      } finally {
        if (mode === "failed write") db.exec("DROP TRIGGER fail_first_loss");
        if (mode === "missing proof")
          db.query(
            `UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(metadata_json,'$.automationChildRunId',?) WHERE restart_epoch=?`,
          ).run(run.id, epoch);
      }
      subscription.retryPendingRestarts();
      expect(events).toEqual(["ack", "ack"]);
      expect(subscription["pendingRestarts"].size).toBe(0);
      expect(loadRestartTransfers()).toEqual([]);
      saveRestartTransfer(JSON.stringify(pointer));
      const recovered = new RuntimePromptSubscription(subscription["options"]);
      recovered.recoverPendingRestarts();
      expect(loadRestartTransfers()).toEqual([]);
      await dispatch(payload, 103, observe);
      expect(events).toEqual(["ack", "ack", "ack"]);
      expect(seen).toEqual([
        [false, terminal],
        [false, terminal],
        [false, terminal],
      ]);
      expect(records()).toEqual(terminal);
      expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
      expect(db.query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(key)).toEqual([
        { state: "recorded" },
      ]);
      expect(dbGetDaemonRestartPendingMessages(epoch, key)).toEqual(saved);
      expect(starts).not.toHaveBeenCalled();
    });
  }

  for (const failure of ["legacy snapshot", "failed write"] as const) {
    it("5039701130 retains the published execution across pruning after " + failure, async () => {
      const { run, snapshot, wake, dispatch, subscription, events, contact, dispatcher } = await mixedContactWake(
        "required-run-" + failure.replaceAll(" ", "-"),
      );
      const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
      const { applyWorkControl } = await import("../runtime/work-pause.js");
      const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
      const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
      const db = getDb();
      const key = run.childSessionKey;
      const epoch = snapshot.restartEpoch;
      const saved = dbGetDaemonRestartPendingMessages(epoch, key) as { pendingId: string }[];
      const excluded = saved.find((atom) => atom.pendingId !== contact.pendingId)!.pendingId;
      const payload = {
        ...wake,
        _daemonRestartResume: { ...wake._daemonRestartResume!, excludePendingIds: [excluded] },
      };
      const pointer: ReturnType<typeof loadRestartTransfers>[number] = [
        epoch,
        key,
        { runId: run.id },
        "main",
        excluded,
      ];
      const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      const legacy = () =>
        db
          .query(`UPDATE daemon_restart_session_snapshots
        SET metadata_json=json_remove(metadata_json,'$.automationChildRunId') WHERE restart_epoch=? AND session_key=?`)
          .run(epoch, key);
      const rows = () =>
        db
          .query(`SELECT state, json_extract(payload,'$.reason') AS reason,
        json_extract(payload,'$.runId') AS runId FROM work_pause_inputs WHERE session_key=?`)
          .all(key);
      const atAck: unknown[] = [];
      const observe = () => atAck.push([db.inTransaction, rows()]);
      dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
      const pause = applyWorkControl(key, "owner", "pause", "!pause");
      expect(getChildRun(run.id)?.status).toBe("open");
      if (failure === "legacy snapshot") legacy();
      else
        db.exec(`CREATE TEMP TRIGGER fail_live BEFORE INSERT ON work_pause_inputs
        WHEN NEW.state='waiting' BEGIN SELECT RAISE(ABORT,'disk I/O error'); END`);
      try {
        await dispatch(payload, 21, observe);
      } finally {
        db.exec("DROP TRIGGER IF EXISTS fail_live");
      }
      expect(events).toEqual([]);
      expect(rows()).toEqual([]);
      expect(loadRestartTransfers()).toEqual([pointer]);

      // A matching row on first intake is no longer available. Recovery must
      // not reinterpret the same contact as an ordinary unbound request.
      legacy();
      await closeChildRun(run, null);
      expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
      const boot = new RuntimePromptSubscription(subscription["options"]);
      boot.recoverPendingRestarts();
      expect(boot["pendingRestarts"].has(JSON.stringify(pointer))).toBe(true);
      applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
      await dispatch(payload, 22, observe);
      subscription.retryPendingRestarts();
      expect(events).toEqual([]);
      expect(rows()).toEqual([]);
      expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
      expect(loadRestartTransfers()).toEqual([pointer]);

      db.query(`UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(metadata_json,'$.automationChildRunId',?)
        WHERE restart_epoch=? AND session_key=?`).run(run.id, epoch, key);
      boot.retryPendingRestarts();
      subscription.retryPendingRestarts();
      await dispatch(payload, 23, observe);
      const refusal = [{ state: "recorded", reason: "execution_gone", runId: run.id }];
      expect(atAck).toEqual(Array(3).fill([false, refusal]));
      expect(events).toEqual(["ack", "ack", "ack"]);
      expect(loadRestartTransfers()).toEqual([]);
      expect(dbGetDaemonRestartPendingMessages(epoch, key)).toEqual(saved);
      expect(starts).not.toHaveBeenCalled();
    });
  }

  it("5039701140 keeps a foreign first delivery pending through retry and another execution's refusal", async () => {
    const { run, snapshot, dispatch, events, wake, subscription, dispatcher } = await mixedContactWake("foreign-first");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const { RuntimePromptSubscription } = await import("../runtime/prompt-subscription.js");
    const epoch = snapshot.restartEpoch;
    const key = run.childSessionKey;
    const db = getDb();
    const saved = dbGetDaemonRestartPendingMessages(epoch, key);
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const foreign = { ...wake, _automationChildRunId: "other-run" };
    const pointer: ReturnType<typeof loadRestartTransfers>[number] = [epoch, key, { runId: "other-run" }, "main"];
    const rows = () =>
      db
        .query(`SELECT state,json_extract(payload,'$.runId') AS id FROM work_pause_inputs WHERE session_key=?`)
        .all(key);
    dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
    await closeChildRun(run, null);
    expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
    applyWorkControl(key, "owner", "pause", "!pause");
    await dispatch(foreign, 31);
    await dispatch(foreign, 32);
    subscription.retryPendingRestarts();
    expect(events).toEqual([]);
    expect(rows()).toEqual([]);
    expect(loadRestartTransfers()).toEqual([pointer]);
    expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
    await dispatch(wake, 33);
    expect(events).toEqual(["ack"]);
    const boot = new RuntimePromptSubscription(subscription["options"]);
    boot.recoverPendingRestarts();
    subscription.retryPendingRestarts();
    expect(boot["pendingRestarts"].has(JSON.stringify(pointer))).toBe(true);
    expect(loadRestartTransfers()).toEqual([pointer]);
    expect(events).toEqual(["ack"]);
    expect(rows()).toEqual([{ state: "recorded", id: run.id }]);
    expect(dbGetDaemonRestartPendingMessages(epoch, key)).toEqual(saved);
    expect(starts).not.toHaveBeenCalled();
  });

  it("recovers the original contact if missing execution evidence returns before reconciliation", async () => {
    const { run, dispatch, wake, events, subscription, snapshot, contact } = await mixedContactWake("first-transient");
    const { getDb } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const key = run.childSessionKey;
    const db = getDb();
    await closeChildRun(run, null);
    applyWorkControl(key, "owner", "pause", "!pause");
    // Make both sources temporarily inconclusive. Neither the publication
    // nor an absent row can substitute for the original execution proof.
    db.exec("CREATE TEMP TABLE saved_execution AS SELECT * FROM automation_child_runs");
    db.query("DELETE FROM automation_child_runs WHERE id=?").run(run.id);
    db.query(
      `UPDATE daemon_restart_session_snapshots SET metadata_json=json_remove(metadata_json,'$.automationChildRunId') WHERE restart_epoch=?`,
    ).run(snapshot.restartEpoch);
    await dispatch(wake, 501);
    subscription.recoverPendingRestarts();
    expect(events).toEqual([]);
    expect(loadRestartTransfers()).toEqual([[snapshot.restartEpoch, key, { runId: run.id }, "main"]]);
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
    // An unrelated snapshot cannot settle the missing execution by key.
    db.query(
      `UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(metadata_json,'$.automationChildRunId',?) WHERE restart_epoch=?`,
    ).run("other-run", snapshot.restartEpoch);
    subscription.retryPendingRestarts();
    expect(events).toEqual([]);
    expect(loadRestartTransfers()).toEqual([[snapshot.restartEpoch, key, { runId: run.id }, "main"]]);
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
    db.exec("INSERT INTO automation_child_runs SELECT * FROM saved_execution");
    db.query(
      `UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(metadata_json,'$.automationChildRunId',?) WHERE restart_epoch=?`,
    ).run(run.id, snapshot.restartEpoch);
    subscription.retryPendingRestarts();
    await dispatch(wake, 502);
    expect(events).toEqual(["ack", "ack"]);
    expect(loadRestartTransfers()).toEqual([]);
    expect(
      db
        .query(`SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id FROM work_pause_inputs
      WHERE session_key=? AND state='waiting'`)
        .all(key),
    ).toEqual([{ id: contact.pendingId }]);
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE receipt LIKE 'restart-refusal:%'").get()).toBeNull();
  });

  it("COR-N3 refuses a contradictory ordinary wake without consuming the original input", async () => {
    const { run, snapshot, subscription, dispatch, events, wake, contact, dispatcher } = await mixedContactWake(
      "ordinary-owner",
      false,
      [1],
      true,
      false,
      { ordinary: true },
    );
    const { getDb, dbRestartHeldInputClaimed } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const key = run.childSessionKey;
    const epoch = snapshot.restartEpoch;
    expect(getChildRun(run.id)).toBeFalsy();
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const saved = dbGetDaemonRestartPendingMessages(epoch, key);
    const claimed = () => dbRestartHeldInputClaimed({ epoch, key, id: contact.pendingId! });
    const rows = () => getDb().query("SELECT state,payload FROM work_pause_inputs WHERE session_key=?").all(key);
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    const wrong = {
      ...wake,
      prompt: "private envelope",
      _agentId: "other",
      _daemonRestartResume: { ...wake._daemonRestartResume!, destinationAgentId: "main" },
    };
    await dispatch(wrong);
    const { logger } = await import("../utils/logger.js");
    const warn = spyOn(logger, "warn").mockImplementation(() => {});
    await dispatch(
      {
        ...wrong,
        _daemonRestartResume: { ...wrong._daemonRestartResume, destinationAgentId: "other", reservationOwner: "other" },
      },
      2,
    );
    expect(warn).toHaveBeenCalledWith("Paused restart rejected", { reason: "destination_mismatch" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private envelope");
    warn.mockRestore();
    expect(events).toEqual(["nak", "nak"]);
    expect(rows()).toEqual([]);
    expect(claimed()).toBeFalse();
    expect(dbGetDaemonRestartPendingMessages(epoch, key)).toEqual(saved);
    await dispatch(wake, 3);
    expect(events).toEqual(["nak", "nak", "ack"]);
    expect(claimed()).toBeTrue();
    expect(JSON.stringify(rows())).not.toContain("private envelope");
    expect(starts).not.toHaveBeenCalled();
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    await subscription["drainReleased"]();
    await subscription["drainReleased"]();
    const { buildSessionSurfaceHint } = await import("../runtime/session-surface-hint.js");
    const expected = `${buildSessionSurfaceHint(person)}\nsaved contact`;
    expect(starts.mock.calls.map((call) => call[1].prompt)).toEqual([expected]);
  });

  it("retains an initially unverified visible wake across recovery until proof arrives", async () => {
    const { run, snapshot, subscription, dispatch, events, wake, contact } = await mixedContactWake("initial-unknown");
    const { getDb, dbMarkDaemonRestartResumeDelivered } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const key = run.childSessionKey;
    const epoch = snapshot.restartEpoch;
    const db = getDb();
    dbMarkDaemonRestartResumeDelivered({ restartEpoch: epoch, sessionKey: key, deliveryKind: "resume" });
    db.query(
      `UPDATE daemon_restart_session_snapshots SET metadata_json=json_remove(metadata_json,'$.automationChildRunId') WHERE restart_epoch=?`,
    ).run(epoch);
    applyWorkControl(key, "owner", "pause", "!pause");
    const legacy = { ...wake, _automationChildRunId: undefined };
    await dispatch(legacy);
    await dispatch(legacy, 2);
    subscription.recoverPendingRestarts();
    expect(loadRestartTransfers()).toEqual([[epoch, key, "main"]]);
    expect(events).toEqual([]);
    expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
    db.query(
      `UPDATE daemon_restart_session_snapshots SET metadata_json=json_set(metadata_json,'$.automationChildRunId',?) WHERE restart_epoch=?`,
    ).run(run.id, epoch);
    subscription.retryPendingRestarts();
    expect(events).toEqual(["ack", "ack"]);
    expect(loadRestartTransfers()).toEqual([]);
    expect(
      db
        .query(
          `SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id FROM work_pause_inputs WHERE state='waiting'`,
        )
        .all(),
    ).toEqual([{ id: contact.pendingId }]);
  });

  it("transfers the open headless request with its execution fence before ACK", async () => {
    const { run, dispatch, events, dispatcher, subscription } = await mixedContactWake(
      "open-headless",
      false,
      [1],
      false,
      false,
      { headless: true, includeProducerInput: true },
    );
    const { getDb } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const key = run.childSessionKey;
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    await dispatch();
    await dispatch();
    expect(events).toEqual(["ack", "ack"]);
    expect(
      getDb()
        .query(
          `SELECT json_extract(payload,'$._automationChildRunId') AS id FROM work_pause_inputs WHERE state='waiting'`,
        )
        .all(),
    ).toEqual([{ id: run.id }]);
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    await subscription["drainReleased"]();
    expect(starts.mock.calls.map((call) => call[1].prompt)).toEqual(["producer input"]);
  });

  it("releases both folded contacts against their own original receipts exactly once", async () => {
    const { run, dispatch, events, contact, newer, snapshot, dispatcher } = await mixedContactWake(
      "folded-release",
      false,
      [1],
      true,
      false,
      { fold: true },
    );
    const { applyWorkControl, drainReleasedWork } = await import("../runtime/work-pause.js");
    const { matchesReleasedContact, commitRestartContacts, restartContactConsumed, bindRestartContact } = await import(
      "../automation/run-admission.js"
    );
    const types = await import("../runtime/message-types.js");
    const key = run.childSessionKey;
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    await dispatch();
    await dispatch();
    expect(events).toEqual(["ack", "ack"]);
    const released: ReturnType<typeof jobNotice>[] = [];
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    const drain = () =>
      drainReleasedWork(async (name, prompt) => {
        await dispatcher.handlePrompt(name, prompt);
        released.push(createQueuedRuntimeUserMessage(prompt));
      });
    await drain();
    expect(released.map((m) => m[types.restartContact]?.pendingId)).toEqual([contact.pendingId, newer.pendingId]);
    expect(starts).toHaveBeenCalledTimes(2);
    const first = released[0]!.launchPrompt!;
    expect(
      matchesReleasedContact(key, {
        ...first,
        [types.restartContact]: released[0]![types.restartContact],
        source: { ...person, contactId: "other" },
      }),
    ).toBeFalse();
    expect(
      matchesReleasedContact(key, {
        ...first,
        [types.restartContact]: released[0]![types.restartContact],
        taskBarrierTaskId: "other",
      }),
    ).toBeFalse();
    commitRestartContacts(released, key);
    await drain();
    expect(released).toHaveLength(2);
    for (const part of [contact, newer]) {
      bindRestartContact(part, key, snapshot.restartEpoch);
      expect(restartContactConsumed(part, key)).toBeTrue();
    }
  });

  it("COR-N6 keeps uncertainty pending without blocking a verified group", async () => {
    const { run, snapshot, subscription, dispatch, events, wake } = await mixedContactWake("n6-progress");
    const { saveRestartTransfer, loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const key = run.childSessionKey;
    applyWorkControl(key, "owner", "pause", "!pause");
    const unknown: [string, string, string] = ["no-snapshot", key, "main"];
    saveRestartTransfer(JSON.stringify(unknown));
    subscription.recoverPendingRestarts();
    const unresolved = {
      ...wake,
      _automationChildRunId: undefined,
      _daemonRestartResume: { ...wake._daemonRestartResume!, restartEpoch: unknown[0] },
    };
    for (let seq = 1; seq <= 70; seq++) await dispatch(unresolved, seq);
    const group = subscription["pendingRestarts"].get(JSON.stringify(unknown));
    expect(group?.deliveries.size).toBe(64);
    // A legacy pointer for the same epoch must never absorb the bound delivery.
    const bound: ReturnType<typeof loadRestartTransfers>[number] = [unknown[0], key, { runId: run.id }, "main"];
    await dispatch({ ...unresolved, _automationChildRunId: run.id }, 71);
    expect(subscription["pendingRestarts"].get(JSON.stringify(bound))?.deliveries.size).toBe(1);
    saveRestartTransfer(JSON.stringify([snapshot.restartEpoch, key, "main"]));
    subscription.recoverPendingRestarts();
    expect(events).toEqual([]);
    expect(loadRestartTransfers()).toEqual([unknown, bound]);
    expect(subscription["pendingRestarts"].size).toBe(2);
    expect(getDb().query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeTruthy();
  });

  it("C-N13 keeps an incomplete queue owner pending until the binding is verified", async () => {
    const { run, snapshot, subscription, dispatch, events, contact } = await mixedContactWake("n13-binding");
    const { getDb } = await import("../router/router-db.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const db = getDb();
    const key = run.childSessionKey;
    const epoch = snapshot.restartEpoch;
    await closeChildRun(run, null);
    applyWorkControl(key, "owner", "pause", "!pause");
    db.exec(`CREATE TEMP TRIGGER fail_n13 BEFORE INSERT ON work_pause_inputs
      WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    try {
      await dispatch();
    } finally {
      db.exec("DROP TRIGGER fail_n13");
    }
    const setOwner = db.query(`UPDATE daemon_restart_session_snapshots
      SET metadata_json=json_set(metadata_json,'$.queueOwner',json(?)) WHERE restart_epoch=? AND session_key=?`);
    const claim = () =>
      db.query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?").get(epoch, key);
    const partial = { sessionKey: key, createdAt: getSession(key)!.createdAt, agentId: "main" };
    setOwner.run(JSON.stringify(partial), epoch, key);
    subscription.retryPendingRestarts();
    subscription.recoverPendingRestarts();
    expect(events).toEqual([]);
    expect(claim()).toBeNull();
    expect(loadRestartTransfers()).toEqual([[epoch, key, { runId: run.id }, "main"]]);
    expect(db.query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
    setOwner.run(JSON.stringify({ ...partial, executorId: "main" }), epoch, key);
    subscription.retryPendingRestarts();
    expect(events).toEqual(["ack"]);
    expect(claim()).toBeTruthy();
    expect(loadRestartTransfers()).toEqual([]);
    expect(
      db
        .query(`SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id
      FROM work_pause_inputs WHERE session_key=? AND state='waiting'`)
        .all(key),
    ).toEqual([{ id: contact.pendingId }]);
  });

  it("keeps unverified transfer pointers through repeated recovery until a proven transfer settles them", async () => {
    const { run, snapshot, subscription } = await mixedContactWake("unverified-retry");
    const { saveRestartTransfer, loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const key = run.childSessionKey;
    applyWorkControl(key, "owner", "pause", "!pause");
    const pair: [string, string] = [snapshot.restartEpoch, key];
    const wrong: [string, string, string] = [...pair, "other"];
    saveRestartTransfer(JSON.stringify(pair));
    saveRestartTransfer(JSON.stringify(wrong));
    subscription.recoverPendingRestarts();
    subscription.retryPendingRestarts();
    expect(loadRestartTransfers()).toEqual([pair, wrong]);
    expect(getDb().query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
    expect(getDb().query("SELECT 1 FROM work_pause_inputs WHERE session_key=?").get(key)).toBeNull();
    saveRestartTransfer(JSON.stringify([...pair, "main"]));
    subscription.recoverPendingRestarts();
    subscription.retryPendingRestarts();
    expect(loadRestartTransfers()).toEqual([]);
    expect(getDb().query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).not.toBeNull();
    expect(
      getDb().query("SELECT 1 FROM work_pause_inputs WHERE session_key=? AND state='waiting'").all(key),
    ).toHaveLength(1);
  });

  it("rolls back bootstrap delivery with a held claim and only confirms on a successful pull", async () => {
    const { run, name, snapshot, contact } = await mixedContactWake("atomic-held-yield");
    const { getDb, dbRestartHeldInputClaimed } = await import("../router/router-db.js");
    const { bootstrapBinding } = await import("../runtime/message-types.js");
    const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
    const { upsertLocalInboxItem } = await import("../inbox/local-db.js");
    const { restartInputReceipt } = await import("../runtime/start-admission-inbox.js");
    const key = run.childSessionKey;
    const root = upsertLocalInboxItem({ sourceDomain: "system", sourceType: "test", sourceId: key, dedupeKey: key })
      .item.id;
    const claim = { epoch: snapshot.restartEpoch, key, id: contact.pendingId!, committed: false };
    const receipt = restartInputReceipt(root, key, claim.epoch, claim.id);
    const confirmed = mock(() => {});
    const queued = createQueuedRuntimeUserMessage({
      prompt: "restored input",
      [bootstrapBinding]: {
        original: { prompt: "restored input" },
        dependency: root,
        onRestartYield: () => {
          receipt.commit();
          return confirmed;
        },
      },
    });
    queued.pendingId = claim.id;
    queued.restartReceipt = claim;
    const pull = () =>
      createRuntimeMessageGenerator({
        sessionName: name,
        session: busyRunSession({ sessionKey: key, pendingMessages: [queued], turnActive: false }),
        stashedMessages: new Map(),
        traceTurnStart: async () => undefined,
      });
    for (const table of [
      "UPDATE OF metadata_json ON daemon_restart_session_snapshots",
      "INSERT ON inbox_item_events",
    ]) {
      getDb().exec(
        `CREATE TEMP TRIGGER abort_handoff BEFORE ${table} BEGIN SELECT RAISE(ABORT, 'synthetic yield failed'); END`,
      );
      try {
        await expect(pull().next()).rejects.toThrow("synthetic yield failed");
      } finally {
        getDb().exec("DROP TRIGGER abort_handoff");
      }
      expect(dbRestartHeldInputClaimed(claim)).toBe(false);
      expect(receipt.delivered()).toBe(false);
      expect(confirmed).not.toHaveBeenCalled();
      expect(claim.committed).toBe(false);
    }
    const generator = pull();
    expect((await generator.next()).done).toBe(false);
    expect(receipt.delivered()).toBe(true);
    expect(dbRestartHeldInputClaimed(claim)).toBe(true);
    expect(confirmed).toHaveBeenCalledTimes(1);
    await generator.return(undefined);
  });

  it("planned restart keeps the excluded input out of a paused transfer through retry and ACK", async () => {
    const { run, wake, dispatch, events, contact, dispatcher, subscription, snapshot } = await mixedContactWake(
      "planned-paused-retry",
      false,
      [],
      true,
      false,
      { includeProducerInput: true },
    );
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    const key = run.childSessionKey;
    const db = getDb();
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    const inputs = dbGetDaemonRestartPendingMessages(snapshot.restartEpoch, key) as ReturnType<typeof jobNotice>[];
    const excluded = inputs.find((atom) => atom.launchPrompt?.prompt === "producer input")!.pendingId!;
    const restart = { ...wake._daemonRestartResume!, updateCohortIds: [], excludePendingIds: [excluded] };
    expect(restart.destinationAgentId).toBe("main");
    await closeChildRun(run, null);
    applyWorkControl(key, "owner", "pause", "!pause");
    await dispatch(
      { ...wake, _agentId: "main", _daemonRestartResume: { ...restart, destinationAgentId: "other" } },
      11,
    );
    await dispatch({ ...wake, _daemonRestartResume: { ...restart, reservationOwner: "other" } }, 12);
    expect(db.query("SELECT 1 FROM work_pause_snapshots WHERE session_key=?").get(key)).toBeNull();
    expect(events).toEqual(["nak", "nak"]);
    db.exec(`CREATE TEMP TRIGGER fail_planned BEFORE INSERT ON work_pause_inputs
      WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);
    try {
      await dispatch({ ...wake, _daemonRestartResume: restart });
    } finally {
      db.exec("DROP TRIGGER fail_planned");
    }
    expect(events).toEqual(["nak", "nak"]);
    expect(loadRestartTransfers()).toContainEqual([snapshot.restartEpoch, key, { runId: run.id }, "main", excluded]);
    subscription.retryPendingRestarts();
    expect(events).toEqual(["nak", "nak", "ack"]);
    expect(loadRestartTransfers()).toEqual([]);
    expect(
      db
        .query(`SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id
      FROM work_pause_inputs WHERE session_key=? AND state='waiting'`)
        .all(key),
    ).toEqual([{ id: contact.pendingId }]);
    expect(starts).not.toHaveBeenCalled();
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  it("B5 verifies the paused wake and retries a failed transfer before acknowledging", async () => {
    const { run, wake, dispatch, events, contact, dispatcher, subscription } = await mixedContactWake("paused-retry");
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const key = run.childSessionKey;
    const restart = wake._daemonRestartResume!;
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    applyWorkControl(key, "owner", "pause", "!pause");
    const db = getDb();
    const pending = () =>
      db
        .query(
          "SELECT json_extract(payload,'$.savedRestartContact.pendingId') AS id FROM work_pause_inputs WHERE session_key=? AND state='waiting'",
        )
        .all(key);
    const claimed = () =>
      db
        .query("SELECT 1 AS claimed FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
        .get(restart.restartEpoch, key);
    await dispatch({ ...wake, _daemonRestartResume: { ...restart, noticeOnly: true } }, 11);
    await dispatch({ ...wake, _daemonRestartResume: { ...restart, sessionKey: key + "-other" } }, 12);
    await dispatch({ ...wake, _automationChildRunId: run.id + "-other" }, 13);
    expect(events).toEqual(["ack", "ack"]);
    expect(claimed()).toBeNull();
    expect(pending()).toEqual([]);
    db.exec(`CREATE TEMP TRIGGER fail_pause BEFORE INSERT ON work_pause_inputs
      WHEN json_extract(NEW.payload,'$.savedRestartContact') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'paused transfer failed'); END`);
    try {
      await dispatch();
    } finally {
      db.exec("DROP TRIGGER fail_pause");
    }
    expect(events).toEqual(["ack", "ack"]);
    expect(claimed()).toBeNull();
    expect(pending()).toEqual([]);
    await closeChildRun(run, null);
    // The subscription retains the original delivery across a storage failure.
    subscription.retryPendingRestarts();
    expect(events).toEqual(["ack", "ack", "ack"]);
    expect(claimed()).toEqual({ claimed: 1 });
    expect(pending()).toEqual([{ id: contact.pendingId }]);
    await dispatch();
    await dispatch(wake, 2);
    // A committed claim belongs to the matching wake only.
    subscription.retryPendingRestarts();
    await dispatch({ ...wake, _automationChildRunId: run.id + "-other" }, 14);
    subscription.recoverPendingRestarts();
    const { loadRestartTransfers } = await import("../runtime/restart-transfer-store.js");
    expect(loadRestartTransfers()).toEqual([[restart.restartEpoch, key, { runId: run.id + "-other" }, "main"]]);
    expect(events).toHaveLength(5);
    expect(events.every((event) => event === "ack")).toBe(true);
    expect(claimed()).toEqual({ claimed: 1 });
    expect(pending()).toEqual([{ id: contact.pendingId }]);
    expect(starts).not.toHaveBeenCalled();
  });

  for (const reason of ["unverified", "other execution", "headless", "empty"] as const) {
    it("N1 leaves a paused snapshot unclaimed when " + reason, async () => {
      const epoch = "paused-" + reason.replaceAll(" ", "-");
      const run = fixture(epoch, reason !== "headless");
      const key = run.childSessionKey;
      const { applyWorkControl, holdPausedInput } = await import("../runtime/work-pause.js");
      const { getDb } = await import("../router/router-db.js");
      const now = Date.now();
      dbUpsertDaemonRestartEpoch({ restartEpoch: epoch, reason: "supervised_restart", createdAt: now });
      // Even a continuation flag cannot override an explicit execution mismatch.
      const metadata =
        reason === "unverified"
          ? {}
          : reason === "other execution"
            ? { automationChildRunId: run.id + "-other", humanContinuation: true }
            : { automationChildRunId: run.id };
      dbRecordDaemonRestartSessionSnapshot({
        restartEpoch: epoch,
        sessionKey: key,
        sessionName: run.childSessionName,
        activity: "queued",
        nonIdle: true,
        lastActivityAt: now,
        stoppedAt: now,
        metadata,
        pendingMessages:
          reason === "empty" ? [] : [createQueuedRuntimeUserMessage({ prompt: "saved contact", source: person })],
      });
      await closeChildRun(run, null);
      const wake = buildDaemonRestartResumePrompt({
        sessionKey: key,
        restartEpoch: epoch,
        reason: "supervised_restart",
        mode: "pending_only",
      });
      applyWorkControl(key, "owner", "pause", "!pause");
      wake._daemonRestartResume!.destinationAgentId = "main";
      if (reason === "unverified") {
        const { PendingRestartTransfer } = await import("../runtime/work-pause.js");
        expect(() => holdPausedInput(key, wake)).toThrow(PendingRestartTransfer);
        expect(getDb().query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(key)).toEqual([]);
      } else expect(holdPausedInput(key, wake)).toBe(true);
      // Checking the claim itself also catches a transfer of an empty snapshot.
      expect(
        getDb().query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?").get(epoch, key),
      ).toBeNull();
      if (reason !== "unverified")
        expect(getDb().query("SELECT state FROM work_pause_inputs WHERE session_key=?").all(key)).toEqual([
          { state: "recorded" },
        ]);
    });
  }

  it("N2 drains a producer-only snapshot without a turn when the run closes in transit", async () => {
    const { run, dispatcher, dispatch, subscription, events, snapshot, ids } = await mixedContactWake(
      "paused-producer-only",
      false,
      [],
      false,
      false,
      { includeProducerInput: true },
    );
    const { applyWorkControl } = await import("../runtime/work-pause.js");
    const { getDb } = await import("../router/router-db.js");
    const key = run.childSessionKey;
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    expect(snapshot.pendingMessageCount).toBe(2);
    await closeChildRun(run, null);
    expect((await deliver(snapshot, dispatcher)).status).toBe("skipped_closed_run");
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    await dispatch();
    const rows = () =>
      getDb()
        .query(
          `SELECT state, CASE WHEN json_extract(payload,'$._daemonRestartResume') IS NOT NULL THEN 'wake'
            ELSE json_extract(payload,'$.prompt') END AS kind
            FROM work_pause_inputs WHERE session_key=? ORDER BY kind`,
        )
        .all(key);
    // Both notices terminate on hold. The ordinary input must reach admission at release.
    expect(rows()).toEqual([
      { state: "recorded", kind: "obsolete job" },
      { state: "waiting", kind: "producer input" },
      { state: "recorded", kind: "wake" },
    ]);
    const intake = spyOn(dispatcher, "handlePrompt");
    intake.mockClear();
    expect(applyWorkControl(key, "owner", "resume", "!resume " + pause.id).resumed).toBe(true);
    const drain = () => (subscription as unknown as { drainReleased(): Promise<void> }).drainReleased();
    await drain();
    const released = rows();
    expect(released).toEqual([
      { state: "recorded", kind: "obsolete job" },
      { state: expect.stringMatching(/^(accepted|recorded)$/), kind: "producer input" },
      { state: "recorded", kind: "wake" },
    ]);
    await dispatch();
    await drain();
    expect(events).toEqual(["ack", "ack"]);
    expect(rows()).toEqual(released);
    expect(intake).toHaveBeenCalledTimes(1);
    expect(intake.mock.calls[0]![1]).toMatchObject({ prompt: "producer input", _automationChildRunId: run.id });
    expect(starts).not.toHaveBeenCalled();
    expect(ids()).toEqual([]);
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  it("records a refused release without accepting it or consuming the original contact", async () => {
    const { run, dispatcher, dispatch, contact, snapshot } = await mixedContactWake(
      "changed-task",
      false,
      [1],
      true,
      true,
    );
    const { applyWorkControl, drainReleasedWork } = await import("../runtime/work-pause.js");
    const { bindRestartContact, restartContactConsumed } = await import("../automation/run-admission.js");
    const { getDb } = await import("../router/router-db.js");
    const key = run.childSessionKey;
    const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    await closeChildRun(run, null);
    await dispatch();
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    dispatcher.stopPausedWork([key]);
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    starts.mockClear();
    let attempts = 0;
    const release = () =>
      drainReleasedWork(async (name, prompt) => {
        attempts++;
        await dispatcher.handlePrompt(name, {
          ...prompt,
          taskBarrierTaskId: "other-task",
          _inheritedTaskBarrierTaskId: "other-task",
        });
      });
    await release();
    await release();
    expect(attempts).toBe(1);
    expect(starts).not.toHaveBeenCalled();
    expect(
      getDb()
        .query(
          "SELECT state FROM work_pause_inputs WHERE session_key=? AND json_extract(payload,'$.savedRestartContact.pendingId')=?",
        )
        .all(key, contact.pendingId!),
    ).toEqual([{ state: "recorded" }]);
    bindRestartContact(contact, key, snapshot.restartEpoch);
    expect(restartContactConsumed(contact, key)).toBe(false);
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  for (const mode of ["debounce", "no-agent", "removed"] as const) {
    it("settles released contacts through the subscription with " + mode, async () => {
      const { run, dispatcher, name, contact, dispatch, subscription, snapshot } = await mixedContactWake(
        "release-" + mode,
        false,
        [1],
        true,
        true,
      );
      const { applyWorkControl } = await import("../runtime/work-pause.js");
      const { getDb } = await import("../router/router-db.js");
      const { bindRestartContact, restartContactConsumed } = await import("../automation/run-admission.js");
      const key = run.childSessionKey;
      const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      await closeChildRun(run, null);
      await dispatch();
      const pause = applyWorkControl(key, "owner", "pause", "!pause");
      dispatcher.stopPausedWork([key]);
      starts.mockClear();
      const config = configStore.getConfig();
      const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
      if (mode === "debounce") {
        dispatcher.streamingSessions.set(name, live);
        spyOn(configStore, "getConfig").mockReturnValue({
          ...config,
          agents: { ...config.agents, main: { ...config.agents.main, debounceMs: 60000, groupDebounceMs: 60000 } },
        } as never);
      } else if (mode === "removed") {
        spyOn(planning, "planRuntimeModelBrokerRoute").mockImplementationOnce(async () => {
          getDb().query("DELETE FROM automation_child_runs WHERE id=?").run(run.id);
          return undefined;
        });
      } else {
        spyOn(configStore, "getConfig").mockReturnValue({ ...config, agents: {}, defaultAgent: "missing" });
      }
      const lane = subscription as unknown as { drainReleased(): Promise<void> };
      applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
      await lane.drainReleased();
      await lane.drainReleased();
      const timer = dispatcher.debounceStates.get(name);
      if (timer) clearTimeout(timer.timer);
      expect(timer).toBeUndefined();
      expect(starts).not.toHaveBeenCalled();
      expect(live.pendingMessages.map((m) => m.pendingId)).toEqual(mode === "debounce" ? [contact.pendingId] : []);
      const held = () =>
        getDb()
          .query(
            "SELECT state FROM work_pause_inputs WHERE session_key=? AND json_extract(payload,'$.savedRestartContact.pendingId')=?",
          )
          .all(key, contact.pendingId!);
      if (mode === "no-agent") {
        expect(held()).toEqual([{ state: "waiting" }]);
        spyOn(configStore, "getConfig").mockReturnValue(config);
        dispatcher.streamingSessions.set(name, live);
        await lane.drainReleased();
        await lane.drainReleased();
        expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([contact.pendingId]);
        expect(starts).not.toHaveBeenCalled();
      }
      expect(held()).toEqual([{ state: mode === "removed" ? "recorded" : "accepted" }]);
      bindRestartContact(contact, key, snapshot.restartEpoch);
      if (mode === "removed") {
        expect(getChildRun(run.id)?.status).toBeUndefined();
        const { commitRestartContacts } = await import("../automation/run-admission.js");
        expect(() => commitRestartContacts([contact], key)).toThrow("no longer available");
      } else {
        expect(restartContactConsumed(contact, key)).toBe(false);
        expect(getChildRun(run.id)?.status).toBe("closed");
      }
    });
  }

  it("does not trust a serialized pause binding on either side of transport admission", async () => {
    const run = fixture("pause-wire", true);
    await closeChildRun(run, null);
    const key = run.childSessionKey;
    const { dispatcher, starts } = observeStarts();
    const { applyWorkControl, holdPausedInput, drainReleasedWork } = await import("../runtime/work-pause.js");
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    for (const admitted of [false, true]) {
      const wire = {
        prompt: "external-" + admitted,
        source: person,
        taskBarrierTaskId: "bound-task",
        _inheritedTaskBarrierTaskId: "bound-task",
        savedRestartContact: { epoch: "external", pendingId: "wire-id" },
        savedInheritedContact: {
          key,
          runId: run.id,
          contactId: person.contactId,
          taskId: "bound-task",
          pendingId: "wire-id",
        },
      };
      expect(holdPausedInput(key, wire, { admitted })).toBe(true);
    }
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    let attempts = 0;
    await drainReleasedWork(async (target, prompt) => {
      attempts++;
      await dispatcher.handlePrompt(target, prompt);
    });
    // Both serialized claims are now refused at the ledger, before intake.
    expect(attempts).toBe(0);
    const { getDb } = await import("../router/router-db.js");
    expect(getDb().query("SELECT state,inherited_run_id FROM work_pause_inputs WHERE session_key=?").all(key)).toEqual([
      { state: "recorded", inherited_run_id: null },
      { state: "recorded", inherited_run_id: null },
    ]);
    expect(starts).not.toHaveBeenCalled();
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  it("rejects explicit tasks and wire claims of inherited contact status after close", async () => {
    const run = fixture("wire-inheritance", true);
    await closeChildRun(run, null);
    const { dispatcher, starts } = observeStarts();
    for (const claimed of [undefined, "bound-task"]) {
      const wire = {
        prompt: "external",
        source: person,
        taskBarrierTaskId: "bound-task",
        _inheritedTaskBarrierTaskId: claimed,
        savedRestartContact: { epoch: "wire", pendingId: "wire-id" },
      };
      await dispatcher.handlePrompt(run.childSessionName, wire);
    }
    expect(starts).not.toHaveBeenCalled();
    expect(getChildRun(run.id)?.status).toBe("closed");
  });

  it("seals a released receipt consumed during trace and delivers the fresh neighbor once", async () => {
    const { run, dispatcher, name, dispatch, contact } = await mixedContactWake("concurrent-receipt");
    const key = run.childSessionKey;
    spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    await closeChildRun(run, null);
    await dispatch();
    const messageTypes = await import("../runtime/message-types.js");
    const { commitRestartContacts } = await import("../automation/run-admission.js");
    const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
    const { applyWorkControl, holdPausedAtom, drainReleasedWork } = await import("../runtime/work-pause.js");
    const pause = applyWorkControl(key, "owner", "pause", "!pause");
    expect(holdPausedAtom(key, dispatcher.stashedMessages.get(name)![0]!)).toBe(true);
    dispatcher.stashedMessages.clear();
    applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
    const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
    await drainReleasedWork(async (_, prompt) => {
      live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
    });
    const first = live.pendingMessages[0]!;
    expect(first.pendingId).toBe(contact.pendingId);
    expect(first.launchPrompt?.[messageTypes.restartContact]).toBeDefined();
    const fresh = createQueuedRuntimeUserMessage({
      prompt: "fresh neighbor",
      source: person,
      deliveryBarrier: "after_response",
    });
    live.pendingMessages.push(fresh);
    const reasons: string[] = [];
    let traces = 0;
    const generator = createRuntimeMessageGenerator({
      session: live,
      sessionName: name,
      stashedMessages: dispatcher.stashedMessages,
      traceTurnStart: async ({ deliverableMessages }) => {
        if (++traces > 1) return undefined;
        expect(deliverableMessages.map((m) => m.pendingId)).toEqual([contact.pendingId, fresh.pendingId]);
        commitRestartContacts(
          [{ ...first, [messageTypes.restartContact]: { ...first[messageTypes.restartContact]! } }],
          key,
        );
        return {
          turnId: "racing",
          startedAt: Date.now(),
          userPromptSha256: "user",
          systemPromptSha256: "system",
          requestBlobSha256: "request",
          crashRecoveryAttemptId: "racing-attempt",
        };
      },
      onBootstrapCancelled: async (_, reason) => {
        reasons.push(reason);
      },
    });
    const next = await generator.next();
    expect(reasons).toEqual(["restart_input_already_delivered"]);
    expect(traces).toBe(2);
    expect(JSON.stringify(next.value)).toContain("fresh neighbor");
    expect(JSON.stringify(next.value)).not.toContain("saved contact");
    expect(live.currentTurnPendingIds).toEqual([fresh.pendingId!]);
    live.done = true;
    live.onTurnComplete?.();
    await generator.next();
    expect(live.pendingMessages).toEqual([]);
  });

  it("transfers a bound note and saves its history once across claim and transfer failures", async () => {
    const { run, dispatcher, name, dispatch, contact } = await mixedContactWake("atomic-bound-note");
    const key = run.childSessionKey;
    spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    await closeChildRun(run, null);
    await dispatch();
    const { getDb } = await import("../router/router-db.js");
    const { restartContactConsumed } = await import("../automation/run-admission.js");
    const { upsertLocalInboxItem, listLocalInboxEvents } = await import("../inbox/local-db.js");
    const { holdBootstrapNote } = await import("../runtime/start-admission-inbox.js");
    const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
    const root = upsertLocalInboxItem({ sourceDomain: "system", sourceType: "test", sourceId: key, dedupeKey: key })
      .item.id;
    holdBootstrapNote(root, "note-id");
    const noteEvents = () =>
      listLocalInboxEvents(root)
        .filter((e) => e.eventType === "bootstrap_notes_waiting")
        .map((e) => e.payload.ids);
    const queued = dispatcher.stashedMessages.get(name)![0]!;
    dispatcher.stashedMessages.clear();
    queued.boundNotes = [{ prompt: "bound note", inboxId: "note-id", rootReceipt: root }];
    const history = spyOn(await import("../db.js"), "saveMessage").mockReturnValue(true);
    const pull = () => {
      const session = busyRunSession({ sessionKey: key, pendingMessages: [queued], turnActive: false });
      const generator = createRuntimeMessageGenerator({
        sessionName: name,
        session,
        stashedMessages: dispatcher.stashedMessages,
        traceTurnStart: async () => undefined,
      });
      return { session, generator };
    };
    for (const table of [
      "UPDATE OF metadata_json ON daemon_restart_session_snapshots",
      "INSERT ON inbox_item_events",
    ]) {
      getDb().exec(
        `CREATE TEMP TRIGGER fail_transfer BEFORE ${table} BEGIN SELECT RAISE(ABORT,'synthetic transfer failed'); END`,
      );
      try {
        await expect(pull().generator.next()).rejects.toThrow("synthetic transfer failed");
      } finally {
        getDb().exec("DROP TRIGGER fail_transfer");
      }
      expect(restartContactConsumed(queued, key)).toBe(false);
      expect(noteEvents()).toEqual([["note-id"]]);
      expect(history).not.toHaveBeenCalled();
    }
    const { session, generator } = pull();
    expect((await generator.next()).done).toBe(false);
    expect(session.currentTurnPendingIds).toEqual([contact.pendingId!]);
    expect(noteEvents()).toEqual([["note-id"], []]);
    expect(history.mock.calls.map((call) => call[2])).toEqual(["bound note"]);
    session.done = true;
    session.onTurnComplete?.();
    await generator.next();
    await dispatch();
    expect(dispatcher.stashedMessages.get(name) ?? []).toEqual([]);
  });

  for (const stage of [
    "pause",
    "recapture",
    "claim error",
    "claim error then pause",
    "claim error retry then pause",
    "trace error then pause",
    "trace error retry then pause",
  ] as const) {
    it("a contact keeps its original handoff receipt through " + stage, async () => {
      const { run, dispatcher, name, contact, dispatch, ids } = await mixedContactWake(
        "receipt-" + stage.replace(" ", "-"),
      );
      const key = run.childSessionKey;
      const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      await closeChildRun(run, null);
      await dispatch();
      expect(ids()).toEqual([contact.pendingId]);
      const live = busyRunSession({ sessionKey: key, pendingMessages: [], turnActive: false });
      const scheduled = stage.endsWith("retry then pause");
      const traceFailure = stage.startsWith("trace error");
      const now = Date.now();
      const schedule = { startedAt: now - 2_000, retries: 1, notBefore: now - 1_000 };
      if (scheduled) {
        const queued = dispatcher.stashedMessages.get(name)![0]!;
        queued.clientMessageId = "previous-attempt";
        queued.providerCapacityRetry = schedule;
      }
      if (stage === "pause") {
        const { applyWorkControl, holdPausedAtom, drainReleasedWork } = await import("../runtime/work-pause.js");
        const pause = applyWorkControl(key, "owner", "pause", "!pause");
        expect(pause.id).toBeTruthy();
        expect(holdPausedAtom(key, dispatcher.stashedMessages.get(name)![0]!)).toBe(true);
        dispatcher.stashedMessages.clear();
        applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
        await drainReleasedWork(async (target, prompt) => {
          expect(target).toBe(name);
          live.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
        });
        expect(live.pendingMessages.map((m) => m.pendingId)).toEqual([contact.pendingId]);
      } else if (stage === "recapture") {
        const [again] = capture(dispatcher, "carried");
        dispatcher.stashedMessages.clear();
        await deliver(again!, dispatcher);
        expect(ids()).toEqual([contact.pendingId]);
      }
      const { createRuntimeMessageGenerator } = await import("../runtime/delivery-queue.js");
      const settled: string[] = [];
      const generator = createRuntimeMessageGenerator({
        sessionName: name,
        session: live,
        stashedMessages: dispatcher.stashedMessages,
        traceTurnStart: async () => {
          if (traceFailure) throw new Error("synthetic trace failed");
          return stage.startsWith("claim error")
            ? {
                turnId: "claim-turn",
                startedAt: Date.now(),
                userPromptSha256: "user",
                systemPromptSha256: "system",
                requestBlobSha256: "request",
                crashRecoveryAttemptId: "claim-attempt",
              }
            : undefined;
        },
        transformTurnPrompt: ({ combinedPrompt }) => ({
          prompt: combinedPrompt,
          commit: () => {
            settled.push("commit");
          },
          release: () => {
            settled.push("release");
          },
        }),
      });
      if (stage.startsWith("claim error") || traceFailure) {
        const { getDb } = await import("../router/router-db.js");
        if (!traceFailure)
          getDb().exec(
            "CREATE TEMP TRIGGER fail_claim BEFORE UPDATE OF metadata_json ON daemon_restart_session_snapshots BEGIN SELECT RAISE(ABORT,'synthetic claim failed'); END",
          );
        try {
          await expect(generator.next()).rejects.toThrow(
            traceFailure ? "synthetic trace failed" : "synthetic claim failed",
          );
          expect(settled).toEqual(["release"]);
          expect(live.currentTurnHandedOff).not.toBe(true);
        } finally {
          if (!traceFailure) getDb().exec("DROP TRIGGER fail_claim");
        }
        expect(live.toolEffectFence).toBe("provider_event_only");
        expect(live.currentCrashRecoveryAttemptId).toBe(traceFailure ? undefined : "claim-attempt");
        expect(live.durableTurnPreparationFailed).toBe(true);
        expect(live.currentTurnPendingIds).toBeUndefined();
        const { getCrashRecoveryReplayablePendingRuntimeMessages } = await import("../runtime/host-session.js");
        const recovered = getCrashRecoveryReplayablePendingRuntimeMessages(live);
        expect(recovered.map((m) => m.pendingId)).toEqual([contact.pendingId]);
        const retry = busyRunSession({ sessionKey: key, pendingMessages: recovered, turnActive: false });
        if (stage.endsWith("then pause")) {
          if (scheduled) {
            expect(recovered[0]?.clientMessageId).toBe("previous-attempt");
            expect(recovered[0]?.providerCapacityRetry).toEqual(schedule);
          }
          const { applyWorkControl, drainReleasedWork } = await import("../runtime/work-pause.js");
          dispatcher.stashedMessages.set(name, recovered);
          const pause = applyWorkControl(key, "owner", "pause", "!pause");
          dispatcher.stopPausedWork([key]);
          expect(ids()).toEqual([]);
          retry.pendingMessages = [];
          starts.mockImplementation(async (_target, prompt) => {
            retry.pendingMessages.push(createQueuedRuntimeUserMessage(prompt));
          });
          applyWorkControl(key, "owner", "resume", "!resume " + pause.id);
          for (let i = 0; i < 2; i++)
            await drainReleasedWork((target, prompt) => dispatcher.handlePrompt(target, prompt));
          expect(retry.pendingMessages.map((m) => m.pendingId)).toEqual([contact.pendingId]);
          if (scheduled) {
            expect(retry.pendingMessages[0]?.clientMessageId).toBe("previous-attempt");
            expect(retry.pendingMessages[0]?.providerCapacityRetry).toEqual(schedule);
          }
        }
        const next = createRuntimeMessageGenerator({
          sessionName: name,
          session: retry,
          stashedMessages: dispatcher.stashedMessages,
          traceTurnStart: async () => undefined,
        });
        expect((await next.next()).done).toBe(false);
        expect(retry.currentTurnPendingIds).toEqual([contact.pendingId!]);
        if (scheduled) {
          expect(retry.pendingMessages[0]?.providerCapacityRetry).toEqual({
            startedAt: schedule.startedAt,
            retries: 1,
          });
          expect(retry.pendingMessages[0]?.clientMessageId).not.toBe("previous-attempt");
        }
        retry.done = true;
        retry.onTurnComplete?.();
        await next.next();
        const count = starts.mock.calls.length;
        await dispatch();
        expect(starts).toHaveBeenCalledTimes(count);
        expect(ids()).toEqual([]);
        return;
      }
      const pull = await generator.next();
      expect(pull.done).toBe(false);
      expect(JSON.stringify(pull.value)).toContain("saved contact");
      expect(live.currentTurnPendingIds).toEqual([contact.pendingId!]);
      expect(settled).toEqual(["commit"]);
      live.done = true;
      live.onTurnComplete?.();
      await generator.next();
      const count = starts.mock.calls.length;
      await dispatch();
      expect(starts).toHaveBeenCalledTimes(count);
      expect(ids()).toEqual([]);
    });
  }

  for (const inherited of [true, false]) {
    it(
      "only a current contact with an inherited task survives automation cleanup, inherited=" + inherited,
      async () => {
        const run = fixture("task-human", true);
        const { dispatcher } = observeStarts();
        const atom = createQueuedRuntimeUserMessage({
          prompt: "actual input",
          source: person,
          taskBarrierTaskId: "bound",
          ...(inherited ? { _inheritedTaskBarrierTaskId: "bound" } : {}),
        });
        const session = busyRunSession({
          sessionKey: run.childSessionKey,
          pendingMessages: [atom],
          currentTurnPendingIds: [atom.pendingId!],
          currentTurnProvenance: { origin: "task" } as RuntimeHostStreamingSession["currentTurnProvenance"],
        });
        dispatcher.streamingSessions.set(run.childSessionName, session);
        const [snapshot] = capture(dispatcher, "task-turn");
        expect(snapshot?.metadata?.automationChildRunId).toBe(run.id);
        expect(snapshot?.metadata?.activeHumanTurn === true).toBe(inherited);
        await closeChildRun(run, null);
        expect(
          dispatcher.abortSession(
            { sessionKey: run.childSessionKey, sessionName: run.childSessionName },
            { reason: "automation_child_run_closed" },
          ),
        ).toBe(!inherited);
      },
    );
  }

  for (const human of [true, false]) {
    it("interrupted live turn with no queued input closes after capture, human=" + human, async () => {
      const run = fixture("interrupted-visible", true);
      const { dispatcher, starts } = observeStarts();
      dispatcher.streamingSessions.set(
        run.childSessionName,
        busyRunSession({
          sessionKey: run.childSessionKey,
          pendingMessages: [],
          currentTurnProvenance: {
            origin: human ? "human" : "task",
          } as RuntimeHostStreamingSession["currentTurnProvenance"],
        }),
      );
      const [snapshot] = capture(dispatcher, "interrupted");
      expect(snapshot?.metadata?.automationChildRunId).toBe(run.id);
      expect(snapshot?.pendingMessageCount).toBe(0);
      dispatcher.streamingSessions.clear();
      await closeChildRun(run, null);
      const result = await deliver(snapshot!, dispatcher);
      expect(result.status).toBe(human ? "delivered" : "skipped_closed_run");
      expect(starts).toHaveBeenCalledTimes(human ? 1 : 0);
      if (human) expect(starts.mock.calls[0]![1]._automationChildRunId).toBeUndefined();
    });
  }

  it("a resolved successor without an owner is retried after the transport ACK", async () => {
    const { run, dispatcher, name, dispatch, ids, events, contact } = await mixedContactWake("resolved-failure");
    const launcher = await import("../runtime/session-launcher.js");
    spyOn(launcher, "startRuntimeSession").mockResolvedValue(undefined);
    const original = dispatcher.startStreamingSession.bind(dispatcher);
    const attempts = spyOn(dispatcher, "startStreamingSession")
      .mockImplementation(async () => {
        dispatcher.pendingStartSessions.add(name);
      })
      .mockImplementationOnce(async (...args) => {
        const pending = original(...args);
        await closeChildRun(run, null);
        await pending;
      })
      .mockResolvedValueOnce(undefined);
    await dispatch();
    expect(events).toEqual(["ack"]);
    expect(attempts).toHaveBeenCalledTimes(2);
    dispatcher.reclaimNonServingRuntimeSessions();
    await Promise.resolve();
    dispatcher.reclaimNonServingRuntimeSessions();
    expect(attempts).toHaveBeenCalledTimes(3);
    expect(attempts.mock.calls[2]![1]._automationChildRunId).toBeUndefined();
    expect(ids()).toEqual([contact.pendingId]);
  });

  for (const duringRelease of [false, true]) {
    it("mixed after_task releases only the contact, close during release planning=" + duringRelease, async () => {
      const { run, dispatcher, name, contact, wake, dispatch, events, ids } = await mixedContactWake(
        "task-contact",
        true,
      );
      const tasks = await import("../tasks/task-db.js");
      const active = spyOn(tasks, "dbHasActiveTaskForSession").mockReturnValue(true);
      const starts = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
      wake._daemonRestartResume = { ...wake._daemonRestartResume!, pendingOnly: true };
      await dispatch();
      expect(events).toEqual(["ack"]);
      expect(dispatcher.deferredAfterTaskStarts.get(name)?.[0]?.prompt._automationChildRunId).toBe(run.id);
      expect(starts).not.toHaveBeenCalled();
      if (duringRelease) {
        spyOn(planning, "planRuntimeModelBrokerRoute")
          .mockResolvedValue(undefined)
          .mockImplementationOnce(async () => {
            await closeChildRun(run, null);
            return undefined;
          });
      } else {
        await closeChildRun(run, null);
      }
      active.mockReturnValue(false);
      await dispatcher.startDeferredAfterTaskSessionIfDeliverable(name);
      await dispatcher.startDeferredAfterTaskSessionIfDeliverable(name);
      expect(starts).toHaveBeenCalledTimes(1);
      const prompt = starts.mock.calls[0]![1];
      expect(prompt.source?.contactId).toBe(person.contactId);
      expect(prompt._automationChildRunId).toBeUndefined();
      expect(prompt._daemonRestartResume?.pendingOnly).toBe(true);
      expect(prompt.prompt).not.toContain("obsolete job");
      expect(ids()).toEqual([contact.pendingId]);
      expect(dispatcher.deferredAfterTaskStarts.has(name)).toBe(false);
      expect(getChildRun(run.id)?.status).toBe("closed");
    });
  }

  for (const withContact of [true, false]) {
    it(
      "closure during model replacement releases the slot and preserves only eligible contacts, contact=" + withContact,
      async () => {
        const { run, dispatcher, name, contact, dispatch, events, ids } = await mixedContactWake(
          "model-swap-" + withContact,
          false,
          [1],
          withContact,
        );
        const live = busyRunSession({
          sessionKey: run.childSessionKey,
          currentModel: "old-model",
          turnActive: false,
          pendingMessages: [],
        });
        dispatcher.streamingSessions.set(name, live);
        const release = dispatcher as unknown as {
          releaseRuntimeSessionSlot(name: string, options: { drainPendingStarts?: boolean }): boolean;
        };
        const change = spyOn(dispatcher, "applySessionModelChange").mockImplementation(
          async (target, _model, options) => {
            expect(target).toBe(name);
            expect(options?.drainReleasedSlot).toBe(false);
            await closeChildRun(run, null);
            expect(release.releaseRuntimeSessionSlot(name, { drainPendingStarts: options?.drainReleasedSlot })).toBe(
              true,
            );
            return "restart-next-turn" as const;
          },
        );
        const starts = spyOn(dispatcher, "startStreamingSession").mockImplementation(async () => {
          events.push("accepted");
        });
        const next = mock(() => {});
        if (withContact) {
          await dispatch();
        } else {
          // Exercise a pre-existing waiter. Current capacity refusals return to transport.
          dispatcher.pendingStarts.push({
            sessionName: "other-owner",
            prompt: { prompt: "other" },
            resolve: next,
            reject: () => {},
          });
          // An ordinary job can queue on the live runtime without checking
          // its model. Use a persisted job-only wake to force replacement.
          await dispatch();
          expect(events).toEqual(["ack"]);
        }
        expect(change).toHaveBeenCalledTimes(1);
        expect(getChildRun(run.id)?.status).toBe("closed");
        expect(dispatcher.streamingSessions.has(name)).toBe(false);
        if (withContact) {
          expect(events).toEqual(["accepted", "ack"]);
          expect(starts).toHaveBeenCalledTimes(1);
          const prompt = starts.mock.calls[0]![1];
          expect(prompt.source?.contactId).toBe(person.contactId);
          expect(prompt._automationChildRunId).toBeUndefined();
          expect(prompt._daemonRestartResume?.pendingOnly).toBe(true);
          expect(prompt.prompt).not.toContain("obsolete job");
          expect(ids()).toEqual([contact.pendingId]);
        } else {
          expect(starts).not.toHaveBeenCalled();
          expect(next).toHaveBeenCalledTimes(1);
          expect(dispatcher.pendingStarts).toHaveLength(0);
          expect([...dispatcher.startReservations]).toEqual(["other-owner"]);
        }
      },
    );
  }

  for (const outcome of ["error", "capacity", "handled", "renamed", "mixed"] as const) {
    const label =
      outcome === "mixed"
        ? "C-N14 preserves the foreign queue through failed and retried local contact starts"
        : "a contact behind a plain job has a retry owner after successor failure, outcome=" + outcome;
    it(label, async () => {
      const run = fixture("plain-job", true);
      const dispatcher = createDispatcher();
      const name = run.childSessionName;
      const producer = {
        prompt: "closed job",
        _automationChildRunId: run.id,
        _jobOutcome: { jobId: "plain", status: "succeeded" as const },
      };
      const { RuntimeStartCapacityError } = await import("../runtime/start-admission.js");
      const failure =
        outcome === "capacity"
          ? new RuntimeStartCapacityError({
              lane: "interactive",
              reason: "concurrency_limit",
              active: 1,
              reserved: 0,
              max: 1,
              backgroundLimit: 0,
              queuePosition: null,
              occupants: [],
              largestConsumer: null,
            })
          : new Error("synthetic failure before handoff");
      const launcher = await import("../runtime/session-launcher.js");
      const provider = spyOn(launcher, "startRuntimeSession").mockResolvedValue(undefined);
      const pool = dispatcher as unknown as {
        reserveRuntimeSessionStart(name: string, prompt: typeof producer): Promise<boolean>;
      };
      const reserve = pool.reserveRuntimeSessionStart.bind(pool);
      const foreign = {
        ...createQueuedRuntimeUserMessage({ prompt: "unrelated contact", source: person }),
        restoredFor: { sessionKey: "another-session", agentId: "main" },
      };
      let pendingId: string | undefined;
      spyOn(pool, "reserveRuntimeSessionStart").mockImplementationOnce(async (...args) => {
        const reserved = await reserve(...args);
        await dispatcher.handlePrompt(name, { prompt: "new arrival", source: person });
        pendingId = dispatcher.stashedMessages.get(name)?.[0]?.pendingId;
        if (outcome === "mixed") dispatcher.stashedMessages.get(name)!.unshift(foreign);
        await closeChildRun(run, null);
        return reserved;
      });
      const original = dispatcher.startStreamingSession.bind(dispatcher);
      const attempts = spyOn(dispatcher, "startStreamingSession")
        .mockImplementation(async () => {
          dispatcher.pendingStartSessions.add(name);
        })
        .mockImplementationOnce(original)
        .mockImplementationOnce(async () => {
          if (outcome !== "handled") throw failure;
        });
      if (outcome === "handled") await dispatcher.handlePrompt(name, producer);
      else await expect(dispatcher.handlePrompt(name, producer)).rejects.toBe(failure);
      expect(pendingId).toBeTruthy();
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(dispatcher.startReservations.has(name)).toBe(false);
      expect(getChildRun(run.id)?.status).toBe("closed");
      if (outcome === "mixed") {
        expect(attempts.mock.calls[1]![1].prompt).toContain("new arrival");
        expect(attempts.mock.calls[1]![1].prompt).not.toContain("unrelated contact");
        expect(dispatcher.stashedMessages.get(name)?.[0]).toBe(foreign);
      }
      // Even a transport redelivery of this ordinary job has no restart epoch.
      await dispatcher.handlePrompt(name, producer);
      expect(attempts).toHaveBeenCalledTimes(2);
      if (outcome === "renamed") {
        renameSessionName(run.childSessionKey, "old-name");
        const next = fixture("next-owner", true);
        renameSessionName(next.childSessionKey, name);
      }
      dispatcher.reclaimNonServingRuntimeSessions();
      await Promise.resolve();
      dispatcher.reclaimNonServingRuntimeSessions();
      expect(provider).not.toHaveBeenCalled();
      expect(attempts).toHaveBeenCalledTimes(outcome === "renamed" ? 2 : 3);
      if (outcome !== "renamed") {
        const retry = attempts.mock.calls[2]![1];
        expect(retry.prompt).toContain("new arrival");
        expect(retry.prompt).not.toContain("closed job");
        expect(retry._automationChildRunId).toBeUndefined();
        expect(retry.source?.contactId).toBe(person.contactId);
        expect(retry.prompt).not.toContain("unrelated contact");
        if (outcome === "mixed") expect(dispatcher.stashedMessages.get(name)?.[0]).toBe(foreign);
        expect(dispatcher.stashedMessages.get(name)?.map((m) => m.pendingId)).toEqual(
          outcome === "mixed" ? [foreign.pendingId, pendingId] : [pendingId],
        );
      }
    });
  }

  it("a contact stashed during reservation starts after a terminal producer releases the slot", async () => {
    const run = fixture("reserved-contact", true);
    const dispatcher = createDispatcher();
    const name = run.childSessionName;
    const launch = dispatcher.startStreamingSession(name, { prompt: "producer", _automationChildRunId: run.id });
    const successor = spyOn(dispatcher, "startStreamingSession").mockResolvedValue(undefined);
    dispatcher.stashedMessages.set(name, [
      jobNotice("stale"),
      createQueuedRuntimeUserMessage({ prompt: "contact", source: person }),
    ]);
    await closeChildRun(run, null);
    await launch;
    expect(successor).toHaveBeenCalledTimes(1);
    expect(successor.mock.calls[0]![1].prompt).toContain("contact");
    expect(dispatcher.stashedMessages.get(name)).toHaveLength(1);
    expect(dispatcher.startReservations.has(name)).toBe(false);
  });

  it("a visible conversation keeps only contact input across a second cold start", async () => {
    const run = fixture("visible", true);
    const name = run.childSessionName;
    await closeChildRun(run, null);
    const { dispatcher, starts } = observeStarts();
    const contact = { actorType: "contact", contactId: "person", chatId: "synthetic", channel: "test" };
    await dispatcher.handlePromptImmediate(name, { prompt: "first", source: contact } as never);
    expect(starts).toHaveBeenCalledTimes(1);
    dispatcher.startingSessions.add(name);
    dispatcher.stashedMessages.set(name, [jobNotice("terminal producer")]);
    await dispatcher.handlePromptImmediate(name, { prompt: "second human", source: contact } as never);
    const [snapshot] = capture(dispatcher, "human");
    expect(snapshot?.pendingMessageCount).toBe(1);
    const next = observeStarts();
    await deliver(snapshot!, next.dispatcher);
    expect(next.starts).toHaveBeenCalledTimes(1);
    expect(next.starts.mock.calls[0]![1].prompt).toContain("second human");
    expect(next.starts.mock.calls[0]![1].prompt).not.toContain("terminal producer");
    expect(getChildRun(run.id)?.status).toBe("closed");
  });
});

describe("native task outcomes keep the execution of their origin (B2 and B5 of #1500)", () => {
  async function nativeTask(key: string, taskId: string, executorAgentId = "main") {
    const bg = await import("../runtime/background-work.js");
    const holder: import("../runtime/background-work.js").BackgroundWorkHolder = {};
    const session = getSession(key)!;
    const owner = bg.nativeTaskOwnerOf({ sessionKey: key, sessionAgentId: session.agentId }, key, executorAgentId);
    const receipts: string[] = [];
    const send = async (_: string, wire: Record<string, unknown>) => {
      expect(wire._backgroundTask).toBeUndefined();
      receipts.push(String(wire._nativeWakeId));
    };
    let publication: Promise<void> | undefined;
    const watch = watchNativeTasks({
      holder,
      sessionKey: key,
      sessionName: session.name!,
      current: () => true,
      active: () => false,
      parent: () => undefined,
      origin: () => bg.resolveNativeTaskOrigin(owner, "unrestricted"),
      record: () => {},
      wake: (target, prompt, meta) => {
        publication = bg.publishBackgroundWake(target, prompt, meta, boundTaskPublisher(session, session.name!, send));
      },
    });
    const tasks = new ClaudeBackgroundTasks(watch.observe);
    const raw = (subtype: string) =>
      tasks.observe(
        {
          type: "provider.raw",
          rawEvent: {
            type: "system",
            subtype,
            task_id: taskId,
            run_id: "provider-" + taskId,
            patch: { status: "completed" },
            status: "completed",
          },
        },
        false,
      );
    raw("task_started");
    return {
      async finish(reconcile = false) {
        raw("task_updated");
        raw("task_notification");
        await publication;
        watch.close();
        expect(receipts).toHaveLength(1);
        if (reconcile) {
          await reconcileNativeWakes(
            async (target, wire) => {
              if (wire._nativeWakeId === receipts[0]) await send(target, wire);
            },
            Date.now() + 19 * 60_000,
          );
          expect(receipts).toEqual([receipts[0]!, receipts[0]!]);
        }
        return readNativeWake(receipts.at(-1))!.prompt;
      },
    };
  }

  it("fences an outcome of a pruned execution and never lends it to the next one", async () => {
    const run = fixture("native-a", true);
    const key = run.childSessionKey;
    const name = run.childSessionName;
    const inTransit = await nativeTask(key, "task-a");
    await closeChildRun(run, null);
    expect(pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000)).toContain(key);
    const { dispatcher, starts } = observeStarts();
    const stale = await inTransit.finish(true);
    expect((stale._backgroundTask as { originAutomationRunId?: unknown }).originAutomationRunId).toBe(run.id);
    await dispatcher.handlePrompt(name, stale as never);
    expect(starts).not.toHaveBeenCalled();

    // Swap: another execution takes the surviving conversation. The old outcome stays fenced, never stamped.
    const next = openChildRun({
      id: "native-c",
      originKind: "cron",
      originId: "fixture",
      originName: "synthetic",
      agentId: "main",
      parentSessionKey: PARENT_KEY,
      parentSessionName: "grupo-updates",
      childSessionKey: key,
      childSessionName: name,
      surface: "slack-thread",
      surfaceRef: "automation-run:native-c",
    });
    await dispatcher.handlePrompt(name, stale as never);
    expect(starts).not.toHaveBeenCalled();
    // Naming the new execution as producer does not launder the old origin.
    const { acceptsRunInput } = await import("../automation/run-admission.js");
    expect(acceptsRunInput(key, { ...(stale as object), _automationChildRunId: next.id } as never)).toBeFalse();
    expect(acceptsRunInput(PARENT_KEY, stale)).toBeFalse();

    // A task of the new execution reaches it, with its own execution and nobody else's.
    const own = await (await nativeTask(key, "task-c")).finish();
    expect(own._automationChildRunId).toBeUndefined();
    expect(acceptsRunInput(PARENT_KEY, own)).toBeTrue();
    await dispatcher.handlePrompt(name, own as never);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1]._automationChildRunId).toBe(next.id);
    expect(starts.mock.calls[0]![1].prompt).toContain("task-c");
  });

  it("admits a task started after pruning as independent work, and fences it once a run appears", async () => {
    const run = fixture("native-b", true);
    const key = run.childSessionKey;
    const name = run.childSessionName;
    await closeChildRun(run, null);
    pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000);
    const independent = await (await nativeTask(key, "task-free")).finish();
    expect((independent._backgroundTask as { originAutomationRunId?: unknown }).originAutomationRunId).toBeNull();
    const { acceptsRunInput } = await import("../automation/run-admission.js");
    expect(acceptsRunInput(key, independent as never)).toBeTrue();
    openChildRun({
      id: "native-later",
      originKind: "cron",
      originId: "fixture",
      originName: "synthetic",
      agentId: "main",
      parentSessionKey: PARENT_KEY,
      parentSessionName: "grupo-updates",
      childSessionKey: key,
      childSessionName: name,
      surface: "slack-thread",
      surfaceRef: "automation-run:native-later",
    });
    // An origin that had no execution never joins one opened after it.
    expect(acceptsRunInput(key, independent as never)).toBeFalse();
    const { dispatcher, starts } = observeStarts();
    await dispatcher.handlePrompt(name, independent as never);
    expect(starts).not.toHaveBeenCalled();
  });

  it("keeps the independent task admitted on a conversation with no execution at all", async () => {
    const key = "agent:main:chat:visible:native-plain";
    createParent(key, "main", "main-native-plain");
    const payload = await (await nativeTask(key, "task-plain")).finish();
    const { dispatcher, starts } = observeStarts();
    await dispatcher.handlePrompt("main-native-plain", payload as never);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1]._automationChildRunId).toBeUndefined();
  });

  it("splits a boot report by origin execution and fences the pruned one", async () => {
    const { recordSessionEvent } = await import("../session-trace/session-trace-db.js");
    const { createStoreLostBackgroundTaskDeps, recoverLostBackgroundTasks } = await import(
      "../runtime/restart-background-tasks.js"
    );
    const run = fixture("native-boot", true);
    const key = run.childSessionKey;
    const name = run.childSessionName;
    const bootStartedAt = Date.now();
    const started = (taskId: string, automationRunId: string | null) =>
      recordSessionEvent({
        sessionKey: key,
        sessionName: name,
        agentId: "main",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: bootStartedAt - 1000,
        payloadJson: {
          origin: { turnAuthority: "unrestricted" },
          taskId,
          sessionCreatedAt: getSession(key)!.createdAt,
          ownerAgentId: "main",
          automationRunId,
        },
      });
    started("boot-a", run.id);
    await closeChildRun(run, null);
    pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000);
    started("boot-free", null);
    const payloads: Array<Record<string, unknown>> = [];
    await recoverLostBackgroundTasks(
      { restartEpoch: "native-boot", reason: "supervised_restart", bootStartedAt },
      createStoreLostBackgroundTaskDeps(async (_name, payload) => {
        payloads.push(readNativeWake(payload._nativeWakeId)!.prompt as unknown as Record<string, unknown>);
      }),
    );
    expect(payloads.map((payload) => (payload._backgroundTask as { taskIds: string[] }).taskIds)).toEqual([
      ["boot-a"],
      ["boot-free"],
    ]);
    const { dispatcher, starts } = observeStarts();
    for (const payload of payloads) await dispatcher.handlePrompt(name, payload as never);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].prompt).toContain("boot-free");
    expect(starts.mock.calls[0]![1].prompt).not.toContain("boot-a");
  });

  it("reports to the persisted owner while a fallback executor runs, live and at boot", async () => {
    const { getDb } = await import("../router/router-db.js");
    const bg = await import("../runtime/background-work.js");
    const { createStoreLostBackgroundTaskDeps, reportRestartTasks } = await import(
      "../runtime/restart-background-tasks.js"
    );
    const { recordSessionEvent } = await import("../session-trace/session-trace-db.js");
    const key = "agent:owner-a:chat:visible:fallback";
    const name = "owner-a-fallback";
    createParent(key, "owner-a", name);
    // The owner is absent; the resolver runs the default executor in its place.
    const owner = bg.nativeTaskOwnerOf({ sessionKey: key, sessionAgentId: "owner-a" }, key, "main");
    expect(owner).toEqual({ sessionKey: key, ownerAgentId: "owner-a", executorAgentId: "main" });
    const origin = bg.resolveNativeTaskOrigin(owner, "unrestricted")!;
    const meta = bg.nativeTaskWakeMeta("native_task_finished", [{ taskId: "fb", startedAt: 1, origin }]);
    expect(meta.originAgentId).toBe("owner-a");
    for (const executor of ["main", "owner-a", "other"]) {
      const receipt = await (await nativeTask(key, "task-" + executor, executor)).finish();
      expect(receipt._backgroundTask).toMatchObject({
        originAgentId: "owner-a",
        originSessionKey: key,
        originAutomationRunId: null,
      });
    }
    const sent: string[] = [];
    const base = async (target: string) => {
      sent.push(target);
    };
    const originalOwner = getSession(key)!;
    const live = await bg.deliverBackgroundWake({
      sessionName: name,
      prompt: "done",
      meta,
      publish: boundTaskPublisher(originalOwner, name, base),
      retryDelaysMs: [1, 1],
      sleep: async () => {},
    });
    expect(live.delivered).toBeTrue();
    expect(sent).toEqual([name]);
    const { dispatcher, starts } = observeStarts();
    await dispatcher.handlePrompt(name, {
      prompt: "done",
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
      _backgroundTask: meta,
    } as never);
    expect(starts).toHaveBeenCalledTimes(1);

    // The executor changes: the origin still names the owner, so nothing else moves.
    const swapped = bg.resolveNativeTaskOrigin(
      bg.nativeTaskOwnerOf({ sessionKey: key, sessionAgentId: "owner-a" }, key, "other"),
      "unrestricted",
    )!;
    expect(swapped.ownerAgentId).toBe("owner-a");

    // The name now belongs to another owner: refused once, definitively, before any send.
    getDb().query("UPDATE sessions SET agent_id='owner-b' WHERE session_key=?").run(key);
    const outbox = () => getDb().query("SELECT id FROM native_task_wakes ORDER BY id").all();
    const beforeRefusal = outbox();
    const refused = await bg.deliverBackgroundWake({
      sessionName: name,
      prompt: "done",
      meta,
      publish: boundTaskPublisher(originalOwner, name, base),
      retryDelaysMs: [1, 1],
      sleep: async () => {},
    });
    expect(refused).toMatchObject({ delivered: false, attempts: 1 });
    expect(outbox()).toEqual(beforeRefusal);
    expect(sent).toEqual([name]);
    getDb().query("UPDATE sessions SET agent_id='owner-a' WHERE session_key=?").run(key);

    // Boot: the start was recorded by the executor; the persisted owner still owns its report.
    const bootStartedAt = Date.now();
    recordSessionEvent({
      sessionKey: key,
      sessionName: name,
      agentId: "main",
      eventType: "background_task.started",
      eventGroup: "session",
      timestamp: bootStartedAt - 1000,
      payloadJson: {
        origin: { turnAuthority: "unrestricted" },
        sessionCreatedAt: getSession(key)!.createdAt,
        taskId: "fb-boot",
        ownerAgentId: "owner-a",
        automationRunId: null,
      },
    });
    const deps = createStoreLostBackgroundTaskDeps(async () => {});
    const [open] = deps.listOpenTasks({ since: 0, before: bootStartedAt, sessionKey: key });
    expect(deps.resolveSession(open!)?.name).toBe(name);
    reportRestartTasks(deps, bootStartedAt, key, "owner-a", "fallback-epoch", name, new Set());
    expect(deps.listOpenTasks({ since: 0, before: bootStartedAt, sessionKey: key })).toEqual([]);
  });
});

describe("native task origin edge cases from review (B2 and B5 of #1500)", () => {
  it("refuses an outcome whose origin execution could not be read at start", async () => {
    const bg = await import("../runtime/background-work.js");
    const { acceptsRunInput } = await import("../automation/run-admission.js");
    const key = "agent:main:chat:visible:native-unread";
    createParent(key, "main", "main-native-unread");
    const origin = bg.resolveNativeTaskOrigin({ sessionKey: key, ownerAgentId: "main" }, "unrestricted", () => {
      throw new Error("database is locked");
    });
    expect(origin.unresolved).toBeTrue();
    const meta = bg.nativeTaskWakeMeta("native_task_finished", [{ taskId: "unread", startedAt: 1, origin }]);
    expect(meta.originUnresolved).toBeTrue();
    expect(acceptsRunInput(key, { prompt: "done", _backgroundTask: meta } as never)).toBeFalse();
    // Control: the same wake without the unresolved mark is ordinary independent work on this key.
    const { originUnresolved: _drop, ...resolved } = meta;
    expect(acceptsRunInput(key, { prompt: "done", _backgroundTask: resolved } as never)).toBeTrue();
  });

  for (const ownerConfigured of [true, false])
    it(`refuses an outcome for a session without a name and leaves its agent as it is (owner ${ownerConfigured ? "configured" : "absent"})`, async () => {
      const bg = await import("../runtime/background-work.js");
      const { resolveRuntimeSessionIdentity } = await import("../runtime/session-resolver.js");
      const config = configStore.getConfig();
      spyOn(configStore, "getConfig").mockReturnValue({
        ...config,
        defaultAgent: "main",
        agents: {
          ...config.agents,
          main: { ...config.agents.main, id: "main", provider: "claude", model: "test-model", debounceMs: 0 },
          ...(ownerConfigured
            ? {
                "owner-o": {
                  ...config.agents.main,
                  id: "owner-o",
                  provider: "claude",
                  model: "test-model",
                  debounceMs: 0,
                },
              }
            : {}),
        },
      } as never);
      try {
        // K has no name and belongs to O; the default agent D is "main".
        const key = `agent:owner-o:chat:visible:nameless-${ownerConfigured ? "on" : "off"}`;
        getOrCreateSession(key, "owner-o", stateDir!);
        expect(getSession(key)?.name ?? null).toBeNull();
        const origin = bg.resolveNativeTaskOrigin({ sessionKey: key, ownerAgentId: "owner-o" }, "unrestricted");
        const meta = bg.nativeTaskWakeMeta("native_task_finished", [{ taskId: "nameless", startedAt: 1, origin }]);
        const wake = {
          prompt: "done",
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _backgroundTask: meta,
        };
        // The publisher refuses it before any send, definitively.
        const { getDb } = await import("../router/router-db.js");
        const outbox = () => getDb().query("SELECT id FROM native_task_wakes ORDER BY id").all();
        const beforeRefusal = outbox();
        const sent: string[] = [];
        await expect(
          boundTaskPublisher(getSession(key)!, key, async (target) => {
            sent.push(target);
          })(key, wake),
        ).rejects.toMatchObject({ retryable: false, mayHaveRun: false });
        expect(sent).toEqual([]);
        expect(outbox()).toEqual(beforeRefusal);
        // The dispatcher refuses it too: the launch, which resolves by name, is never reached.
        const dispatcher = createDispatcher();
        const starts = spyOn(dispatcher, "startStreamingSession").mockImplementation(async (name, prompt) => {
          resolveRuntimeSessionIdentity({ sessionName: name, prompt: prompt as never });
        });
        await dispatcher.handlePrompt(key, wake as never);
        expect(starts).not.toHaveBeenCalled();
        expect(getSession(key)?.agentId).toBe("owner-o");
        // Control: the launch it prevents is real. Resolving the same wake by its key gives the default agent the
        // session (the hazard the refusal closes).
        resolveRuntimeSessionIdentity({ sessionName: key, prompt: wake as never });
        expect(getSession(key)?.agentId).toBe("main");
      } finally {
        mock.restore();
      }
    });

  it("rechecks the owner before each origin group of a boot report", async () => {
    const { getDb } = await import("../router/router-db.js");
    const { recordSessionEvent } = await import("../session-trace/session-trace-db.js");
    const { createStoreLostBackgroundTaskDeps, recoverLostBackgroundTasks } = await import(
      "../runtime/restart-background-tasks.js"
    );
    const key = "agent:main:chat:visible:native-groups";
    const name = "main-native-groups";
    createParent(key, "main", name);
    const bootStartedAt = Date.now();
    for (const [taskId, automationRunId] of [
      ["group-1", null],
      ["group-2", undefined],
    ] as const)
      recordSessionEvent({
        sessionKey: key,
        sessionName: name,
        agentId: "main",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: bootStartedAt - 1000,
        payloadJson: {
          origin: { turnAuthority: "unrestricted" },
          taskId,
          sessionCreatedAt: getSession(key)!.createdAt,
          ...(automationRunId === undefined ? {} : { ownerAgentId: "main", automationRunId }),
        },
      });
    const published: string[][] = [];
    const outcome = await recoverLostBackgroundTasks(
      { restartEpoch: "native-groups", reason: "supervised_restart", bootStartedAt },
      createStoreLostBackgroundTaskDeps(async (_name, payload) => {
        published.push(readNativeWake(payload._nativeWakeId)!.prompt._backgroundTask!.taskIds);
        // The name changes owner while the first group is being sent.
        getDb().query("UPDATE sessions SET agent_id='someone-else' WHERE session_key=?").run(key);
      }),
    );
    expect(published).toEqual([["group-1"]]);
    expect(outcome.skipped).toContainEqual({ sessionKey: key, reason: "session_missing" });
  });

  it("keeps an unread start origin refused when the task is recovered at boot", async () => {
    const { recordSessionEvent } = await import("../session-trace/session-trace-db.js");
    const { createStoreLostBackgroundTaskDeps, recoverLostBackgroundTasks } = await import(
      "../runtime/restart-background-tasks.js"
    );
    const run = fixture("native-boot-unread", true);
    const key = run.childSessionKey;
    const name = run.childSessionName;
    await closeChildRun(run, null);
    pruneClosedChildRuns("cron", "fixture", 0, Date.now() + 2 * 86400_000);
    const bootStartedAt = Date.now();
    const started = (taskId: string, unread: boolean) =>
      recordSessionEvent({
        sessionKey: key,
        sessionName: name,
        agentId: "main",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: bootStartedAt - 1000,
        payloadJson: {
          origin: { turnAuthority: "unrestricted" },
          taskId,
          sessionCreatedAt: getSession(key)!.createdAt,
          ownerAgentId: "main",
          automationRunId: null,
          ...(unread ? { originUnresolved: true } : {}),
        },
      });
    started("boot-unread", true);
    started("boot-free", false);
    const payloads: Array<Record<string, unknown>> = [];
    await recoverLostBackgroundTasks(
      { restartEpoch: "native-boot-unread", reason: "supervised_restart", bootStartedAt },
      createStoreLostBackgroundTaskDeps(async (_name, payload) => {
        payloads.push(readNativeWake(payload._nativeWakeId)!.prompt as unknown as Record<string, unknown>);
      }),
    );
    const wakes = payloads.map((payload) => payload._backgroundTask as { taskIds: string[]; originUnresolved?: true });
    expect(wakes.map((wake) => [wake.taskIds, wake.originUnresolved === true])).toEqual([[["boot-free"], false]]);
    const { dispatcher, starts } = observeStarts();
    for (const payload of payloads) await dispatcher.handlePrompt(name, payload as never);
    expect(starts).toHaveBeenCalledTimes(1);
    expect(starts.mock.calls[0]![1].prompt).toContain("boot-free");
    expect(starts.mock.calls[0]![1].prompt).not.toContain("boot-unread");
  });

  it("matches open tasks to the persisted owner, not the executor that recorded them", async () => {
    const { tasksOwnedBy } = await import("../runtime/restart-background-tasks.js");
    const tasks = [
      { taskId: "fallback", agentId: "main", ownerAgentId: "owner-a" },
      { taskId: "legacy", agentId: "owner-a" },
      { taskId: "other", agentId: "main", ownerAgentId: "owner-b" },
    ];
    expect(tasksOwnedBy(tasks, "owner-a").map((task) => task.taskId)).toEqual(["fallback", "legacy"]);
    expect(tasksOwnedBy(tasks, "main")).toEqual([]);
  });
});
