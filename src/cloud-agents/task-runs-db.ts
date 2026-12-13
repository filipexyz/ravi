/**
 * Cloud runs started for local tasks (`ravi tasks dispatch --cloud`), in
 * `ravi.db` (spec `cloud/agents`, "Task dispatch").
 *
 * The CLI records a row when the Console accepts the run; the daemon's watcher
 * polls the Console only while a row is still open, and records what it did
 * so a result is delivered once: approvals already relayed, when the result
 * reached the session and when the Console acknowledged it. Each row keeps the
 * installation and organization of the login that started it: another login
 * never polls (or fails) it.
 *
 * A dispatch is claimed in `cloud_agent_task_dispatches` before the Console is
 * called, with the idempotency key it uses: a retry after a lost response, or
 * a concurrent `--execute`, sends the same key and gets the same run.
 */

import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";

import { resolveSession } from "../router/sessions.js";
import { getDb } from "../router/router-db.js";

export type CloudTaskRunState = "active" | "delivered" | "acknowledged";

export interface CloudTaskRun {
  runId: string;
  taskId: string;
  agentId: string;
  /** The session that gets the result as a `[System] Inform`; null when dispatched from the terminal. */
  sessionName: string | null;
  project: string;
  /** The login that started it; null on rows from before this was recorded. */
  installationId: string | null;
  organizationId: string | null;
  state: CloudTaskRunState;
  /** Last run status the watcher saw. */
  status: string;
  /** Approval ids already relayed to the session. */
  relayedApprovals: string[];
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  deliveryProven: boolean;
  deliveredAt: number | null;
  acknowledgedAt: number | null;
}

interface Row {
  run_id: string;
  task_id: string;
  agent_id: string;
  session_name: string | null;
  project: string;
  installation_id: string | null;
  organization_id: string | null;
  state: string;
  status: string;
  relayed_approvals_json: string;
  last_error: string | null;
  created_at: number;
  updated_at: number;
  delivery_proof: number | null;
  delivered_at: number | null;
  acknowledged_at: number | null;
}

const ensured = new WeakSet<Database>();

function db(): Database {
  const database = getDb();
  if (!ensured.has(database)) {
    database.exec(`
      CREATE TABLE IF NOT EXISTS cloud_agent_task_runs (
        run_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        session_name TEXT,
        project TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('active','delivered','acknowledged')),
        status TEXT NOT NULL,
        relayed_approvals_json TEXT NOT NULL DEFAULT '[]',
        last_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        delivered_at INTEGER,
        acknowledged_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_cloud_agent_task_runs_state ON cloud_agent_task_runs(state);
      CREATE INDEX IF NOT EXISTS idx_cloud_agent_task_runs_task ON cloud_agent_task_runs(task_id);
      CREATE TABLE IF NOT EXISTS cloud_agent_task_terminal (
        run_id TEXT PRIMARY KEY REFERENCES cloud_agent_task_runs(run_id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        summary TEXT NOT NULL,
        prompt TEXT NOT NULL,
        event_id INTEGER,
        pending_json TEXT
      );
      CREATE TABLE IF NOT EXISTS cloud_agent_task_dispatches (
        task_id TEXT PRIMARY KEY,
        attempt INTEGER NOT NULL,
        idempotency_key TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('pending','started','failed','abandoned')),
        run_id TEXT,
        agent_id TEXT NOT NULL,
        session_name TEXT NOT NULL,
        project TEXT NOT NULL,
        installation_id TEXT NOT NULL,
        organization_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    const terminalColumns = database.query("PRAGMA table_info(cloud_agent_task_terminal)").all() as { name: string }[];
    if (!terminalColumns.some((c) => c.name === "plan_version"))
      database.exec("ALTER TABLE cloud_agent_task_terminal ADD COLUMN plan_version INTEGER");
    const columns = new Set(
      (database.prepare("PRAGMA table_info(cloud_agent_task_runs)").all() as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
    if (!columns.has("installation_id"))
      database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN installation_id TEXT");
    if (!columns.has("organization_id"))
      database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN organization_id TEXT");
    if (!columns.has("origin_key")) database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN origin_key TEXT");
    if (!columns.has("delivery_proof"))
      database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN delivery_proof INTEGER");
    if (!columns.has("delivery_lease"))
      database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN delivery_lease TEXT");
    if (!columns.has("lease_until")) database.exec("ALTER TABLE cloud_agent_task_runs ADD COLUMN lease_until INTEGER");
    const dispatchColumns = database.prepare("PRAGMA table_info(cloud_agent_task_dispatches)").all() as {
      name: string;
    }[];
    if (!dispatchColumns.some((c) => c.name === "origin_key"))
      database.exec("ALTER TABLE cloud_agent_task_dispatches ADD COLUMN origin_key TEXT");
    if (!dispatchColumns.some((c) => c.name === "binding"))
      database.exec("ALTER TABLE cloud_agent_task_dispatches ADD COLUMN binding TEXT");
    // A surrounding dispatch may still roll back both CREATE and ALTER.
    // Cache readiness only when the schema is already committed.
    if (!database.inTransaction) ensured.add(database);
  }
  return database;
}

function toRun(row: Row): CloudTaskRun {
  let relayed: string[] = [];
  try {
    const parsed = JSON.parse(row.relayed_approvals_json) as unknown;
    if (Array.isArray(parsed)) relayed = parsed.filter((id): id is string => typeof id === "string");
  } catch {
    relayed = [];
  }
  return {
    runId: row.run_id,
    taskId: row.task_id,
    agentId: row.agent_id,
    sessionName: row.session_name,
    project: row.project,
    installationId: row.installation_id ?? null,
    organizationId: row.organization_id ?? null,
    state: row.state as CloudTaskRunState,
    status: row.status,
    relayedApprovals: relayed,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deliveryProven: row.delivery_proof === 1,
    deliveredAt: row.delivered_at,
    acknowledgedAt: row.acknowledged_at,
  };
}

export function dbRecordCloudTaskRun(
  input: {
    originKey?: string;
    runId: string;
    taskId: string;
    agentId: string;
    sessionName: string | null;
    project: string;
    status: string;
    installationId: string | null;
    organizationId: string | null;
  },
  now = Date.now(),
): CloudTaskRun {
  db()
    .prepare(
      `INSERT INTO cloud_agent_task_runs
         (run_id, task_id, agent_id, session_name, project, installation_id, organization_id, state, status, created_at, updated_at, origin_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at WHERE cloud_agent_task_runs.state='active'`,
    )
    .run(
      input.runId,
      input.taskId,
      input.agentId,
      input.sessionName,
      input.project,
      input.installationId,
      input.organizationId,
      input.status,
      now,
      now,
      input.originKey ?? (input.sessionName ? (resolveSession(input.sessionName)?.sessionKey ?? null) : null),
    );
  return dbGetCloudTaskRun(input.runId)!;
}

export function dbCloudOriginKey(runId: string, reference: string): string | undefined {
  const database = db();
  const key = resolveSession(reference)?.sessionKey;
  if (key)
    database
      .query(
        "UPDATE cloud_agent_task_runs SET origin_key=? WHERE run_id=? AND session_name=? AND origin_key IS NULL AND state='active'",
      )
      .run(key, runId, reference);
  return (
    (
      database
        .query("SELECT origin_key FROM cloud_agent_task_runs WHERE run_id=? AND session_name=?")
        .get(runId, reference) as { origin_key: string | null } | null
    )?.origin_key ?? undefined
  );
}

export function dbGetCloudTaskRun(runId: string): CloudTaskRun | null {
  const row = db().prepare("SELECT * FROM cloud_agent_task_runs WHERE run_id = ?").get(runId) as Row | null;
  return row ? toRun(row) : null;
}

/** Rows the watcher still has work for: not delivered, or delivered but not acknowledged. */
export function dbListOpenCloudTaskRuns(): CloudTaskRun[] {
  const rows = db()
    .prepare("SELECT * FROM cloud_agent_task_runs WHERE state != 'acknowledged' ORDER BY created_at ASC")
    .all() as Row[];
  return rows.map(toRun);
}

/** Admission is read-only. Do not bootstrap remote tables during a local dispatch. */
export function dbHasCloudAttemptForTask(taskId: string): boolean {
  const database = getDb();
  const tables = database
    .query(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('cloud_agent_task_dispatches','cloud_agent_task_runs')",
    )
    .all() as { name: string }[];
  return tables.some(({ name }) =>
    name === "cloud_agent_task_dispatches"
      ? !!database.query("SELECT 1 FROM cloud_agent_task_dispatches WHERE task_id=? AND state='pending'").get(taskId)
      : !!database
          .query("SELECT 1 FROM cloud_agent_task_runs WHERE task_id=? AND state!='acknowledged' LIMIT 1")
          .get(taskId),
  );
}

/** The run of a task that has not delivered its result yet, if any. */
export function dbGetActiveCloudTaskRunForTask(taskId: string): CloudTaskRun | null {
  const row = db()
    .prepare(
      "SELECT * FROM cloud_agent_task_runs WHERE task_id = ? AND state != 'acknowledged' ORDER BY created_at DESC LIMIT 1",
    )
    .get(taskId) as Row | null;
  return row ? toRun(row) : null;
}

export function dbHasOpenCloudTaskRuns(): boolean {
  const row = db().prepare("SELECT 1 AS found FROM cloud_agent_task_runs WHERE state != 'acknowledged' LIMIT 1").get();
  return Boolean(row);
}

export function dbSetCloudTaskRunStatus(
  runId: string,
  status: string,
  lastError: string | null = null,
  now = Date.now(),
) {
  db()
    .prepare(
      "UPDATE cloud_agent_task_runs SET status = CASE WHEN state='delivered' THEN status ELSE COALESCE((SELECT status FROM cloud_agent_task_terminal t WHERE t.run_id=cloud_agent_task_runs.run_id),?) END, last_error = ?, updated_at = ? WHERE run_id = ? AND (state='active' OR (state='delivered' AND delivery_proof=1))",
    )
    .run(status, lastError, now, runId);
}

/** Called under the task writer lock. Legacy delivered meant claimed, not handed off. */
export function dbReconcileUnprovenDelivery(runId: string, reopen: boolean): boolean {
  const changed = db()
    .query(`UPDATE cloud_agent_task_runs SET
    state=CASE WHEN ? THEN 'active' ELSE state END,
    delivered_at=CASE WHEN ? THEN NULL ELSE delivered_at END,
    last_error=?, updated_at=?
    WHERE run_id=? AND state='delivered' AND delivery_proof IS NULL`)
    .run(
      Number(reopen),
      Number(reopen),
      reopen ? null : "LEGACY_DELIVERY_UNCERTAIN: reconcile notification before ACK",
      Date.now(),
      runId,
    );
  return reopen && changed.changes === 1;
}

export function dbRecordRelayedApproval(runId: string, approvalId: string, lease: string) {
  const now = Date.now();
  const changed = db()
    .query(`UPDATE cloud_agent_task_runs
    SET relayed_approvals_json=json_insert(relayed_approvals_json,'$[#]',?), updated_at=?
    WHERE run_id=? AND state='active' AND delivery_lease=? AND lease_until>?
      AND NOT EXISTS (SELECT 1 FROM json_each(relayed_approvals_json) WHERE value=?)`)
    .run(approvalId, now, runId, lease, now, approvalId);
  if (!changed.changes) throw new Error("Cloud approval lease lost or approval already relayed");
}

// A null plan has no committed transition yet. An empty plan proves every
// local step succeeded. Store only bounded presentation text, never a raw run.
export type TerminalEffect =
  | { kind: "topic" | "automations" | "document"; taskId: string; eventId: number }
  | { kind: "launch"; plan: import("../tasks/types.js").TaskLaunchPlan }
  | { kind: "dispatchReceipt"; taskId: string; assignmentId: string }
  | { kind: "origin"; session: string; report: boolean; sessionKey?: string }
  | { kind: "report"; session: string; sessionKey?: string };

export interface TerminalResult {
  status: string;
  summary: string;
  prompt: string;
}
export interface TerminalDelivery extends TerminalResult {
  eventId: number | null;
  pending: TerminalEffect[] | null;
}

export function dbGetTerminalDelivery(runId: string): TerminalDelivery | null {
  const row = db()
    .query(
      "SELECT status,summary,prompt,event_id,pending_json,plan_version FROM cloud_agent_task_terminal WHERE run_id=?",
    )
    .get(runId) as
    | (TerminalResult & { plan_version: number | null; event_id: number | null; pending_json: string | null })
    | null;
  if (!row) return null;
  if (row.pending_json !== null && row.plan_version !== 1)
    throw new Error("Unverified terminal plan requires reconciliation");
  return {
    status: row.status,
    summary: row.summary,
    prompt: row.prompt,
    eventId: row.event_id,
    pending: row.pending_json === null ? null : JSON.parse(row.pending_json),
  };
}

/** Two GETs can finish out of order. The first terminal observation wins. */
export function dbFreezeTerminalResult(runId: string, result: TerminalResult) {
  db()
    .query(`INSERT INTO cloud_agent_task_terminal(run_id,status,summary,prompt)
    SELECT run_id,?,?,? FROM cloud_agent_task_runs WHERE run_id=? AND state='active'
    ON CONFLICT(run_id) DO NOTHING`)
    .run(result.status, result.summary, result.prompt, runId);
}

/** The caller checks suspension and ownership under the same write lock.
 * CAS prevents a delayed writer from putting a completed effect back. */
export function dbSaveTerminalPlan(
  runId: string,
  eventId: number | null,
  previous: TerminalEffect[] | null,
  pending: TerminalEffect[],
) {
  const changed = db()
    .query(`UPDATE cloud_agent_task_terminal SET event_id=?,pending_json=?,plan_version=1
    WHERE run_id=? AND (pending_json IS NULL OR plan_version=1) AND pending_json IS ? AND (event_id IS NULL OR event_id=?)`)
    .run(eventId, JSON.stringify(pending), runId, previous === null ? null : JSON.stringify(previous), eventId);
  if (!changed.changes) throw new Error("Cloud terminal plan changed");
}

/** A crash before finish/inform must not make an ACK eligible. Fence stale owners. */
export function dbClaimCloudDelivery(runId: string, now = Date.now()): string | null {
  const lease = randomUUID();
  const changed = db()
    .query(`UPDATE cloud_agent_task_runs SET delivery_lease=?,lease_until=?
    WHERE run_id=? AND state='active' AND (lease_until IS NULL OR lease_until<=?)`)
    .run(lease, now + 120_000, runId, now);
  return changed.changes ? lease : null;
}

export function dbOwnsCloudDelivery(runId: string, lease: string): boolean {
  return Boolean(
    db()
      .query(
        "SELECT 1 FROM cloud_agent_task_runs WHERE run_id=? AND state='active' AND delivery_lease=? AND lease_until>?",
      )
      .get(runId, lease, Date.now()),
  );
}

export function dbFinishCloudDelivery(runId: string, lease: string, status: string | null): boolean {
  const now = Date.now();
  return (
    db()
      .query(`UPDATE cloud_agent_task_runs SET delivery_lease=NULL,lease_until=NULL,
    state=CASE WHEN ? IS NULL THEN 'active' ELSE 'delivered' END,
    status=COALESCE(?,status),last_error=CASE WHEN ? IS NULL THEN last_error END,delivered_at=?,updated_at=?,delivery_proof=CASE WHEN ? IS NOT NULL THEN 1 END
    WHERE run_id=? AND state='active' AND delivery_lease=? AND lease_until>?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM cloud_agent_task_terminal t
        WHERE t.run_id=cloud_agent_task_runs.run_id AND t.status=? AND t.plan_version=1 AND t.pending_json='[]'))`)
      .run(status, status, status, status === null ? null : now, now, status, runId, lease, now, status, status)
      .changes > 0
  );
}

/** Discard the quoted output as soon as handoff proof is durable. */
export function dbClearTerminalDelivery(runId: string) {
  db().query("DELETE FROM cloud_agent_task_terminal WHERE run_id=? AND pending_json='[]'").run(runId);
}

export function dbMarkCloudTaskRunAcknowledged(runId: string, now = Date.now()): void {
  db()
    .prepare(
      "UPDATE cloud_agent_task_runs SET state = 'acknowledged', last_error=NULL, acknowledged_at = ?, updated_at = ? WHERE run_id = ? AND state='delivered' AND delivery_proof=1",
    )
    .run(now, now, runId);
}

// ---------------------------------------------------------------------------
// Dispatch claims

export type CloudTaskDispatchState = "pending" | "started" | "failed" | "abandoned";

export interface CloudTaskDispatch {
  originKey: string | null;
  taskId: string;
  attempt: number;
  idempotencyKey: string;
  state: CloudTaskDispatchState;
  runId: string | null;
  agentId: string;
  sessionName: string;
  project: string;
  installationId: string;
  organizationId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface DispatchRow {
  origin_key: string | null;
  task_id: string;
  attempt: number;
  idempotency_key: string;
  state: string;
  run_id: string | null;
  agent_id: string;
  session_name: string;
  project: string;
  installation_id: string;
  organization_id: string | null;
  created_at: number;
  updated_at: number;
}

function toDispatch(row: DispatchRow): CloudTaskDispatch {
  return {
    taskId: row.task_id,
    attempt: row.attempt,
    originKey: row.origin_key,
    idempotencyKey: row.idempotency_key,
    state: row.state as CloudTaskDispatchState,
    runId: row.run_id,
    agentId: row.agent_id,
    sessionName: row.session_name,
    project: row.project,
    installationId: row.installation_id,
    organizationId: row.organization_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function dbGetCloudTaskDispatch(taskId: string): CloudTaskDispatch | null {
  const row = db()
    .prepare("SELECT * FROM cloud_agent_task_dispatches WHERE task_id = ?")
    .get(taskId) as DispatchRow | null;
  return row ? toDispatch(row) : null;
}

export class CloudTaskDispatchActiveError extends Error {
  constructor(readonly runId: string) {
    super(`The task already runs in the cloud (run ${runId}).`);
    this.name = "CloudTaskDispatchActiveError";
  }
}

/**
 * The idempotency key for this dispatch, claimed before the Console is called
 * (one transaction): a matching pending claim keeps its key, so a retry or a concurrent
 * call starts the same run; after a run that ended the next dispatch gets a new key. Throws
 * `CloudTaskDispatchActiveError` while the claimed run is still open here.
 */
export function dbClaimCloudTaskDispatch(
  input: {
    taskId: string;
    agentId: string;
    sessionName: string;
    project: string;
    installationId: string;
    organizationId: string | null;
    binding?: string;
    originKey?: string;
  },
  options: { newKey?: () => string; now?: number } = {},
): CloudTaskDispatch {
  const database = db();
  const now = options.now ?? Date.now();
  const newKey = options.newKey ?? (() => `ravi-task:${input.taskId}:${randomUUID()}`);
  const claim = database.transaction(() => {
    const current = dbGetCloudTaskDispatch(input.taskId);
    if (current?.state === "pending") {
      const match = database
        .query("SELECT 1 FROM cloud_agent_task_dispatches WHERE task_id=? AND binding=?")
        .get(input.taskId, input.binding ?? null);
      if (
        !match ||
        current.originKey !== (input.originKey ?? null) ||
        current.agentId !== input.agentId ||
        current.sessionName !== input.sessionName ||
        current.project !== input.project ||
        current.installationId !== input.installationId ||
        current.organizationId !== input.organizationId
      )
        throw new Error("Pending cloud dispatch binding changed or unavailable");
      return current;
    }
    if (current?.state === "started" && current.runId) {
      const run = dbGetCloudTaskRun(current.runId);
      if (run && run.state !== "acknowledged") throw new CloudTaskDispatchActiveError(current.runId);
    }
    const attempt = (current?.attempt ?? 0) + 1;
    database
      .prepare(
        `INSERT INTO cloud_agent_task_dispatches
           (task_id, attempt, idempotency_key, state, run_id, agent_id, session_name, project, installation_id, organization_id, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', NULL, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(task_id) DO UPDATE SET attempt = excluded.attempt, idempotency_key = excluded.idempotency_key,
           state = 'pending', run_id = NULL, agent_id = excluded.agent_id, session_name = excluded.session_name,
           project = excluded.project, installation_id = excluded.installation_id,
           organization_id = excluded.organization_id, created_at = excluded.created_at, updated_at = excluded.updated_at`,
      )
      .run(
        input.taskId,
        attempt,
        newKey(),
        input.agentId,
        input.sessionName,
        input.project,
        input.installationId,
        input.organizationId,
        now,
        now,
      );
    database
      .query("UPDATE cloud_agent_task_dispatches SET binding=?,origin_key=? WHERE task_id=?")
      .run(input.binding ?? null, input.originKey ?? null, input.taskId);
    return dbGetCloudTaskDispatch(input.taskId)!;
  });
  return claim.immediate();
}

function setDispatchState(
  taskId: string,
  idempotencyKey: string,
  state: CloudTaskDispatchState,
  runId: string | null,
  now = Date.now(),
): void {
  db()
    .prepare(
      `UPDATE cloud_agent_task_dispatches SET state = ?, run_id = COALESCE(?, run_id), updated_at = ?
       WHERE task_id = ? AND idempotency_key = ? AND state='pending'`,
    )
    .run(state, runId, now, taskId, idempotencyKey);
}

export function dbMarkCloudTaskDispatchStarted(taskId: string, idempotencyKey: string, runId: string): void {
  setDispatchState(taskId, idempotencyKey, "started", runId);
}

/** Claims whose start got no answer: the watcher looks for their run on the Console. */
export function dbListPendingCloudTaskDispatches(): CloudTaskDispatch[] {
  const rows = db()
    .prepare("SELECT * FROM cloud_agent_task_dispatches WHERE state = 'pending' ORDER BY created_at ASC")
    .all() as DispatchRow[];
  return rows.map(toDispatch);
}
