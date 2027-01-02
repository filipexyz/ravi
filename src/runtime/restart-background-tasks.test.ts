import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { reconcileThreadWaitBlocked, THREAD_WAIT_BLOCKED_FIRST_MS } from "../threads/wait-blocked.js";
import { findThreadBackgroundTask, readThreadWaitsBatch } from "../threads/wait.js";
import { getOrCreateSession, getSession } from "../router/sessions.js";
import { readNativeWake, boundTaskPublisher, nativeWakeDestination } from "./background-task-target.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  BACKGROUND_TASK_LOST_EVENT,
  createStoreLostBackgroundTaskDeps,
  markRestartTaskReportDelivered,
  recoverLostBackgroundTasks,
  RESTART_TASK_REPORT_RELEASED_EVENT,
  reopenRestartReports,
  returnRestartTaskReport,
  reportRestartTasks,
  takeRestartTaskReport,
} from "./restart-background-tasks.js";

let stateDir: string | null = null;
const sessionKey = "agent:main:main:thread:1795873829.723429";
const sessionName = "main-t-1795873829723429";
const bootStartedAt = 1_795_900_000_000;
let publish: ReturnType<typeof mock>;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-restart-background-tasks-");
  getOrCreateSession(sessionKey, "main", "/tmp/ravi", { name: sessionName });
  publish = mock(async () => {});
});
afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function task(
  eventType: string,
  taskId: string,
  timestamp: number,
  key = sessionKey,
  description = "focused tests",
  runId?: string,
) {
  recordSessionEvent({
    sessionKey: key,
    sessionName: key === sessionKey ? sessionName : key,
    agentId: "main",
    eventType,
    eventGroup: "session",
    timestamp,
    payloadJson: {
      taskId,
      runId,
      sessionCreatedAt: getSession(key)?.createdAt,
      origin: { turnAuthority: "unrestricted" },
      toolUseId: `tool-${taskId}`,
      description,
      turnActive: false,
    },
  });
}

async function recover(excludeSessionKeys?: Set<string>) {
  return recoverLostBackgroundTasks(
    { restartEpoch: "restart_test", reason: "supervised_restart", bootStartedAt, excludeSessionKeys },
    { ...createStoreLostBackgroundTaskDeps(publish), now: () => bootStartedAt },
  );
}

// The reminder uses the age of the failed turn, separately from the one-hour
// task lifetime. No CI follow, handoff or decision can mask the task in this fixture.
async function blockedReminder(now: number) {
  const failedAt = bootStartedAt - THREAD_WAIT_BLOCKED_FIRST_MS;
  const waits: string[] = [];
  await reconcileThreadWaitBlocked(
    {
      requestId: "task-wait",
      open: true,
      childSessionKey: sessionKey,
      childSessionName: sessionName,
      turn: { turnId: "failed", startedAt: failedAt - 1, completedAt: failedAt },
      health: { state: "attention", reason: "failed", turnId: "failed", since: failedAt },
      queuedPrompt: false,
      retained: false,
    },
    {
      now,
      informParent: async ({ wait }) => {
        waits.push(wait.kind + "-" + wait.ref);
        return "sent";
      },
    },
  );
  return waits;
}

describe("background tasks lost in a daemon restart", () => {
  it("limits retries to their own tasks and waits for the ACK before exclusion", async () => {
    task("background_task.started", "held", bootStartedAt - 100);
    const deps = createStoreLostBackgroundTaskDeps(publish);
    const input = { restartEpoch: "retry", reason: "restart", bootStartedAt };
    await recoverLostBackgroundTasks({ ...input, onlySessionKeys: new Set(["another"]) }, deps);
    expect(publish).not.toHaveBeenCalled();
    const excludeSessionKeys = new Set([sessionKey]);
    const held = await recoverLostBackgroundTasks(
      { ...input, excludeSessionKeys, hasPendingAck: (key) => key === sessionKey },
      deps,
    );
    expect(held.skipped).toEqual([{ sessionKey, reason: "ack_pending" }]);
    const result = await recoverLostBackgroundTasks({ ...input, excludeSessionKeys }, deps);
    expect(result.skipped).toEqual([{ sessionKey, reason: "woken_by_restart" }]);
    expect(publish).not.toHaveBeenCalled();
    expect((await recover()).woken).toEqual([]);
  });
  it.each(["skipped", "delivered", "approval"] as const)(
    "waits for a real deferred outcome before reporting a lost task (%s)",
    async (mode) => {
      task("background_task.started", "before-lease", bootStartedAt - 60_000);
      const input = { restartEpoch: "update", reason: "supervised_restart", bootStartedAt };
      const deps = createStoreLostBackgroundTaskDeps(publish);
      const keys = new Set([sessionKey]);
      await recoverLostBackgroundTasks({ ...input, excludeSessionKeys: keys, deferredSessionKeys: keys }, deps);
      expect(publish).not.toHaveBeenCalled();
      const result = await recoverLostBackgroundTasks(
        {
          ...input,
          onlySessionKeys: keys,
          excludeSessionKeys: mode === "delivered" ? keys : undefined,
          holdForApproval: () => mode === "approval",
        },
        deps,
      );
      if (mode === "approval") {
        expect(result.skipped).toEqual([{ sessionKey, reason: "approval_pending" }]);
        expect(publish).not.toHaveBeenCalled();
        expect((await recoverLostBackgroundTasks({ ...input, onlySessionKeys: keys }, deps)).woken).toEqual([
          sessionName,
        ]);
      } else if (mode === "delivered") expect(result.skipped).toEqual([{ sessionKey, reason: "woken_by_restart" }]);
      else expect(result.woken).toEqual([sessionName]);
      expect(publish).toHaveBeenCalledTimes(mode === "delivered" ? 0 : 1);
      expect((await recover()).woken).toEqual([]);
    },
  );

  it("B8 separates held and eligible starts before boot publication", async () => {
    recordSessionEvent({
      sessionKey,
      sessionName,
      agentId: "main",
      eventType: "background_task.started",
      eventGroup: "session",
      timestamp: bootStartedAt - 200,
      payloadJson: {
        taskId: "held",
        sessionCreatedAt: getSession(sessionKey)!.createdAt,
        origin: { turnAuthority: "restricted" },
      },
    });
    task("background_task.started", "allowed", bootStartedAt - 100);

    const boot = await recover();
    // A late refusal by the publisher would add publish_failed here.
    expect(boot.skipped).toEqual([{ sessionKey, reason: "no_turn_authority" }]);
    expect(boot.woken).toEqual([sessionName]);
    expect(publish).toHaveBeenCalledTimes(1);
    const notice = readNativeWake(publish.mock.calls[0]![1]._nativeWakeId);
    expect(notice?.prompt._backgroundTask?.taskIds).toEqual(["allowed"]);
    expect(await recover()).toEqual({ woken: [], skipped: [] });
  });

  it("B8 never revives a held, missing or malformed registration through a report", async () => {
    for (const [taskId, turnAuthority] of [
      ["held", "restricted"],
      ["legacy", undefined],
      ["bad", true],
      ["good", "unrestricted"],
    ] as const) {
      // An earlier eligible start must not rescue its restricted replacement.
      task("background_task.started", taskId, bootStartedAt - 200);
      recordSessionEvent({
        sessionKey,
        sessionName,
        agentId: "main",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: bootStartedAt - 100,
        payloadJson: {
          taskId,
          sessionCreatedAt: getSession(sessionKey)!.createdAt,
          ownerAgentId: "main",
          automationRunId: null,
          origin: { turnAuthority },
        },
      });
    }
    const deps = createStoreLostBackgroundTaskDeps(publish);
    reportRestartTasks(deps, bootStartedAt, sessionKey, "main", "b8", sessionName, new Set());
    const returned = takeRestartTaskReport({
      sessionKey,
      sessionName,
      agentId: "main",
      restartEpoch: "b8",
      at: bootStartedAt,
    });
    expect(returned.map((item) => item.taskId)).toEqual(["good"]);
  });

  it("B8 requires proof before writing a receipt and when restoring it", async () => {
    const owner = getSession(sessionKey)!;
    const send = boundTaskPublisher(owner, sessionName, publish);
    const meta = { kind: "native_task_finished", taskIds: ["b8"] };
    for (const originTurnAuthority of [undefined, "restricted", "unknown", true]) {
      await expect(send(sessionName, { _backgroundTask: { ...meta, originTurnAuthority } })).rejects.toMatchObject({
        retryable: false,
        mayHaveRun: false,
      });
    }
    expect(publish).not.toHaveBeenCalled();
    expect(getDb().query("SELECT id FROM native_task_wakes").all()).toHaveLength(0);
    await send(sessionName, { _backgroundTask: { ...meta, originTurnAuthority: "unrestricted" } });
    const id = publish.mock.calls[0]![1]._nativeWakeId;
    expect(readNativeWake(id)).toBeDefined();
    getDb().query("UPDATE native_task_wakes SET binding=json_remove(binding,'$.turnAuthority') WHERE id=?").run(id);
    expect(readNativeWake(id)).toBeUndefined();
  });

  it("wakes the session once for a task the previous process left open", async () => {
    task("background_task.started", "bjl2volve", bootStartedAt - 6 * 60_000);
    const outcome = await recover();
    expect(outcome.woken).toEqual([sessionName]);
    expect(publish).toHaveBeenCalledTimes(1);
    const [target, wire, options] = publish.mock.calls[0]!;
    const payload = readNativeWake(wire._nativeWakeId)?.prompt;
    expect(target).toBe(sessionName);
    expect((payload as { prompt: string }).prompt).toContain("bjl2volve (focused tests)");
    expect((payload as { prompt: string }).prompt).toContain("O daemon reiniciou");
    expect(payload).toMatchObject({ _backgroundTask: { kind: "native_task_lost", taskIds: ["bjl2volve"] } });
    expect((options as { messageId: string }).messageId).toContain("restart_test");

    // The next boot does not report it again.
    publish.mockClear();
    expect((await recover()).woken).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("leaves finished tasks, tasks of the current boot and tasks outside the window alone", async () => {
    task("background_task.started", "done", bootStartedAt - 60_000);
    task("background_task.finished", "done", bootStartedAt - 30_000);
    task("background_task.started", "this-boot", bootStartedAt + 1_000);
    task("background_task.started", "ancient", bootStartedAt - 2 * 60 * 60_000);
    expect((await recover()).woken).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not wake a replacement with the previous generation's open task", async () => {
    task("background_task.started", "previous", bootStartedAt - 100);
    getDb().query("UPDATE sessions SET created_at=created_at+1 WHERE session_key=?").run(sessionKey);
    task("background_task.started", "current", bootStartedAt - 50);
    expect((await recover()).woken).toEqual([sessionName]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(readNativeWake(publish.mock.calls[0]![1]._nativeWakeId)?.prompt._backgroundTask?.taskIds).toEqual([
      "current",
    ]);
  });

  it("does not wake a session the restart already resumes", async () => {
    task("background_task.started", "bjl2volve", bootStartedAt - 60_000);
    const outcome = await recover(new Set([sessionKey]));
    expect(outcome.woken).toEqual([]);
    expect(outcome.skipped).toEqual([{ sessionKey, reason: "woken_by_restart" }]);
    expect(publish).not.toHaveBeenCalled();
    // A second restart within the window does not wake it for the same task.
    expect((await recover()).woken).toEqual([]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps the task open for the next boot when the wake cannot be published", async () => {
    task("background_task.started", "bjl2volve", bootStartedAt - 60_000);
    publish = mock(async () => {
      throw new Error("queue unavailable");
    });
    expect((await recover()).skipped).toEqual([{ sessionKey, reason: "publish_failed" }]);
    publish = mock(async () => {});
    expect((await recover()).woken).toEqual([sessionName]);
  });

  it("delivers to the open parent and rechecks the link on a retry after closure", async () => {
    const parentKey = "agent:main:main";
    getOrCreateSession(parentKey, "main", "/tmp/ravi", { name: "parent" });
    runThreadMutation(
      getDb(),
      `INSERT INTO slack_thread_lifecycle (request_id, source, status, parent_session_key, parent_session_name,
         account_id, instance_id, platform_chat_id, initial_prompt, child_session_key, child_session_name, created_at, updated_at)
       VALUES ('task-parent', 'action', 'open', ?, 'parent', 'test', 'test', 'D1', 'test', ?, ?, ?, ?)`,
      parentKey,
      sessionKey,
      sessionName,
      bootStartedAt,
      bootStartedAt,
    );
    const send = boundTaskPublisher(getSession(sessionKey)!, sessionName, publish);
    const payload = {
      prompt: "deadline",
      _backgroundTask: { originTurnAuthority: "unrestricted", kind: "native_task_overdue", taskIds: ["one"] },
    };
    await send("parent", payload);
    const queued = publish.mock.calls[0]![1];
    expect(nativeWakeDestination(queued)).toBe("parent");
    expect(publish.mock.calls[0]![0]).toBe("parent");
    runThreadMutation(getDb(), "UPDATE slack_thread_lifecycle SET status = 'closed' WHERE request_id = 'task-parent'");
    expect(nativeWakeDestination(queued)).toBeUndefined();
    await expect(send("parent", payload)).rejects.toThrow("destination changed");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("checks the destination at delivery and never forwards to an unrelated parent or owner", async () => {
    const send = boundTaskPublisher(getSession(sessionKey)!, sessionName, publish);
    const payload = {
      _backgroundTask: { originTurnAuthority: "unrestricted", kind: "native_task_finished", taskIds: ["one"] },
    };
    await send(sessionName, payload);
    await expect(send("unrelated", payload)).rejects.toThrow("destination changed");
    await expect(
      boundTaskPublisher({ ...getSession(sessionKey)!, agentId: "other" }, sessionName, publish)(sessionName, payload),
    ).rejects.toThrow("destination changed");
    await expect(
      boundTaskPublisher(
        { ...getSession(sessionKey)!, sessionKey: "other-key" },
        sessionName,
        publish,
      )(sessionName, payload),
    ).rejects.toThrow("destination changed");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  for (const terminal of ["background_task.finished", BACKGROUND_TASK_LOST_EVENT]) {
    for (const closed of [false, true]) {
      it(`orders equal timestamps by insertion for ${terminal}, replacement closed=${closed}`, async () => {
        const at = bootStartedAt - 1;
        task("background_task.started", "same", at);
        task(terminal, "same", at);
        task("background_task.started", "same", at);
        if (closed) task(terminal, "same", at);
        const individual = () => findThreadBackgroundTask(sessionKey, bootStartedAt + 1);
        const batch = () => readThreadWaitsBatch(bootStartedAt + 1, () => null).get(sessionKey);
        expect(individual()).toEqual(closed ? null : { taskId: "same", startedAt: at });
        expect(batch()).toEqual(closed ? undefined : { kind: "task", ref: "same", since: at });
        expect(await blockedReminder(bootStartedAt - 1)).toEqual([]);
        expect(await blockedReminder(bootStartedAt)).toEqual(closed ? [] : ["task-same"]);
        expect(await blockedReminder(bootStartedAt + 1)).toEqual([]);
        expect((await recover()).woken).toEqual(closed ? [] : [sessionName]);
        expect(individual()).toBeNull();
        expect(batch()).toBeUndefined();
        expect((await recover()).woken).toEqual([]);
        expect(publish).toHaveBeenCalledTimes(closed ? 0 : 1);
      });
    }
  }

  it("replaces an open run and ignores its late terminal in every durable reader", async () => {
    const at = bootStartedAt - 1;
    task("background_task.started", "same", at, sessionKey, "old", "01");
    task("background_task.started", "same", at, sessionKey, "current", "02");
    task("background_task.finished", "same", at, sessionKey, "old", "01");
    expect(findThreadBackgroundTask(sessionKey, bootStartedAt)?.taskId).toBe("same");
    expect(readThreadWaitsBatch(bootStartedAt, () => null).get(sessionKey)?.ref).toBe("same");
    expect(await blockedReminder(bootStartedAt)).toEqual(["task-same"]);
    expect((await recover()).woken).toEqual([sessionName]);
    const prompt = readNativeWake(publish.mock.calls[0]![1]._nativeWakeId)?.prompt;
    expect(prompt?._backgroundTask?.taskIds).toEqual(["same"]);
    expect(prompt?.prompt).toContain("current");
    expect(prompt?.prompt).not.toContain("(old)");
    expect((await recover()).woken).toEqual([]);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("does not keep a six-hour-old task alive just to issue a blocked-wait reminder", async () => {
    task("background_task.started", "expired", bootStartedAt - THREAD_WAIT_BLOCKED_FIRST_MS);
    expect(await blockedReminder(bootStartedAt)).toEqual([]);
    expect((await recover()).woken).toEqual([]);
  });

  it("recovers a silent run once even if a prior run with its task id finished", async () => {
    task("background_task.started", "again", bootStartedAt - 60000);
    task("background_task.finished", "again", bootStartedAt - 50000);
    task("background_task.started", "again", bootStartedAt - 40000);
    task("background_task.overdue", "again", bootStartedAt - 10000);
    const startedAt = bootStartedAt - 40000;
    const batch = () => readThreadWaitsBatch(bootStartedAt + 1, () => null).get(sessionKey);
    expect(findThreadBackgroundTask(sessionKey, bootStartedAt)).toEqual({ taskId: "again", startedAt });
    expect(batch()).toEqual({ kind: "task", ref: "again", since: startedAt });
    await recover();
    expect(findThreadBackgroundTask(sessionKey, bootStartedAt + 1)).toBeNull();
    expect(batch()).toBeUndefined();
    await recover();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(readNativeWake(publish.mock.calls[0]![1]._nativeWakeId)?.prompt).toMatchObject({
      _backgroundTask: { kind: "native_task_lost", taskIds: ["again"] },
    });
  });

  it("groups several open tasks of one session into a single wake", async () => {
    task("background_task.started", "a", bootStartedAt - 60_000);
    task("background_task.started", "b", bootStartedAt - 50_000);
    await recover();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(readNativeWake(publish.mock.calls[0]![1]._nativeWakeId)?.prompt).toMatchObject({
      _backgroundTask: { taskIds: ["a", "b"] },
    });
  });

  it("skips a session that no longer exists", async () => {
    task("background_task.started", "gone", bootStartedAt - 60_000, "agent:main:deleted");
    expect((await recover()).skipped).toEqual([{ sessionKey: "agent:main:deleted", reason: "session_missing" }]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("records the lost event the recovery uses to skip the task later", async () => {
    expect(BACKGROUND_TASK_LOST_EVENT).toBe("background_task.lost");
  });
});

describe("a restart turn that lost every input before its receipt (B26)", () => {
  it.each(["emptiedFirst", "receiptOnly"] as const)(
    "keeps the session's open tasks for native recovery only when the turn was emptied first (%s)",
    async (mode) => {
      task("background_task.started", "recent", bootStartedAt - 60_000);
      if (mode === "emptiedFirst") {
        // Every input expired before the ACK wrote the receipt: no report to return yet.
        expect(
          takeRestartTaskReport({
            sessionKey,
            sessionName,
            agentId: "main",
            restartEpoch: "restart_test",
            at: bootStartedAt,
          }),
        ).toEqual([]);
      }
      // The receipt arrives afterwards.
      reportRestartTasks(
        createStoreLostBackgroundTaskDeps(publish),
        bootStartedAt,
        sessionKey,
        "main",
        "restart_test",
        sessionName,
        new Set(),
      );
      const outcome = await recover();
      // Emptied: the receipt does not attribute the task and native recovery wakes it once.
      // Receipt only: the turn ran, the receipt reports the task and nothing else wakes it.
      expect(outcome.woken).toEqual(mode === "emptiedFirst" ? [sessionName] : []);
      expect(publish).toHaveBeenCalledTimes(mode === "emptiedFirst" ? 1 : 0);
    },
  );
});

describe("giving a restart task report back needs the claim it undoes (security N1)", () => {
  const count = (eventType: string) =>
    (
      getDb()
        .prepare("SELECT COUNT(*) AS n FROM session_events WHERE session_key = ? AND event_type = ?")
        .get(sessionKey, eventType) as { n: number }
    ).n;
  const attribute = () => {
    task("background_task.started", "t1", bootStartedAt - 60_000);
    reportRestartTasks(
      createStoreLostBackgroundTaskDeps(publish),
      bootStartedAt,
      sessionKey,
      "main",
      "restart_test",
      sessionName,
      new Set(),
    );
  };

  it.each([-1, 0, 1])("checks an unversioned start against session creation at offset %i", (offset) => {
    const startedAt = bootStartedAt - 100;
    getDb()
      .query("UPDATE sessions SET created_at=? WHERE session_key=?")
      .run(startedAt + offset, sessionKey);
    recordSessionEvent({
      sessionKey,
      sessionName,
      agentId: "main",
      eventType: "background_task.started",
      eventGroup: "session",
      timestamp: startedAt,
      payloadJson: { taskId: "old" },
    });
    const deps = { ...createStoreLostBackgroundTaskDeps(publish), now: () => bootStartedAt };
    const [open] = deps.listOpenTasks({ since: startedAt, before: bootStartedAt, sessionKey });
    expect(open!.sessionCreatedAt).toBeNull();
    expect(deps.resolveSession(open!)?.sessionKey).toBe(offset <= 0 ? sessionKey : undefined);
    reportRestartTasks(deps, bootStartedAt, sessionKey, "main", "restart_test", sessionName, new Set());
    expect(count(BACKGROUND_TASK_LOST_EVENT)).toBe(offset <= 0 ? 1 : 0);
    expect(deps.listOpenTasks({ since: startedAt, before: bootStartedAt, sessionKey })).toHaveLength(
      offset <= 0 ? 0 : 1,
    );
  });

  it.each([false, true])("never infers generation from a report timestamp — replaced=%s", (replaced) => {
    const startedAt = bootStartedAt - 100;
    getDb()
      .query("UPDATE sessions SET created_at=? WHERE session_key=?")
      .run(startedAt - 1, sessionKey);
    recordSessionEvent({
      sessionKey,
      sessionName,
      agentId: "main",
      eventType: BACKGROUND_TASK_LOST_EVENT,
      eventGroup: "session",
      timestamp: bootStartedAt,
      payloadJson: { taskId: "old", restartEpoch: "legacy", reason: "reported_by_restart_turn" },
    });
    if (replaced)
      getDb()
        .query("UPDATE sessions SET created_at=? WHERE session_key=?")
        .run(startedAt + 1, sessionKey);
    expect(
      takeRestartTaskReport({
        sessionKey,
        sessionName,
        agentId: "main",
        restartEpoch: "legacy",
        at: bootStartedAt + 1,
      }),
    ).toEqual([]);
  });

  it.each(["expired", "replaced"] as const)(
    "records an accepted turn after expiry only for its own generation — %s",
    async (mode) => {
      task("background_task.started", "t1", bootStartedAt - 60_000, sessionKey, "held", "run-1");
      getDb()
        .query("UPDATE sessions SET ephemeral=1, expires_at=1, created_at=created_at+? WHERE session_key=?")
        .run(mode === "replaced" ? 1 : 0, sessionKey);
      const deps = createStoreLostBackgroundTaskDeps(publish);
      expect((await recover()).woken).toEqual([]);
      expect(count(BACKGROUND_TASK_LOST_EVENT)).toBe(0);
      for (let attempt = 0; attempt < 2; attempt++)
        reportRestartTasks(deps, bootStartedAt, sessionKey, "main", "restart_test", sessionName, new Set());
      expect(count(BACKGROUND_TASK_LOST_EVENT)).toBe(mode === "expired" ? 1 : 0);
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("does not return an earlier generation's report after the same agent reuses the session key", () => {
    attribute();
    expect(count(BACKGROUND_TASK_LOST_EVENT)).toBe(1);
    getDb().query("UPDATE sessions SET created_at=created_at+1 WHERE session_key=?").run(sessionKey);
    expect(
      takeRestartTaskReport({
        sessionKey,
        sessionName,
        agentId: "main",
        restartEpoch: "restart_test",
        at: bootStartedAt,
      }),
    ).toEqual([]);
  });

  it.each(["released", "return_pending", "delivered"] as const)(
    "B29 retries only an exact pending return and respects intervening admission — %s",
    async (state) => {
      attribute();
      const claim = { sessionKey, restartEpoch: "restart_test", taskIds: ["t1"] };
      expect(
        takeRestartTaskReport({
          sessionKey,
          sessionName,
          agentId: "main",
          restartEpoch: claim.restartEpoch,
          at: bootStartedAt,
        }),
      ).toHaveLength(1);
      getDb().exec(`CREATE TEMP TRIGGER block_loss BEFORE DELETE ON session_events WHEN OLD.event_type='background_task.lost'
        BEGIN SELECT RAISE(ABORT, 'fixture loss retained'); END`);
      try {
        expect(returnRestartTaskReport({ ...claim, taskIds: ["t2"] })).toBeFalse();
        if (state !== "released") {
          expect(returnRestartTaskReport(claim)).toBeTrue();
          expect(markRestartTaskReportDelivered({ ...claim, taskIds: ["t2"] })).toBeFalse();
          if (state === "delivered") expect(markRestartTaskReportDelivered(claim)).toBeTrue();
        }
      } finally {
        getDb().exec("DROP TRIGGER block_loss");
      }
      const retry = state === "return_pending";
      expect((await recover()).woken).toEqual(retry ? [sessionName] : []);
      expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(retry ? 0 : 1);
      expect((await recover()).woken).toEqual([]);
      expect(publish).toHaveBeenCalledTimes(retry ? 1 : 0);
    },
  );

  it.each([
    "forged",
    "otherTasks",
    "otherEpoch",
    "claimed",
    "deliveredThenReturned",
    "deliveredOtherTasksThenReturned",
    "deliveredNoTasksThenReturned",
  ] as const)("%s", (mode) => {
    attribute();
    const reported = count(BACKGROUND_TASK_LOST_EVENT);
    expect(reported).toBeGreaterThan(0);
    if (mode !== "forged") {
      expect(
        takeRestartTaskReport({
          sessionKey,
          sessionName,
          agentId: "main",
          restartEpoch: "restart_test",
          at: bootStartedAt,
        }).map((t) => t.taskId),
      ).toEqual(["t1"]);
    }
    // The wake was admitted by its origin: a later copy of it (forged, or redelivered after a rename) undoes nothing.
    if (mode === "deliveredThenReturned")
      expect(markRestartTaskReportDelivered({ sessionKey, restartEpoch: "restart_test", taskIds: ["t1"] })).toBe(true);
    // A wake for the same key and epoch that names other tasks (or none) is not the delivery of this claim: the
    // claim stays returnable (security N1, c60927a).
    if (mode === "deliveredOtherTasksThenReturned")
      expect(markRestartTaskReportDelivered({ sessionKey, restartEpoch: "restart_test", taskIds: ["t2"] })).toBe(false);
    if (mode === "deliveredNoTasksThenReturned")
      expect(markRestartTaskReportDelivered({ sessionKey, restartEpoch: "restart_test", taskIds: [] })).toBe(false);
    const delivered = mode === "deliveredThenReturned";
    const returnable = mode === "claimed" || (mode.startsWith("delivered") && !delivered);
    const returned = returnRestartTaskReport({
      sessionKey,
      restartEpoch: mode === "otherEpoch" ? "restart_other" : "restart_test",
      taskIds: mode === "otherTasks" ? ["t1", "t2"] : ["t1"],
    });
    // Only the claim this key made for this epoch, with exactly these tasks, is undone.
    expect(returned).toBe(returnable);
    expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(mode === "forged" ? 0 : returnable ? 0 : 1);
    expect(count(BACKGROUND_TASK_LOST_EVENT)).toBe(returnable ? reported - 1 : reported);
  });
});

// B1 of 6cbe58f: the restart turn's report holds only the task; its origin is read back from the start, one
// release per origin group, and a start no longer on record proves no origin (refused, as an unread one).
describe("a restart task report keeps the origin of each start (B1 of 6cbe58f)", () => {
  for (const field of ["sessionCreatedAt", "runId", "ownerAgentId"] as const) {
    it(`N3 ignores a later start with a different ${field}`, () => {
      const generation = getSession(sessionKey)!.createdAt;
      const identity = {
        origin: { turnAuthority: "unrestricted" },
        taskId: "shared",
        runId: "provider-run",
        ownerAgentId: "main",
        sessionCreatedAt: generation,
      };
      const event = (eventType: string, timestamp: number, payloadJson: Record<string, unknown>) =>
        recordSessionEvent({
          sessionKey,
          sessionName,
          agentId: "main",
          eventType,
          eventGroup: "session",
          timestamp,
          payloadJson,
        });
      event("background_task.started", bootStartedAt - 2, { ...identity, automationRunId: "original" });
      event("background_task.started", bootStartedAt - 1, {
        ...identity,
        [field]: field === "sessionCreatedAt" ? generation + 1 : "different",
        automationRunId: "foreign",
      });
      event(BACKGROUND_TASK_LOST_EVENT, bootStartedAt, {
        ...identity,
        restartEpoch: "epoch",
        reason: "reported_by_restart_turn",
      });
      const taken = takeRestartTaskReport({
        sessionKey,
        sessionName,
        agentId: "main",
        restartEpoch: "epoch",
        at: bootStartedAt,
      });
      expect(taken.map((task) => task.automationRunId)).toEqual(["original"]);
    });
  }

  it("reads each origin from its start, claims each group apart and marks a missing start unread", () => {
    const count = (eventType: string) =>
      (
        getDb()
          .query("SELECT COUNT(*) AS n FROM session_events WHERE session_key = ? AND event_type = ?")
          .get(sessionKey, eventType) as { n: number }
      ).n;
    const started = (taskId: string, origin: Record<string, unknown>) =>
      recordSessionEvent({
        sessionKey,
        sessionName,
        agentId: "main",
        eventType: "background_task.started",
        eventGroup: "session",
        timestamp: bootStartedAt - 1000,
        payloadJson: {
          taskId,
          sessionCreatedAt: getSession(sessionKey)!.createdAt,
          runId: "provider-" + taskId,
          ownerAgentId: "main",
          origin: { turnAuthority: "unrestricted" },
          ...origin,
        },
      });
    started("run-a", { automationRunId: "run-a-id" });
    started("free", { automationRunId: null });
    started("legacy", {});
    for (const taskId of ["run-a", "free", "legacy", "no-start"])
      recordSessionEvent({
        sessionKey,
        sessionName,
        agentId: "main",
        eventType: BACKGROUND_TASK_LOST_EVENT,
        eventGroup: "session",
        timestamp: bootStartedAt,
        payloadJson: {
          taskId,
          sessionCreatedAt: getSession(sessionKey)!.createdAt,
          runId: "provider-" + taskId,
          restartEpoch: "origin_epoch",
          reason: "reported_by_restart_turn",
        },
      });
    started("run-a", { automationRunId: "replacement" });
    const tasks = takeRestartTaskReport({
      sessionKey,
      sessionName,
      agentId: "main",
      restartEpoch: "origin_epoch",
      at: bootStartedAt,
    });
    expect(tasks.map((t) => [t.taskId, t.automationRunId, t.originUnresolved === true])).toEqual([
      ["run-a", "run-a-id", false],
      ["free", null, false],
      ["legacy", undefined, false],
    ]);
    expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(3);
    // A second take of the same epoch claims nothing.
    expect(
      takeRestartTaskReport({
        sessionKey,
        sessionName,
        agentId: "main",
        restartEpoch: "origin_epoch",
        at: bootStartedAt,
      }),
    ).toEqual([]);
    // Each group is delivered or given back on its own: the others keep their claims.
    expect(markRestartTaskReportDelivered({ sessionKey, restartEpoch: "origin_epoch", taskIds: ["run-a"] })).toBe(true);
    expect(returnRestartTaskReport({ sessionKey, restartEpoch: "origin_epoch", taskIds: ["free"] })).toBe(true);
    expect(returnRestartTaskReport({ sessionKey, restartEpoch: "origin_epoch", taskIds: ["run-a"] })).toBe(false);
    expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(2);
  });
});

describe("boot recovery and a session without a name (B2 of 6cbe58f)", () => {
  it("B5 rejects a changed owner before retrying the receipt transport", async () => {
    const owner = getSession(sessionKey)!;
    const meta = {
      kind: "native_task_finished",
      taskIds: ["test"],
      originTurnAuthority: "unrestricted",
      originSessionKey: sessionKey,
      originAgentId: owner.agentId,
      originAutomationRunId: null,
    };
    const outbox = () => getDb().query("SELECT id FROM native_task_wakes ORDER BY id").all();
    const transport = mock(async () => {
      throw new Error("first send failed");
    });
    const send = boundTaskPublisher(owner, sessionName, transport);
    const payload = { prompt: "done", _backgroundTask: meta };
    await expect(send(sessionName, payload)).rejects.toThrow("first send failed");
    const pending = outbox();
    expect(pending).toHaveLength(1);
    getDb().query("UPDATE sessions SET agent_id='replacement' WHERE session_key=?").run(sessionKey);
    const rejection = await send(sessionName, payload).catch((error: unknown) => error);
    expect(rejection).toMatchObject({ mayHaveRun: false, retryable: false });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(outbox()).toEqual(pending);
  });

  it("skips a session without a name and leaves its task open", async () => {
    const nameless = "agent:owner-o:chat:visible:nameless-boot";
    getOrCreateSession(nameless, "owner-o", "/tmp/ravi");
    recordSessionEvent({
      sessionKey: nameless,
      agentId: "owner-o",
      eventType: "background_task.started",
      eventGroup: "session",
      timestamp: bootStartedAt - 1000,
      payloadJson: { taskId: "nameless-task", ownerAgentId: "owner-o", automationRunId: null },
    });
    const outcome = await recover();
    expect(publish).not.toHaveBeenCalled();
    expect(outcome.skipped).toContainEqual({ sessionKey: nameless, reason: "session_missing" });
    expect(
      createStoreLostBackgroundTaskDeps(publish)
        .listOpenTasks({ since: 0, before: bootStartedAt, sessionKey: nameless })
        .map((task) => task.taskId),
    ).toEqual(["nameless-task"]);
  });
});

// B26.2: the boot classifies the session as woken by its restart (ordinary) or as acknowledged here (planned
// update) after the restart turn already emptied before its receipt. Native recovery must still wake the task.
describe("native recovery after a restart turn that emptied before its receipt (B26.2)", () => {
  it.each(["excluded", "deferred", "excludedNoDecision", "deferredNoDecision"] as const)("%s", async (mode) => {
    task("background_task.started", "t1", bootStartedAt - 60_000);
    // A task started after the boot is never this boot's to wake.
    task("background_task.started", "later", bootStartedAt + 1_000);
    if (!mode.endsWith("NoDecision"))
      expect(
        takeRestartTaskReport({
          sessionKey,
          sessionName,
          agentId: "main",
          restartEpoch: "restart_test",
          at: bootStartedAt,
        }),
      ).toEqual([]);
    const keys = new Set([sessionKey]);
    const outcome = await recoverLostBackgroundTasks(
      {
        restartEpoch: "restart_test",
        reason: "supervised_restart",
        bootStartedAt,
        ...(mode.startsWith("excluded") ? { excludeSessionKeys: keys } : { deferredSessionKeys: keys }),
      },
      createStoreLostBackgroundTaskDeps(publish),
    );
    const decided = !mode.endsWith("NoDecision");
    expect(outcome.woken).toEqual(decided ? [sessionName] : []);
    expect(publish).toHaveBeenCalledTimes(decided ? 1 : 0);
    if (decided) {
      const meta = readNativeWake(publish.mock.calls[0]![1]._nativeWakeId)!.prompt;
      expect(meta._backgroundTask?.taskIds).toEqual(["t1"]);
      // A second recovery in the same epoch does not wake it again.
      await recoverLostBackgroundTasks(
        { restartEpoch: "restart_test", reason: "supervised_restart", bootStartedAt },
        createStoreLostBackgroundTaskDeps(publish),
      );
      expect(publish).toHaveBeenCalledTimes(1);
    }
  });
});

// B26.3: a hold restored in E1 and again in E2 expired at the E2 boot. E1's receipt took the report; it reopens
// for this boot's native recovery unless E1 was already decided, and the current epoch is never touched.
describe("reopening an earlier restart's report when its hold expired at a later boot (B26.3)", () => {
  const lostOf = (epoch: string) =>
    (
      getDb()
        .prepare(
          `SELECT COUNT(*) AS n FROM session_events WHERE session_key = ? AND event_type = ?
             AND json_extract(payload_json, '$.restartEpoch') = ?`,
        )
        .get(sessionKey, BACKGROUND_TASK_LOST_EVENT, epoch) as { n: number }
    ).n;
  const attribute = (epoch: string) =>
    recordSessionEvent({
      sessionKey,
      sessionName,
      agentId: "main",
      eventType: BACKGROUND_TASK_LOST_EVENT,
      eventGroup: "session",
      timestamp: bootStartedAt - 1,
      payloadJson: {
        taskId: "t1",
        sessionCreatedAt: getSession(sessionKey)!.createdAt,
        restartEpoch: epoch,
        reason: "reported_by_restart_turn",
      },
    });

  it.each(["reopens", "decided", "current"] as const)("%s", async (mode) => {
    task("background_task.started", "t1", bootStartedAt - 60_000);
    attribute("E1");
    if (mode === "decided")
      takeRestartTaskReport({ sessionKey, sessionName, agentId: "main", restartEpoch: "E1", at: bootStartedAt });
    const reopened = reopenRestartReports({
      sessionKey,
      restartEpochs: ["E1"],
      currentEpoch: mode === "current" ? "E1" : "restart_test",
    });
    expect(reopened).toBe(mode === "reopens" ? 1 : 0);
    expect(lostOf("E1")).toBe(mode === "reopens" ? 0 : 1);
    const outcome = await recover();
    // Reopened: this boot's native recovery wakes the task once; otherwise the E1 report still covers it.
    expect(outcome.woken).toEqual(mode === "reopens" ? [sessionName] : []);
  });
});
