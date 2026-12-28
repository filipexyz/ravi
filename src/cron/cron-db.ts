/**
 * Cron Database Operations
 *
 * CRUD operations for cron jobs stored in SQLite.
 */

import { assertAutomationStoreWrite } from "../permissions/user-overlay-automation.js";
import { randomUUID } from "node:crypto";
import { getDb, getDbChanges } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import { calculateNextRun } from "./schedule.js";
import type {
  CronJob,
  CronJobInput,
  CronSchedule,
  ScheduleType,
  SessionTarget,
  JobStatus,
  JobStateUpdate,
  JobDispatchUpdate,
  JobOutcomeUpdate,
} from "./types.js";

const log = logger.child("cron:db");

// ============================================================================
// Row Types
// ============================================================================

interface CronJobRow {
  id: string;
  agent_id: string | null;
  account_id: string | null;
  name: string;
  description: string | null;
  enabled: number;
  delete_after_run: number;

  schedule_type: string;
  schedule_at: number | null;
  schedule_every: number | null;
  schedule_cron: string | null;
  schedule_timezone: string | null;

  session_target: string;
  reply_session: string | null;
  thread_visible?: number | null;
  execution_type: string | null;
  payload_text: string;
  shell_command: string | null;
  shell_timeout_ms: number | null;
  shell_env_file: string | null;
  on_error: string | null;
  owner_principal: string | null;
  creator_chat?: string | null;

  next_run_at: number | null;
  last_run_at: number | null;
  turn_status?: JobStatus | null;
  delivery_status?: CronJob["lastDeliveryStatus"] | null;
  delivery_reason?: string | null;
  last_status: string | null;
  last_error: string | null;
  last_duration_ms: number | null;
  last_exit_code: number | null;

  created_at: number;
  updated_at: number;
}

// ============================================================================
// Row Mapping
// ============================================================================

const JOB_WITH_RUN = `SELECT j.*, r.turn_status,
  CASE WHEN r.pending_emits IS NOT NULL AND r.delivery_status IN ('delivered', 'skipped') THEN 'pending'
       ELSE r.delivery_status END AS delivery_status, r.delivery_reason
  FROM cron_jobs j LEFT JOIN cron_runs r ON r.id = j.last_run_id AND r.job_id = j.id`;

function rowToJob(row: CronJobRow): CronJob {
  const schedule: CronSchedule = {
    type: row.schedule_type as ScheduleType,
  };

  if (row.schedule_at !== null) schedule.at = row.schedule_at;
  if (row.schedule_every !== null) schedule.every = row.schedule_every;
  if (row.schedule_cron !== null) schedule.cron = row.schedule_cron;
  if (row.schedule_timezone !== null) schedule.timezone = row.schedule_timezone;

  const job: CronJob = {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    deleteAfterRun: row.delete_after_run === 1,
    schedule,
    sessionTarget: row.session_target as SessionTarget,
    executionType: row.execution_type === "shell" ? "shell" : "agent",
    message: row.payload_text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  if (row.agent_id !== null) job.agentId = row.agent_id;
  if (row.account_id !== null) job.accountId = row.account_id;
  if (row.description !== null) job.description = row.description;
  if (row.reply_session !== null) job.replySession = row.reply_session;
  if (row.thread_visible) job.threadVisible = true;
  if (row.shell_command !== null) job.shellCommand = row.shell_command;
  if (row.shell_timeout_ms !== null) job.shellTimeoutMs = row.shell_timeout_ms;
  if (row.shell_env_file !== null) job.shellEnvFile = row.shell_env_file;
  if (row.on_error !== null) job.onError = row.on_error;
  if (row.owner_principal !== null && row.owner_principal !== undefined) job.ownerPrincipal = row.owner_principal;
  if (row.creator_chat) job.creatorChat = row.creator_chat;
  if (row.next_run_at !== null) job.nextRunAt = row.next_run_at;
  if (row.last_run_at !== null) job.lastRunAt = row.last_run_at;
  if (row.turn_status) job.lastTurnStatus = row.turn_status;
  if (row.delivery_status) job.lastDeliveryStatus = row.delivery_status;
  if (row.delivery_reason) job.lastDeliveryReason = row.delivery_reason;
  if (row.last_status !== null) job.lastStatus = row.last_status as JobStatus;
  if (row.last_error !== null) job.lastError = row.last_error;
  if (row.last_duration_ms !== null) job.lastDurationMs = row.last_duration_ms;
  if (row.last_exit_code !== null) job.lastExitCode = row.last_exit_code;

  return job;
}

// ============================================================================
// CRUD Operations
// ============================================================================

/**
 * Create a new cron job.
 */
export function dbCreateCronJob(input: CronJobInput): CronJob {
  assertAutomationStoreWrite("cron job", { bindableToOverlayChat: Boolean(input.creatorChat) });
  const db = getDb();
  const id = randomUUID().slice(0, 8);
  const now = Date.now();

  // Calculate initial next run time
  const nextRunAt = calculateNextRun(input.schedule);

  const stmt = db.prepare(`
    INSERT INTO cron_jobs (
      id, agent_id, account_id, name, description, enabled, delete_after_run,
      schedule_type, schedule_at, schedule_every, schedule_cron, schedule_timezone,
      session_target, reply_session, thread_visible, execution_type, payload_text,
      shell_command, shell_timeout_ms, shell_env_file, on_error, owner_principal, creator_chat,
      next_run_at,
      created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  stmt.run(
    id,
    input.agentId ?? null,
    input.accountId ?? null,
    input.name,
    input.description ?? null,
    input.enabled !== false ? 1 : 0,
    input.deleteAfterRun ? 1 : 0,
    input.schedule.type,
    input.schedule.at ?? null,
    input.schedule.every ?? null,
    input.schedule.cron ?? null,
    input.schedule.timezone ?? null,
    input.sessionTarget ?? "main",
    input.replySession ?? null,
    input.threadVisible ? 1 : 0,
    input.executionType ?? "agent",
    input.message,
    input.shellCommand ?? null,
    input.shellTimeoutMs ?? null,
    input.shellEnvFile ?? null,
    input.onError ?? null,
    input.ownerPrincipal ?? null,
    input.creatorChat ?? null,
    nextRunAt ?? null,
    now,
    now,
  );

  log.info("Created cron job", { id, name: input.name, scheduleType: input.schedule.type });
  return dbGetCronJob(id)!;
}

/**
 * Get a cron job by ID.
 */
export function dbGetCronJob(id: string): CronJob | null {
  const db = getDb();
  const stmt = db.prepare(`${JOB_WITH_RUN} WHERE j.id = ?`);
  const row = stmt.get(id) as CronJobRow | undefined;
  return row ? rowToJob(row) : null;
}

/**
 * List all cron jobs.
 */
export function dbListCronJobs(): CronJob[] {
  const db = getDb();
  const stmt = db.prepare(`${JOB_WITH_RUN} ORDER BY j.created_at DESC`);
  const rows = stmt.all() as CronJobRow[];
  return rows.map(rowToJob);
}

/** Claim the enabled -> disabled transition once, without recording a run. */
export function dbDisableShellJobForOwner(job: CronJob): boolean {
  const result = getDb()
    .prepare(`UPDATE cron_jobs SET enabled = 0, next_run_at = NULL, updated_at = ?
      WHERE id = ? AND enabled = 1 AND execution_type = 'shell' AND owner_principal IS ?`)
    .run(Date.now(), job.id, job.ownerPrincipal ?? null);
  return result.changes > 0;
}

/**
 * Push a due shell job's next run back without disabling it and without
 * recording a run: its owner could not be checked right now. Only a job still
 * enabled with the same owner moves, and only to a later time.
 */
export function dbDeferShellJobForOwner(job: CronJob, nextRunAt: number): boolean {
  const result = getDb()
    .prepare(`UPDATE cron_jobs SET next_run_at = ?, updated_at = ?
      WHERE id = ? AND enabled = 1 AND execution_type = 'shell' AND owner_principal IS ?
        AND next_run_at IS NOT NULL AND next_run_at < ?`)
    .run(nextRunAt, Date.now(), job.id, job.ownerPrincipal ?? null, nextRunAt);
  return result.changes > 0;
}

/**
 * Update a cron job.
 */
export function dbUpdateCronJob(id: string, updates: Partial<CronJob>): CronJob {
  const db = getDb();
  const existing = dbGetCronJob(id);
  // Classify by SQL effect: a present `creatorChat` key rewrites the binding
  // (undefined writes NULL), so it is never a no-op and never disable-only.
  const touchesCreatorChat = Object.prototype.hasOwnProperty.call(updates, "creatorChat");
  const disablesOnly = Object.entries(updates as Record<string, unknown>).every(
    ([key, value]) => (key !== "creatorChat" && value === undefined) || (key === "enabled" && value === false),
  );
  assertAutomationStoreWrite("cron job", {
    disablesOnly,
    bindableToOverlayChat: Boolean(touchesCreatorChat ? updates.creatorChat : existing?.creatorChat),
  });

  if (!existing) {
    throw new Error(`Cron job not found: ${id}`);
  }

  const now = Date.now();

  // Build update query dynamically
  type SQLValue = string | number | null;
  const fields: string[] = [];
  const values: SQLValue[] = [];
  const hasOwn = <K extends keyof CronJob>(key: K): boolean => Object.prototype.hasOwnProperty.call(updates, key);

  if (hasOwn("agentId")) {
    fields.push("agent_id = ?");
    values.push(updates.agentId ?? null);
  }
  if (hasOwn("accountId")) {
    fields.push("account_id = ?");
    values.push(updates.accountId ?? null);
  }
  if (updates.name !== undefined) {
    fields.push("name = ?");
    values.push(updates.name);
  }
  if (hasOwn("description")) {
    fields.push("description = ?");
    values.push(updates.description ?? null);
  }
  if (updates.enabled !== undefined) {
    fields.push("enabled = ?");
    values.push(updates.enabled ? 1 : 0);
  }
  if (updates.deleteAfterRun !== undefined) {
    fields.push("delete_after_run = ?");
    values.push(updates.deleteAfterRun ? 1 : 0);
  }
  if (updates.schedule !== undefined) {
    fields.push(
      "schedule_type = ?",
      "schedule_at = ?",
      "schedule_every = ?",
      "schedule_cron = ?",
      "schedule_timezone = ?",
    );
    values.push(
      updates.schedule.type,
      updates.schedule.at ?? null,
      updates.schedule.every ?? null,
      updates.schedule.cron ?? null,
      updates.schedule.timezone ?? null,
    );
    // Recalculate next run when schedule changes
    const nextRunAt = calculateNextRun(updates.schedule);
    fields.push("next_run_at = ?");
    values.push(nextRunAt ?? null);
  }
  if (updates.sessionTarget !== undefined) {
    fields.push("session_target = ?");
    values.push(updates.sessionTarget);
  }
  if (hasOwn("replySession")) {
    fields.push("reply_session = ?");
    values.push(updates.replySession ?? null);
  }
  if (updates.threadVisible !== undefined) {
    fields.push("thread_visible = ?");
    values.push(updates.threadVisible ? 1 : 0);
  }
  if (updates.executionType !== undefined) {
    fields.push("execution_type = ?");
    values.push(updates.executionType);
  }
  if (updates.message !== undefined) {
    fields.push("payload_text = ?");
    values.push(updates.message);
  }
  if (hasOwn("shellCommand")) {
    fields.push("shell_command = ?");
    values.push(updates.shellCommand ?? null);
  }
  if (hasOwn("shellTimeoutMs")) {
    fields.push("shell_timeout_ms = ?");
    values.push(updates.shellTimeoutMs ?? null);
  }
  if (hasOwn("shellEnvFile")) {
    fields.push("shell_env_file = ?");
    values.push(updates.shellEnvFile ?? null);
  }
  if (hasOwn("onError")) {
    fields.push("on_error = ?");
    values.push(updates.onError ?? null);
  }
  if (hasOwn("ownerPrincipal")) {
    fields.push("owner_principal = ?");
    values.push(updates.ownerPrincipal ?? null);
  }
  if (hasOwn("creatorChat")) {
    fields.push("creator_chat = ?");
    values.push(updates.creatorChat ?? null);
  }

  if (fields.length === 0) {
    return existing;
  }

  fields.push("updated_at = ?");
  values.push(now);
  values.push(id);

  const sql = `UPDATE cron_jobs SET ${fields.join(", ")} WHERE id = ?`;
  db.prepare(sql).run(...values);

  log.info("Updated cron job", { id });
  return dbGetCronJob(id)!;
}

/**
 * Delete a cron job.
 */
export function dbDeleteCronJob(id: string): boolean {
  const db = getDb();
  db.prepare("DELETE FROM cron_jobs WHERE id = ?").run(id);
  const deleted = getDbChanges() > 0;
  if (deleted) {
    log.info("Deleted cron job", { id });
  }
  return deleted;
}

/**
 * Get all jobs that are due to run.
 * Returns jobs where enabled=1 and next_run_at <= now.
 */
export function dbGetDueJobs(): CronJob[] {
  const db = getDb();
  const now = Date.now();
  const stmt = db.prepare(`
    SELECT * FROM cron_jobs
    WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
    ORDER BY next_run_at ASC
  `);
  const rows = stmt.all(now) as CronJobRow[];
  return rows.map(rowToJob);
}

/**
 * Get the next job that will run (for timer scheduling).
 */
export function dbGetNextDueJob(): CronJob | null {
  const db = getDb();
  const stmt = db.prepare(`
    SELECT * FROM cron_jobs
    WHERE enabled = 1 AND next_run_at IS NOT NULL
    ORDER BY next_run_at ASC
    LIMIT 1
  `);
  const row = stmt.get() as CronJobRow | undefined;
  return row ? rowToJob(row) : null;
}

/**
 * Update job state after execution.
 */
export function dbUpdateJobState(id: string, state: JobStateUpdate): void {
  const db = getDb();
  const now = Date.now();

  const stmt = db.prepare(`
    UPDATE cron_jobs SET
      last_run_id = NULL,
      last_run_at = ?,
      last_status = ?,
      last_error = ?,
      last_duration_ms = ?,
      next_run_at = ?,
      last_exit_code = ?,
      updated_at = ?
    WHERE id = ?
  `);

  stmt.run(
    state.lastRunAt,
    state.lastStatus,
    state.lastError ?? null,
    state.lastDurationMs ?? null,
    state.nextRunAt ?? null,
    state.lastExitCode ?? null,
    now,
    id,
  );

  log.debug("Updated job state", { id, status: state.lastStatus });
}

/**
 * Record that an agent job prompt was dispatched.
 *
 * Advances the schedule and clears the previous outcome; the turn result is
 * written later by `dbRecordJobOutcome` once the agent turn terminates.
 */
export function dbMarkJobDispatched(id: string, state: JobDispatchUpdate): void {
  const db = getDb();
  const now = Date.now();

  db.prepare(`
    UPDATE cron_jobs SET
      last_run_id = ?,
      last_run_at = ?,
      next_run_at = ?,
      last_status = NULL,
      last_error = NULL,
      last_duration_ms = NULL,
      last_exit_code = NULL,
      updated_at = ?
    WHERE id = ?
  `).run(state.runId ?? null, state.lastRunAt, state.nextRunAt ?? null, now, id);

  log.debug("Marked job dispatched", { id });
}

/** Move a job to its next run without touching its last outcome (a run skipped on purpose). */
export function dbSetJobNextRun(id: string, due: number | undefined, nextRunAt: number | undefined): void {
  getDb()
    .prepare("UPDATE cron_jobs SET next_run_at = ?, updated_at = ? WHERE id = ? AND next_run_at = ?")
    .run(nextRunAt ?? null, Date.now(), id, due ?? null);
}

/**
 * Record the terminal outcome of a dispatched agent turn.
 * Returns false when the job no longer exists (e.g. deleted one-shot job).
 */
export function dbRecordJobOutcome(id: string, outcome: JobOutcomeUpdate): boolean {
  const db = getDb();
  const now = Date.now();

  db.prepare(`
    UPDATE cron_jobs SET
      last_status = ?,
      last_error = ?,
      last_duration_ms = ?,
      updated_at = ?
    WHERE id = ?
  `).run(outcome.lastStatus, outcome.lastError ?? null, outcome.lastDurationMs ?? null, now, id);

  const updated = getDbChanges() > 0;
  log.debug("Recorded job outcome", { id, status: outcome.lastStatus, updated });
  return updated;
}
