import type {
  NativeBackgroundTask,
  NativeBackgroundTaskObservation,
  NativeBackgroundTaskStatus,
} from "./background-work.js";
import type { RuntimeEvent } from "./types.js";

/** One query owns exactly the tasks it saw start. Never adopt a replay on resume. */
export class ClaudeBackgroundTasks {
  private readonly launchTools = new Map<string, string>();
  private readonly timeouts = new Map<string, number>();
  private readonly open = new Map<string, NativeBackgroundTask>();
  private readonly latest = new Map<string, { runId?: string; toolUseIds?: Set<string>; resumed: boolean }>();
  private readonly patches = new Map<
    string,
    { timer: ReturnType<typeof setTimeout>; status: NativeBackgroundTaskStatus; detached: boolean }
  >();

  constructor(
    private readonly emit: (signal: NativeBackgroundTaskObservation) => void,
    private readonly registeredRuns = new Map<string, string | undefined>(),
  ) {}

  get pending() {
    return this.open.size > 0;
  }

  // A terminal patch is sufficient to release the turn. Its richer outcome
  // can still arrive on the read-only tail. Unknown task types stay in front.
  get needsForeground(): boolean {
    for (const task of this.open.values()) {
      if (this.patches.has(task.taskId)) continue;
      if (task.taskType === "local_bash" || task.taskType === "monitor") continue;
      const tool = task.toolUseId && this.launchTools.get(task.toolUseId);
      if (!task.taskType && (tool === "Monitor" || tool === "Bash")) continue;
      return true;
    }
    return false;
  }

  activeAgent(id?: string): boolean {
    if (!id || this.patches.has(id)) return false;
    const task = this.open.get(id);
    return (
      task?.taskType === "local_agent" ||
      Boolean(task && !task.taskType && task.toolUseId && this.launchTools.get(task.toolUseId) === "Agent")
    );
  }

  activeAgentRun(id?: string): NativeBackgroundTask | undefined {
    return id && this.activeAgent(id) ? this.open.get(id) : undefined;
  }

  // Count only normalized output linked to a still-open agent launch.
  // This link confers no authority and never forwards the child's content.
  isActiveAgentOutput(event: RuntimeEvent): boolean {
    if (event.type !== "assistant.message" && event.type !== "tool.started" && event.type !== "tool.completed")
      return false;
    const parent = event.rawEvent?.parent_tool_use_id;
    if (typeof parent !== "string" || !parent) return false;
    for (const task of this.open.values()) {
      if (task.toolUseId === parent && this.activeAgent(task.taskId)) return true;
    }
    return false;
  }

  belongsToForeground(event: RuntimeEvent): boolean {
    if (event.type !== "provider.raw" || event.rawEvent.subtype !== "task_started") return true;
    // A resume can keep the original parent even after that parent exits.
    // Only an ordered successor of a registration in this query qualifies.
    const { task_id: id, run_id: run, parent_task_id: parent } = event.rawEvent;
    const previous = typeof id === "string" && this.latest.get(id)?.runId;
    if (previous && typeof run === "string" && run > previous) return true;
    return typeof parent === "string" && this.activeAgent(parent);
  }

  observe(event: RuntimeEvent, detached: boolean, now = Date.now()): void {
    if (!detached && event.type === "tool.started") {
      const { id, name, input } = event.toolUse;
      if (name === "Bash" || name === "Monitor" || name === "Agent") this.launchTools.set(id, name);
      const args = input as Record<string, unknown> | undefined;
      const timeout =
        name === "Monitor"
          ? args?.timeout_ms
          : name === "Bash" && args?.run_in_background === true
            ? args.timeout
            : undefined;
      if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0) {
        // Use the effective SDK deadline even if it never reports the timeout.
        this.timeouts.set(id, Math.min(timeout, name === "Monitor" ? 1_800_000 : 7_200_000));
      }
      return;
    }
    if (event.type !== "provider.raw") return;
    const raw = event.rawEvent;
    if (raw.type !== "system" || typeof raw.task_id !== "string" || !raw.task_id) return;
    const taskId = raw.task_id;
    const runId = typeof raw.run_id === "string" ? raw.run_id : undefined;
    const toolUseId = typeof raw.tool_use_id === "string" ? raw.tool_use_id : undefined;
    if (
      !detached &&
      raw.subtype === "task_started" &&
      !raw.skip_transcript &&
      (!raw.ambient || (toolUseId && this.timeouts.has(toolUseId)))
    ) {
      // A resumed query may replay an identified start. Only a newer run
      // can claim another reader. A tool id alone carries no ordering.
      const last = this.latest.get(taskId);
      const priorRun = this.registeredRuns.get(taskId);
      if (!last && this.registeredRuns.has(taskId) && (!runId || !priorRun || runId <= priorRun)) return;
      if (last && !runId && !toolUseId) return;
      if (last) {
        if (last.runId) {
          if (!runId || runId <= last.runId) return;
        } else if (this.open.has(taskId) || (!runId && toolUseId && last.toolUseIds?.has(toolUseId))) return;
        const patch = this.patches.get(taskId);
        if (patch) this.finish(this.open.get(taskId)!, patch.status, patch.detached);
      }
      this.registeredRuns.set(taskId, runId);
      // Without an ordered run, A can replay after B has already finished.
      // Retain admitted tool ids for this task until the query ends or a run id takes over.
      const toolUseIds = runId ? undefined : (last?.toolUseIds ?? new Set<string>());
      if (toolUseId) toolUseIds?.add(toolUseId);
      this.latest.set(taskId, { runId, toolUseIds, resumed: Boolean(last || priorRun) });
      const timeout = toolUseId && this.timeouts.get(toolUseId);
      const task: NativeBackgroundTask = {
        taskId,
        runId,
        toolUseId,
        startedAt: now,
        ...(timeout ? { deadlineAt: now + timeout } : {}),
        ...(typeof raw.description === "string" ? { description: raw.description } : {}),
        ...(typeof raw.task_type === "string" ? { taskType: raw.task_type } : {}),
      };
      this.open.set(taskId, task);
      this.emit({ kind: "started", task });
      return;
    }
    const task = this.open.get(taskId);
    if (
      !task ||
      (task.runId && (runId || this.latest.get(taskId)?.resumed) && runId !== task.runId) ||
      (!task.runId && this.latest.get(taskId)?.resumed && toolUseId !== task.toolUseId) ||
      (toolUseId && task.toolUseId && toolUseId !== task.toolUseId)
    )
      return;
    if (raw.subtype === "task_notification") {
      const status = raw.status;
      if (status !== "completed" && status !== "failed" && status !== "stopped" && status !== "killed") return;
      this.finish(task, status, detached, raw);
    } else if (raw.subtype === "task_updated") {
      const status = (raw.patch as { status?: unknown } | undefined)?.status;
      if ((status !== "completed" && status !== "failed" && status !== "killed") || this.patches.has(taskId)) return;
      // Prefer the rich notification. A terminal patch is itself proof even if
      // the notification never arrives. A missing level snapshot is not.
      this.emit({ kind: "settling", task, status });
      // No rich notification reached the live turn. Enqueue the fallback
      // after the response even when the parent is still active.
      const timer = setTimeout(() => this.finish(task, status, true), 250);
      timer.unref?.();
      this.patches.set(taskId, { timer, status, detached });
    }
  }

  private finish(
    task: NativeBackgroundTask,
    status: NativeBackgroundTaskStatus,
    detached: boolean,
    raw?: Record<string, unknown>,
  ) {
    if (this.open.get(task.taskId) !== task) return;
    this.open.delete(task.taskId);
    clearTimeout(this.patches.get(task.taskId)?.timer);
    this.patches.delete(task.taskId);
    this.emit({
      kind: "finished",
      task,
      status,
      detached,
      ...(typeof raw?.summary === "string" ? { summary: raw.summary } : {}),
      ...(typeof raw?.output_file === "string" ? { outputFile: raw.output_file } : {}),
    });
  }

  retireAtCapacity() {
    this.flushPatches();
    for (const task of this.open.values()) {
      this.open.delete(task.taskId);
      this.emit({ kind: "lost", task, reason: "reader_limit" });
    }
  }

  flushPatches() {
    for (const [id, { status }] of this.patches) this.finish(this.open.get(id)!, status, true);
  }
}
