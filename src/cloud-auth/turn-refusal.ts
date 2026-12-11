/**
 * Why Ravi refused to act for a runtime turn (`ACTOR_UNKNOWN`), and the copy
 * that goes with it.
 *
 * The refusal is built here, on this side, before any Console call. It is a
 * {@link TurnRefusalError}, so the CLI envelope can trust its message and
 * suggested action; an `ACTOR_UNKNOWN` read from a Console response is a
 * plain CloudAuthError and keeps the catalog copy whatever its details say.
 */

import { CloudAuthError } from "./errors.js";

/**
 * Why an agent's relay into a session inherited nobody. Diagnosis only: it
 * names the first check the delegated-requester rule (`resolveThreadInheritedRequester`) failed, so a
 * refusal can say what is missing. It never changes who acts.
 *
 * - `not_thread`: the session is not an open thread's child session.
 * - `not_parent_handoff`: not a work handoff made from a turn of the thread's
 *   own parent session by its own agent.
 * - `sibling_thread`: the parent turn was started by another thread of the
 *   same parent session (one thread's report handed to another).
 * - `not_caused_by_thread`: the parent turn was started by anything else
 *   (another session's Ask or Inform, a trigger, a cron, an automation).
 * - `no_human_request`: no verified human request ever started a turn of
 *   this thread (a thread an agent or an automation opened).
 * - `requester_invalid`: the thread's first verified request no longer
 *   resolves (the person or their turn can no longer be acted for).
 * - `requester_expired`: that request is older than 72 hours.
 */
export type ThreadInheritanceMiss =
  | "not_thread"
  | "not_parent_handoff"
  | "sibling_thread"
  | "not_caused_by_thread"
  | "no_human_request"
  | "requester_invalid"
  | "requester_expired";

export const THREAD_INHERITANCE_MISSES: readonly ThreadInheritanceMiss[] = [
  "not_thread",
  "not_parent_handoff",
  "sibling_thread",
  "not_caused_by_thread",
  "no_human_request",
  "requester_invalid",
  "requester_expired",
];

export type TurnRefusalReason =
  /**
   * A cron job or a trigger no person Ravi can act for owns (an unknown or an
   * agent owner): it never acts as the operator. A contact's routine acts as
   * that contact. `jobId` is the cron job's id or the trigger's.
   */
  | { kind: "routine_not_operator_owned"; routine: "cron" | "trigger"; jobId: string; ownerPrincipal: string }
  /**
   * A trigger a person owns, fired into a session that is not the trigger's
   * alone (the agent's main session, a chat's, a named or templated one, or
   * its own session with a chat wired into it): other conversations share
   * what the turn reads there.
   */
  | { kind: "routine_shared_session"; routine: "trigger"; jobId: string }
  /**
   * A trigger a person owns, whose turn answers into a chat (or Ravi cannot
   * tell where it answers): what the call returns would be read there.
   */
  | { kind: "routine_answers_elsewhere"; routine: "trigger"; jobId: string }
  /**
   * Another agent's turn relaying a request. `handoff` says which check the
   * delegated-requester rule failed, when Ravi could tell (copy only).
   */
  | { kind: "agent_relay"; handoff?: ThreadInheritanceMiss }
  /** The turn already ended. */
  | { kind: "ended" }
  /** An unresolved speaker, or a turn the classification could not read. */
  | { kind: "unknown" };

export interface TurnRefusal {
  reason: TurnRefusalReason;
  actorPrincipal: string;
}

/** What the refused call would have done, for the copy. */
export type TurnRefusalSurface = "bases" | "access" | "cloud-runs";

const SURFACE_ACTION: Record<TurnRefusalSurface, string> = {
  bases: "read or write Bases",
  access: "share, invite or ask for access",
  "cloud-runs": "decide a cloud run",
};

export function turnRefusalCopy(
  reason: TurnRefusalReason,
  surface: TurnRefusalSurface,
): { message: string; suggestedAction: string } {
  const action = SURFACE_ACTION[surface];
  switch (reason.kind) {
    case "routine_not_operator_owned":
      if (reason.routine === "trigger") {
        return {
          message: `This turn was fired by trigger ${reason.jobId}, owned by ${reason.ownerPrincipal}: neither the operator nor a person Ravi can act for. A routine never borrows the operator's authority, so Ravi will not ${action} for this turn.`,
          suggestedAction: `do not retry from this turn and do not disable the trigger; report to the operator that trigger ${reason.jobId} runs as ${reason.ownerPrincipal}: only the turn that creates a trigger owns it, so they review it (\`ravi triggers show ${reason.jobId}\`) and create it again from the turn of the person it should act for (the operator's terminal or own chat, or that person's chat)`,
        };
      }
      return {
        message: `This turn is a run of cron job ${reason.jobId}, owned by ${reason.ownerPrincipal}: neither the operator nor a person Ravi can act for. A routine never borrows the operator's authority, so Ravi will not ${action} for this run.`,
        suggestedAction: `do not retry from this run and do not disable the job; report to the operator that cron job ${reason.jobId} runs as ${reason.ownerPrincipal}: they review its message or command (\`ravi cron show ${reason.jobId}\`) and recreate it from the turn of the person it should act for (the operator's terminal or own chat, or that person's chat)`,
      };
    case "routine_shared_session":
      return {
        message: `This turn was fired by trigger ${reason.jobId} into a session the trigger does not own alone: the agent's main session, a chat's session, a named or templated session, or its own session with a chat attached or routed to it. Other conversations share what a turn reads there, so Ravi will not ${action} for this turn.`,
        suggestedAction: `do not retry from this turn and do not disable the trigger; report to the operator that trigger ${reason.jobId} can do this only in a session of its own: its owner gives it one with \`ravi triggers set ${reason.jobId} session isolated\``,
      };
    case "routine_answers_elsewhere":
      return {
        message: `This turn was fired by trigger ${reason.jobId}, and its answer is posted into a chat, or Ravi cannot tell where it goes. What comes back would be read there, so Ravi will not ${action} for this turn.`,
        suggestedAction: `do not retry from this turn and do not disable the trigger; report to the operator that trigger ${reason.jobId} can do this only when its turns answer to no chat: they detach the chat from its session (\`ravi triggers show ${reason.jobId}\`)`,
      };
    case "agent_relay":
      return agentRelayCopy(reason.handoff, surface);
    case "ended":
      return {
        message: `The turn this command belongs to already ended, so Ravi will not ${action} for anyone, not even as the operator.`,
        suggestedAction: "do not retry from this turn; the person can ask again from their own chat",
      };
    case "unknown":
      return {
        message: `Ravi could not tell who is asking in this turn, so it will not ${action} for anyone, not even as the operator.`,
        suggestedAction:
          "do not retry from this turn; the person can ask from their own chat, or the operator can run the command in the terminal",
      };
  }
}

const SURFACE_ACTION_PT: Record<TurnRefusalSurface, string> = {
  bases: "ler ou gravar no Bases",
  access: "compartilhar, convidar ou pedir acesso",
  "cloud-runs": "decidir uma execução na nuvem",
};

/** Asking in person works: a person's own message in the conversation acts for them. */
const ASK_DIRECTLY_IN_THREAD =
  "a pessoa que precisa disso pede diretamente nesta thread (o pedido direto dela age em nome dela)";

/**
 * Why another agent's relay carries no person, and what actually makes it
 * work. Every next step here is one that changes the outcome; none of them is
 * "retry from this turn".
 */
function agentRelayCopy(
  handoff: ThreadInheritanceMiss | undefined,
  surface: TurnRefusalSurface,
): { message: string; suggestedAction: string } {
  const action = SURFACE_ACTION_PT[surface];
  const refuse = `então o Ravi não vai ${action} por ninguém, nem como o operador`;
  switch (handoff) {
    case "not_thread":
      return {
        message: `Este turno chegou por um repasse de agente (\`sessions send\`, \`ask\` ou \`execute\`) a uma sessão que não é uma thread aberta, e um repasse não carrega a pessoa que pediu, ${refuse}.`,
        suggestedAction:
          "não repita deste turno; diga a quem repassou que não dá para fazer por ele. A pessoa que precisa disso pede diretamente na conversa dela com o agente; se o pedido é do operador, ele pode rodar o comando no terminal",
      };
    case "not_parent_handoff":
      return {
        message: `Este turno chegou a esta thread por um repasse que não veio da sessão-pai dela pelo mesmo agente, então não carrega a pessoa que pediu a thread, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_DIRECTLY_IN_THREAD}, ou a sessão-pai repassa o trabalho a partir de um turno da própria pessoa`,
      };
    case "sibling_thread":
      return {
        message: `Este repasse veio do relato de outra thread da mesma sessão-pai (por exemplo, um revisor repassando ao autor). Repasse entre threads não age em nome de ninguém, nem quando é a mesma pessoa, porque o relato de uma thread não é um pedido dela para esta ação, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_DIRECTLY_IN_THREAD}, ou a sessão-pai repassa o trabalho a partir de um turno da própria pessoa`,
      };
    case "not_caused_by_thread":
      return {
        message: `O turno da sessão-pai que repassou este trabalho não foi um pedido de pessoa nem um relato desta thread (veio de outra sessão, de um gatilho, de um cron ou de uma automação), então não carrega quem pediu a thread, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_DIRECTLY_IN_THREAD}, ou a sessão-pai repassa o trabalho a partir de um turno da própria pessoa`,
      };
    case "no_human_request":
      return {
        message: `Esta thread foi aberta por um agente ou por uma automação, sem um pedido verificado de pessoa, então nenhum repasse dela age em nome de alguém, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_DIRECTLY_IN_THREAD}, ou o trabalho é aberto de novo a partir de um turno da própria pessoa`,
      };
    case "requester_invalid":
      return {
        message: `O pedido de pessoa que abriu esta thread não pode mais ser usado para agir em nome dela (o pedido foi retirado ou a pessoa não pode mais ser representada), ${refuse}.`,
        suggestedAction:
          "não repita deste turno; só um pedido novo e direto da própria pessoa pode agir em nome dela. Se isso parecer errado, o operador confere a situação do contato em privado",
      };
    case "requester_expired":
      return {
        message: `O pedido de pessoa que abriu esta thread tem mais de 72 horas, e um pedido só vale para trabalho repassado por 72 horas, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_DIRECTLY_IN_THREAD}. Repasses seguintes nesta thread continuam sem a pessoa: para trabalho repassado, a thread é aberta de novo a partir do pedido dela`,
      };
    default:
      return {
        message: `Este turno repassa o pedido de outro agente e não carrega a pessoa que pediu, ${refuse}.`,
        suggestedAction:
          "não repita deste turno; diga a quem repassou que não dá para fazer por ele. A pessoa que precisa disso pede diretamente na conversa dela com o agente; se o pedido é do operador, ele pode rodar o comando no terminal",
      };
  }
}

/**
 * The message with its next step, for surfaces whose text output prints only
 * the message (Pages access, cloud runs). Bases prints `Next:` itself.
 */
export function turnRefusalMessageWithNext(reason: TurnRefusalReason, surface: TurnRefusalSurface): string {
  const copy = turnRefusalCopy(reason, surface);
  return `${copy.message} Next: ${copy.suggestedAction}.`;
}

/**
 * Public fields of a reason for the envelope. The key is `refusalReason`:
 * public redaction treats a `reason` key as free text.
 */
export function turnRefusalDetails(reason: TurnRefusalReason): Record<string, string> {
  if (reason.kind === "routine_not_operator_owned") {
    return {
      refusalReason: reason.kind,
      routine: reason.routine,
      jobId: reason.jobId,
      ownerPrincipal: reason.ownerPrincipal,
    };
  }
  if (reason.kind === "routine_shared_session" || reason.kind === "routine_answers_elsewhere") {
    return { refusalReason: reason.kind, routine: reason.routine, jobId: reason.jobId };
  }
  if (reason.kind === "agent_relay" && reason.handoff) {
    return { refusalReason: reason.kind, handoff: reason.handoff };
  }
  return { refusalReason: reason.kind };
}

/** `ACTOR_UNKNOWN` built locally from a turn refusal (exit 3). */
export class TurnRefusalError extends CloudAuthError {
  readonly reason: TurnRefusalReason;
  readonly suggestedAction: string;

  constructor(reason: TurnRefusalReason, surface: TurnRefusalSurface) {
    const copy = turnRefusalCopy(reason, surface);
    super("ACTOR_UNKNOWN", copy.message, { details: turnRefusalDetails(reason) });
    this.name = "TurnRefusalError";
    this.reason = reason;
    this.suggestedAction = copy.suggestedAction;
  }
}

/**
 * `unattributedTurn` hooks answer a boolean (tests, older callers) or the
 * refusal itself. `true` is a refusal with an unknown reason.
 */
export function normalizeTurnRefusal(value: boolean | TurnRefusal | null | undefined): TurnRefusal | null {
  if (value === true) return { reason: { kind: "unknown" }, actorPrincipal: "unknown" };
  if (!value) return null;
  return value;
}
