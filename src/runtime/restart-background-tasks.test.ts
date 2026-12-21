import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { getOrCreateSession } from "../router/sessions.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  BACKGROUND_TASK_LOST_EVENT,
  createStoreLostBackgroundTaskDeps,
  markRestartTurnConsumed,
  recoverLostBackgroundTasks,
  reportRestartTasks,
  restartTurnConsumed,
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
  it.each(["emptiedFirst", "consumedFirst"] as const)(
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
      } else {
        markRestartTurnConsumed({
          sessionKey,
          sessionName,
          agentId: "main",
          restartEpoch: "restart_test",
          at: bootStartedAt,
        });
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
      // Consumed: the turn ran, the receipt reports the task and nothing else wakes it.
      expect(outcome.woken).toEqual(mode === "emptiedFirst" ? [sessionName] : []);
      expect(publish).toHaveBeenCalledTimes(mode === "emptiedFirst" ? 1 : 0);
      expect(restartTurnConsumed(sessionKey, "restart_test")).toBe(mode === "consumedFirst");
    },
  );
});
