/**
 * What a person in a chat reads when a turn fails: Portuguese, a friendly reason and, when Ravi
 * knows it, when the service comes back. Never a credential name, a provider's raw text, an
 * internal error or a request id: the agent and the operator read those on their own surfaces
 * (live state, observer digest, `sessions send --wait`, trace). Decision
 * `dec_51454dff79b149eda3ea514ba4483c12` (02/12/2026); spec `quality/error-contract`.
 *
 * The core picks the sentence for every channel; a channel only delivers it. Leaf module (no
 * imports), so the credential pool, the public-failure mapper and the channel renderers share it.
 */

export const PERSON_FAILURE_REASONS = [
  "usage_limit",
  "rate_limited",
  "provider_unavailable",
  "no_credit",
  "access_blocked",
  "access_unavailable",
  "account_problem",
  "model_unavailable",
  "runtime_unavailable",
  "invalid_request",
  "internal",
  "unknown",
] as const;

export type PersonFailureReason = (typeof PERSON_FAILURE_REASONS)[number];

export interface PersonFailure {
  reason: PersonFailureReason;
  /** Epoch ms when the usage window or the cooldown ends, when the provider or the pool knows it. */
  retryAt?: number;
}

/** Leads every failure notice in a chat, so a person tells it apart from the agent's own answer. */
export const PERSON_FAILURE_PREFIX = "⚠️ ";

const RESPONSIBLE = "o responsável por este atendimento";
const RESPONSIBLE_SUBJECT = "O responsável por este atendimento";

/** Fixed sentences (no time in them), also used to recognize a notice that is already final. */
export const PERSON_FAILURE_SENTENCES = {
  internal: `Não consegui concluir este pedido por um erro interno. Tente de novo; se o erro continuar, avise ${RESPONSIBLE}.`,
  internalFinal: `Não consegui concluir este pedido por um erro interno. Avise ${RESPONSIBLE}.`,
  providerUnavailable:
    "O serviço de IA que eu uso está fora do ar ou sobrecarregado agora. Tente de novo em alguns minutos.",
  usageLimit: "Atingi o limite de uso do serviço de IA. Tente de novo mais tarde.",
  rateLimited: "O serviço de IA está limitando os pedidos agora. Tente de novo em alguns minutos.",
  noCredit: `O serviço de IA que eu uso está sem crédito. ${RESPONSIBLE_SUBJECT} precisa resolver.`,
  accessBlocked: `Meu acesso ao serviço de IA foi recusado. ${RESPONSIBLE_SUBJECT} precisa resolver.`,
  accessUnavailable: `Estou sem acesso ao serviço de IA agora. ${RESPONSIBLE_SUBJECT} precisa resolver.`,
  accountProblem: `Não consegui responder por um problema na conta do serviço de IA. ${RESPONSIBLE_SUBJECT} precisa resolver.`,
  modelUnavailable: `O modelo de IA configurado para mim não está disponível. ${RESPONSIBLE_SUBJECT} precisa ajustar a configuração.`,
  runtimeUnavailable: `Não consigo rodar neste servidor agora. ${RESPONSIBLE_SUBJECT} precisa resolver.`,
  invalidRequest: `Não consegui processar este pedido. Tente escrever de outro jeito; se continuar, avise ${RESPONSIBLE}.`,
  unknown: `Não consegui responder por um problema no serviço de IA. Tente de novo; se continuar, avise ${RESPONSIBLE}.`,
  endedAfterTools: "Parei depois de usar as ferramentas, antes de responder. Mande outra mensagem para eu continuar.",
  endedWithOpenTools:
    "Parei enquanto uma ferramenta ainda rodava, então o comando pode não ter terminado. Mande outra mensagem para eu continuar.",
  recoveryExhausted: "Não consegui responder agora. Mande outra mensagem para tentar de novo.",
  intakeFailed: `Sua mensagem não chegou a nenhum assistente. Avise ${RESPONSIBLE}.`,
  storageCapacity:
    "Não consegui registrar sua mensagem porque o servidor está sem espaço ou sem memória. Tente de novo em alguns minutos.",
  capacityExhausted:
    "O serviço de IA está no limite de capacidade e as novas tentativas acabaram. Sua conversa está guardada; tente de novo mais tarde.",
  capacityUnsafe:
    "O serviço de IA está no limite de capacidade. Sua conversa e o que já foi feito estão guardados; não repeti este pedido para evitar ações em dobro.",
  permissionDenied: "Não tenho permissão para fazer isso.",
  notFound: "Não encontrei o que este pedido menciona.",
} as const;

const FIXED_SENTENCES: ReadonlySet<string> = new Set(Object.values(PERSON_FAILURE_SENTENCES));

/** True when the text is one of the fixed sentences above: it is already what a person reads. */
export function isFixedPersonFailureSentence(text: string): boolean {
  return FIXED_SENTENCES.has(text);
}

/** The sentence for one failure, with the time left until the service comes back when known. */
export function personFailureSentence(failure: PersonFailure, now = Date.now()): string {
  const comeback =
    failure.retryAt !== undefined && Number.isFinite(failure.retryAt) && failure.retryAt > now
      ? formatApproxDurationPt(failure.retryAt - now)
      : null;
  switch (failure.reason) {
    case "usage_limit":
      return comeback
        ? `Atingi o limite de uso do serviço de IA. Volto a responder em cerca de ${comeback}.`
        : PERSON_FAILURE_SENTENCES.usageLimit;
    case "rate_limited":
      return comeback
        ? `O serviço de IA está limitando os pedidos agora. Tente de novo em cerca de ${comeback}.`
        : PERSON_FAILURE_SENTENCES.rateLimited;
    case "provider_unavailable":
      return PERSON_FAILURE_SENTENCES.providerUnavailable;
    case "no_credit":
      return PERSON_FAILURE_SENTENCES.noCredit;
    case "access_blocked":
      return PERSON_FAILURE_SENTENCES.accessBlocked;
    case "access_unavailable":
      return PERSON_FAILURE_SENTENCES.accessUnavailable;
    case "account_problem":
      return PERSON_FAILURE_SENTENCES.accountProblem;
    case "model_unavailable":
      return PERSON_FAILURE_SENTENCES.modelUnavailable;
    case "runtime_unavailable":
      return PERSON_FAILURE_SENTENCES.runtimeUnavailable;
    case "invalid_request":
      return PERSON_FAILURE_SENTENCES.invalidRequest;
    case "internal":
      return PERSON_FAILURE_SENTENCES.internal;
    case "unknown":
      return PERSON_FAILURE_SENTENCES.unknown;
  }
}

/** A held message waits for the pool; this tells the person for how long and what happens. */
export function personCredentialWaitNotice(ttlMs: number): string {
  return `Sua mensagem fica guardada por até ${formatApproxDurationPt(ttlMs)} e roda sozinha assim que o acesso voltar.`;
}

/**
 * Time left, rounded for a person: minutes below 90 min, hours below 36 h, then days. A relative
 * time reads the same in any time zone, which a clock time would not.
 */
export function formatApproxDurationPt(ms: number): string {
  const minutes = Math.max(1, Math.round(Math.max(0, ms) / 60_000));
  if (minutes < 90) return minutes === 1 ? "1 minuto" : `${minutes} minutos`;
  const hours = Math.round(minutes / 60);
  if (hours < 36) return `${hours} horas`;
  const days = Math.round(hours / 24);
  return `${days} dias`;
}
