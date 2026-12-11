// Contract: a closed automation child run (cron or trigger) never starts another turn (filipexyz/ravi#1454).
// Adapted from the independent review's probes (Codex, 11/12): a cron run fires, a job is queued for it, the run
// returns once to its parent and closes, and whatever reaches the run afterwards (a job notice published after
// the close, a stash an earlier abort left, a notice still in the debounce buffer, the restart snapshot) starts
// nothing. Open runs and other sessions keep their queue and are resumed by a restart as before.
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { getOrCreateSession, resolveSession } from "../router/sessions.js";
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

mock.module("../omni/session-stream.js", () => ({
  publishSessionPrompt: mock(async (sessionName: string, payload: Record<string, unknown>) => {
    publishCalls.push({ sessionName, payload });
  }),
}));

const { CronRunner } = await import("./runner.js");
const { dbCreateCronJob } = await import("./cron-db.js");
const { closeChildRun, getChildRun } = await import("../automation/child-runs.js");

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

function createDispatcher(): RuntimeSessionDispatcherType {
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

const { JobsRunner } = await import("../jobs/runner.js");
const { dbCreateJob, dbFinishJob } = await import("../jobs/store.js");
const { configStore } = await import("../config-store.js");
const { dbListEligibleDaemonRestartSessionSnapshots, dbUpsertDaemonRestartEpoch, dbGetDaemonRestartPendingMessages } =
  await import("../router/router-db.js");
const { deliverDaemonRestartSessionEvent } = await import("../runtime/daemon-restart-resume.js");
const { createQueuedRuntimeUserMessage } = await import("../runtime/delivery-queue.js");
const { RuntimeSessionDispatcher } = await import("../runtime/session-dispatcher.js");
const CLOSED_MODES = ["queued", "empty", "late", "stashOnly", "debounce"] as const;
const OPEN_MODES = ["live", "liveCron", "manual", "channel"] as const;
type Mode = (typeof CLOSED_MODES)[number] | (typeof OPEN_MODES)[number];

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
    if (mode === "debounce") {
      await dispatcher.handlePrompt(name, before as never);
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
      // The close drops what the run still held, even with its runtime already gone (B2, B3).
      expect(dispatcher.stashedMessages.has(name)).toBe(false);
      expect(dispatcher.debounceStates.has(name)).toBe(false);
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
