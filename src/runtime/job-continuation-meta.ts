/**
 * Metadados da continuação de job, sem dependências: lidos pela resolução e
 * pela verificação de vida de contexto (`context-registry`, `context-liveness`)
 * sem puxar o módulo de jobs. O contrato inteiro está em `jobs/continuation.ts`.
 */

export const JOB_CONTINUATION_METADATA_KEY = "jobContinuation";

/** Prazo máximo de uma continuação: o de uma execução-filha de cron em thread. */
export const JOB_CONTINUATION_MAX_MS = 2 * 60 * 60 * 1000;

/** Motivo de revogação quando o último job que segura a continuação termina. */
export const JOB_CONTINUATION_RELEASED_REASON = "job_continuation_finished";

/** Motivos de fim de turno que viram continuação quando há job vivo. */
export const JOB_CONTINUATION_HOLD_REASONS: ReadonlySet<string> = new Set([
  "turn_context_completed",
  "turn_context_superseded",
  "turn_context_aborted",
]);

/** Código da recusa: comando que a continuação não cobre. */
export const JOB_CONTINUATION_DENIED = "job_continuation_read_only";

/** Comandos do grupo `jobs` que a continuação cobre além das leituras. */
const OWN_JOB_COMMANDS: ReadonlySet<string> = new Set(["finish", "tail", "show", "list", "wait"]);

export interface JobContinuation {
  jobIds: string[];
  heldAt: number;
  turnEndedReason: string;
}

export function readJobContinuation(metadata: Record<string, unknown> | undefined | null): JobContinuation | null {
  const raw = metadata?.[JOB_CONTINUATION_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const jobIds = Array.isArray(value.jobIds) ? value.jobIds.filter((id): id is string => typeof id === "string") : [];
  return {
    jobIds,
    heldAt: typeof value.heldAt === "number" ? value.heldAt : 0,
    turnEndedReason: typeof value.turnEndedReason === "string" ? value.turnEndedReason : "",
  };
}

export function isJobContinuationContext(
  record: { metadata?: Record<string, unknown> | null } | null | undefined,
): boolean {
  return readJobContinuation(record?.metadata) !== null;
}

/** O que uma continuação deixa rodar: leitura e o próprio job. Nada mais. */
export function jobContinuationAllowsCommand(input: { group: string; command: string; kind: string }): boolean {
  if (input.kind === "read") return true;
  return input.group === "jobs" && OWN_JOB_COMMANDS.has(input.command);
}

export function jobContinuationDenialMessage(contextId: string, command: string): string {
  return [
    `Permission denied: ${command} não roda num job destacado depois que o turno terminou (${JOB_CONTINUATION_DENIED}).`,
    `O contexto ${contextId} só vale, enquanto o job roda, para leitura e para o próprio job.`,
    "Para escrever, rode o comando num turno aberto, num cron (`ravi cron add --shell`) ou com o turno esperando o job.",
  ].join(" ");
}
