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
 * Which piece of evidence an agent's relay was missing (`explainRelayHandoff`).
 * Copy only: it never changes who acts, and it names only what was verified.
 *
 * - `origin_unconfirmed`: Ravi could not confirm where this handoff came from
 *   in this channel (no open thread whose parent it records).
 * - `sibling_thread`: the parent session's turn that handed this over was set
 *   off by an event of another thread of the same parent session.
 * - `handoff_unproven`: no proof that this handoff carries a person's request.
 * - `no_inheritable_request`: the thread holds no verified person's request
 *   this handoff could inherit.
 * - `requester_invalid`: the request it would inherit could not be confirmed.
 * - `requester_expired`: that request has a known age over 72 hours (the
 *   automatic return cannot inherit it; a new request forwarded directly still acts).
 */
export type RelayHandoffMiss =
  | "origin_unconfirmed"
  | "sibling_thread"
  | "handoff_unproven"
  | "no_inheritable_request"
  | "requester_invalid"
  | "requester_expired";

export const RELAY_HANDOFF_MISSES: readonly RelayHandoffMiss[] = [
  "origin_unconfirmed",
  "sibling_thread",
  "handoff_unproven",
  "no_inheritable_request",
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
  | { kind: "agent_relay"; handoff?: RelayHandoffMiss }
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

/** Steps that change the outcome; a person's own new request works in the same thread. */
const ASK_AGAIN =
  "a pessoa que precisa disso pede diretamente nesta conversa, ou a sessão-pai encaminha um pedido novo dela a partir de um turno dela (isso vale nesta mesma thread)";

/**
 * Why another agent's relay carries no person, and steps that actually make
 * it work. The message states only the evidence that was missing; none of the
 * next steps is "retry from this turn".
 */
function agentRelayCopy(
  handoff: RelayHandoffMiss | undefined,
  surface: TurnRefusalSurface,
): { message: string; suggestedAction: string } {
  const action = SURFACE_ACTION_PT[surface];
  const refuse = `então o Ravi não vai ${action} por ninguém, nem como o operador`;
  switch (handoff) {
    case "origin_unconfirmed":
      return {
        message: `Este turno é um repasse de agente e o Ravi não conseguiu confirmar, neste canal, de onde veio nem se carrega o pedido de uma pessoa, ${refuse}.`,
        suggestedAction:
          "não repita deste turno; a pessoa que precisa disso pede diretamente na conversa dela com o agente, ou a sessão que repassou encaminha a partir de um turno da própria pessoa; se o pedido é do operador, ele pode rodar o comando no terminal",
      };
    case "sibling_thread":
      return {
        message: `O turno da sessão-pai que repassou este trabalho foi acionado por um evento de outra thread da mesma sessão-pai. Um repasse acionado por outra thread não carrega o pedido de ninguém, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_AGAIN}`,
      };
    case "handoff_unproven":
      return {
        message: `O Ravi não encontrou a prova de que este repasse carrega o pedido de uma pessoa, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_AGAIN}`,
      };
    case "no_inheritable_request":
      return {
        message: `O Ravi não encontrou nesta thread um pedido verificado de pessoa que este repasse possa herdar, ${refuse}.`,
        suggestedAction: `não repita deste turno; ${ASK_AGAIN}`,
      };
    case "requester_invalid":
      return {
        message: `O Ravi não conseguiu confirmar o pedido de pessoa que este repasse herdaria, ${refuse}.`,
        suggestedAction:
          "não repita deste turno; um pedido novo da própria pessoa, direto nesta conversa ou encaminhado pela sessão-pai a partir de um turno dela, age em nome dela se ela puder ser representada; se isso parecer errado, o operador confere o contato em privado",
      };
    case "requester_expired":
      return {
        message: `O pedido tem mais de 72 horas e este retorno automático já não pode herdá-lo, ${refuse}.`,
        suggestedAction:
          "não repita deste turno; a pessoa pede de novo diretamente nesta conversa, ou a sessão-pai encaminha o novo pedido dela para esta mesma thread; retornos automáticos que dependem do pedido antigo continuam vencidos, e abrir outra thread a partir do novo pedido é uma opção para eles",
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
  const next = reason.kind === "agent_relay" ? "Próximo passo" : "Next";
  return `${copy.message} ${next}: ${copy.suggestedAction}.`;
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
