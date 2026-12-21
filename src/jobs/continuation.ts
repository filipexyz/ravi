/**
 * Continuação de job: o que acontece com o contexto do turno quando um comando
 * destacado (`ravi-jobs-exec.sh`) segue rodando depois que o turno termina.
 *
 * Até 02/12 o contexto era revogado no fim do turno e toda chamada `ravi` de
 * dentro do job levava 401 — inclusive o `jobs finish` do próprio job. Um
 * script de medição tratou a recusa como "zero resultados" e gerou um falso
 * alerta de segurança (tag `permission-owner` "sumida" que nunca saiu).
 *
 * Contrato:
 *
 * - Fim normal, substituição ou abort do turno com job vivo registrado por ele:
 *   o contexto NÃO é revogado. Vira continuação: `metadata.jobContinuation`,
 *   prazo = o menor entre o de hoje e `JOB_CONTINUATION_MAX_MS`.
 * - Uma continuação só serve, e só pelo CLI/gateway, para uma allowlist curta
 *   de leituras por nome (`JOB_CONTINUATION_ALLOWED_READS`; nunca pelo rótulo
 *   `kind: "read"`) e para o próprio job, pelo id (`jobs finish|tail|show|wait`
 *   de um id em `jobContinuation.jobIds`).
 *   Para todo o resto (host tools do provider, broker de credenciais, apps,
 *   MCP, emissão de contexto-filho, aprovação) ela é um contexto morto:
 *   `resolveRuntimeContext` e `isRuntimeContextLive` a recusam por padrão.
 *   Nenhuma capacidade é acrescentada: o que vale é a do turno, com um filtro.
 * - Revogada quando o último job que a segura termina (`dbFinishJob`), pelo
 *   reconcile do runner (job morto sem `finish`) e pelo prazo.
 * - Revogação por elegibilidade (contato bloqueado, agente apagado, perfil
 *   reduzido, contexto que deixou de ser válido) não vira continuação: corta
 *   na hora, com cascata, como antes.
 */

import { getDb, dbGetContext, dbUpdateContextMetadata } from "../router/router-db.js";
import { revokeRuntimeContext } from "../runtime/context-registry.js";
import {
  isJobContinuationContext,
  JOB_CONTINUATION_HOLD_REASONS,
  JOB_CONTINUATION_MAX_MS,
  JOB_CONTINUATION_METADATA_KEY,
  JOB_CONTINUATION_RELEASED_REASON,
  type JobContinuation,
} from "../runtime/job-continuation-meta.js";
import { logger } from "../utils/logger.js";

export * from "../runtime/job-continuation-meta.js";

const log = logger.child("jobs:continuation");

function processIsAlive(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

interface LiveJobRow {
  id: string;
  pid: number | null;
}

function liveJobsForContext(contextId: string): LiveJobRow[] {
  try {
    return getDb()
      .prepare("SELECT id, pid FROM jobs WHERE context_id = ? AND status IN ('pending','running') ORDER BY created_at")
      .all(contextId) as LiveJobRow[];
  } catch (error) {
    // Sem tabela de jobs (banco novo), não há job segurando nada.
    log.debug("No jobs table to read held jobs from", { contextId, error });
    return [];
  }
}

export interface HoldDeps {
  now?: number;
  isAlive?: (pid: number | null) => boolean;
}

/**
 * Fim de turno com job vivo: troca a revogação pela continuação. Devolve
 * `true` quando segurou (o chamador NÃO revoga o contexto), `false` quando não
 * há job vivo ou o motivo não é de fim de turno (o chamador revoga como antes).
 */
export function holdTurnContextForLiveJobs(contextId: string, reason: string, deps: HoldDeps = {}): boolean {
  if (!JOB_CONTINUATION_HOLD_REASONS.has(reason)) return false;
  const isAlive = deps.isAlive ?? processIsAlive;
  const jobs = liveJobsForContext(contextId).filter((job) => isAlive(job.pid));
  if (jobs.length === 0) return false;
  const stored = dbGetContext(contextId);
  if (!stored) return false;
  const now = deps.now ?? Date.now();
  if (stored.revokedAt && stored.revokedAt <= now) return false;
  if (stored.expiresAt && stored.expiresAt <= now) return false;
  // O prazo do turno é um lease curto que se renova enquanto o turno vive; a
  // continuação não renova: tem um teto fixo a partir do fim do turno.
  const holdUntil = now + JOB_CONTINUATION_MAX_MS;
  const continuation: JobContinuation = { jobIds: jobs.map((job) => job.id), heldAt: now, turnEndedReason: reason };
  getDb()
    .prepare("UPDATE contexts SET expires_at = ? WHERE context_id = ? AND (revoked_at IS NULL OR revoked_at = 0)")
    .run(holdUntil, contextId);
  dbUpdateContextMetadata(contextId, { ...(stored.metadata ?? {}), [JOB_CONTINUATION_METADATA_KEY]: continuation });
  log.info("Turn context held for running detached jobs", {
    contextId,
    jobIds: continuation.jobIds,
    reason,
    expiresAt: holdUntil,
  });
  return true;
}

/** Revoga a continuação quando nenhum job vivo a segura mais. */
export function releaseJobContinuation(contextId: string, deps: HoldDeps = {}): boolean {
  const stored = dbGetContext(contextId);
  if (!stored || !isJobContinuationContext(stored)) return false;
  if (stored.revokedAt) return false;
  const isAlive = deps.isAlive ?? processIsAlive;
  if (liveJobsForContext(contextId).some((job) => isAlive(job.pid))) return false;
  revokeRuntimeContext(contextId, { cascade: true, reason: JOB_CONTINUATION_RELEASED_REASON });
  log.info("Job continuation released", { contextId });
  return true;
}

/** Chamado por `dbFinishJob`: o job terminou; solta o contexto se era o último. */
export function releaseJobContinuationForJob(jobId: string): void {
  try {
    const row = getDb().prepare("SELECT context_id FROM jobs WHERE id = ?").get(jobId) as
      | { context_id: string | null }
      | undefined;
    if (row?.context_id) releaseJobContinuation(row.context_id);
  } catch (error) {
    log.warn("Job continuation release failed", { jobId, error });
  }
}

/**
 * Reconcile: continuações cujos jobs morreram sem `finish` (crash, kill -9)
 * ou cujo processo já não existe. Devolve quantas foram revogadas.
 */
export function sweepJobContinuations(deps: HoldDeps = {}): number {
  // Match dbListContexts' live snapshot and order, but sort only candidate IDs.
  // A JSON key can contain Unicode escapes. Keep those rows too, including
  // false positives: releaseJobContinuation re-reads and validates the record.
  const now = Date.now();
  const candidates = getDb()
    .prepare(
      String.raw`SELECT context_id FROM contexts
        WHERE (revoked_at IS NULL OR revoked_at = 0 OR revoked_at > ?)
          AND context_id IN (
            SELECT context_id FROM contexts WHERE expires_at IS NULL
            UNION ALL SELECT context_id FROM contexts WHERE expires_at = 0
            UNION ALL SELECT context_id FROM contexts WHERE expires_at > ?
          )
          AND (instr(metadata_json, ?) > 0 OR instr(metadata_json, '\u') > 0)
        ORDER BY created_at DESC`,
    )
    .all(now, now, JSON.stringify(JOB_CONTINUATION_METADATA_KEY)) as { context_id: string }[];

  let released = 0;
  for (const { context_id } of candidates) {
    if (releaseJobContinuation(context_id, deps)) released += 1;
  }
  return released;
}

/**
 * Uma chamada `ravi` de dentro de um job foi recusada porque o turno que o
 * registrou acabou (fora da allowlist da continuação, ou contexto já revogado). Fica
 * gravado no job: ele fecha `failed` e o aviso diz o motivo, em vez de o
 * script tratar a recusa como "zero resultados".
 */
export function recordJobAuthDenial(
  contextId: string,
  callerJobId: string | undefined,
  command: string,
  reason: string,
): number {
  // A turn can run a publisher, a poller and foreground commands at once.
  // Keep uncorrelated denials in the command audit. Never guess by context.
  if (!callerJobId) return 0;
  try {
    const note = `${command}: ${reason}`.slice(0, 300);
    const result = getDb()
      .prepare(
        `UPDATE jobs SET auth_denials = COALESCE(auth_denials, 0) + 1, last_auth_denial = ?, updated_at = ?
          WHERE id = ? AND context_id = ? AND origin = 'detach' AND status IN ('pending','running')`,
      )
      .run(note, Date.now(), callerJobId, contextId);
    return Number(result.changes ?? 0);
  } catch (error) {
    log.warn("Could not record a job auth denial", { contextId, error });
    return 0;
  }
}
