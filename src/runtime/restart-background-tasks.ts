/**
 * Native background tasks cut off by a daemon restart.
 *
 * A provider task (a Bash or Agent started with `run_in_background`, a
 * Monitor) lives inside the provider process. Its outcome reaches the session
 * only through that process: `watchNativeTasks` records
 * `background_task.started` and, when the provider reports, a matching
 * `background_task.finished`. A restart (crash, reboot, supervised) kills the
 * process with the task open. The turn that started it had already ended
 * ("I'll wait for the result"), so the restart snapshot and the orphaned-turn
 * recovery have nothing to resume, and nothing wakes the session: it stays
 * silent until someone writes to it (28/11, `main-t-1795873829723429`, ~7 min).
 *
 * At boot, every task the previous boots left open gets one durable wake to its
 * session saying it died with the restart, unless the session is already woken
 * by the restart itself (a resumed turn or a restart notice).
 */

import { getDb } from "../router/router-db.js";
import { boundTaskPublisher } from "./background-task-target.js";
import { getSession } from "../router/sessions.js";
import { recordSessionEvent } from "../session-trace/session-trace-db.js";
import { logger } from "../utils/logger.js";
import {
  type BackgroundWakePublisher,
  backgroundWakeMessageId,
  DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS,
  publishBackgroundWake,
} from "./background-work.js";

const log = logger.child("runtime:restart-background-tasks");

export const BACKGROUND_TASK_LOST_EVENT = "background_task.lost";

// Shared by individual wait, queue and boot. A newer registration replaces
// even an unterminated start. A delayed terminal for a known older run does not.
export const OPEN_NATIVE_TASK_SQL = `NOT EXISTS (
  SELECT 1 FROM session_events e
  WHERE e.session_key = s.session_key
    AND (e.timestamp, e.id) > (s.timestamp, s.id)
    AND e.event_type IN ('background_task.started', 'background_task.finished', '${BACKGROUND_TASK_LOST_EVENT}')
    AND json_extract(e.payload_json, '$.taskId') = json_extract(s.payload_json, '$.taskId')
    AND (
      e.event_type = 'background_task.started'
      OR (
        json_extract(e.payload_json, '$.runId') IS json_extract(s.payload_json, '$.runId')
        AND json_extract(e.payload_json, '$.sessionCreatedAt') IS json_extract(s.payload_json, '$.sessionCreatedAt')
      )
    )
)`;

/** Latest unclosed registration for a session and native task id. */
export interface OpenBackgroundTask {
  sessionKey: string;
  sessionName: string | null;
  agentId: string | null;
  taskId: string;
  description: string | null;
  startedAt: number;
  sessionCreatedAt: number | null;
  runId: string | null;
}

export interface LostBackgroundTaskOutcome {
  /** Session names woken with a lost-task notice. */
  woken: string[];
  skipped: Array<{ sessionKey: string; reason: string }>;
}

export interface LostBackgroundTaskDeps {
  /** Open tasks whose start is in `[since, before)`. */
  listOpenTasks(input: { since: number; before: number }): OpenBackgroundTask[];
  /** The live session name for a key; null when the session is gone or owned by another agent. */
  resolveSession(task: OpenBackgroundTask): ReturnType<typeof getSession>;
  publish: BackgroundWakePublisher;
  /** Mark the tasks reported, so a later boot does not report them again. */
  markReported(input: {
    tasks: OpenBackgroundTask[];
    sessionName: string;
    restartEpoch: string;
    at: number;
    reason?: "daemon_restart" | "reported_by_restart_turn";
  }): void;
  now(): number;
}

export function buildRestartLostBackgroundTasksPrompt(input: { tasks: OpenBackgroundTask[]; reason: string }): string {
  const ids = input.tasks.map((task) => (task.description ? `${task.taskId} (${task.description})` : task.taskId));
  return [
    `[System] O daemon reiniciou (${input.reason}) com tarefa(s) em background aberta(s) nesta sessão: ${ids.join(", ")}.`,
    "Elas morreram com o processo do provider e não vão reportar conclusão.",
    "Confira o estado (arquivos, worktree, PR, jobs) antes de repetir; refaça só o que não terminou e avise quem estava esperando.",
  ].join("\n");
}

/**
 * Wake every session whose native background task a previous boot left open.
 *
 * `excludeSessionKeys` are sessions the restart already wakes (resumed or
 * noticed): their next turn starts the provider again and it reports the task
 * itself, so a second wake would only duplicate the turn.
 */
export async function recoverLostBackgroundTasks(
  input: {
    restartEpoch: string;
    reason: string;
    /** When the current boot started: tasks started after it belong to this boot. */
    bootStartedAt: number;
    windowMs?: number;
    excludeSessionKeys?: ReadonlySet<string>;
  },
  deps: LostBackgroundTaskDeps,
): Promise<LostBackgroundTaskOutcome> {
  const outcome: LostBackgroundTaskOutcome = { woken: [], skipped: [] };
  const windowMs = input.windowMs ?? DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS;
  const tasks = deps.listOpenTasks({ since: input.bootStartedAt - windowMs, before: input.bootStartedAt });
  const bySession = new Map<string, OpenBackgroundTask[]>();
  for (const task of tasks) {
    // Never group a previous generation's task text with a current one.
    const group = JSON.stringify([task.sessionKey, task.sessionCreatedAt, task.agentId]);
    const list = bySession.get(group) ?? [];
    list.push(task);
    bySession.set(group, list);
  }
  for (const sessionTasks of bySession.values()) {
    const { sessionKey } = sessionTasks[0];
    const session = deps.resolveSession(sessionTasks[0]);
    const sessionName = session?.name;
    if (input.excludeSessionKeys?.has(sessionKey)) {
      // The restart's own turn reports these tasks. Record them as lost anyway,
      // so a second restart within the window does not wake the session again.
      deps.markReported({
        tasks: sessionTasks,
        sessionName: sessionName ?? sessionTasks[0].sessionName ?? sessionKey,
        restartEpoch: input.restartEpoch,
        at: deps.now(),
        reason: "reported_by_restart_turn",
      });
      outcome.skipped.push({ sessionKey, reason: "woken_by_restart" });
      continue;
    }
    if (!session || !sessionName) {
      outcome.skipped.push({ sessionKey, reason: "session_missing" });
      continue;
    }
    const meta = { kind: "native_task_lost" as const, taskIds: sessionTasks.map((task) => task.taskId) };
    try {
      await publishBackgroundWake(
        sessionName,
        buildRestartLostBackgroundTasksPrompt({ tasks: sessionTasks, reason: input.reason }),
        meta,
        boundTaskPublisher(session, sessionName, deps.publish),
        { messageId: `${backgroundWakeMessageId(sessionName, meta)}:${input.restartEpoch}` },
      );
    } catch (error) {
      // Not marked: the next boot sees the task still open and tries again.
      log.warn("Could not wake session for background task lost in restart", {
        sessionName,
        taskIds: meta.taskIds,
        error: error instanceof Error ? error.message : String(error),
      });
      outcome.skipped.push({ sessionKey, reason: "publish_failed" });
      continue;
    }
    deps.markReported({ tasks: sessionTasks, sessionName, restartEpoch: input.restartEpoch, at: deps.now() });
    outcome.woken.push(sessionName);
  }
  return outcome;
}

/** The production store: `session_events` and the sessions table. */
export function createStoreLostBackgroundTaskDeps(publish: BackgroundWakePublisher): LostBackgroundTaskDeps {
  return {
    now: Date.now,
    publish,
    listOpenTasks({ since, before }) {
      const rows = getDb()
        .prepare(`
          SELECT s.session_key, s.session_name, s.agent_id, s.timestamp,
            json_extract(s.payload_json, '$.sessionCreatedAt') AS generation,
            json_extract(s.payload_json, '$.runId') AS run_id,
            json_extract(s.payload_json, '$.taskId') AS task_id,
            json_extract(s.payload_json, '$.description') AS description
          FROM session_events s
          WHERE s.event_type = 'background_task.started'
            AND s.timestamp >= ? AND s.timestamp < ?
            AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
            AND ${OPEN_NATIVE_TASK_SQL}
          ORDER BY s.timestamp ASC, s.id ASC
        `)
        .all(since, before) as Array<{
        session_key: string;
        session_name: string | null;
        agent_id: string | null;
        timestamp: number;
        generation: number | null;
        run_id: string | null;
        task_id: string;
        description: string | null;
      }>;
      return rows.map((row) => ({
        sessionKey: row.session_key,
        sessionName: row.session_name,
        agentId: row.agent_id,
        taskId: row.task_id,
        description: row.description,
        startedAt: row.timestamp,
        sessionCreatedAt: row.generation,
        runId: row.run_id,
      }));
    },
    resolveSession(task) {
      const session = getSession(task.sessionKey);
      if (!session?.name) return null;
      if (task.agentId && session.agentId && session.agentId !== task.agentId) return null;
      if (
        task.sessionCreatedAt === null
          ? session.createdAt > task.startedAt
          : session.createdAt !== task.sessionCreatedAt
      )
        return null;
      return session;
    },
    markReported({ tasks, sessionName, restartEpoch, at, reason = "daemon_restart" }) {
      for (const task of tasks) {
        recordSessionEvent({
          sessionKey: task.sessionKey,
          sessionName,
          agentId: task.agentId,
          eventType: BACKGROUND_TASK_LOST_EVENT,
          eventGroup: "session",
          status: "lost",
          timestamp: at,
          payloadJson: {
            taskId: task.taskId,
            runId: task.runId,
            sessionCreatedAt: task.sessionCreatedAt,
            description: task.description,
            restartEpoch,
            reason,
          },
        });
      }
    },
  };
}
