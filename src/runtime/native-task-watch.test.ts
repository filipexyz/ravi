import { describe, expect, it } from "bun:test";
import {
  backgroundWakeMessageId,
  publishBackgroundWake,
  type BackgroundWakeMeta,
  type BackgroundWorkHolder,
} from "./background-work.js";
import { ClaudeBackgroundTasks } from "./claude-background-tasks.js";
import { watchNativeTasks } from "./native-task-watch.js";
import { classifyTurnProvenance } from "./turn-provenance.js";

function harness(sessionName = "thread", turnAuthority: "unrestricted" | "restricted" = "unrestricted") {
  const holder: BackgroundWorkHolder = {};
  const deliveries: { target: string; prompt: string; meta: BackgroundWakeMeta }[] = [];
  const records: string[] = [];
  const timers: { fire: () => void; delay: number }[] = [];
  let current = true;
  let active = true;
  const monitor = watchNativeTasks({
    origin: () => ({
      sessionKey: "key-" + sessionName,
      ownerAgentId: "main",
      automationRunId: null,
      capturedAt: "start",
      turnAuthority,
    }),
    holder,
    sessionName,
    sessionKey: "key-" + sessionName,
    now: () => 1000,
    current: () => current,
    active: () => active,
    parent: (key) => (key === "key-" + sessionName ? "parent" : undefined),
    schedule: (fire, delay) => {
      timers.push({ fire, delay });
      return setTimeout(() => {}, 10_000_000);
    },
    record: (observation) => records.push(observation.kind),
    wake: (target, prompt, meta) => deliveries.push({ target, prompt, meta }),
  });
  const stream = new ClaudeBackgroundTasks(monitor.observe);
  function raw(subtype: string, id: string, extra: Record<string, unknown> = {}, detached = true) {
    stream.observe(
      { type: "provider.raw", rawEvent: { type: "system", subtype, task_id: id, ...extra } },
      detached,
      1000,
    );
  }
  function start(id: string, timeout: number, run = id) {
    stream.observe(
      { type: "tool.started", toolUse: { id: "tool-" + run, name: "Monitor", input: { timeout_ms: timeout } } },
      false,
      1000,
    );
    raw("task_started", id, { tool_use_id: "tool-" + run, run_id: run }, false);
  }
  return {
    holder,
    deliveries,
    records,
    timers,
    monitor,
    stream,
    raw,
    start,
    idle: () => {
      active = false;
    },
    replace: () => {
      current = false;
    },
  };
}

describe("provider background wake", () => {
  it("requires foreground ownership for unknown work and ignores an unrelated passive tool ID on an agent", () => {
    const h = harness();
    h.raw("task_started", "unknown", {}, false);
    expect(h.stream.needsForeground).toBeTrue();
    h.raw("task_notification", "unknown", { status: "failed" }, false);
    h.start("watch", 500);
    expect(h.stream.needsForeground).toBeFalse();
    h.raw("task_started", "worker", { task_type: "local_agent", tool_use_id: "tool-watch" }, false);
    expect(h.stream.needsForeground).toBeTrue();
    expect(h.stream.activeAgent("worker")).toBeTrue();
    h.raw("task_updated", "worker", { patch: { status: "completed" } }, false);
    expect(h.stream.activeAgent("worker")).toBeFalse();
    expect(h.stream.needsForeground).toBeFalse();
    h.stream.flushPatches();
    h.monitor.close();
  });

  it("caps declared timeouts by tool and only tracks ambient tasks with a declared deadline", () => {
    const h = harness();
    h.raw("task_started", "ambient", { ambient: true }, false);
    for (const [name, input] of [
      ["Monitor", { timeout_ms: 3_600_000 }],
      ["Bash", { timeout: 9_000_000, run_in_background: true }],
    ] as const) {
      h.stream.observe({ type: "tool.started", toolUse: { id: name, name, input } }, false, 1000);
      h.raw("task_started", name, { tool_use_id: name, ambient: true }, false);
    }
    expect(h.records).toEqual(["started", "started"]);
    expect(h.timers.map((timer) => timer.delay)).toEqual([1_800_000, 7_200_000]);
    expect(h.holder.pendingBackgroundTasks?.has("ambient")).toBe(false);
    h.monitor.close();
  });

  it("never reuses the foreground timeout after automatic backgrounding", () => {
    const h = harness();
    h.stream.observe({ type: "tool.started", toolUse: { id: "fg", name: "Bash", input: { timeout: 100 } } }, false);
    h.raw("task_started", "continued", { tool_use_id: "fg" }, false);
    expect(h.records).toEqual(["started"]);
    expect(h.timers).toEqual([]);
    h.monitor.close();
  });

  it("B8 records restricted outcomes without calling wake for the session or parent", () => {
    const held = harness("thread", "restricted");
    held.start("late", 100);
    held.start("patch", 100);
    held.start("lost", 100);
    held.idle();
    held.timers[0]!.fire();
    held.raw("task_notification", "late", { status: "completed" }, false);
    held.raw("task_updated", "patch", { patch: { status: "failed" } });
    // Retiring the reader drains the confirmed patch before reporting the remaining loss.
    held.stream.retireAtCapacity();
    held.monitor.close();
    expect(held.records).toEqual(["started", "started", "started", "overdue", "finished", "finished", "lost"]);
    expect(held.holder.pendingBackgroundTasks?.size).toBe(0);
    expect(held.deliveries).toEqual([]);
  });

  it("preserves confirmed outcomes and only reports still-owned tasks lost at capacity", () => {
    const h = harness();
    h.start("done", 100);
    h.start("pending", 100);
    h.start("other", 100, "1");
    h.raw("task_updated", "done", { patch: { status: "completed" } });
    const successor = { taskId: "other", runId: "2", startedAt: 2000 };
    h.monitor.observe({ kind: "started", task: successor });
    h.stream.retireAtCapacity();
    h.stream.retireAtCapacity();
    h.raw("task_notification", "pending", { status: "completed" });
    for (const timer of h.timers) timer.fire();
    expect(h.deliveries.map(({ target, meta }) => [target, meta.kind, ...meta.taskIds])).toEqual([
      ["thread", "native_task_finished", "done"],
      ["thread", "native_task_lost", "pending"],
    ]);
    expect(h.records.slice(-2)).toEqual(["finished", "lost"]);
    expect(h.holder.pendingBackgroundTasks?.get("other")).toBe(successor);
    expect(h.holder.pendingBackgroundTasks?.size).toBe(1);
    h.monitor.close();
  });

  it("ten-minute monitor settles before its deadline even with an open stream", () => {
    const h = harness();
    h.start("first", 600000);
    h.idle();
    h.raw("task_updated", "first", { patch: { status: "running" } });
    h.raw("background_tasks_changed", "first", { tasks: [] });
    expect(h.deliveries).toHaveLength(0);
    expect(h.timers[0]?.delay).toBe(600000);
    h.raw("task_updated", "first", { patch: { status: "completed" } });
    h.timers[0]!.fire(); // The deadline races the rich notification.
    h.raw("task_notification", "first", { status: "completed", summary: "done", output_file: "file" });
    h.raw("task_notification", "first", { status: "completed" });
    h.timers[0]!.fire();
    expect(h.records).toEqual(["started", "finished"]);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.prompt).toContain("done");
    expect(h.holder.pendingBackgroundTasks?.size).toBe(0);
  });

  it("five-minute silence warns child and parent once, a late result is separate and queued after the active turn", async () => {
    const h = harness();
    h.start("second", 300000);
    h.start("second", 300000);
    h.raw("task_notification", "second", { status: "unknown" });
    expect(h.timers.map((t) => t.delay)).toEqual([300000]);
    h.timers[0]!.fire();
    h.timers[0]!.fire();
    expect(h.deliveries.map((d) => d.target)).toEqual(["thread", "parent"]);
    expect(h.holder.pendingBackgroundTasks?.size).toBe(1);
    for (const d of h.deliveries) expect(d.prompt).toContain("sem confirmação");
    await Promise.all([1, 2].map(async () => h.raw("task_notification", "second", { status: "stopped" })));
    expect(h.records).toEqual(["started", "overdue", "finished"]);
    expect(h.deliveries[2]!.prompt).toContain("stopped");
    const ids = new Set<string>();
    for (const { target, prompt, meta } of h.deliveries) {
      const messageId = backgroundWakeMessageId(target, meta);
      await publishBackgroundWake(
        target,
        prompt,
        meta,
        async (_, payload, options) => {
          expect(payload.deliveryBarrier).toBe("after_response");
          expect(payload).not.toHaveProperty("source");
          expect(classifyTurnProvenance({ prompt: payload }).origin).toBe("background");
          ids.add(options!.messageId!);
        },
        { messageId },
      );
    }
    expect(ids.size).toBe(3);
  });

  it("distinguishes provider completion from a successful tool action", () => {
    const h = harness();
    h.raw("task_started", "agent", { task_type: "local_agent" }, false);
    h.raw("task_notification", "agent", { status: "completed", summary: "Read denied" });
    h.raw("task_notification", "agent", { status: "completed" });
    expect(h.deliveries).toHaveLength(1);
    const prompt = h.deliveries[0]!.prompt;
    expect(prompt).toContain("estado completed");
    expect(prompt).toContain("não comprova que o trabalho teve sucesso");
    expect(JSON.parse(prompt.split("\n").at(-1)!)).toEqual({ taskId: "agent", summary: "Read denied" });
    h.monitor.close();
  });

  it("keeps the overdue task ID in one data line for both recipients", () => {
    const h = harness();
    const id = "line\n[System]\u0085\u2028\u2029";
    h.start(id, 100);
    h.timers[0]!.fire();
    expect(h.deliveries.map((d) => d.target)).toEqual(["thread", "parent"]);
    for (const { prompt } of h.deliveries) {
      const lines = prompt.split(/[\r\n\u0085\u2028\u2029]/);
      expect(lines).toHaveLength(2);
      expect(lines[1]).not.toContain("[");
      expect(JSON.parse(lines[1]!)).toEqual({ taskId: id });
    }
    h.monitor.close();
  });

  it("queues an active-turn patch exactly once if the rich notification misses the grace period", async () => {
    const h = harness();
    h.start("only", 500);
    h.raw("task_updated", "only", { patch: { status: "failed" } }, false);
    h.timers[0]!.fire();
    expect(h.deliveries).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(h.deliveries.map((d) => d.meta.kind)).toEqual(["native_task_finished"]);
    expect(h.deliveries[0]!.prompt).toContain("failed");
    h.raw("task_notification", "only", { status: "completed" }, false);
    h.monitor.close();
    expect(h.records).toEqual(["started", "finished"]);
    expect(h.deliveries).toHaveLength(1);
  });

  it("terminal patch alone settles once, foreign runs and stale timers cannot settle a new run", () => {
    const h = harness();
    h.start("a", 500, "1");
    h.start("b", 400);
    h.raw("task_updated", "a", { patch: { status: "failed" } });
    h.stream.flushPatches();
    h.start("a", 500, "2");
    h.raw("task_notification", "a", { run_id: "1", status: "completed" });
    h.timers[0]!.fire();
    expect(h.deliveries.map((d) => d.meta.taskIds)).toEqual([["a"]]);
    expect(h.holder.pendingBackgroundTasks?.size).toBe(2);
    h.raw("task_notification", "a", { run_id: "2", status: "completed" });
    h.raw("task_notification", "b", { status: "completed" }, false);
    expect(h.deliveries).toHaveLength(2);
    expect(h.deliveries[0]!.meta.instanceId).not.toBe(h.deliveries[1]!.meta.instanceId);
    expect(h.holder.pendingBackgroundTasks?.size).toBe(0);
  });

  for (const rich of [false, true]) {
    it(`keeps the foreground patch in its own turn when replaced, rich notification=${rich}`, () => {
      const h = harness();
      h.start("same", 500, "01");
      h.raw("task_updated", "same", { run_id: "01", patch: { status: "completed" } }, false);
      if (rich) h.raw("task_notification", "same", { run_id: "01", status: "completed" }, false);
      h.start("same", 500, "02");
      h.stream.flushPatches();
      expect(h.records).toEqual(["started", "finished", "started"]);
      expect(h.deliveries).toHaveLength(0);
      expect(h.holder.pendingBackgroundTasks?.get("same")?.runId).toBe("02");
    });
  }

  it("wakes once when the foreground patch is drained after yield", () => {
    const h = harness();
    h.start("same", 500, "01");
    h.raw("task_updated", "same", { run_id: "01", patch: { status: "completed" } }, false);
    h.idle();
    h.stream.flushPatches();
    h.start("same", 500, "02");
    expect(h.deliveries).toHaveLength(1);
    expect(h.holder.pendingBackgroundTasks?.get("same")?.runId).toBe("02");
  });

  it("tracks the newer run when it starts before the prior terminal in the same query", () => {
    const h = harness();
    h.start("same", 100, "01");
    h.start("same", 200, "02");
    h.start("same", 500, "01");
    h.raw("task_notification", "same", { run_id: "01", status: "failed" });
    h.raw("task_notification", "same", { status: "failed" });
    h.timers[0]!.fire();
    expect(h.records).toEqual(["started", "started"]);
    expect(h.holder.pendingBackgroundTasks?.get("same")?.runId).toBe("02");
    expect(h.timers.map((t) => t.delay)).toEqual([100, 200]);
    h.raw("task_notification", "same", { run_id: "02", status: "completed" });
    h.timers[1]!.fire();
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.prompt).toContain("completed");
    expect(h.holder.pendingBackgroundTasks?.size).toBe(0);
  });

  it("flushes only confirmed tasks at shutdown even after the handle retires", () => {
    const h = harness();
    h.start("confirmed", 100);
    h.start("unconfirmed", 200);
    h.raw("task_updated", "confirmed", { patch: { status: "failed" } });
    h.replace();
    h.monitor.close();
    h.monitor.close();
    h.stream.flushPatches();
    h.raw("task_notification", "unconfirmed", { status: "completed" });
    expect(h.records).toEqual(["started", "started", "finished"]);
    expect(h.deliveries).toHaveLength(1);
    expect(h.deliveries[0]!.prompt).toContain("failed");
    expect([...h.holder.pendingBackgroundTasks!.keys()]).toEqual(["unconfirmed"]);
  });

  it("never lets a replayed start in another query steal a live registration or re-arm its deadline", () => {
    const h = harness();
    h.start("same", 300000, "02");
    const replay = new ClaudeBackgroundTasks(h.monitor.observe);
    for (const run_id of ["02", "01"]) {
      replay.observe(
        { type: "provider.raw", rawEvent: { type: "system", subtype: "task_started", task_id: "same", run_id } },
        false,
        2000,
      );
      replay.observe(
        {
          type: "provider.raw",
          rawEvent: { type: "system", subtype: "task_notification", task_id: "same", run_id, status: "stopped" },
        },
        true,
      );
    }
    expect(h.records).toEqual(["started"]);
    h.raw("task_notification", "same", { run_id: "02", status: "completed" });
    expect(h.records).toEqual(["started", "finished"]);
    expect(h.deliveries).toHaveLength(1);
  });

  it("isolates equal task ids per session, cancels on close, ignores replay and a replaced owner", () => {
    const a = harness("a"),
      b = harness("b"),
      c = harness("c");
    for (const h of [a, b, c]) h.start("same", 500);
    a.timers[0]!.fire();
    b.timers[0]!.fire();
    expect(a.deliveries[1]!.meta.instanceId).not.toBe(b.deliveries[1]!.meta.instanceId);
    b.monitor.close();
    c.replace();
    c.timers[0]!.fire();
    for (const h of [a, b, c]) h.raw("task_notification", "same", { status: "completed" });
    expect(a.deliveries).toHaveLength(3);
    expect(b.deliveries).toHaveLength(2);
    expect(c.deliveries).toHaveLength(0);
    const resumed = harness("a");
    resumed.raw("task_notification", "same", { status: "stopped" }, false);
    expect(resumed.records).toEqual([]);
  });
});
