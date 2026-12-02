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

/**
 * O que uma continuação deixa rodar, por nome — nunca pelo rótulo `kind:
 * "read"`, que é só o que o autor do comando declarou. Lista curta, de
 * leituras de estado do próprio Ravi que scripts e crons de medição usam
 * (`metas/medir.sh`: `contacts find`, `daemon status`). Fica de fora o que lê
 * conteúdo de outras conversas (`sessions read`, `sessions trace`). Um teste
 * confere no registro do CLI que cada entrada existe e é declarada leitura.
 */
export const JOB_CONTINUATION_ALLOWED_READS: ReadonlyArray<{ group: string; command: string }> = [
  { group: "contacts", command: "find" },
  { group: "contacts", command: "list" },
  { group: "self", command: "whoami" },
  { group: "daemon", command: "status" },
  { group: "channels", command: "status" },
  { group: "sessions", command: "list" },
  { group: "sessions", command: "threads" },
  { group: "sessions", command: "handoffs" },
  { group: "cron", command: "list" },
  { group: "cron", command: "show" },
  { group: "triggers", command: "list" },
];

/**
 * Comandos do grupo `jobs` que a continuação cobre, e só para os jobs que a
 * seguram (`jobContinuation.jobIds`), pelo argumento/opção `id`.
 */
export const JOB_CONTINUATION_OWN_JOB_COMMANDS: ReadonlySet<string> = new Set(["finish", "tail", "show", "wait"]);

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
/** O que uma continuação deixa rodar: a allowlist e o próprio job. Nada mais. */
export function jobContinuationAllowsCommand(input: {
  group: string;
  command: string;
  input?: Record<string, unknown>;
  continuation: JobContinuation | null;
}): boolean {
  if (!input.continuation) return false;
  if (JOB_CONTINUATION_ALLOWED_READS.some((entry) => entry.group === input.group && entry.command === input.command)) {
    return true;
  }
  if (input.group !== "jobs" || !JOB_CONTINUATION_OWN_JOB_COMMANDS.has(input.command)) return false;
  const id = input.input?.id;
  return typeof id === "string" && input.continuation.jobIds.includes(id);
}

export function jobContinuationDenialMessage(contextId: string, command: string): string {
  return [
    `Permission denied: ${command} não roda num job destacado depois que o turno terminou (${JOB_CONTINUATION_DENIED}).`,
    `O contexto ${contextId} só vale, enquanto o job roda, para uma lista curta de leituras e para o próprio job.`,
    "Para escrever, rode o comando num turno aberto, num cron (`ravi cron add --shell`) ou com o turno esperando o job.",
  ].join(" ");
}
