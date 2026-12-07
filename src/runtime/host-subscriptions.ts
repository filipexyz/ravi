import { handleRuntimeGoalControl, isRuntimeGoalOperation } from "./goal-control-host.js";
import { buildSessionRelayTurnOrigin } from "./turn-origin.js";
import { publishSessionPrompt } from "../omni/session-stream.js";
import { nats } from "../nats.js";
import { deleteSession, getSessionByName } from "../router/sessions.js";
import { SESSION_MODEL_CHANGED_TOPIC, type SessionModelChangedEvent } from "../session-control.js";
import { logger } from "../utils/logger.js";
import {
  handleRuntimeControlRequest as handleRuntimeControl,
  replyRuntimeControlError,
  resolveRuntimeControlSession,
  type RuntimeControlNatsRequest,
} from "./control-host.js";
import type { RuntimeSafeEmit } from "./host-event-loop.js";
import type { RuntimeSessionDispatcher } from "./session-dispatcher.js";
import { isTaskRuntimeSessionName } from "../tasks/session-retention.js";
import { SESSION_QUEUE_SNAPSHOT_TOPIC } from "./session-queue-state.js";
import { buildSessionQueueLiveSnapshot, routerKeyForName } from "./session-queue-snapshot.js";

const log = logger.child("runtime:host-subscriptions");

export interface RuntimeHostSubscriptionsOptions {
  isRunning(): boolean;
  dispatcher: RuntimeSessionDispatcher;
  safeEmit: RuntimeSafeEmit;
}

interface RuntimeTaskEventPayload {
  type?: string;
  taskId?: string;
  assigneeSessionName?: string | null;
  assigneeAgentId?: string | null;
  task?: { title?: string | null; summary?: string | null };
  event?: {
    id?: number;
    type?: string;
    sessionName?: string | null;
  };
}

const TASK_RUNTIME_RELEASE_EVENTS = new Set(["task.done", "task.failed", "task.blocked"]);

export class RuntimeHostSubscriptions {
  private readonly runtimeControlLanes = new Map<string, Promise<void>>();

  constructor(private readonly options: RuntimeHostSubscriptionsOptions) {}

  startAll(): void {
    void this.subscribeToSessionAborts();
    void this.subscribeToSessionModelChanges();
    void this.subscribeToRuntimeControls();
    void this.subscribeToSessionQueueSnapshots();
    void this.subscribeToTaskEvents();
  }

  async handleRuntimeControlRequest(data: RuntimeControlNatsRequest): Promise<void> {
    if (data.request && isRuntimeGoalOperation(data.request.operation)) {
      await handleRuntimeGoalControl(data, {
        streamingSessions: this.options.dispatcher.streamingSessions,
        safeEmit: this.options.safeEmit,
        retireIdle: async (name, session) => {
          this.options.dispatcher.abortSession(name, {
            source: "runtime_goal",
            action: "goal.activate",
            reason: "goal_activation_reload",
          });
          await session.queryHandle.close?.();
        },
        wake: (name, goal) =>
          publishSessionPrompt(name, {
            prompt: `Work on the active runtime goal: ${goal.objective}`,
            deliveryBarrier: "after_response",
            deliveryBarrierSource: "explicit",
            _turnOrigin: buildSessionRelayTurnOrigin("execute"),
          }),
      });
      return;
    }

    await handleRuntimeControl(data, {
      streamingSessions: this.options.dispatcher.streamingSessions,
      safeEmit: this.options.safeEmit,
    });
  }

  async handleTaskEventForRuntime(data: RuntimeTaskEventPayload): Promise<void> {
    const type = trimString(data.event?.type ?? data.type);
    const assigneeSessionName = trimString(data.assigneeSessionName);
    const eventSessionName = trimString(data.event?.sessionName);
    const releaseSessionName = resolveTaskRuntimeReleaseSessionName({
      taskId: data.taskId,
      assigneeSessionName,
      eventSessionName,
    });
    const deliverableSessionName =
      type === "task.done" || type === "task.failed"
        ? (assigneeSessionName ?? eventSessionName)
        : (eventSessionName ?? assigneeSessionName);

    if (type && TASK_RUNTIME_RELEASE_EVENTS.has(type) && releaseSessionName) {
      const reason = type === "task.blocked" ? "task_blocked_release" : "task_terminal_release";
      const aborted = this.options.dispatcher.abortSession(
        { sessionName: releaseSessionName },
        {
          source: "task_event",
          action: "task.runtime.release",
          reason,
          actor: eventSessionName,
          correlationId: buildTaskEventCorrelationId(data),
          request: {
            taskId: data.taskId,
            eventType: type,
            eventId: data.event?.id,
            assigneeSessionName,
            eventSessionName,
          },
        },
      );
      await this.options.safeEmit(`ravi.session.${releaseSessionName}.runtime`, {
        type: "task.runtime.release",
        taskId: data.taskId,
        taskEventType: type,
        eventId: data.event?.id,
        sessionName: releaseSessionName,
        aborted,
        reason,
        timestamp: new Date().toISOString(),
      });
    }

    if ((type === "task.done" || type === "task.failed") && deliverableSessionName) {
      await this.options.dispatcher.startDeferredAfterTaskSessionIfDeliverable(deliverableSessionName);
      this.options.dispatcher.wakeStreamingSessionIfDeliverable(deliverableSessionName);
    }

    // Delete ephemeral task-work sessions immediately on terminal events instead of waiting
    // for natural TTL expiry. Without this, sessions linger as zombies in `ravi sessions list`
    // for up to the session TTL (default 24h) even though the underlying task is `done`/`failed`.
    if (type && (type === "task.done" || type === "task.failed") && releaseSessionName) {
      const sessionEntry = getSessionByName(releaseSessionName);
      if (sessionEntry?.ephemeral === true && isTaskRuntimeSessionName(sessionEntry.name ?? releaseSessionName)) {
        deleteSession(sessionEntry.sessionKey);
        log.info("Deleted ephemeral task-work session after task terminal event", {
          sessionName: releaseSessionName,
          sessionKey: sessionEntry.sessionKey,
          taskId: data.taskId,
          eventType: type,
        });
      }
    }
  }

  private async replyRuntimeControlError(replyTopic: string | undefined, error: string): Promise<void> {
    await replyRuntimeControlError(replyTopic, error, this.options.safeEmit);
  }

  private async subscribeToSessionAborts(): Promise<void> {
    while (this.options.isRunning()) {
      try {
        for await (const event of nats.subscribe("ravi.session.abort")) {
          if (!this.options.isRunning()) break;
          const data = event.data as {
            sessionKey?: string;
            sessionName?: string;
            source?: string;
            action?: string;
            reason?: string;
            actor?: string;
            correlationId?: string;
          };
          const key = data.sessionName ?? data.sessionKey;
          if (!key) continue;
          const provenance = {
            source: data.source ?? "nats",
            action: data.action ?? "ravi.session.abort",
            reason: data.reason ?? "nats_abort_request",
            actor: data.actor,
            correlationId: data.correlationId,
            request: data,
          };
          const aborted = this.options.dispatcher.abortSession(
            { sessionName: data.sessionName, sessionKey: data.sessionKey },
            provenance,
          );
          this.options
            .safeEmit(`ravi.session.${key}.runtime`, {
              type: "session.abort.received",
              sessionName: data.sessionName,
              sessionKey: data.sessionKey,
              key,
              aborted,
              provenance,
              request: data,
              timestamp: new Date().toISOString(),
            })
            .catch((error) => {
              log.warn("Failed to emit session abort audit event", { key, error });
            });
          log.info("Session abort request", { key, aborted, provenance });
        }
      } catch (err) {
        if (!this.options.isRunning()) break;
        log.warn("Session abort subscription error, reconnecting in 2s", { error: err });
        await delay(2000);
      }
    }
  }

  /**
   * One lane per session: controls for the same session keep their order, and
   * a provider that never answers holds only its own lane, not the subscription.
   */
  private enqueueRuntimeControl(data: RuntimeControlNatsRequest): void {
    // Canonicalize so a name and a key for the same live session share one lane.
    const resolved = resolveRuntimeControlSession(
      this.options.dispatcher.streamingSessions,
      data?.sessionName,
      data?.sessionKey,
    );
    const lane = resolved?.name ?? data?.sessionName ?? data?.sessionKey ?? "";
    const previous = this.runtimeControlLanes.get(lane) ?? Promise.resolve();
    const next = previous.then(() => this.runRuntimeControl(data));
    this.runtimeControlLanes.set(lane, next);
    void next.finally(() => {
      if (this.runtimeControlLanes.get(lane) === next) this.runtimeControlLanes.delete(lane);
    });
  }

  private async runRuntimeControl(data: RuntimeControlNatsRequest): Promise<void> {
    try {
      await this.handleRuntimeControlRequest(data);
    } catch (error) {
      await this.replyRuntimeControlError(
        data?.replyTopic,
        error instanceof Error ? error.message : String(error),
      ).catch((replyError) => log.warn("Failed to reply to runtime control request", { error: replyError }));
    }
  }

  private async subscribeToRuntimeControls(): Promise<void> {
    while (this.options.isRunning()) {
      try {
        for await (const event of nats.subscribe("ravi.session.runtime.control")) {
          if (!this.options.isRunning()) break;
          this.enqueueRuntimeControl(event.data as RuntimeControlNatsRequest);
        }
      } catch (err) {
        if (!this.options.isRunning()) break;
        log.warn("Runtime control subscription error, reconnecting in 2s", { error: err });
        await delay(2000);
      }
    }
  }

  /**
   * Read-only: answers `ravi sessions queue` with the live part of the queue state (pool, starts waiting
   * for a slot, credential holds, messages held behind a turn). Plain values only; the CLI filters names
   * by what the caller may see.
   */
  answerSessionQueueSnapshot(replyTopic: unknown): Promise<void> {
    if (typeof replyTopic !== "string" || !replyTopic.startsWith("ravi._reply.")) return Promise.resolve();
    const dispatcher = this.options.dispatcher;
    const snapshot = buildSessionQueueLiveSnapshot({
      streamingSessions: dispatcher.streamingSessions,
      pendingStarts: dispatcher.pendingStarts,
      credentialHolds: () => dispatcher.credentialWaiter.snapshot(),
      pool: () => dispatcher.getRuntimeSessionPoolSnapshot(),
      keyForName: routerKeyForName,
    });
    return Promise.resolve(this.options.safeEmit(replyTopic, { snapshot })).catch((error) => {
      log.warn("Failed to answer session queue snapshot", { error });
    });
  }

  private async subscribeToSessionQueueSnapshots(): Promise<void> {
    while (this.options.isRunning()) {
      try {
        for await (const event of nats.subscribe(SESSION_QUEUE_SNAPSHOT_TOPIC)) {
          if (!this.options.isRunning()) break;
          void this.answerSessionQueueSnapshot((event.data as { replyTopic?: unknown } | undefined)?.replyTopic);
        }
      } catch (err) {
        if (!this.options.isRunning()) break;
        log.warn("Session queue snapshot subscription error, reconnecting in 2s", { error: err });
        await delay(2000);
      }
    }
  }

  private async subscribeToSessionModelChanges(): Promise<void> {
    while (this.options.isRunning()) {
      try {
        for await (const event of nats.subscribe(SESSION_MODEL_CHANGED_TOPIC)) {
          if (!this.options.isRunning()) break;
          const data = event.data as Partial<SessionModelChangedEvent>;
          const effectiveModel = typeof data.effectiveModel === "string" ? data.effectiveModel.trim() : "";
          if (!effectiveModel) continue;

          const keys = [data.sessionName, data.sessionKey]
            .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
            .map((value) => value.trim());

          for (const key of new Set(keys)) {
            const status = await this.options.dispatcher.applySessionModelChange(key, effectiveModel, {
              restartStashedMessages: true,
            });
            if (status !== "missing") {
              log.info("Session model change applied", { key, effectiveModel, status });
              break;
            }
          }
        }
      } catch (err) {
        if (!this.options.isRunning()) break;
        log.warn("Session model change subscription error, reconnecting in 2s", { error: err });
        await delay(2000);
      }
    }
  }

  private async subscribeToTaskEvents(): Promise<void> {
    while (this.options.isRunning()) {
      try {
        for await (const event of nats.subscribe("ravi.task.*.event")) {
          if (!this.options.isRunning()) break;
          await this.handleTaskEventForRuntime(event.data as RuntimeTaskEventPayload);
        }
      } catch (err) {
        if (!this.options.isRunning()) break;
        log.warn("Task event subscription error, reconnecting in 2s", { error: err });
        await delay(2000);
      }
    }
  }
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveTaskRuntimeReleaseSessionName(input: {
  taskId?: string | null;
  assigneeSessionName?: string;
  eventSessionName?: string;
}): string | undefined {
  const candidates = [input.assigneeSessionName, input.eventSessionName].filter((value): value is string =>
    Boolean(value),
  );
  for (const candidate of candidates) {
    if (isTaskRuntimeSessionName(candidate)) {
      return candidate;
    }
    if (input.taskId && candidate.startsWith(`${input.taskId}-`)) {
      return candidate;
    }
  }
  return undefined;
}

function buildTaskEventCorrelationId(data: RuntimeTaskEventPayload): string | undefined {
  const taskId = trimString(data.taskId);
  if (!taskId) return undefined;
  return data.event?.id !== undefined ? `${taskId}:${data.event.id}` : taskId;
}

function trimString(value: string | null | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}
