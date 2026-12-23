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
import { getSession, getUnexpiredSession } from "../router/sessions.js";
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

function matchesTaskGeneration(task: OpenBackgroundTask, createdAt: number): boolean {
  return task.sessionCreatedAt === null ? createdAt <= task.startedAt : createdAt === task.sessionCreatedAt;
}

export interface LostBackgroundTaskOutcome {
  /** Session names woken with a lost-task notice. */
  woken: string[];
  skipped: Array<{ sessionKey: string; reason: string }>;
}

export interface LostBackgroundTaskDeps {
  /** Open tasks whose start is in `[since, before)`. */
  listOpenTasks(input: { since: number; before: number; sessionKey?: string }): OpenBackgroundTask[];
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
    retainedTasks?: OpenBackgroundTask[];
    excludeSessionKeys?: ReadonlySet<string>;
    deferredSessionKeys?: ReadonlySet<string>;
    onlySessionKeys?: ReadonlySet<string>;
    hasPendingAck?: (sessionKey: string) => boolean;
    holdForApproval?: (sessionKey: string) => boolean;
  },
  deps: LostBackgroundTaskDeps,
): Promise<LostBackgroundTaskOutcome> {
  const outcome: LostBackgroundTaskOutcome = { woken: [], skipped: [] };
  const windowMs = input.windowMs ?? DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS;
  const tasks = deps.listOpenTasks({ since: input.bootStartedAt - windowMs, before: input.bootStartedAt });
  // A task may have aged out of this boot's query while waiting for an earlier
  // notice. Only include starts eligible at the original cutoff, once per ID.
  for (const held of input.retainedTasks ?? []) {
    if (
      held.startedAt < input.bootStartedAt &&
      !tasks.some((t) => t.sessionKey === held.sessionKey && t.taskId === held.taskId)
    )
      tasks.push(held);
  }
  const bySession = new Map<string, OpenBackgroundTask[]>();
  for (const task of tasks) {
    // Never group a previous generation's task text with a current one.
    const group = JSON.stringify([task.sessionKey, task.sessionCreatedAt, task.agentId]);
    const list = bySession.get(group) ?? [];
    list.push(task);
    bySession.set(group, list);
  }
  for (const candidates of bySession.values()) {
    const { sessionKey } = candidates[0];
    // A deferred lease is not a delivery. Leave the durable start open
    // until the final outcome determines who reports it.
    if (input.onlySessionKeys && !input.onlySessionKeys.has(sessionKey)) continue;
    // A restart turn of this epoch already emptied before its receipt (every input expired, B26.2): neither its
    // delivery nor its transaction will report these tasks, so they wake natively here.
    const emptied = restartTurnDecision(sessionKey, input.restartEpoch) === "emptied";
    if (!emptied && input.deferredSessionKeys?.has(sessionKey)) continue;
    // A previous owner may have left a task under the same key.
    const sessionTasks = candidates.filter((task) => deps.resolveSession(task) != null);
    if (!sessionTasks.length) {
      outcome.skipped.push({ sessionKey, reason: "session_missing" });
      continue;
    }
    const session = deps.resolveSession(sessionTasks[0]);
    const sessionName = session?.name;
    // An earlier boot owns the report through its original cutoff. Re-read
    // the remaining starts after repair, even if this boot sent a notice.
    if (input.hasPendingAck?.(sessionKey)) {
      outcome.skipped.push({ sessionKey, reason: "ack_pending" });
      continue;
    }
    if (!emptied && input.excludeSessionKeys?.has(sessionKey)) {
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
    if (input.holdForApproval?.(sessionKey)) {
      outcome.skipped.push({ sessionKey, reason: "approval_pending" });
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

/** Run inside the same transaction as the transport receipt. Later starts
 * belong to this boot, even if the next recovery uses the same session. */
export function reportRestartTasks(
  deps: LostBackgroundTaskDeps,
  bootStartedAt: number,
  sessionKey: string,
  agentId: string | null,
  restartEpoch: string,
  journalName: string,
  retained: ReadonlySet<string>,
) {
  // This ACK records an already accepted turn. Expiry or pruning cannot undo
  // acceptance. Only a new wake needs a live destination (resolveSession).
  const owner = getSession(sessionKey);
  if (!agentId || (owner && owner.agentId !== agentId)) return;
  // The turn already lost every input before this receipt: the tasks stay open for native recovery (B26).
  if (restartTurnDecision(sessionKey, restartEpoch) === "emptied") return;
  const sessionName = owner?.name ?? journalName;
  const tasks = deps
    .listOpenTasks({ since: bootStartedAt - DEFAULT_RUNTIME_BACKGROUND_TASK_TTL_MS, before: bootStartedAt, sessionKey })
    .filter(
      (task) =>
        task.agentId === agentId &&
        !retained.has(task.taskId) &&
        (!owner || matchesTaskGeneration(task, owner.createdAt)),
    );
  if (tasks.length)
    deps.markReported({ tasks, sessionName, restartEpoch, at: deps.now(), reason: "reported_by_restart_turn" });
}

/** The production store: `session_events` and the sessions table. */
export function createStoreLostBackgroundTaskDeps(publish: BackgroundWakePublisher): LostBackgroundTaskDeps {
  return {
    now: Date.now,
    publish,
    listOpenTasks({ since, before, sessionKey }) {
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
            ${sessionKey ? "AND s.session_key=?" : ""}
            AND json_extract(s.payload_json, '$.taskId') IS NOT NULL
            AND ${OPEN_NATIVE_TASK_SQL}
          ORDER BY s.timestamp ASC, s.id ASC
        `)
        .all(since, before, ...(sessionKey ? [sessionKey] : [])) as Array<{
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
      const session = getUnexpiredSession(task.sessionKey);
      if (!session?.name) return null;
      if (task.agentId && session.agentId && session.agentId !== task.agentId) return null;
      if (!matchesTaskGeneration(task, session.createdAt)) return null;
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

/** Durable record that a restart turn lost every input, per epoch and session key (B26). */
export const RESTART_TASK_REPORT_RELEASED_EVENT = "background_task.restart_report_released";

function restartTurnDecision(sessionKey: string, restartEpoch: string): "emptied" | undefined {
  const row = getDb()
    .prepare(
      `SELECT 1 FROM session_events WHERE session_key = ? AND event_type = ?
         AND json_extract(payload_json, '$.restartEpoch') = ? LIMIT 1`,
    )
    .get(sessionKey, RESTART_TASK_REPORT_RELEASED_EVENT, restartEpoch);
  return row ? "emptied" : undefined;
}

/**
 * A restart turn that will never run, because every input it carried expired,
 * gives back the task report its receipt took. The decision is durable per
 * restart epoch and session key, even when the receipt comes later: a later
 * receipt then leaves the tasks open for native recovery. Returns the tasks to
 * wake, once; nothing when the turn already ran or was already decided.
 */
export function takeRestartTaskReport(input: {
  sessionKey: string;
  sessionName: string;
  /** Only this agent's report: a different owner never inherits another's wake. */
  agentId: string;
  restartEpoch: string;
  at: number;
}): OpenBackgroundTask[] {
  const db = getDb();
  return db.transaction(() => {
    if (restartTurnDecision(input.sessionKey, input.restartEpoch)) return [];
    const rows = db
      .prepare(
        `SELECT l.agent_id, json_extract(l.payload_json, '$.taskId') AS task_id,
                json_extract(l.payload_json, '$.description') AS description, l.timestamp,
                json_extract(l.payload_json, '$.sessionCreatedAt') AS generation,
                json_extract(l.payload_json, '$.runId') AS run_id
           FROM session_events l
          WHERE l.session_key = ? AND l.event_type = ? AND l.agent_id = ?
            AND json_extract(l.payload_json, '$.restartEpoch') = ?
            AND json_extract(l.payload_json, '$.reason') = 'reported_by_restart_turn'
          ORDER BY l.id ASC`,
      )
      .all(input.sessionKey, BACKGROUND_TASK_LOST_EVENT, input.agentId, input.restartEpoch) as Array<{
      agent_id: string | null;
      task_id: string;
      generation: number | null;
      run_id: string | null;
      description: string | null;
      timestamp: number;
    }>;
    // A returned report may outlive its original session even when the key and agent are reused.
    // l.timestamp is the loss time, never evidence of when the task started.
    // An older report without a generation cannot authorize a new delivery.
    const generation = getUnexpiredSession(input.sessionKey)?.createdAt;
    const tasks = rows
      .filter((row) => row.generation !== null && row.generation === generation)
      .map((row) => ({
        sessionKey: input.sessionKey,
        sessionName: input.sessionName,
        agentId: row.agent_id,
        taskId: row.task_id,
        description: row.description,
        startedAt: row.timestamp,
        sessionCreatedAt: row.generation,
        runId: row.run_id,
      }));
    recordSessionEvent({
      sessionKey: input.sessionKey,
      sessionName: input.sessionName,
      agentId: input.agentId,
      eventType: RESTART_TASK_REPORT_RELEASED_EVENT,
      eventGroup: "session",
      status: "released",
      timestamp: input.at,
      payloadJson: { restartEpoch: input.restartEpoch, taskIds: tasks.map((task) => task.taskId) },
    });
    return tasks;
  })();
}

/**
 * Undo a claim whose wake was refused on every attempt before any send: drop the
 * release marker and the restart turn's report of these tasks, so the next boot's
 * native recovery (or a redelivered envelope) wakes the session for them.
 */
export function returnRestartTaskReport(input: {
  sessionKey: string;
  restartEpoch: string;
  taskIds: string[];
}): boolean {
  const db = getDb();
  return db.transaction(() => {
    // Only a claim this key actually made for this epoch, with exactly these tasks, is undone. The task IDs and
    // the origin come from the wake, so they must match the persisted release marker before anything is deleted.
    const markers = db
      .prepare(
        `SELECT json_extract(payload_json, '$.taskIds') AS task_ids FROM session_events
          WHERE session_key = ? AND event_type = ? AND status = 'released'
            AND json_extract(payload_json, '$.restartEpoch') = ?`,
      )
      .all(input.sessionKey, RESTART_TASK_REPORT_RELEASED_EVENT, input.restartEpoch) as Array<{
      task_ids: string | null;
    }>;
    const wanted = [...new Set(input.taskIds)].sort();
    const claimed = markers.some((marker) => {
      let ids: unknown;
      try {
        ids = JSON.parse(marker.task_ids ?? "null");
      } catch {
        // no-cause: An unreadable release marker proves no claim of these tasks, so nothing is undone.
        return false;
      }
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return false;
      const own = [...new Set(ids as string[])].sort();
      return own.length === wanted.length && own.every((id, index) => id === wanted[index]);
    });
    if (!claimed) return false;
    db.prepare(
      `DELETE FROM session_events WHERE session_key = ? AND event_type = ?
         AND json_extract(payload_json, '$.restartEpoch') = ?`,
    ).run(input.sessionKey, RESTART_TASK_REPORT_RELEASED_EVENT, input.restartEpoch);
    const remove = db.prepare(
      `DELETE FROM session_events WHERE session_key = ? AND event_type = ?
         AND json_extract(payload_json, '$.restartEpoch') = ?
         AND json_extract(payload_json, '$.reason') = 'reported_by_restart_turn'
         AND json_extract(payload_json, '$.taskId') = ?`,
    );
    for (const taskId of input.taskIds)
      remove.run(input.sessionKey, BACKGROUND_TASK_LOST_EVENT, input.restartEpoch, taskId);
    return true;
  })();
}

/**
 * A boot dropped a restored credential hold past its deadline. Earlier restart epochs that restored it took the
 * session's lost-task report through their receipts; with the hold gone nothing will run for them, so their report
 * goes back to the native recovery of this boot (B26.3). An epoch already decided (a release marker) is left alone,
 * and the current epoch's own receipt never attributed these tasks.
 */
export function reopenRestartReports(input: {
  sessionKey: string;
  restartEpochs: string[];
  currentEpoch: string;
}): number {
  const db = getDb();
  return db.transaction(() => {
    let reopened = 0;
    for (const restartEpoch of new Set(input.restartEpochs)) {
      if (restartEpoch === input.currentEpoch || restartTurnDecision(input.sessionKey, restartEpoch)) continue;
      reopened += db
        .prepare(
          `DELETE FROM session_events WHERE session_key = ? AND event_type = ?
             AND json_extract(payload_json, '$.restartEpoch') = ?
             AND json_extract(payload_json, '$.reason') = 'reported_by_restart_turn'`,
        )
        .run(input.sessionKey, BACKGROUND_TASK_LOST_EVENT, restartEpoch).changes;
    }
    return reopened;
  })();
}

/**
 * The wake that carried a claimed report was delivered: the claim stays as the epoch's decision, but can no longer
 * be given back. A later copy of the same wake (a forged one, or a redelivery after a rename) then undoes nothing
 * (security N1).
 */
export function markRestartTaskReportDelivered(input: {
  sessionKey: string;
  restartEpoch: string;
  taskIds: string[];
}): boolean {
  // Only the claim of exactly these tasks is marked, with the same rule as `returnRestartTaskReport`: a wake that
  // names other tasks (or none) leaves the claim returnable (security N1, c60927a).
  const db = getDb();
  return db.transaction(() => {
    const markers = db
      .prepare(
        `SELECT id, json_extract(payload_json, '$.taskIds') AS task_ids FROM session_events
          WHERE session_key = ? AND event_type = ? AND status = 'released'
            AND json_extract(payload_json, '$.restartEpoch') = ?`,
      )
      .all(input.sessionKey, RESTART_TASK_REPORT_RELEASED_EVENT, input.restartEpoch) as Array<{
      id: number;
      task_ids: string | null;
    }>;
    const wanted = [...new Set(input.taskIds)].sort();
    const match = markers.find((marker) => {
      let ids: unknown;
      try {
        ids = JSON.parse(marker.task_ids ?? "null");
      } catch {
        // no-cause: An unreadable release marker is not the claim of these tasks, so it stays as it is.
        return false;
      }
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return false;
      const own = [...new Set(ids as string[])].sort();
      return own.length === wanted.length && own.every((id, index) => id === wanted[index]);
    });
    if (!match) return false;
    db.prepare(`UPDATE session_events SET status = 'delivered' WHERE id = ?`).run(match.id);
    return true;
  })();
}
