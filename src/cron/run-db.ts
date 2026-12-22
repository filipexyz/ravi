import { getDb } from "../router/router-db.js";
import { dbGetCronJob, dbMarkJobDispatched, dbRecordJobOutcome, dbDeleteCronJob } from "./cron-db.js";
import type { CronFailureJob } from "./failure-notification.js";
import type { CronTurnTerminalKind } from "./turn-outcome.js";
import type { CronJob, JobOutcomeUpdate } from "./types.js";

export interface CronRunRow {
  id: string;
  job_id: string;
  session_name: string;
  admitted_at: number;
  notification_json: string;
  status: "pending" | "ok" | "error";
  error: string | null;
}

export function getCronRun(id: string): CronRunRow | null {
  return getDb().query<CronRunRow, [string]>("SELECT * FROM cron_runs WHERE id = ?").get(id);
}

export function admitCronRun(
  id: string,
  job: CronJob,
  sessionName: string,
  admittedAt: number,
  nextRunAt?: number,
): void {
  const notification: CronFailureJob = {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    ownerPrincipal: job.ownerPrincipal ?? "unknown",
    lastRunAt: admittedAt,
    updatedAt: job.updatedAt,
    runId: id,
  };
  getDb()
    .transaction(() => {
      getDb()
        .query(`INSERT INTO cron_runs (id, job_id, session_name, admitted_at, notification_json, status)
      VALUES (?, ?, ?, ?, ?, 'pending')`)
        .run(id, job.id, sessionName, admittedAt, JSON.stringify(notification));
      dbMarkJobDispatched(job.id, { lastRunAt: admittedAt, nextRunAt });
    })
    .immediate();
}

/**
 * A visible run was admitted under a placeholder session; once its surface binds the real one,
 * the admission follows it, so the turn's outcome settles the run. Only from that placeholder.
 */
export function rebindCronRunSession(id: string, fromSessionName: string, toSessionName: string): boolean {
  return (
    getDb()
      .query("UPDATE cron_runs SET session_name = ? WHERE id = ? AND session_name = ? AND status = 'pending'")
      .run(toSessionName, id, fromSessionName).changes > 0
  );
}

/** Consume a specific run once; old results never overwrite a newer admission. */
export function settleCronRun(
  id: string,
  sessionName: string,
  outcome: JobOutcomeUpdate,
  finishedAt = Date.now(),
): CronRunRow | null {
  return getDb()
    .transaction(() => {
      const run = getCronRun(id);
      if (!run || run.status !== "pending" || run.session_name !== sessionName) return null;
      getDb()
        .query("UPDATE cron_runs SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = 'pending'")
        .run(outcome.lastStatus, finishedAt, outcome.lastError ?? null, id);
      const latest = getDb()
        .query<CronRunRow, [string]>("SELECT * FROM cron_runs WHERE job_id = ? ORDER BY rowid DESC LIMIT 1")
        .get(run.job_id)!;
      if (latest.id === id) dbRecordJobOutcome(run.job_id, outcome);
      const pending = getDb()
        .query("SELECT 1 FROM cron_runs WHERE job_id = ? AND status = 'pending' LIMIT 1")
        .get(run.job_id);
      const job = dbGetCronJob(run.job_id);
      if (!pending && latest.status === "ok" && job && (job.deleteAfterRun || job.schedule.type === "at"))
        dbDeleteCronJob(job.id);
      return getCronRun(id);
    })
    .immediate();
}

export function pendingCronFailureReports(): CronRunRow[] {
  return getDb()
    .query<CronRunRow, []>("SELECT * FROM cron_runs WHERE status = 'error' AND reported = 0 ORDER BY rowid")
    .all();
}

/** Whether a failed run's report is still unsettled (an acknowledgement may have settled it meanwhile). */
export function isCronFailureReportPending(id: string): boolean {
  return Boolean(
    getDb().query<{ n: number }, [string]>("SELECT 1 AS n FROM cron_runs WHERE id = ? AND reported = 0").get(id),
  );
}

/** Failed runs of one job admitted after a moment (the last notice), settled or not. */
export function countCronFailuresSince(jobId: string, since: number): number {
  const row = getDb()
    .query<{ n: number }, [string, number]>(
      "SELECT COUNT(*) AS n FROM cron_runs WHERE job_id = ? AND status = 'error' AND admitted_at > ?",
    )
    .get(jobId, since);
  return row?.n ?? 0;
}

export function cronRunNotification(run: CronRunRow): CronFailureJob {
  return JSON.parse(run.notification_json) as CronFailureJob;
}

export function markCronRunReported(id: string): void {
  getDb().query("UPDATE cron_runs SET reported = 1 WHERE id = ?").run(id);
}

interface PendingCronTerminal {
  runId: string;
  jobId: string;
  sessionName: string;
  kind: CronTurnTerminalKind;
  finishedAt: number;
}

/**
 * A terminal attempt alone may have been retried. Require the host's logical
 * terminal and its exact durable attempt, including the original admission.
 * Neither a later turn in the session nor an idle/abort trace qualifies.
 */
export function pendingCronTerminals(): PendingCronTerminal[] {
  return getDb()
    .query<PendingCronTerminal, []>(`
      SELECT c.id AS runId, c.job_id AS jobId, a.session_name AS sessionName,
             e.status AS kind, a.completed_at AS finishedAt
      FROM cron_runs c
      LEFT JOIN automation_child_runs child ON child.id = c.id AND child.origin_kind = 'cron' AND child.origin_id = c.job_id
      JOIN sessions s ON s.name = coalesce(child.child_session_name, c.session_name)
      -- Drive the large trace lookup by pending session (idx_session_events_key_type_id).
      CROSS JOIN session_events e ON e.session_key = s.session_key AND e.event_type = 'cron.turn_terminal'
      CROSS JOIN runtime_turn_attempts a
        ON a.attempt_id = json_extract(CASE WHEN json_valid(e.payload_json) THEN e.payload_json END, '$.attemptId')
       AND a.turn_id = e.turn_id AND a.run_id = e.run_id
       AND a.session_key = e.session_key AND a.session_name = e.session_name
       AND a.completed_at = e.timestamp
      WHERE c.status = 'pending' AND a.origin_kind = 'cron'
       AND c.id = json_extract(CASE WHEN json_valid(a.turn_provenance_json) THEN a.turn_provenance_json END, '$.cronRunId')
       AND 'cron:' || c.job_id = json_extract(CASE WHEN json_valid(a.turn_provenance_json) THEN a.turn_provenance_json END, '$.automationId')
       AND a.started_at >= c.admitted_at AND a.completed_at >= a.started_at
        AND ((a.status IN ('complete','failed','interrupted') AND a.status = e.status)
          OR (a.status = 'timeout' AND e.status = 'failed')
          OR (a.status = 'aborted' AND e.status = 'interrupted'))
      ORDER BY e.timestamp, e.rowid`)
    .all();
}
