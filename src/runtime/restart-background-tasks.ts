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

// Check the selected registration, never search backwards for an eligible one.
// A missing field (including pre-upgrade starts) cannot authorize a model turn.
const WAKE_AUTHORITY_SQL = `json_extract(s.payload_json, '$.origin.turnAuthority') = 'unrestricted'
  AND json_type(s.payload_json, '$.originUnresolved') IS NULL`;

/** Latest unclosed registration for a session and native task id. */
export interface OpenBackgroundTask {
  sessionKey: string;
  sessionName: string | null;
  /** Agent that recorded the start: the executor, which differs from the owner under the resolver's fallback. */
  agentId: string | null;
  /** Persisted owner of the session when the task started (B5 of #1500); absent on starts recorded before it. */
  ownerAgentId?: string | null;
  /**
   * Automation execution fixed at registration. `null` proves there was none.
   * Absence of this field never grants turn authority.
   */
  automationRunId?: string | null;
  /**
   * On a boot candidate this also marks missing wake authority (restricted, unknown or legacy start).
   * It does not imply a failed automation lookup. Only an explicit unrestricted stamp allows a wake.
   */
  originUnresolved?: true;
  /** Read only from the matching start. No inference from the session or boot context. */
  turnAuthority?: "unrestricted";
  taskId: string;
  description: string | null;
  startedAt: number;
  sessionCreatedAt: number | null;
  runId: string | null;
}

function matchesTaskGeneration(task: OpenBackgroundTask, createdAt: number): boolean {
  return task.sessionCreatedAt === null ? createdAt <= task.startedAt : createdAt === task.sessionCreatedAt;
}

/** The owner a task reports to: the persisted one recorded at its start, else the agent of the start. */
export function taskOwnerAgentId(task: Pick<OpenBackgroundTask, "agentId" | "ownerAgentId">): string | null {
  return task.ownerAgentId ?? task.agentId;
}

/** Open tasks this owner reports: matched by the persisted owner, never by the fallback executor (B5 of #1500). */
export function tasksOwnedBy<T extends Pick<OpenBackgroundTask, "agentId" | "ownerAgentId">>(
  tasks: T[],
  agentId: string | null,
): T[] {
  return tasks.filter((task) => taskOwnerAgentId(task) === agentId);
}

/** Tasks of one session split by origin execution, in order of first appearance: never one wake for two. */
export function groupByOrigin(tasks: OpenBackgroundTask[]): OpenBackgroundTask[][] {
  const groups = new Map<string, OpenBackgroundTask[]>();
  for (const task of tasks) {
    const key = JSON.stringify([
      taskOwnerAgentId(task),
      task.automationRunId === undefined ? "legacy" : task.automationRunId,
      task.originUnresolved === true,
    ]);
    const list = groups.get(key) ?? [];
    list.push(task);
    groups.set(key, list);
  }
  return [...groups.values()];
}

export interface LostBackgroundTaskOutcome {
  /** Session names woken with a lost-task notice. */
  woken: string[];
  skipped: Array<{ sessionKey: string; reason: string }>;
}

export interface LostBackgroundTaskDeps {
  retryPendingReturns?(): void;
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
    reason?: "daemon_restart" | "reported_by_restart_turn" | "no_turn_authority";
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
  deps.retryPendingReturns?.();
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
    const group = JSON.stringify([task.sessionKey, task.sessionCreatedAt, taskOwnerAgentId(task)]);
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
    const owned = candidates.filter((task) => deps.resolveSession(task) != null);
    const sessionTasks = owned.filter((task) => task.turnAuthority === "unrestricted");
    const held = owned.filter((task) => task.turnAuthority !== "unrestricted");
    if (held.length) {
      deps.markReported({
        tasks: held,
        sessionName: held[0]!.sessionName ?? sessionKey,
        restartEpoch: input.restartEpoch,
        at: deps.now(),
        reason: "no_turn_authority",
      });
      outcome.skipped.push({ sessionKey, reason: "no_turn_authority" });
      if (!sessionTasks.length) continue;
    }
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
    // One wake per origin execution: the consumer admits or fences each on its own origin (B2 of #1500).
    let woke = false;
    for (const group of groupByOrigin(sessionTasks)) {
      // Each group is published after the previous one's await: recheck the owner, and use the current name.
      const target = deps.resolveSession(group[0]);
      const groupName = target?.name;
      if (!target || !groupName) {
        outcome.skipped.push({ sessionKey, reason: "session_missing" });
        continue;
      }
      const runId = group[0].automationRunId;
      const owner = taskOwnerAgentId(group[0]);
      const meta = {
        kind: "native_task_lost" as const,
        originTurnAuthority: group[0].turnAuthority,
        taskIds: group.map((task) => task.taskId),
        ...(runId !== undefined && owner
          ? {
              originSessionKey: sessionKey,
              originAgentId: owner,
              originAutomationRunId: runId,
              ...(group[0].originUnresolved ? { originUnresolved: true as const } : {}),
            }
          : {}),
      };
      try {
        await publishBackgroundWake(
          groupName,
          buildRestartLostBackgroundTasksPrompt({ tasks: group, reason: input.reason }),
          meta,
          boundTaskPublisher(target, groupName, deps.publish),
          { messageId: `${backgroundWakeMessageId(groupName, meta)}:${input.restartEpoch}` },
        );
      } catch (error) {
        // Not marked: the next boot sees the task still open and tries again.
        log.warn("Could not wake session for background task lost in restart", {
          sessionName: groupName,
          taskIds: meta.taskIds,
          error: error instanceof Error ? error.message : String(error),
        });
        outcome.skipped.push({ sessionKey, reason: "publish_failed" });
        continue;
      }
      deps.markReported({ tasks: group, sessionName: groupName, restartEpoch: input.restartEpoch, at: deps.now() });
      if (!woke) outcome.woken.push(groupName);
      woke = true;
    }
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
    .filter((task) => !retained.has(task.taskId) && (!owner || matchesTaskGeneration(task, owner.createdAt)));
  const owned = tasksOwnedBy(tasks, agentId);
  if (owned.length)
    deps.markReported({ tasks: owned, sessionName, restartEpoch, at: deps.now(), reason: "reported_by_restart_turn" });
}

/** The production store: `session_events` and the sessions table. */
export function createStoreLostBackgroundTaskDeps(publish: BackgroundWakePublisher): LostBackgroundTaskDeps {
  return {
    now: Date.now,
    retryPendingReturns,
    publish,
    listOpenTasks({ since, before, sessionKey }) {
      const rows = getDb()
        .prepare(`
          SELECT s.session_key, s.session_name, s.agent_id, s.timestamp,
            json_extract(s.payload_json, '$.sessionCreatedAt') AS generation,
            json_extract(s.payload_json, '$.runId') AS provider_run_id,
            json_extract(s.payload_json, '$.taskId') AS task_id,
            json_extract(s.payload_json, '$.description') AS description,
            json_extract(s.payload_json, '$.ownerAgentId') AS owner_agent_id,
            json_type(s.payload_json, '$.automationRunId') AS run_type,
            json_extract(s.payload_json, '$.automationRunId') AS run_id,
            (${WAKE_AUTHORITY_SQL}) AS may_wake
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
        provider_run_id: string | null;
        task_id: string;
        description: string | null;
        owner_agent_id: string | null;
        run_type: string | null;
        run_id: string | null;
        may_wake: number | null;
      }>;
      return rows.map((row) => ({
        sessionKey: row.session_key,
        sessionName: row.session_name,
        agentId: row.agent_id,
        ...(typeof row.owner_agent_id === "string" ? { ownerAgentId: row.owner_agent_id } : {}),
        // `json_type` tells a recorded "no execution" (JSON null) from a start that predates the field.
        ...(row.run_type === "null"
          ? { automationRunId: null }
          : row.run_type === "text" && typeof row.run_id === "string"
            ? { automationRunId: row.run_id }
            : {}),
        ...(row.may_wake === 1 ? { turnAuthority: "unrestricted" as const } : { originUnresolved: true as const }),
        taskId: row.task_id,
        description: row.description,
        startedAt: row.timestamp,
        sessionCreatedAt: row.generation,
        runId: row.provider_run_id,
      }));
    },
    resolveSession(task) {
      const session = getUnexpiredSession(task.sessionKey);
      if (!session?.name) return null;
      const owner = taskOwnerAgentId(task);
      if (owner && session.agentId !== owner) return null;
      if (!matchesTaskGeneration(task, session.createdAt)) return null;
      return session;
    },
    markReported({ tasks, sessionName, restartEpoch, at, reason = "daemon_restart" }) {
      for (const task of tasks) {
        recordSessionEvent({
          sessionKey: task.sessionKey,
          sessionName,
          // The owner: a restart turn's claim (`takeRestartTaskReport`) is read back by the owner's agent.
          agentId: taskOwnerAgentId(task),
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
            ...(task.turnAuthority !== "unrestricted"
              ? { notice: "O reinício interrompeu a observação da tarefa. Sem retomada automática." }
              : {}),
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
    // Each task keeps the origin its start recorded (B1 of 6cbe58f): the restart turn's report holds only the task,
    // so the origin is read back from the start, as the boot's native recovery reads it.
    const rows = db
      .prepare(
        `SELECT l.agent_id, json_extract(l.payload_json, '$.taskId') AS task_id,
                json_extract(l.payload_json, '$.description') AS description, l.timestamp,
                json_extract(l.payload_json, '$.sessionCreatedAt') AS generation,
                json_extract(l.payload_json, '$.runId') AS provider_run_id,
                json_type(s.payload_json, '$.automationRunId') AS run_type,
                json_extract(s.payload_json, '$.automationRunId') AS run_id
           FROM session_events l
           JOIN session_events s ON s.id = (
             SELECT s2.id FROM session_events s2
              WHERE s2.session_key = l.session_key AND s2.event_type = 'background_task.started'
                AND json_extract(s2.payload_json, '$.taskId') = json_extract(l.payload_json, '$.taskId')
                AND s2.id < l.id
                AND json_extract(s2.payload_json, '$.sessionCreatedAt') IS json_extract(l.payload_json, '$.sessionCreatedAt')
                AND json_extract(s2.payload_json, '$.runId') IS json_extract(l.payload_json, '$.runId')
                AND COALESCE(json_extract(s2.payload_json, '$.ownerAgentId'),s2.agent_id) = l.agent_id
              ORDER BY s2.timestamp DESC, s2.id DESC LIMIT 1)
          WHERE (${WAKE_AUTHORITY_SQL}) AND l.session_key = ? AND l.event_type = ? AND l.agent_id = ?
            AND json_extract(l.payload_json, '$.restartEpoch') = ?
            AND json_extract(l.payload_json, '$.reason') = 'reported_by_restart_turn'
          ORDER BY l.id ASC`,
      )
      .all(input.sessionKey, BACKGROUND_TASK_LOST_EVENT, input.agentId, input.restartEpoch) as Array<{
      agent_id: string | null;
      task_id: string;
      generation: number | null;
      provider_run_id: string | null;
      description: string | null;
      timestamp: number;
      run_type: string | null;
      run_id: string | null;
    }>;
    const generation = getUnexpiredSession(input.sessionKey)?.createdAt;
    const tasks: OpenBackgroundTask[] = rows
      .filter((row) => row.generation !== null && row.generation === generation)
      .map((row) => ({
        sessionCreatedAt: row.generation,
        runId: row.provider_run_id,
        sessionKey: input.sessionKey,
        sessionName: input.sessionName,
        agentId: row.agent_id,
        turnAuthority: "unrestricted" as const,
        ...(row.run_type === "null"
          ? { automationRunId: null }
          : row.run_type === "text" && typeof row.run_id === "string"
            ? { automationRunId: row.run_id }
            : {}),
        taskId: row.task_id,
        description: row.description,
        startedAt: row.timestamp,
      }));
    // One release per origin group: each group's wake is delivered, or given back, on its own (B1 of 6cbe58f). An
    // empty report still records the epoch's decision.
    const groups = tasks.length ? groupByOrigin(tasks) : [[]];
    for (const group of groups)
      recordSessionEvent({
        sessionKey: input.sessionKey,
        sessionName: input.sessionName,
        agentId: input.agentId,
        eventType: RESTART_TASK_REPORT_RELEASED_EVENT,
        eventGroup: "session",
        status: "released",
        timestamp: input.at,
        payloadJson: { restartEpoch: input.restartEpoch, taskIds: group.map((task) => task.taskId) },
      });
    return groups.flat();
  })();
}

type RestartClaim = { sessionKey: string; restartEpoch: string; taskIds: string[] };

// A released marker alone is never evidence of failed delivery. Only the owner
// returning the exact unadmitted claim can schedule a retry.
export function returnRestartTaskReport(input: RestartClaim): boolean {
  try {
    return settleRestartClaim(input, "return");
  } catch (error) {
    log.error("Could not return restart report immediately", { sessionKey: input.sessionKey, error });
    // A failed delete rolled back both the loss and the marker. Recheck the
    // claim in a fresh transaction. If this write also fails, retain custody.
    return settleRestartClaim(input, "defer");
  }
}

export function markRestartTaskReportDelivered(input: RestartClaim): boolean {
  return settleRestartClaim(input, "deliver");
}

function retryPendingReturns(): void {
  const rows = getDb()
    .prepare("SELECT session_key, payload_json FROM session_events WHERE event_type = ? AND status = 'return_pending'")
    .all(RESTART_TASK_REPORT_RELEASED_EVENT) as Array<{ session_key: string; payload_json: string }>;
  for (const row of rows) {
    try {
      const { restartEpoch, taskIds } = JSON.parse(row.payload_json);
      if (typeof restartEpoch !== "string" || !Array.isArray(taskIds) || !taskIds.every((id) => typeof id === "string"))
        continue;
      settleRestartClaim({ sessionKey: row.session_key, restartEpoch, taskIds }, "retry");
    } catch (error) {
      // The marker remains pending. Other owners can still recover this boot.
      log.error("Could not retry pending restart report return", { sessionKey: row.session_key, error });
    }
  }
}

function settleRestartClaim(input: RestartClaim, action: "return" | "retry" | "deliver" | "defer"): boolean {
  const db = getDb();
  return db.transaction(() => {
    // A delivered marker is final. An intervening admission also cancels a
    // deferred return, and a boot retry cannot release a fresh claim.
    const markers = db
      .prepare(
        `SELECT id, status, json_extract(payload_json, '$.taskIds') AS task_ids FROM session_events
          WHERE session_key = ? AND event_type = ? AND status IN ('released', 'return_pending')
            AND json_extract(payload_json, '$.restartEpoch') = ?`,
      )
      .all(input.sessionKey, RESTART_TASK_REPORT_RELEASED_EVENT, input.restartEpoch) as Array<{
      id: number;
      status: string;
      task_ids: string | null;
    }>;
    const wanted = [...new Set(input.taskIds)].sort();
    const match = markers.find((marker) => {
      if (action === "retry" && marker.status !== "return_pending") return false;
      let ids: unknown;
      try {
        ids = JSON.parse(marker.task_ids ?? "null");
      } catch {
        // no-cause: An unreadable release marker proves no claim of these tasks.
        return false;
      }
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return false;
      const own = [...new Set(ids as string[])].sort();
      return own.length === wanted.length && own.every((id, index) => id === wanted[index]);
    });
    if (!match) return false;
    if (action === "deliver" || action === "defer") {
      const status = action === "deliver" ? "delivered" : "return_pending";
      if (db.prepare("UPDATE session_events SET status = ? WHERE id = ?").run(status, match.id).changes !== 1)
        throw new Error("Restart report status not recorded");
      return true;
    }
    if (db.prepare("DELETE FROM session_events WHERE id = ?").run(match.id).changes !== 1)
      throw new Error("Restart report claim not removed");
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
