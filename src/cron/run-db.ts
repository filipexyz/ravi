import { readChannelOutboundEvidence } from "../channels/outbound-receipts.js";
import { isolatedReplySnapshot, type IsolatedReplySnapshot } from "./isolated-reply.js";
import { getDb } from "../router/router-db.js";
import { dbGetCronJob, dbMarkJobDispatched, dbRecordJobOutcome, dbDeleteCronJob } from "./cron-db.js";
import type { CronFailureJob } from "./failure-notification.js";
import { cronDeliveryIssueFields, type CronDeliveryIssue, type CronTurnTerminalKind } from "./turn-outcome.js";
import type { CronDeliveryStatus, CronJob, JobOutcomeUpdate, JobStatus } from "./types.js";

export interface CronRunRow {
  id: string;
  job_id: string;
  session_name: string;
  admitted_at: number;
  notification_json: string;
  status: "pending" | "ok" | "error";
  error: string | null;
  finished_at?: number | null;
  turn_status?: JobStatus | null;
  delivery_status?: CronDeliveryStatus | null;
  delivery_reason?: string | null;
  pending_emits?: string | null;
  queued_jobs?: string | null;
  /** 1 once the owner was told of a failed run (or nothing is owed). */
  reported?: number | null;
}

export function getCronRun(id: string): CronRunRow | null {
  return getDb().query<CronRunRow, [string]>("SELECT * FROM cron_runs WHERE id = ?").get(id);
}

/** Only the original, still pending run can supply an isolated reply binding. */
export function admittedIsolatedReply(
  runId: string,
  jobId: string,
  sessionName: string,
): IsolatedReplySnapshot | undefined {
  const run = getCronRun(runId);
  if (!run || run.job_id !== jobId || run.session_name !== sessionName || run.status !== "pending" || run.turn_status)
    return undefined;
  try {
    return JSON.parse(run.notification_json)?.isolatedReply;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

export function admitCronRun(
  id: string,
  job: CronJob,
  sessionName: string,
  admittedAt: number,
  nextRunAt?: number,
  scheduled = false,
): boolean {
  const notification: CronFailureJob = {
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    ownerPrincipal: job.ownerPrincipal ?? "unknown",
    lastRunAt: admittedAt,
    updatedAt: job.updatedAt,
    runId: id,
  };
  const oneShot = job.deleteAfterRun || job.schedule.type === "at";
  return getDb()
    .transaction(() => {
      // A due list can outlive a concurrent manual admission. Consume the
      // scheduled slot under the same writer lock as the durable run.
      if (
        scheduled &&
        oneShot &&
        !getDb()
          .query("SELECT 1 FROM cron_jobs WHERE id = ? AND enabled = 1 AND next_run_at = ? AND next_run_at <= ?")
          .get(job.id, job.nextRunAt ?? null, admittedAt)
      )
        return false;
      getDb()
        .query(`INSERT INTO cron_runs (id, job_id, session_name, admitted_at, notification_json, status)
      VALUES (?, ?, ?, ?, ?, 'pending')`)
        .run(
          id,
          job.id,
          sessionName,
          admittedAt,
          JSON.stringify({ ...notification, isolatedReply: isolatedReplySnapshot(job) }),
        );
      dbMarkJobDispatched(job.id, { runId: id, lastRunAt: admittedAt, nextRunAt: oneShot ? undefined : nextRunAt });
      return true;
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

export interface CronDeliveryRef {
  runId: string;
  jobId: string;
}

export interface CronDeliveryOutcome {
  status: Exclude<CronDeliveryStatus, "pending">;
  reason?: string;
}

function pendingEmits(run: CronRunRow): string[] {
  return JSON.parse(run.pending_emits ?? "[]");
}

/** Register before response publication. Only the bound child may replace a visible run's placeholder. */
export function expectCronDelivery(ref: CronDeliveryRef, sessionName: string, emitId: string): boolean {
  const db = getDb();
  return db
    .transaction(() => {
      const run = getCronRun(ref.runId);
      if (!emitId || !run || run.job_id !== ref.jobId || run.status !== "pending" || run.turn_status) return false;
      if (run.session_name !== sessionName) {
        if (
          run.session_name !== `pending:${run.id}` ||
          !db
            .query(`SELECT 1 FROM automation_child_runs
          WHERE id = ? AND origin_kind = 'cron' AND origin_id = ? AND child_session_name = ?`)
            .get(run.id, ref.jobId, sessionName)
        )
          return false;
        if (!rebindCronRunSession(run.id, run.session_name, sessionName)) return false;
      }
      const ids = pendingEmits(run);
      if (!ids.includes(emitId)) ids.push(emitId);
      db.query(
        "UPDATE cron_runs SET pending_emits = ?, delivery_status = coalesce(delivery_status, 'pending') WHERE id = ?",
      ).run(JSON.stringify(ids), run.id);
      return true;
    })
    .immediate();
}

const priority = { pending: 0, skipped: 1, delivered: 2, queued: 3, unknown: 4, failed: 5, dropped: 5 };

/** A successful part or a later reply cannot erase a lost one. */
export function mergeDelivery(
  current: CronDeliveryOutcome | undefined,
  next: CronDeliveryOutcome,
): CronDeliveryOutcome {
  return current && priority[current.status] >= priority[next.status] ? current : next;
}

/** Consume exactly one registered response, whether it arrived before or after the turn terminal. */
export function recordCronDelivery(
  ref: CronDeliveryRef,
  sessionName: string,
  emitId: string,
  result: CronDeliveryOutcome,
  queuedJobs: string[] = [],
): CronRunRow | null {
  const db = getDb();
  return db
    .transaction(() => {
      const run = getCronRun(ref.runId);
      if (!run || run.job_id !== ref.jobId || run.session_name !== sessionName) return null;
      const ids = pendingEmits(run);
      if (!ids.includes(emitId)) return null;
      const remaining = ids.filter((id) => id !== emitId);
      const previous =
        run.delivery_status && run.delivery_status !== "pending"
          ? { status: run.delivery_status, reason: run.delivery_reason ?? undefined }
          : undefined;
      const outcome = mergeDelivery(previous, result);
      const queued = [...JSON.parse(run.queued_jobs ?? "[]"), ...queuedJobs];
      db.query(
        "UPDATE cron_runs SET pending_emits = ?, queued_jobs = ?, delivery_status = ?, delivery_reason = ? WHERE id = ?",
      ).run(
        remaining.length ? JSON.stringify(remaining) : null,
        queued.length ? JSON.stringify(queued) : null,
        outcome.status,
        outcome.reason ?? null,
        run.id,
      );
      return run.turn_status ? finalizeRun(run.id) : null;
    })
    .immediate();
}

/** The turn closes its child once, even while a response is still in transit. */
export function settleCronRun(
  id: string,
  sessionName: string,
  outcome: JobOutcomeUpdate,
  finishedAt = Date.now(),
  deliveryIssue?: CronDeliveryIssue,
): CronRunRow | null {
  const db = getDb();
  return db
    .transaction(() => {
      const changed = db
        .query(`UPDATE cron_runs SET turn_status = ?, finished_at = ?, error = ?
      WHERE id = ? AND session_name = ? AND status = 'pending' AND turn_status IS NULL`)
        .run(outcome.lastStatus, finishedAt, outcome.lastError ?? null, id, sessionName).changes;
      if (!changed) return null;
      if (deliveryIssue) {
        // A concrete gateway loss takes precedence over an unconfirmed publication.
        db.query(`UPDATE cron_runs SET delivery_status = ?, delivery_reason = ?
          WHERE id = ? AND (delivery_status IS NULL OR delivery_status NOT IN ('dropped', 'failed'))`).run(
          deliveryIssue === "missing_target" ? "dropped" : "unknown",
          deliveryIssue,
          id,
        );
      }
      return finalizeRun(id) ?? getCronRun(id);
    })
    .immediate();
}

/** Called inside the writer transaction that records either half of the outcome. */
function finalizeRun(id: string, expireBefore?: number): CronRunRow | null {
  const db = getDb();
  const run = getCronRun(id);
  if (!run?.turn_status) return null;
  if (run.pending_emits || run.queued_jobs) {
    // An unconfirmed publication fails the run immediately, but another registered
    // emission may still supply a more specific reason. Never report the run twice.
    const concrete = run.delivery_status === "failed" || run.delivery_status === "dropped";
    const evidence = concrete ? null : queuedOutcome(run);
    const expired = expireBefore !== undefined && run.finished_at! <= expireBefore;
    if (concrete || evidence || expired) {
      if (
        !concrete &&
        (run.delivery_status !== "unknown" || evidence?.status === "failed" || evidence?.status === "dropped")
      ) {
        run.delivery_status = evidence?.status ?? "unknown";
        run.delivery_reason = evidence ? (evidence.reason ?? null) : "unconfirmed";
      }
      db.query(
        `UPDATE cron_runs SET delivery_status = ?, delivery_reason = ?, pending_emits = NULL, queued_jobs = NULL WHERE id = ?`,
      ).run(run.delivery_status ?? null, run.delivery_reason ?? null, id);
    } else if (run.turn_status === "ok" && run.delivery_status !== "unknown") {
      return null;
    }
  }
  // A failed turn owns its diagnostic and notice immediately. A later receipt
  // only updates delivery, never the aggregate, job snapshot or child again.
  if (run.status !== "pending") return null;
  const lost = run.delivery_status && priority[run.delivery_status] >= priority.unknown;
  const error =
    run.turn_status === "error"
      ? run.error
      : lost
        ? `Response delivery ${run.delivery_status} (${run.delivery_reason})`
        : null;
  const status = run.turn_status === "error" || lost ? "error" : "ok";
  db.query("UPDATE cron_runs SET status = ?, error = ? WHERE id = ?").run(status, error, id);
  // The dispatch pointer also clears on a later shell run or a failure before admission.
  const latest = db
    .query<CronRunRow, [string]>(`SELECT r.* FROM cron_jobs j JOIN cron_runs r
    ON j.last_run_id = r.id AND r.job_id = j.id WHERE j.id = ?`)
    .get(run.job_id);
  if (latest?.id === id)
    dbRecordJobOutcome(run.job_id, {
      lastStatus: status,
      lastError: error ?? undefined,
      lastDurationMs: Math.max(0, run.finished_at! - run.admitted_at),
    });
  if (
    latest?.status === "ok" &&
    !db.query("SELECT 1 FROM cron_runs WHERE job_id = ? AND status = 'pending' LIMIT 1").get(run.job_id)
  ) {
    const job = dbGetCronJob(run.job_id);
    // An explicit schedule edit after admission belongs to a future run.
    if (job && job.nextRunAt === undefined && (job.deleteAfterRun || job.schedule.type === "at"))
      dbDeleteCronJob(job.id);
  }
  return getCronRun(id);
}

/** Read outstanding delivery evidence even after a terminal turn error. Never send or requeue a publication. */
export function pendingCronDeliveries(): string[] {
  return getDb()
    .query<{ id: string }, []>(
      "SELECT id FROM cron_runs WHERE turn_status IS NOT NULL AND (pending_emits IS NOT NULL OR queued_jobs IS NOT NULL) ORDER BY finished_at",
    )
    .all()
    .map((row) => row.id);
}

/** Each gateway job belongs to an exact emission. A claim, or a transient send error, is not a receipt. */
function queuedOutcome(run: CronRunRow): CronDeliveryOutcome | null {
  if (!run.queued_jobs) return null;
  let pending = false;
  for (const jobId of JSON.parse(run.queued_jobs) as string[]) {
    const receipt = readChannelOutboundEvidence(jobId, run.session_name);
    if (receipt?.refused) return { status: "failed", reason: "send_error" };
    if (receipt?.state === "suppressed") return { status: "dropped", reason: "suppressed" };
    if (!receipt || !["sent", "persisted", "complete"].includes(receipt.state)) pending = true;
  }
  return pending || run.pending_emits ? null : { status: "delivered" };
}

/** Lost confirmations expire as unknown. The job's work may already have taken effect. */
export function reconcileCronDelivery(id: string, before: number): CronRunRow | null {
  return getDb()
    .transaction(() => finalizeRun(id, before))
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
  deliveryIssue?: CronDeliveryIssue;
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
    .query<PendingCronTerminal & { issue: unknown }, []>(`
      SELECT c.id AS runId, c.job_id AS jobId, a.session_name AS sessionName,
             e.status AS kind, a.completed_at AS finishedAt,
             json_extract(e.payload_json, '$.deliveryIssue') AS issue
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
      WHERE c.status = 'pending' AND c.turn_status IS NULL AND a.origin_kind = 'cron'
       AND c.id = json_extract(CASE WHEN json_valid(a.turn_provenance_json) THEN a.turn_provenance_json END, '$.cronRunId')
       AND 'cron:' || c.job_id = json_extract(CASE WHEN json_valid(a.turn_provenance_json) THEN a.turn_provenance_json END, '$.automationId')
       AND a.started_at >= c.admitted_at AND a.completed_at >= a.started_at
        AND ((a.status IN ('complete','failed','interrupted') AND a.status = e.status)
          OR (a.status = 'timeout' AND e.status = 'failed')
          OR (a.status = 'aborted' AND e.status = 'interrupted'))
      ORDER BY e.timestamp, e.rowid`)
    .all()
    .map(({ issue, ...terminal }) => ({ ...terminal, ...cronDeliveryIssueFields(issue) }));
}
