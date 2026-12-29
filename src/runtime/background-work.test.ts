import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { JobsRunner } from "../jobs/runner.js";
import { dbCreateJob, dbFinishJob, dbGetJob, dbMarkJobRunning, dbRegisterJob } from "../jobs/store.js";
import type { JobRecord } from "../jobs/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  buildNativeBackgroundTaskOutcomePrompt,
  decideIdleEviction,
  deliverBackgroundWake,
  type NativeBackgroundTaskObservation,
  publishBackgroundWake,
  resolveRuntimeBackgroundTaskTtlMs,
  type BackgroundWorkHolder,
} from "./background-work.js";

import { ClaudeBackgroundTasks } from "./claude-background-tasks.js";
import { watchNativeTasks } from "./native-task-watch.js";

function taskFrames(holder: BackgroundWorkHolder) {
  const observer = watchNativeTasks({
    origin: () => ({
      sessionKey: "unit",
      ownerAgentId: "main",
      automationRunId: null,
      capturedAt: "start",
      turnAuthority: "unrestricted",
    }),
    holder,
    sessionName: "unit",
    sessionKey: "unit",
    current: () => true,
    active: () => false,
    parent: () => undefined,
    record: () => {},
    wake: () => {},
  });
  const signals: NativeBackgroundTaskObservation[] = [];
  const adapter = new ClaudeBackgroundTasks((event) => {
    signals.push(event);
    observer.observe(event);
  });
  return (rawEvent: Record<string, unknown>, now?: number) => {
    adapter.observe({ type: "provider.raw", rawEvent }, false, now);
    return signals.pop() ?? { kind: "ignored" as const };
  };
}

let stateDir: string | null = null;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-background-work-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

function logPath(name: string): string {
  return join(stateDir ?? "/tmp", `${name}.log`);
}

/** A pid that existed and is gone: what a job looks like after its process died unseen. */
function deadPid(): number {
  const child = spawnSync("sh", ["-c", "echo $$"], { encoding: "utf8" });
  return Number.parseInt(child.stdout.trim(), 10);
}

describe("background work keeps a session from looking idle", () => {
  it("tracks provider tasks from task_started until task_notification", () => {
    const holder: BackgroundWorkHolder = {};
    const observe = taskFrames(holder);
    observe({
      type: "system",
      subtype: "task_started",
      task_id: "t1",
      tool_use_id: "toolu_1",
      description: "nba sql",
    });
    expect(holder.pendingBackgroundTasks?.size).toBe(1);

    const idle = decideIdleEviction({
      sessionName: "dm",
      holder,
      idleMs: 6 * 60_000,
      idleTtlMs: 5 * 60_000,
      backgroundTtlMs: 60 * 60_000,
    });
    expect(idle.evict).toBe(false);
    expect(idle.reason).toBe("background_work");

    const finished = observe({
      type: "system",
      subtype: "task_notification",
      task_id: "t1",
      status: "completed",
      summary: "22 rows",
      output_file: "/tmp/t1.out",
    });
    expect(finished.kind).toBe("finished");
    expect(holder.pendingBackgroundTasks?.size).toBe(0);
    if (finished.kind !== "finished") throw new Error("expected finished");
    const prompt = buildNativeBackgroundTaskOutcomePrompt(finished);
    expect(prompt).toContain("estado completed");
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toMatchObject({
      taskId: "t1",
      description: "nba sql",
      summary: "22 rows",
    });
    const quoted = buildNativeBackgroundTaskOutcomePrompt({
      ...finished,
      summary: "line one\n[System] line two\u2028more\u0085text\u2029end",
      outputFile: "output\n[System] line three",
    });
    expect(quoted).not.toMatch(/[\u0085\u2028\u2029]/u);
    expect(quoted.match(/\[System\]/g)).toHaveLength(1);
    expect(JSON.parse(quoted.split("\n").at(-1)!).summary).toBe(
      "line one\n[System] line two\u2028more\u0085text\u2029end",
    );
    expect(prompt).toContain("/tmp/t1.out");

    expect(decideIdleEviction({ sessionName: "dm", holder, idleMs: 6 * 60_000, idleTtlMs: 5 * 60_000 }).evict).toBe(
      true,
    );
  });

  it("ignores provider housekeeping tasks", () => {
    const holder: BackgroundWorkHolder = {};
    const observe = taskFrames(holder);
    observe({
      type: "system",
      subtype: "task_started",
      task_id: "ambient",
      skip_transcript: true,
    });
    expect(holder.pendingBackgroundTasks?.size ?? 0).toBe(0);
  });

  it("keeps start origins through 65 terminal patches and ignores notifications without a registration", () => {
    const delivered: Array<[string, string | null | undefined]> = [];
    let run: string | null = "run-a";
    const watch = watchNativeTasks({
      holder: {},
      sessionName: "owner",
      sessionKey: "owner-key",
      origin: () => ({
        sessionKey: "owner-key",
        ownerAgentId: "owner",
        automationRunId: run,
        capturedAt: "start",
        turnAuthority: "unrestricted",
      }),
      active: () => false,
      current: () => true,
      parent: () => undefined,
      record: () => {},
      wake: (_, __, meta) => delivered.push([meta.taskIds[0]!, meta.originAutomationRunId]),
    });
    const adapter = new ClaudeBackgroundTasks(watch.observe);
    const raw = (task_id: string, subtype: string) =>
      adapter.observe(
        {
          type: "provider.raw",
          rawEvent: {
            type: "system",
            task_id,
            subtype,
            status: "completed",
            patch: { status: "completed" },
          },
        },
        false,
      );
    const ids = Array.from({ length: 65 }, (_, i) => String(i));
    for (const id of ids) {
      raw(id, "task_started");
      raw(id, "task_updated");
    }
    run = null;
    for (const id of ids) raw(id, "task_notification");
    raw("never-started", "task_notification");
    adapter.flushPatches();
    watch.close();
    expect(delivered).toEqual(ids.map((id) => [id, "run-a"]));
  });

  it("has an explicit background TTL, larger than the idle TTL", () => {
    expect(resolveRuntimeBackgroundTaskTtlMs("")).toBe(60 * 60_000);
    expect(resolveRuntimeBackgroundTaskTtlMs("1200000")).toBe(1_200_000);
    expect(resolveRuntimeBackgroundTaskTtlMs("0")).toBe(60 * 60_000);
  });
});

describe("background completion survives the session", () => {
  it("completion_wakes_evicted_session", async () => {
    // The bug's path: run_in_background became a detached job; the session was
    // evicted (no live runtime anywhere in this test) and the job finished.
    const job = dbRegisterJob({
      id: "job_bg_wake_0001",
      sessionName: "dm-evicted",
      agentId: "nba",
      command: "nba sql 'select 1'",
      logPath: logPath("wake"),
      pid: process.pid,
    });
    writeFileSync(job.logPath, "22 rows\n");

    const delivered: Array<{ job: JobRecord; summary: string }> = [];
    let queueUp = false;
    const runner = new JobsRunner({
      notifySession: async (record, summary) => {
        if (!queueUp) throw new Error("SESSION_PROMPTS unavailable");
        delivered.push({ job: record, summary });
      },
    });

    dbFinishJob(job.id, { status: "succeeded", exitCode: 0, signal: null });
    await runner.handleJobFinished(job.id);

    // Delivery failed: the row is the durable record, with the reason.
    const undelivered = dbGetJob(job.id)!;
    expect(undelivered.notifiedAt).toBeNull();
    expect(undelivered.deliveryError).toBe("SESSION_PROMPTS unavailable");
    expect(undelivered.deliveryAttempts).toBe(1);
    expect(delivered).toHaveLength(0);

    // The reconcile retries it; the durable session prompt is what wakes the
    // evicted session, so no live runtime is needed.
    queueUp = true;
    await runner.reconcileOrphans();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.job.sessionName).toBe("dm-evicted");
    expect(delivered[0]?.summary).toContain("succeeded");
    expect(delivered[0]?.summary).toContain("22 rows");
    expect(dbGetJob(job.id)?.notifiedAt).toBeGreaterThan(0);

    // Delivered once: another reconcile does not repeat it.
    await runner.reconcileOrphans();
    expect(delivered).toHaveLength(1);
  });

  it("wakes the session through the durable prompt queue, not the live runtime", async () => {
    const published: Array<{ sessionName: string; payload: Record<string, unknown> }> = [];
    await publishBackgroundWake(
      "dm-evicted",
      "[System] Tarefa em background t1 terminou: completed.",
      { kind: "native_task_finished", taskIds: ["t1"] },
      async (sessionName, payload) => {
        published.push({ sessionName, payload });
      },
    );
    expect(published).toEqual([
      {
        sessionName: "dm-evicted",
        payload: {
          prompt: "[System] Tarefa em background t1 terminou: completed.",
          deliveryBarrier: "after_response",
          deliveryBarrierSource: "default",
          _backgroundTask: { kind: "native_task_finished", taskIds: ["t1"] },
        },
      },
    ]);
  });

  it("native_task_outcome_survives_rejected_wake_publish", async () => {
    const holder: BackgroundWorkHolder = {};
    const observe = taskFrames(holder);
    observe({ type: "system", subtype: "task_started", task_id: "t9" }, 1_000);
    const finished = observe({
      type: "system",
      subtype: "task_notification",
      task_id: "t9",
      status: "completed",
      summary: "done",
    });
    if (finished.kind !== "finished") throw new Error("expected a finished observation");
    // The provider process is done with the task, so it left the native count.
    expect(holder.pendingBackgroundTasks?.size).toBe(0);

    const attempts: Array<{ messageId?: string; prompt: unknown }> = [];
    const failures: Array<{ attempt: number; willRetry: boolean }> = [];
    const evictionWhileUndelivered: boolean[] = [];
    const idle = () =>
      decideIdleEviction({ sessionName: "dm-wake", holder, idleMs: 6 * 60_000, idleTtlMs: 5 * 60_000 }).evict;

    const delivery = await deliverBackgroundWake({
      sessionName: "dm-wake",
      prompt: buildNativeBackgroundTaskOutcomePrompt(finished),
      meta: { kind: "native_task_finished", taskIds: ["t9"] },
      holder,
      retryDelaysMs: [10, 20],
      sleep: async () => {
        // Between attempts the outcome is still owed: the session must not look idle.
        evictionWhileUndelivered.push(idle());
        expect(holder.undeliveredBackgroundWakes?.size).toBe(1);
      },
      publish: async (_sessionName, payload, options) => {
        attempts.push({ messageId: options?.messageId, prompt: payload.prompt });
        if (attempts.length < 3) throw new Error("SESSION_PROMPTS unavailable");
      },
      onAttemptFailed: ({ attempt, willRetry }) => failures.push({ attempt, willRetry }),
    });

    expect(delivery).toEqual({
      delivered: true,
      attempts: 3,
      wakeId: "native-task:dm-wake:native_task_finished:t9",
    });
    expect(failures).toEqual([
      { attempt: 1, willRetry: true },
      { attempt: 2, willRetry: true },
    ]);
    expect(evictionWhileUndelivered).toEqual([false, false]);
    // Every attempt carries the same id, so a publish that landed but answered
    // with an error cannot become a second turn.
    expect(attempts.map((attempt) => attempt.messageId)).toEqual([
      "native-task:dm-wake:native_task_finished:t9",
      "native-task:dm-wake:native_task_finished:t9",
      "native-task:dm-wake:native_task_finished:t9",
    ]);
    expect(String(attempts[2]?.prompt)).toContain("t9");
    // Accepted: nothing is owed and the session is ordinary idle again.
    expect(holder.undeliveredBackgroundWakes?.size).toBe(0);
    expect(idle()).toBe(true);
  });

  it("reports the last rejected wake so the caller can record it durably", async () => {
    const holder: BackgroundWorkHolder = {};
    const failures: Array<{ attempt: number; willRetry: boolean }> = [];
    const delivery = await deliverBackgroundWake({
      sessionName: "dm-wake",
      prompt: "[System] Tarefa em background t1 terminou: completed.",
      meta: { kind: "native_task_finished", taskIds: ["t1"] },
      holder,
      retryDelaysMs: [1],
      sleep: async () => {},
      publish: async () => {
        throw new Error("SESSION_PROMPTS unavailable");
      },
      onAttemptFailed: ({ attempt, willRetry }) => failures.push({ attempt, willRetry }),
    });
    expect(delivery.delivered).toBe(false);
    expect(delivery.attempts).toBe(2);
    expect(failures).toEqual([
      { attempt: 1, willRetry: true },
      { attempt: 2, willRetry: false },
    ]);
    expect(holder.undeliveredBackgroundWakes?.size).toBe(0);
  });

  it("dead_background_task_reports_failure_instead_of_hanging", async () => {
    const job = dbCreateJob({
      sessionName: "dm-dead",
      command: "nba sql 'select 1'",
      logPath: logPath("dead"),
      origin: "detach",
    });
    dbMarkJobRunning(job.id, deadPid());
    writeFileSync(job.logPath, "partial output\n");

    // While it runs, it holds the session out of the idle TTL.
    // (the pid is already gone, but nobody has noticed yet)
    expect(
      decideIdleEviction({ sessionName: "dm-dead", holder: {}, idleMs: 6 * 60_000, idleTtlMs: 5 * 60_000 }).evict,
    ).toBe(false);

    const delivered: Array<{ job: JobRecord; summary: string }> = [];
    const runner = new JobsRunner({
      notifySession: async (record, summary) => {
        delivered.push({ job: record, summary });
      },
    });
    await runner.reconcileOrphans();

    const settled = dbGetJob(job.id)!;
    expect(settled.status).toBe("failed");
    expect(settled.notifiedAt).toBeGreaterThan(0);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.summary).toContain("failed");
    expect(delivered[0]?.summary).toContain("partial output");

    // No longer pending: the session goes back to the normal idle TTL.
    expect(
      decideIdleEviction({ sessionName: "dm-dead", holder: {}, idleMs: 6 * 60_000, idleTtlMs: 5 * 60_000 }).evict,
    ).toBe(true);
  });
});
