import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { closeSessionStore, getOrCreateSession, getSession, resolveSession } from "../router/sessions.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";

afterAll(() => mock.restore());

const emittedEvents: Array<{ topic: string; data: Record<string, unknown> }> = [];
const publishCalls: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
/** A run's return to its parent cannot be published (the daemon went down between the close and the return). */
let failParentReturns = false;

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
    if (failParentReturns && payload._automationChildRun !== undefined) throw new Error("nats down");
    publishCalls.push({ sessionName, payload });
  }),
}));

const { CronRunner, THREAD_RUN_STALE_MS } = await import("./runner.js");
const { getDb } = await import("../router/router-db.js");
const { dbCreateCronJob, dbGetCronJob, dbUpdateCronJob } = await import("./cron-db.js");
const { getCronRun } = await import("./run-db.js");
const {
  CHILD_RUNS_KEPT_PER_ORIGIN,
  closeChildRun,
  getChildRun,
  listChildRunsForOrigin,
  openChildRun,
  pruneClosedChildRuns,
} = await import("../automation/child-runs.js");
const { saveMessage } = await import("../db.js");

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-cron-thread-test-");
  emittedEvents.length = 0;
  publishCalls.length = 0;
  failParentReturns = false;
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

describe("cron thread mode", () => {
  it("opens a fresh child session for every run, parented to the reply session", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();

    await runner.triggerJob(job.id);
    const first = runDispatch(job.id);
    await runner.triggerJob(job.id);
    const second = runDispatch(job.id);

    expect(first.sessionName).not.toBe(second.sessionName);
    for (const run of [first, second]) {
      const child = resolveSession(run.sessionName)!;
      expect(child.sessionKey).toBe(`agent:test-agent:cron:${job.id}:run:${run.runId}`);
      // Named after the whole run id: never the name (and history) of an earlier, pruned run.
      expect(run.sessionName).toBe(`test-agent-run-${run.runId}`);
      expect(child.agentId).toBe("test-agent");
      // Headless: no source, so the run's own replies reach no chat.
      expect(run.payload.source).toBeUndefined();
      expect(run.payload._cronAuthority).toMatchObject({ jobId: job.id, ownerPrincipal: "operator" });
      expect(String(run.payload.prompt)).toContain("read the blog and post what matters");
      expect(String(run.payload.prompt)).toContain("ravi sessions close-thread --return");
      expect(getChildRun(run.runId)).toMatchObject({
        status: "open",
        returnState: "none",
        parentSessionKey: PARENT_KEY,
        parentSessionName: "grupo-updates",
        childSessionName: run.sessionName,
      });
    }
  });

  it("closes silently when the run replied nothing, and releases the child's runtime", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const run = await endTurn(runner, job.id, "turn.complete");

    expect(getChildRun(run.runId)).toMatchObject({ status: "closed", returnState: "silent" });
    expect(parentReturns()).toHaveLength(0);
    expect(getCronRun(run.runId)?.status).toBe("ok");
    expect(dbGetCronJob(job.id)?.lastStatus).toBe("ok");
    expect(emittedEvents).toContainEqual(
      expect.objectContaining({
        topic: "ravi.session.abort",
        data: expect.objectContaining({ sessionName: run.sessionName, reason: "automation_child_run_closed" }),
      }),
    );
  });

  it("returns the run's final reply to the parent once when it did not close itself", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const { sessionName } = runDispatch(job.id);
    // A headless run's reply reaches no chat; the runtime keeps it in the run's own history.
    saveMessage(sessionName, "assistant", "Post novo no blog: release 3.261124.1 saiu", null, {
      utteranceClass: "final",
    });
    const run = await endTurn(runner, job.id, "turn.complete");

    const returns = parentReturns();
    expect(returns).toHaveLength(1);
    expect(returns[0]!.sessionName).toBe("grupo-updates");
    expect(String(returns[0]!.payload.prompt)).toContain("\n> Post novo no blog: release 3.261124.1 saiu");
    expect(returns[0]!.payload._turnOrigin).toMatchObject({ action: "session.return" });
    expect(getChildRun(run.runId)).toMatchObject({ status: "closed", returnState: "returned", returnKind: "auto" });
  });

  it("closes silently when the run's final reply is @@SILENT@@", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    saveMessage(runDispatch(job.id).sessionName, "assistant", "@@SILENT@@", null, { utteranceClass: "final" });
    const run = await endTurn(runner, job.id, "turn.complete");

    expect(parentReturns()).toHaveLength(0);
    expect(getChildRun(run.runId)).toMatchObject({ status: "closed", returnState: "silent" });
  });

  it("does not return twice when the run closed itself with a result", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const { runId, sessionName } = runDispatch(job.id);
    saveMessage(sessionName, "assistant", "texto final que não deve virar segundo retorno", null, {
      utteranceClass: "final",
    });
    await closeChildRun(getChildRun(runId)!, { kind: "result", text: "resultado explícito" });
    await endTurn(runner, job.id, "turn.complete");

    const returns = parentReturns();
    expect(returns).toHaveLength(1);
    expect(String(returns[0]!.payload.prompt)).toContain("\n> resultado explícito");
    expect(getChildRun(runId)).toMatchObject({ status: "closed", returnState: "returned", returnKind: "result" });
  });

  it("sends one error return when the run's turn fails", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const run = await endTurn(runner, job.id, "turn.failed", { error: "provider refused the model" });

    const returns = parentReturns();
    expect(returns).toHaveLength(1);
    expect(String(returns[0]!.payload.prompt)).toContain("falhou.");
    // The parent may relay it to a shared chat: a classified reason, never the provider's raw text.
    expect(String(returns[0]!.payload.prompt)).toContain("\n> erro de execução");
    expect(String(returns[0]!.payload.prompt)).not.toContain("provider refused the model");
    expect(getChildRun(run.runId)).toMatchObject({ status: "closed", returnState: "error" });
    expect(dbGetCronJob(job.id)?.lastStatus).toBe("error");
  });

  it("refuses a report-to session of another agent and opens no child", async () => {
    createParent("agent:other-agent:main", "other-agent", "other-agent");
    const job = createThreadJob({ replySession: "agent:other-agent:main" });
    await new CronRunner().triggerJob(job.id);

    expect(publishCalls.filter((call) => call.payload._jobId === job.id)).toHaveLength(0);
    expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(0);
    const stored = dbGetCronJob(job.id)!;
    expect(stored.lastStatus).toBe("error");
    expect(stored.lastError).toContain("THREAD_PARENT_OTHER_AGENT");
  });

  it("refuses a report-to session that is another run's own session, and opens no child", async () => {
    createParent();
    const first = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(first.id);
    const runSession = resolveSession(runDispatch(first.id).sessionName)!;
    const job = createThreadJob({ replySession: runSession.sessionKey });

    await runner.triggerJob(job.id);

    expect(publishCalls.filter((call) => call.payload._jobId === job.id)).toHaveLength(0);
    expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(0);
    expect(dbGetCronJob(job.id)!.lastError).toContain("THREAD_PARENT_UNSTABLE");
  });

  it("reports to the agent's main session when the job has no reply session", async () => {
    const job = createThreadJob({ replySession: undefined });
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const { runId } = runDispatch(job.id);

    const run = getChildRun(runId)!;
    expect(run.parentSessionKey).toBe("agent:test-agent:main");
    expect(getSession(run.parentSessionKey)?.agentId).toBe("test-agent");
  });

  it.each([35, 50, 65])("frees the scheduled slot on the terminal minute after %i minutes", async (minutes) => {
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    try {
      createParent();
      const job = createThreadJob();
      const runner = new CronRunner();
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const finished = start + minutes * 60_000;
      clock.mockReturnValue(finished - 1);
      await runner.handleRuntimeEvent({
        topic: `ravi.session.${first.sessionName}.runtime`,
        data: { type: "turn.complete", _turnProvenance: { origin: "background" } },
      });
      await endTurn(runner, job.id, "turn.failed", { turnReplayed: true });
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(runDispatch(job.id).runId).toBe(first.runId);
      expect(getCronRun(first.runId)?.status).toBe("pending");

      clock.mockReturnValue(finished);
      await Promise.all([endTurn(runner, job.id, "turn.complete"), endTurn(new CronRunner(), job.id, "turn.failed")]);
      expect(getCronRun(first.runId)).toMatchObject({ status: "ok", finished_at: finished });
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", closedAt: finished });
      expect(dbGetCronJob(job.id)?.lastDurationMs).toBe(minutes * 60_000);
      expect(parentReturns()).toHaveLength(0);

      clock.mockReturnValue(finished + 60_000);
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      const next = runDispatch(job.id);
      expect(next.runId).not.toBe(first.runId);
      await runner.handleRuntimeEvent({
        topic: `ravi.session.${first.sessionName}.runtime`,
        data: { type: "turn.interrupted", _turnProvenance: { automationId: `cron:${job.id}`, cronRunId: first.runId } },
      });
      expect(getCronRun(next.runId)?.status).toBe("pending");
      expect(getCronRun(first.runId)?.status).toBe("ok");
      await Promise.all([endTurn(runner, job.id, "turn.failed"), endTurn(new CronRunner(), job.id, "turn.failed")]);
      expect(getCronRun(next.runId)).toMatchObject({ status: "error", finished_at: finished + 60_000 });
      expect(getChildRun(next.runId)?.status).toBe("closed");
      expect(parentReturns()).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  async function terminalFixture(status: "complete" | "failed" | "interrupted") {
    const { createRuntimeBootEpoch, createRuntimeTurnAttempt, terminalizeRuntimeTurnAttempt } = await import(
      "../runtime/crash-recovery-store.js"
    );
    const { recordRuntimeTraceEventOrThrow } = await import("../session-trace/runtime-trace.js");
    const job = createThreadJob();
    await new CronRunner().triggerJob(job.id);
    const { runId, sessionName } = runDispatch(job.id);
    const sessionKey = getChildRun(runId)!.childSessionKey;
    const startedAt = getCronRun(runId)!.admitted_at;
    const leaseExpiresAt = startedAt + 60_000;
    const { bootEpoch } = createRuntimeBootEpoch({ startedAt, leaseExpiresAt, instanceId: "fixture", pid: 1 });
    const identity = {
      sessionName,
      sessionKey,
      runId: "runtime-" + runId,
      turnId: "physical-" + runId,
      agentId: "test-agent",
    };
    const { attemptId } = createRuntimeTurnAttempt({
      ...identity,
      bootEpoch,
      startedAt,
      leaseExpiresAt,
      provider: "fixture",
      model: "fixture",
      checkpoint: { cursor: 1 },
      deliveryBarrier: "after_tool",
      originKind: "cron",
      turnProvenance: { origin: "cron", automationId: `cron:${job.id}`, cronRunId: runId },
    });
    terminalizeRuntimeTurnAttempt({ attemptId, status, completedAt: startedAt });
    const receipt = {
      ...identity,
      timestamp: startedAt,
      status,
      eventType: "cron.turn_terminal",
      eventGroup: "turn",
      payloadJson: { attemptId },
    };
    return { runId, job, startedAt, receipt, recordRuntimeTraceEventOrThrow };
  }

  it("settles a later terminal even when the first update fails", async () => {
    createParent();
    const first = await terminalFixture("complete");
    first.recordRuntimeTraceEventOrThrow(first.receipt);
    const second = await terminalFixture("complete");
    second.recordRuntimeTraceEventOrThrow(second.receipt);
    getDb().exec(`CREATE TEMP TRIGGER block_first BEFORE UPDATE OF status ON cron_runs
      WHEN OLD.id = (SELECT id FROM cron_runs ORDER BY rowid LIMIT 1)
      BEGIN SELECT RAISE(ABORT, 'one broken row'); END`);
    const runner = new CronRunner();
    await runner.start();
    try {
      await runner["childRunReconcile"];
      expect(getCronRun(first.runId)?.status).toBe("pending");
      expect(getCronRun(second.runId)?.status).toBe("ok");
      getDb().exec("DROP TRIGGER block_first");
      await runner["reconcileTurnOutcomes"]();
      expect(getCronRun(first.runId)?.status).toBe("ok");
      expect(parentReturns()).toHaveLength(0);
    } finally {
      await runner.stop();
    }
  });

  it.each(["complete", "failed", "interrupted"] as const)(
    "recovers only a matching logical terminal after DB reopen (%s)",
    async (status) => {
      const { pendingCronTerminals } = await import("./run-db.js");
      const { closeRouterDb } = await import("../router/router-db.js");
      createParent();
      const { runId, job, startedAt, receipt, recordRuntimeTraceEventOrThrow } = await terminalFixture(status);
      recordRuntimeTraceEventOrThrow({ ...receipt, turnId: "other" });
      recordRuntimeTraceEventOrThrow({ ...receipt, payloadJson: { attemptId: "other" } });
      recordRuntimeTraceEventOrThrow({ ...receipt, status: status === "complete" ? "failed" : "complete" });
      expect(pendingCronTerminals()).toEqual([]);
      recordRuntimeTraceEventOrThrow(receipt);
      recordRuntimeTraceEventOrThrow(receipt);
      // A fresh process cannot reuse prepared session lookups from the closed connection.
      closeSessionStore();
      closeRouterDb();
      const restarted = new CronRunner();
      await restarted.start();
      try {
        await restarted["childRunReconcile"];
        await restarted["reconcileTurnOutcomes"]();
        expect(getCronRun(runId)).toMatchObject({
          status: status === "complete" ? "ok" : "error",
          finished_at: startedAt,
        });
        expect(getChildRun(runId)?.status).toBe("closed");
        expect(pendingCronTerminals()).toEqual([]);
        expect(getChildRun(runId)?.returnState).toBe(status === "complete" ? "silent" : "error");
        expect(parentReturns()).toHaveLength(status === "complete" ? 0 : 1);
        expect(publishCalls.filter((call) => call.payload._jobId === job.id)).toHaveLength(1);
      } finally {
        await restarted.stop();
      }
    },
  );

  it("skips a scheduled run while the previous one is open; a manual run still goes", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const dispatched = publishCalls.length;

    await runner["executeJob"](dbGetCronJob(job.id)!, true);

    expect(publishCalls).toHaveLength(dispatched);
    expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(1);
    expect(dbGetCronJob(job.id)!.nextRunAt).toBeGreaterThan(Date.now());

    await runner.triggerJob(job.id);
    expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(2);
  });

  it.each(["every", "at", "cron"] as const)(
    "defers a newly scheduled %s one-shot until the open child closes",
    async (type) => {
      createParent();
      const runner = new CronRunner();
      const start = Date.UTC(2026, 0, 1);
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        const job = createThreadJob({ deleteAfterRun: true });
        await runner.triggerJob(job.id);
        const first = runDispatch(job.id);
        expect(dbGetCronJob(job.id)?.nextRunAt).toBeUndefined();
        const schedule =
          type === "every"
            ? { type, every: 60_000 }
            : type === "at"
              ? { type, at: start + 60_000 }
              : { type, cron: "* * * * *", timezone: "UTC" };
        dbUpdateCronJob(job.id, { schedule });
        runner["running"] = true;
        clock.mockReturnValue(start + 60_000);
        await runner["runDueJobs"]();
        expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(1);
        expect(getCronRun(first.runId)?.turn_status).toBeNull();
        expect(dbGetCronJob(job.id)?.nextRunAt).toBe(start + 120_000);
        await endTurn(runner, job.id, "turn.complete");
        expect(dbGetCronJob(job.id)?.nextRunAt).toBe(start + 120_000);
        clock.mockReturnValue(start + 120_000);
        await runner["runDueJobs"]();
        expect(runDispatch(job.id).runId).not.toBe(first.runId);
        expect(dbGetCronJob(job.id)?.nextRunAt).toBeUndefined();
        clock.mockReturnValue(start + 180_000);
        await runner["runDueJobs"]();
        expect(publishCalls.filter((c) => c.payload._jobId === job.id)).toHaveLength(2);
        await endTurn(runner, job.id, "turn.complete");
        expect(dbGetCronJob(job.id)).toBeNull();
      } finally {
        clock.mockRestore();
        await runner.stop();
      }
    },
  );

  it("creates no private child session when a schedule edit wins the admission race", async () => {
    createParent();
    const runner = new CronRunner();
    const job = createThreadJob({ deleteAfterRun: true });
    const clock = spyOn(Date, "now").mockReturnValue(job.nextRunAt!);
    const sessions = () => getDb().query("SELECT session_key FROM sessions ORDER BY session_key").all();
    const before = sessions();
    try {
      // The runner yields at the open-child check after reading the due job.
      const dispatch = runner["executeJob"](job, true);
      dbUpdateCronJob(job.id, { schedule: { type: "every", every: 120_000 } });
      await dispatch;
      expect(sessions()).toEqual(before);
      expect(listChildRunsForOrigin("cron", job.id)).toHaveLength(0);
      expect(publishCalls).toHaveLength(0);
      expect(dbGetCronJob(job.id)?.nextRunAt).toBe(job.nextRunAt! + 120_000);
    } finally {
      clock.mockRestore();
    }
  });

  it("closes a run left open past the stale limit as failed, then runs again", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    await runner.triggerJob(job.id);
    const stale = runDispatch(job.id);
    getDb()
      .query("UPDATE automation_child_runs SET created_at = ? WHERE id = ?")
      .run(Date.now() - THREAD_RUN_STALE_MS - 1, stale.runId);

    await runner["executeJob"](dbGetCronJob(job.id)!, true);

    expect(getChildRun(stale.runId)).toMatchObject({ status: "closed", returnState: "error" });
    expect(parentReturns()).toHaveLength(1);
    expect(String(parentReturns()[0]!.payload.prompt)).toContain("did not end within 120 min");
    // Its admission fails with it: a run that never ended never holds the job.
    expect(getCronRun(stale.runId)?.status).toBe("error");
    expect(runDispatch(job.id).runId).not.toBe(stale.runId);
  });

  it("tells a trigger's owner when its run's return is given up after a day", async () => {
    const { dbCreateTrigger } = await import("../triggers/triggers-db.js");
    createParent();
    const trigger = dbCreateTrigger({
      name: "blog-watch",
      agentId: "test-agent",
      topic: "ravi.test.blog",
      message: "read the blog",
      session: "thread",
      replySession: PARENT_KEY,
      ownerPrincipal: "operator",
      cooldownMs: 0,
    });
    const childKey = `agent:test-agent:trigger:${trigger.id}:run:tr-1`;
    getOrCreateSession(childKey, "test-agent", stateDir!, { name: "test-agent-run-tr-1" });
    openChildRun({
      id: "tr-1",
      originKind: "trigger",
      originId: trigger.id,
      originName: trigger.name,
      agentId: "test-agent",
      parentSessionKey: PARENT_KEY,
      parentSessionName: "grupo-updates",
      childSessionKey: childKey,
      childSessionName: "test-agent-run-tr-1",
    });
    // Closed a day and more ago with a return that never reached the parent.
    getDb()
      .query(
        "UPDATE automation_child_runs SET status = 'closed', return_state = 'pending', return_kind = 'result', return_text = 'x', closed_at = ? WHERE id = 'tr-1'",
      )
      .run(Date.now() - 25 * 60 * 60_000);
    const { listLocalInboxItems } = await import("../inbox/local-db.js");
    const notice = () =>
      listLocalInboxItems().find(
        (item) => item.sourceType === "run_return_undelivered" && item.sourceId === trigger.id,
      );
    const runner = new CronRunner();

    // The real notice, no module mock (one would leak into other files of the same process): with no
    // owner chat here, it is recorded in the inbox and settled.
    await runner.start();
    try {
      const deadline = Date.now() + 3_000;
      while (!notice() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    } finally {
      await runner.stop();
    }

    expect(notice()).toMatchObject({ sourceDomain: "triggers", sourceId: trigger.id });
    expect(notice()!.metadata).toMatchObject({ runId: "tr-1", originKind: "trigger", ownerPrincipal: "operator" });
    expect(getChildRun("tr-1")).toMatchObject({ returnState: "error" });
  });

  it("runs a thread job headless unless it asked for visible runs, even where a surface could show it", async () => {
    const { registerChildRunSurface } = await import("../automation/child-runs.js");
    const opened: string[] = [];
    const unregister = registerChildRunSurface({
      id: "slack-thread",
      canHost: () => true,
      open: async ({ run }) => {
        opened.push(run.id);
      },
      closeSurface: async () => true,
    });
    try {
      createParent();
      const job = createThreadJob();
      await new CronRunner().triggerJob(job.id);

      expect(opened).toEqual([]);
      const run = runDispatch(job.id);
      expect(getChildRun(run.runId)).toMatchObject({ surface: "headless" });
      expect(String(run.payload.prompt)).toContain("nothing written here reaches a chat");
    } finally {
      unregister();
    }
  });

  it("fails the admission of a visible run whose thread never started, so a later success still deletes a one-shot", async () => {
    const { bindChildRunSession, childRunSurfaceRef, registerChildRunSurface } = await import(
      "../automation/child-runs.js"
    );
    const unregister = registerChildRunSurface({
      id: "slack-thread",
      canHost: () => true,
      open: async () => {},
      closeSurface: async () => true,
    });
    try {
      createParent();
      const job = createThreadJob({ threadVisible: true, deleteAfterRun: true });
      const runner = new CronRunner();
      await runner.triggerJob(job.id);
      const [lost] = listChildRunsForOrigin("cron", job.id);
      // Its root never lands (an archived channel, say): the run goes stale, closed by reconciliation.
      getDb()
        .query("UPDATE automation_child_runs SET created_at = ? WHERE id = ?")
        .run(Date.now() - THREAD_RUN_STALE_MS - 1, lost!.id);
      runner["running"] = true;
      runner["scheduleChildRunReconcile"]();
      await runner["childRunReconcile"];
      runner["running"] = false;

      expect(getChildRun(lost!.id)).toMatchObject({ status: "closed", returnState: "error" });
      expect(getCronRun(lost!.id)?.status).toBe("error");

      await runner.triggerJob(job.id);
      const next = listChildRunsForOrigin("cron", job.id).find((run) => run.status === "open")!;
      bindChildRunSession(
        "slack-thread",
        childRunSurfaceRef(next.id),
        `${PARENT_KEY}:thread:3.4`,
        "grupo-updates-t-34",
      );
      await runner.handleRuntimeEvent({
        topic: "ravi.session.grupo-updates-t-34.runtime",
        data: {
          type: "turn.complete",
          _turnProvenance: {
            origin: "cron",
            background: true,
            automationOriginated: true,
            automationId: `cron:${job.id}`,
            cronRunId: next.id,
            reason: "prompt._cron",
          },
        },
      });

      expect(getCronRun(next.id)?.status).toBe("ok");
      expect(dbGetCronJob(job.id)).toBeNull();
    } finally {
      unregister();
    }
  });

  it("shows a run on a registered surface: launch kept for the surface, outcome settled once bound", async () => {
    const { bindChildRunSession, childRunSurfaceRef, registerChildRunSurface } = await import(
      "../automation/child-runs.js"
    );
    const opened: string[] = [];
    const closedSurfaces: string[] = [];
    const unregister = registerChildRunSurface({
      id: "slack-thread",
      canHost: () => true,
      open: async ({ run }) => {
        opened.push(run.id);
      },
      closeSurface: async (run) => {
        closedSurfaces.push(run.id);
        return true;
      },
    });
    try {
      createParent();
      const job = createThreadJob({ threadVisible: true });
      const runner = new CronRunner();
      await runner.triggerJob(job.id);

      // Nothing is published until the surface makes the run's session.
      expect(publishCalls.filter((call) => call.payload._jobId === job.id)).toHaveLength(0);
      const [run] = listChildRunsForOrigin("cron", job.id);
      expect(opened).toEqual([run!.id]);
      expect(run).toMatchObject({ surface: "slack-thread", surfaceRef: childRunSurfaceRef(run!.id) });

      const bound = bindChildRunSession(
        "slack-thread",
        childRunSurfaceRef(run!.id),
        `${PARENT_KEY}:thread:1.2`,
        "grupo-updates-t-12",
      );
      expect(bound?.launch?.source).toBeUndefined();
      expect(bound?.launch).toMatchObject({
        _cronReplyExpected: true,
        _cron: true,
        _jobId: job.id,
        _cronRunId: run!.id,
      });
      const { expectCronDelivery, recordCronDelivery } = await import("./run-db.js");
      const ref = { jobId: job.id, runId: run!.id };
      expect(expectCronDelivery(ref, "another-session", "reply")).toBe(false);
      expect(expectCronDelivery(ref, "grupo-updates-t-12", "reply")).toBe(true);
      // The run is told it is seen: what it writes reaches the parent's chat.
      expect(String(bound?.launch?.prompt)).toContain("everyone in that chat sees what you write here");

      await runner.handleRuntimeEvent({
        topic: "ravi.session.grupo-updates-t-12.runtime",
        data: {
          type: "turn.complete",
          _turnProvenance: {
            origin: "cron",
            background: true,
            automationOriginated: true,
            automationId: `cron:${job.id}`,
            cronRunId: run!.id,
            reason: "prompt._cron",
          },
        },
      });

      expect(getCronRun(run!.id)).toMatchObject({ status: "pending", turn_status: "ok" });
      expect(getChildRun(run!.id)).toMatchObject({ status: "closed", returnState: "silent" });
      expect(recordCronDelivery(ref, "grupo-updates-t-12", "reply", { status: "delivered" })?.status).toBe("ok");
      expect(getCronRun(run!.id)?.status).toBe("ok");
      expect(getChildRun(run!.id)?.status).toBe("closed");
      expect(parentReturns()).toHaveLength(0);
      expect(closedSurfaces).toEqual([run!.id]);
    } finally {
      unregister();
    }
  });

  it("prunes a job's oldest closed runs, sessions included", async () => {
    createParent();
    const job = createThreadJob();
    const runner = new CronRunner();
    const runs: string[] = [];
    for (let i = 0; i < 3; i++) {
      await runner.triggerJob(job.id);
      const run = await endTurn(runner, job.id, "turn.complete");
      runs.push(run.runId);
    }
    const oldest = getChildRun(runs[0]!)!;

    const pruned = pruneClosedChildRuns("cron", job.id, 2);

    expect(pruned).toEqual([oldest.childSessionKey]);
    expect(getChildRun(runs[0]!)).toBeNull();
    expect(getSession(oldest.childSessionKey)).toBeNull();
    expect(listChildRunsForOrigin("cron", job.id).map((run) => run.id)).toEqual([runs[2], runs[1]]);
  });
});

describe("a run whose turn a daemon restart dropped", () => {
  const MIN = 60_000;

  /**
   * The production path: the run's turn attempt belonged to a boot that died; the next boot's
   * orphaned-turn recovery judges it (a scheduled turn is never resumed) and records the verdict.
   */
  async function restartDropsTurn(sessionKey: string, sessionName: string, startedAt: number, recoveredAt: number) {
    const { createRuntimeBootEpoch, createRuntimeTurnAttempt } = await import("../runtime/crash-recovery-store.js");
    const { createLedgerOrphanedRestartTurnDeps, recoverOrphanedRestartTurns } = await import(
      "../runtime/restart-turn-recovery.js"
    );
    const deadHeartbeat = startedAt + 10 * MIN;
    createRuntimeBootEpoch({
      bootEpoch: `boot-dead-${startedAt}`,
      instanceId: "instance-dead",
      pid: 4242,
      startedAt: startedAt - 60 * MIN,
      lastHeartbeatAt: deadHeartbeat,
      leaseExpiresAt: deadHeartbeat + 120_000,
    });
    createRuntimeBootEpoch({
      bootEpoch: `boot-live-${recoveredAt}`,
      instanceId: "instance-live",
      pid: 4343,
      startedAt: recoveredAt - MIN,
      lastHeartbeatAt: recoveredAt,
      leaseExpiresAt: recoveredAt + 120_000,
    });
    createRuntimeTurnAttempt({
      attemptId: `attempt-${startedAt}`,
      turnId: `turn-${startedAt}`,
      runId: `run-${startedAt}`,
      sessionKey,
      sessionName,
      agentId: "test-agent",
      provider: "claude",
      model: "opus",
      bootEpoch: `boot-dead-${startedAt}`,
      startedAt,
      lastHeartbeatAt: deadHeartbeat,
      leaseExpiresAt: deadHeartbeat + 120_000,
      requestBlobSha256: `request-${startedAt}`,
      originKind: "cron",
      source: null,
      taskBarrierTaskId: null,
      deliveryBarrier: "after_response",
      pendingIds: [],
      metadata: {},
    });
    const outcome = await recoverOrphanedRestartTurns(
      { restartEpoch: `restart-${recoveredAt}`, currentBootEpoch: `boot-live-${recoveredAt}`, windowMs: 60 * MIN },
      {
        ...createLedgerOrphanedRestartTurnDeps(`boot-live-${recoveredAt}`, { now: () => recoveredAt }),
        hasDelivery: () => false,
        resolveSessionName: (attempt) => attempt.sessionName ?? null,
        isTerminalTaskSession: () => false,
        deliver: async () => {
          throw new Error("a scheduled turn is never resumed");
        },
      },
    );
    return outcome;
  }

  function dispatchCount(jobId: string) {
    return publishCalls.filter((call) => call.payload._jobId === jobId).length;
  }

  it("holds the slot until the restart's recovery drops the turn, then closes it and runs (35/50/65 min)", async () => {
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const run = getChildRun(first.runId)!;
      expect(run.status).toBe("open");

      // 35 min: the turn is still running as far as anyone knows; the open run holds the slot.
      now = t0 + 35 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)?.status).toBe("open");
      expect(dispatchCount(job.id)).toBe(1);

      // The daemon died mid-turn; the next boot's recovery defers the scheduled turn.
      const outcome = await restartDropsTurn(run.childSessionKey, run.childSessionName, t0 + 5_000, t0 + 40 * MIN);
      expect(outcome.skipped.map((entry) => entry.reason)).toEqual(["origin_scheduled"]);

      // 50 min: well inside the 120 min stale limit, the dropped run is closed and the slot runs.
      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "error" });
      expect(getChildRun(first.runId)?.returnText).toContain("A daemon restart interrupted the run's turn");
      expect(getCronRun(first.runId)?.status).toBe("error");
      expect(getCronRun(first.runId)?.error).toContain("A daemon restart interrupted the run's turn");
      expect(dispatchCount(job.id)).toBe(2);
      const second = runDispatch(job.id);
      expect(second.runId).not.toBe(first.runId);

      // 65 min: the new run has no restart verdict of its own; it holds the slot as usual.
      now = t0 + 65 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(second.runId)?.status).toBe("open");
      expect(dispatchCount(job.id)).toBe(2);

      // Idempotent: another pass changes nothing about the closed run.
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "error" });
      expect(getCronRun(first.runId)?.status).toBe("error");
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  /**
   * The graceful shutdown aborts the run's in-flight attempt and records no logical terminal for it. What
   * ran in the session afterwards is the caller's choice: another origin's turn, or the same run again.
   */
  async function shutdownAbortsTurn(
    run: { id: string; childSessionKey: string; childSessionName: string },
    jobId: string,
    t0: number,
    after: "none" | "other-origin" | "same-run" = "none",
  ) {
    const { createRuntimeBootEpoch, createRuntimeTurnAttempt, terminalizeRuntimeTurnAttempt } = await import(
      "../runtime/crash-recovery-store.js"
    );
    const attempt = (attemptId: string, startedAt: number, originKind: "cron" | "background", provenance: object) =>
      createRuntimeTurnAttempt({
        attemptId,
        turnId: `turn-${attemptId}`,
        runId: `run-${attemptId}`,
        sessionKey: run.childSessionKey,
        sessionName: run.childSessionName,
        agentId: "test-agent",
        provider: "claude",
        model: "opus",
        bootEpoch: "boot-shutdown",
        startedAt,
        lastHeartbeatAt: startedAt,
        leaseExpiresAt: startedAt + 120_000,
        requestBlobSha256: `request-${attemptId}`,
        originKind,
        source: null,
        turnProvenance: provenance,
        taskBarrierTaskId: null,
        deliveryBarrier: "after_response",
        pendingIds: [],
        metadata: { restartTurnAuthority: { v: 1, automation: true } },
      });
    const cron = { origin: "cron", automationId: `cron:${jobId}`, cronRunId: run.id, reason: "prompt._cron" };
    createRuntimeBootEpoch({
      bootEpoch: "boot-shutdown",
      instanceId: "instance-shutdown",
      pid: 4242,
      startedAt: t0 - MIN,
      lastHeartbeatAt: t0 + 35 * MIN,
      leaseExpiresAt: t0 + 60 * MIN,
    });
    attempt("attempt-cron", t0 + 5_000, "cron", cron);
    terminalizeRuntimeTurnAttempt({
      attemptId: "attempt-cron",
      status: "aborted",
      completedAt: t0 + 40 * MIN,
      metadata: { terminalReason: "shutdown_all" },
    });
    // A detached job reports back into the session on the next boot: another origin's turn.
    if (after === "other-origin")
      attempt("attempt-job-outcome", t0 + 41 * MIN, "background", {
        origin: "background",
        automationId: "job:job_1",
        reason: "prompt._jobOutcome",
      });
    // The restored prompt of the very same run began: its turn may still end the run.
    if (after === "same-run") attempt("attempt-replay", t0 + 41 * MIN, "cron", cron);
  }

  it("closes a run whose turn the daemon's own shutdown aborted, even after a later turn ran (35/50/65 min)", async () => {
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const run = getChildRun(first.runId)!;

      // 35 min: the turn is still running as far as anyone knows; the open run holds the slot.
      now = t0 + 35 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)?.status).toBe("open");
      expect(dispatchCount(job.id)).toBe(1);

      await shutdownAbortsTurn(run, job.id, t0, "other-origin");

      // 50 min: well inside the 120 min stale limit, the aborted run is closed and the slot runs.
      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "error" });
      expect(getChildRun(first.runId)?.returnText).toContain("A daemon restart interrupted the run's turn");
      expect(getCronRun(first.runId)?.status).toBe("error");
      expect(dispatchCount(job.id)).toBe(2);
      const second = runDispatch(job.id);
      expect(second.runId).not.toBe(first.runId);

      // 65 min: the new run has no shutdown evidence of its own; it holds the slot as usual.
      now = t0 + 65 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(second.runId)?.status).toBe("open");
      expect(dispatchCount(job.id)).toBe(2);
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("keeps the aborted run open, with its admission pending, once the same run's turn began again", async () => {
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      await shutdownAbortsTurn(getChildRun(first.runId)!, job.id, t0, "same-run");

      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "open" });
      expect(getCronRun(first.runId)?.status).toBe("pending");
      expect(dispatchCount(job.id)).toBe(1);
      expect(parentReturns()).toHaveLength(0);
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("trims the job's closed runs after an early close, as the turn-outcome path does", async () => {
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      // The job already keeps as many closed runs as the retention allows.
      for (let index = 0; index < CHILD_RUNS_KEPT_PER_ORIGIN; index++) {
        const childKey = `agent:test-agent:cron:${job.id}:run:old-${index}`;
        getOrCreateSession(childKey, "test-agent", stateDir!, { name: `test-agent-run-old-${index}` });
        const old = openChildRun({
          id: `old-${index}`,
          originKind: "cron",
          originId: job.id,
          originName: job.name,
          agentId: "test-agent",
          parentSessionKey: PARENT_KEY,
          parentSessionName: "grupo-updates",
          childSessionKey: childKey,
          childSessionName: `test-agent-run-old-${index}`,
        });
        await closeChildRun(old, null);
      }
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      await shutdownAbortsTurn(getChildRun(first.runId)!, job.id, t0, "other-origin");

      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed" });
      // Twenty closed runs stay, the new run is open: the oldest closed one went with its session.
      const runs = listChildRunsForOrigin("cron", job.id, 100);
      expect(runs.filter((run) => run.status === "closed")).toHaveLength(CHILD_RUNS_KEPT_PER_ORIGIN);
      expect(runs.find((run) => run.id === "old-0")).toBeUndefined();
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("does nothing when the admission write fails: no abort, the slot stays taken, no new launch", async () => {
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const run = getChildRun(first.runId)!;
      await shutdownAbortsTurn(run, job.id, t0, "other-origin");
      const settle = spyOn(runner as never, "settleCronAdmissionWithRun" as never).mockImplementationOnce((() => {
        throw new Error("admission write failed");
      }) as never);

      // 50 min: the early close is undone with its write. As before this change, the run keeps holding the slot.
      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(settle).toHaveBeenCalledTimes(1);
      expect(getChildRun(first.runId)).toMatchObject({ status: "open", returnState: "none" });
      expect(getCronRun(first.runId)?.status).toBe("pending");
      expect(dispatchCount(job.id)).toBe(1);
      expect(parentReturns()).toHaveLength(0);
      expect(
        emittedEvents.some(
          (event) => event.topic === "ravi.session.abort" && event.data.sessionName === run.childSessionName,
        ),
      ).toBe(false);

      // The next pass closes it for good and the slot runs once.
      now = t0 + 51 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "error" });
      expect(getCronRun(first.runId)?.status).toBe("error");
      expect(dispatchCount(job.id)).toBe(2);
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("settles the cron admission in the write that closes the run, so a crash before the return loses nothing", async () => {
    const { reconcileChildRuns } = await import("../automation/child-runs.js");
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      await shutdownAbortsTurn(getChildRun(first.runId)!, job.id, t0, "other-origin");

      // The daemon goes down after the close and before the error return reaches the parent.
      now = t0 + 50 * MIN;
      failParentReturns = true;
      const interrupted = await reconcileChildRuns({
        now,
        releaseSource: "test",
        settleClosed: (run, reason) => runner["settleCronAdmissionWithRun"](run, reason),
      });
      expect(interrupted.staleClosed.map((closed) => closed.id)).toEqual([first.runId]);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "pending" });
      // The admission failed with the child: nothing is left `pending` for the next boot to miss.
      expect(getCronRun(first.runId)).toMatchObject({ status: "error", turn_status: "error" });
      expect(getCronRun(first.runId)?.error).toContain("A daemon restart interrupted the run's turn");

      // The next boot delivers the return once and finds nothing else to close or fail.
      failParentReturns = false;
      const next = await reconcileChildRuns({
        now,
        releaseSource: "test",
        settleClosed: (run, reason) => runner["settleCronAdmissionWithRun"](run, reason),
      });
      expect(next.staleClosed).toEqual([]);
      expect(next.redelivered).toBe(1);
      expect(getChildRun(first.runId)).toMatchObject({ status: "closed", returnState: "error" });
      expect(parentReturns()).toHaveLength(1);
      expect(getCronRun(first.runId)?.status).toBe("error");
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("keeps the run open when its session ran another turn after the recovery verdict", async () => {
    const { createRuntimeTurnAttempt } = await import("../runtime/crash-recovery-store.js");
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const run = getChildRun(first.runId)!;
      await restartDropsTurn(run.childSessionKey, run.childSessionName, t0 + 5_000, t0 + 40 * MIN);
      // Something woke the run's session again: that turn may still end the run.
      createRuntimeTurnAttempt({
        attemptId: "attempt-later",
        turnId: "turn-later",
        runId: "run-later",
        sessionKey: run.childSessionKey,
        sessionName: run.childSessionName,
        agentId: "test-agent",
        provider: "claude",
        model: "opus",
        bootEpoch: `boot-live-${t0 + 40 * MIN}`,
        // Inside the live boot's lease (it ends at recovery + 120 s).
        startedAt: t0 + 40 * MIN + 30_000,
        lastHeartbeatAt: t0 + 40 * MIN + 30_000,
        leaseExpiresAt: t0 + 40 * MIN + 90_000,
        requestBlobSha256: "request-later",
        originKind: "cron",
        source: null,
        taskBarrierTaskId: null,
        deliveryBarrier: "after_response",
        pendingIds: [],
        metadata: {},
      });

      now = t0 + 50 * MIN;
      await runner["executeJob"](dbGetCronJob(job.id)!, true);
      expect(getChildRun(first.runId)?.status).toBe("open");
      expect(dispatchCount(job.id)).toBe(1);
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });

  it("is closed by the background reconcile too, with its cron admission failed", async () => {
    const { reconcileChildRuns } = await import("../automation/child-runs.js");
    createParent();
    const t0 = Date.now();
    let now = t0;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    const runner = new CronRunner();
    try {
      const job = createThreadJob({ schedule: { type: "every", every: 15 * MIN } });
      await runner.triggerJob(job.id);
      const first = runDispatch(job.id);
      const run = getChildRun(first.runId)!;

      // Before any restart verdict the reconcile leaves a young run alone.
      now = t0 + 35 * MIN;
      expect((await reconcileChildRuns({ now, releaseSource: "test" })).staleClosed).toHaveLength(0);

      await restartDropsTurn(run.childSessionKey, run.childSessionName, t0 + 5_000, t0 + 40 * MIN);
      now = t0 + 50 * MIN;
      const result = await reconcileChildRuns({ now, releaseSource: "test" });
      expect(result.staleClosed.map((closed) => closed.id)).toEqual([first.runId]);
      expect(getChildRun(first.runId)?.returnText).toContain("A daemon restart interrupted the run's turn");
      await runner["failUnsettledCronRun"](result.staleClosed[0]!, result.staleClosed[0]!.returnText!);
      expect(getCronRun(first.runId)?.status).toBe("error");

      // A second pass finds nothing left to close.
      expect((await reconcileChildRuns({ now, releaseSource: "test" })).staleClosed).toHaveLength(0);
    } finally {
      clock.mockRestore();
      await runner.stop();
    }
  });
});
