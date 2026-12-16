import { createHash } from "node:crypto";
import { findOpenThreadIdentity } from "../router/thread-identity.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import { publishSessionPrompt } from "../omni/session-stream.js";
import { logger } from "../utils/logger.js";
import {
  backgroundTaskDataLine,
  buildNativeBackgroundTaskOutcomePrompt,
  type BackgroundWakeMeta,
  type BackgroundWakePublisher,
  type BackgroundWorkHolder,
  type NativeBackgroundTaskObservation,
} from "./background-work.js";

const log = logger.child("runtime:native-task");

export function backgroundTaskParent(key: string): string | undefined {
  const thread = findOpenThreadIdentity(key);
  if (!thread || thread.childSessionKey !== key || thread.parentSessionKey === key) return;
  const parent = getSession(thread.parentSessionKey);
  if (!parent?.name || getSessionByName(parent.name)?.sessionKey !== thread.parentSessionKey) return;
  return parent.name;
}

/** A retry may outlive the handle. Do not deliver to a reused name. */
export function boundTaskPublisher(
  sessionKey: string,
  agentId: string,
  sessionName: string,
  publish: BackgroundWakePublisher = publishSessionPrompt,
): BackgroundWakePublisher {
  return async (target, payload, options) => {
    const owner = getSessionByName(sessionName);
    if (
      owner?.sessionKey !== sessionKey ||
      owner.agentId !== agentId ||
      (target !== sessionName && backgroundTaskParent(sessionKey) !== target)
    ) {
      throw new Error("Background task destination changed");
    }
    await publish(target, payload, options);
  };
}

type Observation =
  | Exclude<NativeBackgroundTaskObservation, { kind: "settling" }>
  | { kind: "overdue"; task: NativeBackgroundTaskObservation["task"] };

/** One observer per physical handle. No provider frames or channel addresses here. */
export function watchNativeTasks(input: {
  holder: BackgroundWorkHolder;
  sessionKey: string;
  sessionName: string;
  current(): boolean;
  active(): boolean;
  parent(key: string): string | undefined;
  record(signal: Observation): void;
  wake(target: string, prompt: string, meta: BackgroundWakeMeta): void;
  schedule?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  now?: () => number;
}) {
  const pending = (input.holder.pendingBackgroundTasks ??= new Map());
  const lastRun = new Map<string, { instanceId: string; runId?: string }>();
  // A terminal patch is already proof. Retain a fallback until the richer
  // notification arrives, even if the provider listener is retired first.
  const confirmed = new Map<string, () => void>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const now = input.now ?? Date.now;
  const schedule = input.schedule ?? ((fn, ms) => setTimeout(fn, ms));
  let closed = false;
  const cancel = (id: string) => {
    clearTimeout(timers.get(id));
    timers.delete(id);
  };
  const observe = (signal: NativeBackgroundTaskObservation) => {
    if (closed || !input.current()) return;
    const { task } = signal;
    const { taskId, deadlineAt } = task;
    const instanceId = createHash("sha256")
      .update(JSON.stringify([input.sessionKey, taskId, task.runId ?? task.toolUseId ?? task.startedAt]))
      .digest("hex");
    const meta = { taskIds: [taskId], instanceId };
    if (signal.kind === "started") {
      // A resumed query can repeat a start with a fresh JS object. Run
      // identifiers on this handle sort in registration order for a task.
      const last = lastRun.get(taskId);
      if (last?.instanceId === instanceId || (last?.runId && task.runId && task.runId <= last.runId)) return;
      confirmed.get(taskId)?.();
      lastRun.set(taskId, { instanceId, runId: task.runId });
      cancel(taskId);
      pending.set(taskId, task);
      input.record(signal);
      if (deadlineAt === undefined) return;
      const timer = schedule(
        () => {
          if (closed || pending.get(taskId) !== task || !timers.delete(taskId) || !input.current()) return;
          input.record({ kind: "overdue", task });
          const notice = { ...meta, kind: "native_task_overdue" as const };
          input.wake(
            input.sessionName,
            `[System] O prazo da tarefa ${taskId} passou sem confirmação de término. Confira o estado antes de continuar. Não repita ações já executadas.`,
            notice,
          );
          try {
            const parent = input.parent(input.sessionKey);
            if (parent && parent !== input.sessionName)
              input.wake(
                parent,
                `[System] Inform: A tarefa ${taskId} de ${input.sessionName} passou do prazo sem confirmação de término. A retomada da thread foi solicitada.`,
                notice,
              );
          } catch (error) {
            log.warn("Cannot resolve parent for overdue task", { error, taskId });
          }
        },
        Math.max(0, deadlineAt - now()),
      );
      timer.unref?.();
      timers.set(taskId, timer);
      return;
    }
    // A late or duplicated terminal from a replaced query cannot settle a
    // newer run. Consume before publishing (including synchronous re-entry).
    if (pending.get(taskId) !== task) return;
    cancel(taskId);
    if (signal.kind === "lost") {
      confirmed.delete(taskId);
      pending.delete(taskId);
      input.record(signal);
      input.wake(
        input.sessionName,
        "[System] A sessão atingiu o limite de consultas em segundo plano e perdeu o acompanhamento de uma tarefa. Confira o estado antes de repetir qualquer ação.\n" +
          backgroundTaskDataLine({ taskId }),
        { ...meta, kind: "native_task_lost" },
      );
      return;
    }
    const finish = (outcome: Extract<NativeBackgroundTaskObservation, { kind: "finished" }>) => {
      if (pending.get(taskId) !== task) return;
      confirmed.delete(taskId);
      pending.delete(taskId);
      input.record(outcome);
      if (outcome.detached || !input.active()) {
        input.wake(input.sessionName, buildNativeBackgroundTaskOutcomePrompt(outcome), {
          ...meta,
          kind: "native_task_finished",
        });
      }
    };
    if (signal.kind === "settling") {
      confirmed.set(taskId, () => finish({ kind: "finished", task, status: signal.status, detached: true }));
    } else {
      finish(signal);
    }
  };
  return {
    observe,
    close() {
      closed = true;
      for (const id of timers.keys()) cancel(id);
      for (const finish of confirmed.values()) finish();
      confirmed.clear();
    },
  };
}
