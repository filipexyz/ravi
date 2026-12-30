import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { getDb } from "../router/router-db.js";
import { getOrCreateSession } from "../router/sessions.js";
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

function task(eventType: string, taskId: string, timestamp: number, key = sessionKey, description = "focused tests") {
  recordSessionEvent({
    sessionKey: key,
    sessionName: key === sessionKey ? sessionName : key,
    agentId: "main",
    eventType,
    eventGroup: "session",
    timestamp,
    payloadJson: { taskId, toolUseId: `tool-${taskId}`, description, turnActive: false },
  });
}

async function recover(excludeSessionKeys?: Set<string>) {
  return recoverLostBackgroundTasks(
    { restartEpoch: "restart_test", reason: "supervised_restart", bootStartedAt, excludeSessionKeys },
    createStoreLostBackgroundTaskDeps(publish),
  );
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

  it("wakes the session once for a task the previous process left open", async () => {
    task("background_task.started", "bjl2volve", bootStartedAt - 6 * 60_000);
    const outcome = await recover();
    expect(outcome.woken).toEqual([sessionName]);
    expect(publish).toHaveBeenCalledTimes(1);
    const [target, payload, options] = publish.mock.calls[0]!;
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

  it("groups several open tasks of one session into a single wake", async () => {
    task("background_task.started", "a", bootStartedAt - 60_000);
    task("background_task.started", "b", bootStartedAt - 50_000);
    await recover();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![1]).toMatchObject({ _backgroundTask: { taskIds: ["a", "b"] } });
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
        payloadJson: { taskId, ownerAgentId: "main", ...origin },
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
        payloadJson: { taskId, restartEpoch: "origin_epoch", reason: "reported_by_restart_turn" },
      });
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
      ["no-start", null, true],
    ]);
    expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(4);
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
    expect(count(RESTART_TASK_REPORT_RELEASED_EVENT)).toBe(3);
  });
});

describe("boot recovery and a session without a name (B2 of 6cbe58f)", () => {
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
      const meta = (publish.mock.calls[0] as unknown[])[1] as { _backgroundTask?: { taskIds?: string[] } };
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
      payloadJson: { taskId: "t1", restartEpoch: epoch, reason: "reported_by_restart_turn" },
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
