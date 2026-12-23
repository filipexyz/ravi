import { randomUUID } from "node:crypto";
import { getDb, getDbChanges } from "../router/router-db.js";
import { releaseJobContinuationForJob } from "./continuation.js";
import {
  isJobTerminal,
  type JobCreateInput,
  type JobDeliveryState,
  type JobOrigin,
  type JobRecord,
  type JobStatus,
} from "./types.js";

interface JobRow {
  id: string;
  session_name: string | null;
  child_run_id?: string | null;
  agent_id: string | null;
  command: string;
  cwd: string | null;
  status: string;
  pid: number | null;
  exit_code: number | null;
  signal: string | null;
  log_path: string;
  origin: string;
  notified_at: number | null;
  delivery_error?: string | null;
  delivery_attempts?: number | null;
  delivery_state?: string | null;
  delivery_claimed_at?: number | null;
  context_id?: string | null;
  auth_denials?: number | null;
  last_auth_denial?: string | null;
  started_at: number | null;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

function rowToJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    sessionName: row.session_name,
    ...(row.child_run_id ? { childRunId: row.child_run_id } : {}),
    agentId: row.agent_id,
    command: row.command,
    cwd: row.cwd,
    status: row.status as JobStatus,
    pid: row.pid,
    exitCode: row.exit_code,
    signal: row.signal,
    logPath: row.log_path,
    origin: row.origin as JobOrigin,
    notifiedAt: row.notified_at,
    deliveryError: row.delivery_error ?? null,
    deliveryAttempts: row.delivery_attempts ?? 0,
    deliveryState: deliveryStateFromRow(row),
    deliveryClaimedAt: row.delivery_claimed_at ?? null,
    contextId: row.context_id ?? null,
    authDenials: row.auth_denials ?? 0,
    lastAuthDenial: row.last_auth_denial ?? null,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * `notified_at` continua sendo a verdade de "entregue": linha antiga, sem
 * `delivery_state`, é `notified` se tem o timestamp e `pending` se não tem.
 */
function deliveryStateFromRow(row: JobRow): JobDeliveryState {
  if (row.notified_at) return "notified";
  return row.delivery_state === "inflight" ? "inflight" : "pending";
}

export function dbCreateJob(input: JobCreateInput): JobRecord {
  ensureJobsSchema();
  const now = Date.now();
  const id = input.id ?? `job_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  getDb()
    .prepare(
      `INSERT INTO jobs (id, session_name, agent_id, command, cwd, status, pid, exit_code, signal, log_path, origin,
                         notified_at, started_at, finished_at, created_at, updated_at, child_run_checked, child_run_id)
       VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, ?, 1,
         (SELECT r.id FROM automation_child_runs r JOIN sessions s ON s.session_key=r.child_session_key
          WHERE s.name=?))`,
    )
    .run(
      id,
      input.sessionName ?? null,
      input.agentId ?? null,
      input.command,
      input.cwd ?? null,
      input.logPath,
      input.origin ?? "cli",
      now,
      now,
      input.sessionName ?? null,
    );
  const created = dbGetJob(id);
  if (!created) throw new Error(`Job not found after insert: ${id}`);
  return created;
}

export function dbGetJob(id: string): JobRecord | null {
  ensureJobsSchema();
  const row = getDb().prepare("SELECT * FROM jobs WHERE id = ?").get(id) as JobRow | undefined;
  return row ? rowToJob(row) : null;
}

/** Outros jobs com este log: um log de detach pertence a um job só. */
export function dbFindJobsByLogPath(logPath: string): JobRecord[] {
  ensureJobsSchema();
  const rows = getDb().prepare("SELECT * FROM jobs WHERE log_path = ?").all(logPath) as JobRow[];
  return rows.map(rowToJob);
}

export function dbListJobs(
  input: { sessionName?: string | null; status?: JobStatus | null; limit?: number } = {},
): JobRecord[] {
  ensureJobsSchema();
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (input.sessionName) {
    clauses.push("session_name = ?");
    params.push(input.sessionName);
  }
  if (input.status) {
    clauses.push("status = ?");
    params.push(input.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.max(1, Math.min(input.limit ?? 50, 500));
  const rows = getDb()
    .prepare(`SELECT * FROM jobs ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit) as JobRow[];
  return rows.map(rowToJob);
}

export function dbMarkJobRunning(id: string, pid: number | null): boolean {
  ensureJobsSchema();
  const now = Date.now();
  getDb()
    .prepare(
      "UPDATE jobs SET status = 'running', pid = ?, started_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'",
    )
    .run(pid, now, now, id);
  return getDbChanges() > 0;
}

export function dbFinishJob(
  id: string,
  input: { status: Exclude<JobStatus, "pending" | "running">; exitCode: number | null; signal: string | null },
): boolean {
  ensureJobsSchema();
  const now = Date.now();
  // A command that exited 0 after the Ravi refused one of its calls (its turn
  // ended, `jobs/continuation.ts`) did not do what it was asked: it closes as
  // `failed`, never as a silent success. The exit code stays the real one.
  getDb()
    .prepare(
      `UPDATE jobs
          SET status = CASE WHEN ? = 'succeeded' AND COALESCE(auth_denials, 0) > 0 THEN 'failed' ELSE ? END,
              exit_code = ?, signal = ?, finished_at = ?, updated_at = ?
        WHERE id = ?`,
    )
    .run(input.status, input.status, input.exitCode, input.signal, now, now, id);
  const changed = getDbChanges() > 0;
  // A job that ends lets go of the turn context it was holding (see
  // `jobs/continuation.ts`). A failure here never undoes the finish.
  if (changed) releaseJobContinuationForJob(id);
  return changed;
}

/**
 * Reserva a entrega do desfecho ANTES de publicar: `pending` -> `inflight`.
 *
 * É um compare-and-set numa única instrução, então duas rotas que veem o mesmo
 * desfecho (tópico do CLI, reconcile, kill) não publicam as duas — só uma leva a
 * reserva. Uma reserva `inflight` mais velha que `staleAfterMs` é de quem morreu
 * ou travou no meio da publicação e pode ser retomada; a republicação usa a
 * mesma chave de deduplicação, então colide se a primeira chegou à fila.
 */
export function dbClaimJobDelivery(id: string, input: { staleAfterMs: number; now?: number }): boolean {
  ensureJobsSchema();
  const now = input.now ?? Date.now();
  getDb()
    .prepare(
      `UPDATE jobs
          SET delivery_state = 'inflight', delivery_claimed_at = ?, updated_at = ?
        WHERE id = ?
          AND status IN ('succeeded','failed','killed')
          AND session_name IS NOT NULL
          AND notified_at IS NULL
          AND (COALESCE(delivery_state, 'pending') = 'pending'
               OR (delivery_state = 'inflight' AND COALESCE(delivery_claimed_at, 0) <= ?))`,
    )
    .run(now, now, id, now - input.staleAfterMs);
  return getDbChanges() > 0;
}

export function dbMarkJobNotified(id: string): boolean {
  ensureJobsSchema();
  const now = Date.now();
  getDb()
    .prepare(
      "UPDATE jobs SET notified_at = ?, delivery_state = 'notified', delivery_claimed_at = NULL, updated_at = ? WHERE id = ?",
    )
    .run(now, now, id);
  return getDbChanges() > 0;
}

/**
 * Entrega do desfecho falhou. O motivo fica na linha: um job terminal com
 * `notified_at` nulo e `delivery_error` preenchido é o registro durável de que
 * alguém ficou sem resposta, e o reconcile tenta de novo. A reserva volta para
 * `pending`; quem já foi entregue por outra rota não é reaberto.
 */
export function dbRecordJobDeliveryFailure(id: string, error: string): boolean {
  ensureJobsSchema();
  const now = Date.now();
  getDb()
    .prepare(
      `UPDATE jobs
          SET delivery_error = ?, delivery_attempts = COALESCE(delivery_attempts, 0) + 1,
              delivery_state = 'pending', delivery_claimed_at = NULL, updated_at = ?
        WHERE id = ? AND notified_at IS NULL`,
    )
    .run(error.slice(0, 2_000), now, id);
  return getDbChanges() > 0;
}

/**
 * Jobs terminais de uma sessão cujo desfecho ainda não chegou nela.
 *
 * Entrega `inflight` não entra: alguém está publicando agora. Só volta para a
 * lista quando a reserva passa de `staleAfterMs`.
 */
export function dbListUndeliveredJobs(input: {
  maxAttempts: number;
  staleAfterMs: number;
  now?: number;
  limit?: number;
}): JobRecord[] {
  ensureJobsSchema();
  const now = input.now ?? Date.now();
  const rows = getDb()
    .prepare(
      `SELECT * FROM jobs
        WHERE status IN ('succeeded','failed','killed')
          AND notified_at IS NULL
          AND session_name IS NOT NULL
          AND COALESCE(delivery_attempts, 0) < ?
          AND (COALESCE(delivery_state, 'pending') = 'pending'
               OR (delivery_state = 'inflight' AND COALESCE(delivery_claimed_at, 0) <= ?))
        ORDER BY finished_at
        LIMIT ?`,
    )
    .all(input.maxAttempts, now - input.staleAfterMs, Math.max(1, Math.min(input.limit ?? 50, 500))) as JobRow[];
  return rows.map(rowToJob);
}

/** Ids dos jobs ainda não terminais de uma sessão: pendência que impede o despejo por idle. */
export function dbListPendingJobIdsForSession(sessionName: string): string[] {
  ensureJobsSchema();
  const rows = getDb()
    .prepare("SELECT id FROM jobs WHERE session_name = ? AND status IN ('pending','running') ORDER BY created_at")
    .all(sessionName) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Jobs que ficaram marcados como rodando quando o daemon morreu. */
export function dbListRunningJobs(): JobRecord[] {
  ensureJobsSchema();
  const rows = getDb()
    .prepare("SELECT * FROM jobs WHERE status IN ('pending','running') ORDER BY created_at")
    .all() as JobRow[];
  return rows.map(rowToJob);
}

export interface JobRegisterInput {
  id: string;
  sessionName?: string | null;
  agentId?: string | null;
  command: string;
  cwd?: string | null;
  logPath: string;
  pid: number | null;
  /**
   * Contexto do turno que registrou o job. Enquanto o job roda, esse contexto
   * não morre com o turno: vira continuação de job (`jobs/continuation.ts`).
   */
  contextId?: string | null;
  /** Presente quando o comando terminou antes de o wrapper desistir de esperar. */
  exit?: {
    status: "succeeded" | "failed" | "killed";
    exitCode: number | null;
    signal: string | null;
  } | null;
}

/**
 * Registra um job que já está rodando, criado fora do daemon (o wrapper de detach).
 *
 * Idempotente de propósito: o wrapper pode registrar de novo depois de um
 * `finish` que chegou antes da linha existir. Nunca reabre um job terminal.
 */
export function dbRegisterJob(input: JobRegisterInput): JobRecord {
  ensureJobsSchema();
  const existing = dbGetJob(input.id);

  if (!existing) {
    dbCreateJob({
      id: input.id,
      sessionName: input.sessionName ?? null,
      agentId: input.agentId ?? null,
      command: input.command,
      cwd: input.cwd ?? null,
      logPath: input.logPath,
      origin: "detach",
    });
    dbMarkJobRunning(input.id, input.pid);
  } else if (!isJobTerminal(existing.status)) {
    const now = Date.now();
    getDb()
      .prepare(
        "UPDATE jobs SET pid = ?, status = 'running', started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ?",
      )
      .run(input.pid, now, now, input.id);
  }

  if (input.contextId) {
    // The context is recorded once, by the first registration: a later
    // re-registration (after an early `finish`) never repoints it.
    getDb().prepare("UPDATE jobs SET context_id = COALESCE(context_id, ?) WHERE id = ?").run(input.contextId, input.id);
  }

  if (input.exit) {
    const current = dbGetJob(input.id);
    if (current && !isJobTerminal(current.status)) {
      dbFinishJob(input.id, input.exit);
    }
  }

  const registered = dbGetJob(input.id);
  if (!registered) throw new Error(`Job not found after register: ${input.id}`);
  return registered;
}

function ensureJobsSchema(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      session_name TEXT,
      agent_id TEXT,
      command TEXT NOT NULL,
      cwd TEXT,
      status TEXT NOT NULL CHECK(status IN ('pending','running','succeeded','failed','killed')),
      pid INTEGER,
      exit_code INTEGER,
      signal TEXT,
      log_path TEXT NOT NULL,
      origin TEXT NOT NULL,
      notified_at INTEGER,
      started_at INTEGER,
      finished_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_session ON jobs(session_name, created_at);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
  `);
  ensureJobsDeliveryColumns();
}

/**
 * Colunas de entrega chegaram depois da tabela: banco existente ganha todas
 * sem migração manual. Checado a cada chamada porque testes trocam o banco.
 */
function ensureJobsDeliveryColumns(): void {
  const db = getDb();
  const columns = new Set(
    (db.prepare("PRAGMA table_info(jobs)").all() as Array<{ name: string }>).map((column) => column.name),
  );
  // A negative lookup at creation is final, even if the name changes hands.
  if (!columns.has("child_run_checked"))
    db.exec("ALTER TABLE jobs ADD COLUMN child_run_checked INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("child_run_id")) db.exec("ALTER TABLE jobs ADD COLUMN child_run_id TEXT");
  if (!columns.has("delivery_error")) db.exec("ALTER TABLE jobs ADD COLUMN delivery_error TEXT");
  if (!columns.has("delivery_attempts")) {
    db.exec("ALTER TABLE jobs ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.has("delivery_state")) db.exec("ALTER TABLE jobs ADD COLUMN delivery_state TEXT");
  if (!columns.has("delivery_claimed_at")) db.exec("ALTER TABLE jobs ADD COLUMN delivery_claimed_at INTEGER");
  if (!columns.has("context_id")) db.exec("ALTER TABLE jobs ADD COLUMN context_id TEXT");
  if (!columns.has("auth_denials")) db.exec("ALTER TABLE jobs ADD COLUMN auth_denials INTEGER NOT NULL DEFAULT 0");
  if (!columns.has("last_auth_denial")) db.exec("ALTER TABLE jobs ADD COLUMN last_auth_denial TEXT");
}

/** Jobs não terminais registrados por um contexto de turno. */
export function dbListLiveJobsForContext(contextId: string): JobRecord[] {
  ensureJobsSchema();
  const rows = getDb()
    .prepare("SELECT * FROM jobs WHERE context_id = ? AND status IN ('pending','running') ORDER BY created_at")
    .all(contextId) as JobRow[];
  return rows.map(rowToJob);
}
