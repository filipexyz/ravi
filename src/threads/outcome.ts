/**
 * A failed thread turn, told to the people who look at the thread.
 *
 * The parent session already gets a notice with the full detail (requestId, trace command, raw cause). The thread
 * itself showed nothing, so whoever opened it could not tell "still working" from "dead" (Luis, 04/12: "quando
 * falhou, não apareceu a thread como falha"). This module builds the one message the thread shows: the reason in
 * plain Portuguese, what the runtime tried, whether anything ran, and what to do next.
 *
 * Core never knows a channel: this file only turns recorded facts into text. The adapter that owns the thread
 * (Slack today) delivers it through the generic outbound job.
 *
 * Inputs are the runtime's own records (turn status, abort reason, restart attempts, tool starts), never message
 * text. No credential name, account or internal identifier goes into the text; the cause code is a short
 * identifier the runtime chose (`runtime_event_loop_closed`), kept at the end so the operator can search for it.
 */

export type ThreadOutcomeReason = "failed" | "owner_lost" | "no_reply";

export interface ThreadTurnOutcome {
  reason: ThreadOutcomeReason;
  /** The recorded cause, a short identifier, or null when the runtime recorded none. */
  cause: string | null;
  /** Restarts the runtime tried before giving up; null when it gave up without counting, undefined when it never tried. */
  restartAttempts?: number | null;
  /**
   * Whether the turn started any tool (`tool.start`): part of the work may have run. False means no tool started, not
   * that nothing ran, and the text says exactly that.
   */
  mayHaveRun: boolean;
}

/** Causes with a sentence a person understands. Anything else falls back to a generic sentence. */
const CAUSE_SENTENCES: Readonly<Record<string, string>> = {
  runtime_event_loop_closed: "o processo do modelo fechou antes de responder",
  provider_turn_inactive: "o modelo parou de responder no meio do turno",
  provider_transport_failure: "a conexão com o provedor do modelo caiu",
  provider_interrupted: "o provedor do modelo interrompeu o turno",
  stuck_session_reclaim: "o turno travou e foi recolhido",
  fatal_tool_failure: "uma ferramenta falhou de um jeito que encerrou o turno",
};

const SAFE_CAUSE = /^[a-z][a-z0-9_.+:-]{0,63}$/;

function causeSentence(cause: string | null): string {
  if (!cause) return "o turno registrou uma falha";
  const base = cause.endsWith("_deferred") ? cause.slice(0, -"_deferred".length) : cause;
  return CAUSE_SENTENCES[base] ?? "o provedor do modelo encerrou o turno sem resposta";
}

/**
 * The message the thread shows. One per turn outcome; the caller dedupes repeats of the same cause.
 * Plain text: the delivering adapter renders it as a normal message in the thread.
 */
export function describeThreadOutcomeForPeople(outcome: ThreadTurnOutcome): string {
  const lines: string[] = [];
  if (outcome.reason === "failed") {
    lines.push(`⚠️ Esta thread parou: ${causeSentence(outcome.cause)}.`);
    if (outcome.restartAttempts !== undefined) {
      lines.push(
        outcome.restartAttempts === null || outcome.restartAttempts <= 0
          ? "A recuperação automática desistiu."
          : `A recuperação automática tentou de novo ${outcome.restartAttempts} vez(es) e desistiu.`,
      );
    }
  } else if (outcome.reason === "owner_lost") {
    lines.push("⚠️ Esta thread parou: o turno perdeu o dono (o runtime que o executava saiu do ar).");
  } else {
    lines.push("⚠️ Este turno terminou sem resposta.");
  }
  lines.push(
    outcome.mayHaveRun
      ? "Parte do trabalho pode ter rodado (ferramentas chegaram a iniciar): confira o estado antes de repetir."
      : "Nenhuma ferramenta chegou a iniciar.",
  );
  lines.push("Para tentar de novo, responda nesta thread. O responsável já foi avisado.");
  if (outcome.cause && SAFE_CAUSE.test(outcome.cause)) lines.push(`(código: ${outcome.cause})`);
  return lines.join("\n");
}
