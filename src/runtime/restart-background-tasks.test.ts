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
  recoverLostBackgroundTasks,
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
    await send("parent", { prompt: "deadline", _backgroundTask: { kind: "native_task_overdue", taskIds: ["one"] } });
    const queued = publish.mock.calls[0]![1];
    expect(nativeWakeDestination(queued)).toBe("parent");
    expect(publish.mock.calls[0]![0]).toBe("parent");
    runThreadMutation(getDb(), "UPDATE slack_thread_lifecycle SET status = 'closed' WHERE request_id = 'task-parent'");
    expect(nativeWakeDestination(queued)).toBeUndefined();
    await expect(send("parent", {})).rejects.toThrow("destination changed");
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("checks the destination at delivery and never forwards to an unrelated parent or owner", async () => {
    const send = boundTaskPublisher(getSession(sessionKey)!, sessionName, publish);
    await send(sessionName, {});
    await expect(send("unrelated", {})).rejects.toThrow("destination changed");
    await expect(
      boundTaskPublisher({ ...getSession(sessionKey)!, agentId: "other" }, sessionName, publish)(sessionName, {}),
    ).rejects.toThrow("destination changed");
    await expect(
      boundTaskPublisher(
        { ...getSession(sessionKey)!, sessionKey: "other-key" },
        sessionName,
        publish,
      )(sessionName, {}),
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
