import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { getOrCreateSession } from "../router/sessions.js";
import { boundTaskPublisher } from "./native-task-watch.js";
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
  it("checks the destination at delivery and never forwards to an unrelated parent or owner", async () => {
    const send = boundTaskPublisher(sessionKey, "main", sessionName, publish);
    await send(sessionName, {});
    await expect(send("unrelated", {})).rejects.toThrow("destination changed");
    await expect(boundTaskPublisher(sessionKey, "other", sessionName, publish)(sessionName, {})).rejects.toThrow(
      "destination changed",
    );
    await expect(boundTaskPublisher("other-key", "main", sessionName, publish)(sessionName, {})).rejects.toThrow(
      "destination changed",
    );
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("recovers a silent run once even if a prior run with its task id finished", async () => {
    task("background_task.started", "again", bootStartedAt - 60000);
    task("background_task.finished", "again", bootStartedAt - 50000);
    task("background_task.started", "again", bootStartedAt - 40000);
    task("background_task.overdue", "again", bootStartedAt - 10000);
    await recover();
    await recover();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]![1]).toMatchObject({
      _backgroundTask: { kind: "native_task_lost", taskIds: ["again"] },
    });
  });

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
