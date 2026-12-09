/**
 * Typed errors for image providers.
 *
 * Provider SDKs throw raw HTTP errors ("400 Billing hard limit has been
 * reached.", a JSON dump with `NOT_FOUND`, ...). This module classifies the
 * ones that mean something to the person or agent who asked for the image and
 * attaches whether a retry can help, whether the call may already have run, and
 * what to do next. Errors that are not provider HTTP failures (local file
 * errors, validation) are never wrapped: `classifyImageProviderError` returns
 * `undefined` for them.
 */

import { errorDiagnostic, redactDiagnosticText } from "../utils/error-diagnostic.js";
import { logger } from "../utils/logger.js";
import type { ImageProvider } from "./generator.js";

export type ImageErrorKind =
  | "billing"
  | "quota"
  | "rate_limit"
  | "model_not_found"
  | "invalid_input"
  | "auth"
  | "unavailable";

const log = logger.child("image");

const PROVIDER_LABEL: Record<ImageProvider, string> = { openai: "OpenAI", gemini: "Gemini" };
const MAX_PROVIDER_TEXT = 300;

interface KindCopy {
  retryable: boolean;
  /** True when the provider may have started or finished the work before failing. */
  mayHaveRun: boolean;
  cause: (provider: string) => string;
  ownerNext: string;
  agentNext: string;
}

const COPY: Record<ImageErrorKind, KindCopy> = {
  billing: {
    retryable: false,
    mayHaveRun: false,
    cause: (p) => `o limite de cobrança da conta do ${p} foi atingido`,
    ownerNext:
      "Quem administra a conta do provedor precisa aumentar o limite ou adicionar crédito; depois é só pedir a imagem de novo.",
    agentNext: "Não repita: o limite de cobrança precisa ser resolvido pelo dono da conta do provedor.",
  },
  quota: {
    retryable: false,
    mayHaveRun: false,
    cause: (p) => `a cota de uso da conta do ${p} acabou`,
    ownerNext:
      "Vale esperar a cota renovar ou trocar o plano da conta do provedor; se for outro provedor configurado, peça a imagem por ele.",
    agentNext:
      "Não repita agora: a cota acabou. Se o dono tiver outro provedor configurado, use --provider explícito (não há troca automática).",
  },
  rate_limit: {
    retryable: true,
    mayHaveRun: false,
    cause: (p) => `o ${p} recebeu pedidos demais em pouco tempo`,
    ownerNext: "É passageiro: peça de novo em alguns instantes.",
    agentNext: "Pode repetir uma vez depois de esperar (veja retryAfterSeconds quando existir); não repita em laço.",
  },
  model_not_found: {
    retryable: false,
    mayHaveRun: false,
    cause: (p) => `o modelo de imagem pedido não existe ou não está liberado para esta conta no ${p}`,
    ownerNext: "O problema é a configuração do modelo, não o seu pedido; avise quem cuida do Ravi.",
    agentNext:
      "Não repita com o mesmo modelo. Confira --model e a configuração de modelo de imagem (um id de outro provedor não vale aqui).",
  },
  invalid_input: {
    retryable: false,
    mayHaveRun: false,
    cause: (p) => `o ${p} recusou o pedido por parâmetro ou conteúdo inválido`,
    ownerNext: "Tente reformular o pedido (descrição, tamanho ou imagem de referência).",
    agentNext: "Não repita igual: ajuste o prompt, o tamanho ou a imagem de referência conforme a causa do provedor.",
  },
  auth: {
    retryable: false,
    mayHaveRun: false,
    cause: (p) => `o ${p} recusou o acesso da conta configurada`,
    ownerNext: "Avise quem cuida do Ravi: o acesso ao provedor de imagens precisa ser conferido.",
    agentNext: "Não repita: o acesso ao provedor precisa ser conferido pelo operador (não tente adivinhar a chave).",
  },
  unavailable: {
    retryable: true,
    mayHaveRun: true,
    cause: (p) => `o ${p} está indisponível ou a conexão caiu`,
    ownerNext: "Deve ser passageiro: peça de novo em alguns minutos.",
    agentNext:
      "Pode repetir uma vez depois de esperar; a imagem pode ter sido gerada e cobrada mesmo assim, então confira o artifact antes de repetir.",
  },
};

export class ImageProviderError extends Error {
  readonly kind: ImageErrorKind;
  readonly provider: ImageProvider;
  readonly retryable: boolean;
  readonly mayHaveRun: boolean;
  readonly status?: number;
  readonly retryAfterSeconds?: number;
  /** One sentence in Portuguese for the person who asked, no ids, labels or secrets. */
  readonly ownerMessage: string;
  /** Redacted provider text, bounded. For logs and agents only. */
  readonly providerMessage: string;

  constructor(input: {
    kind: ImageErrorKind;
    provider: ImageProvider;
    status?: number;
    retryAfterSeconds?: number;
    providerMessage: string;
    cause?: unknown;
  }) {
    const copy = COPY[input.kind];
    const label = PROVIDER_LABEL[input.provider];
    super(
      `Image provider error (${input.kind}, ${input.provider}${input.status ? `, HTTP ${input.status}` : ""}): ${input.providerMessage}`,
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = "ImageProviderError";
    this.kind = input.kind;
    this.provider = input.provider;
    this.retryable = copy.retryable;
    this.mayHaveRun = copy.mayHaveRun;
    if (input.status !== undefined) this.status = input.status;
    if (input.retryAfterSeconds !== undefined) this.retryAfterSeconds = input.retryAfterSeconds;
    this.providerMessage = input.providerMessage;
    this.ownerMessage = `Não consegui gerar a imagem: ${copy.cause(label)}. ${copy.ownerNext}`;
  }

  /** Facts for the agent: phase, cause, next step and whether the call may already have run. */
  agentSummary(): string {
    const copy = COPY[this.kind];
    const retry = this.retryable
      ? `sim${this.retryAfterSeconds ? `, depois de ~${this.retryAfterSeconds}s` : ""}`
      : "não";
    return [
      `fase: chamada ao provedor de imagem (${this.provider})`,
      `causa: ${this.kind}${this.status ? ` (HTTP ${this.status})` : ""}`,
      `repetir: ${retry}`,
      `pode já ter rodado: ${this.mayHaveRun ? "talvez" : "não"}`,
      `próximo passo: ${copy.agentNext}`,
    ].join("; ");
  }
}

interface Signals {
  status?: number;
  code?: string;
  text: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

function parseJsonBody(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    return asRecord(JSON.parse(trimmed));
  } catch (parseError) {
    // The body is free text that merely starts with "{": classify from the text itself.
    log.debug("Provider error body is not JSON", { error: errorDiagnostic(parseError) });
    return undefined;
  }
}

function readSignals(error: unknown): Signals {
  const record = asRecord(error);
  const rawMessage = error instanceof Error ? error.message : String(error ?? "");
  const body = parseJsonBody(rawMessage);
  const nested = asRecord(body?.error);
  const numeric = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isInteger(value) ? value : undefined;
  const status = numeric(record?.status) ?? numeric(record?.statusCode) ?? numeric(nested?.code);
  const codeValue =
    (typeof record?.code === "string" ? record.code : undefined) ??
    (typeof nested?.status === "string" ? (nested.status as string) : undefined) ??
    (typeof nested?.code === "string" ? (nested.code as string) : undefined);
  const nestedMessage = typeof nested?.message === "string" ? (nested.message as string) : "";
  return {
    ...(status !== undefined ? { status } : {}),
    ...(codeValue ? { code: codeValue } : {}),
    text: `${rawMessage} ${nestedMessage}`.toLowerCase(),
  };
}

function retryAfterSeconds(text: string): number | undefined {
  const match = /retry (?:in|after) (\d+(?:\.\d+)?)\s*s/.exec(text) ?? /try again in (\d+(?:\.\d+)?)\s*s/.exec(text);
  if (!match?.[1]) return undefined;
  const seconds = Math.ceil(Number(match[1]));
  return Number.isFinite(seconds) && seconds > 0 && seconds <= 3600 ? seconds : undefined;
}

const BILLING =
  /billing hard limit|billing_hard_limit|payment required|add a payment method|billing (?:account|is not|not (?:active|enabled))/;
const QUOTA = /exceeded your current quota|insufficient_quota|resource_exhausted/;
const NETWORK =
  /econnreset|etimedout|enotfound|econnrefused|eai_again|fetch failed|socket hang up|network error|timed out|timeout/;

function kindOf(signals: Signals): ImageErrorKind | undefined {
  const { status, code = "", text } = signals;
  const codeLower = code.toLowerCase();
  if (status === 402 || BILLING.test(text) || BILLING.test(codeLower)) return "billing";
  if (QUOTA.test(text) || QUOTA.test(codeLower)) {
    // OpenAI reports an exhausted balance as insufficient_quota: nothing to wait for.
    return "quota";
  }
  if (status === 429 || /rate limit|too many requests/.test(text)) return "rate_limit";
  if (
    status === 401 ||
    status === 403 ||
    /unauthenticated|permission_denied|invalid api key|incorrect api key/.test(`${text} ${codeLower}`)
  ) {
    return "auth";
  }
  if (
    status === 404 ||
    codeLower === "not_found" ||
    /model_not_found|is not found for api version|does not exist|not supported for generatecontent/.test(text)
  ) {
    return "model_not_found";
  }
  if (status === 400 || status === 422 || /invalid_argument|invalid_request_error/.test(`${text} ${codeLower}`)) {
    return "invalid_input";
  }
  if (
    (status !== undefined && (status >= 500 || status === 408)) ||
    /unavailable|overloaded/.test(`${text} ${codeLower}`) ||
    NETWORK.test(text)
  ) {
    return "unavailable";
  }
  return undefined;
}

/**
 * Classify a provider failure. Returns `undefined` when the error is not a
 * recognizable provider HTTP/network failure, so callers keep the original
 * error untouched.
 */
export function classifyImageProviderError(provider: ImageProvider, error: unknown): ImageProviderError | undefined {
  if (error instanceof ImageProviderError) return error;
  const record = asRecord(error);
  // Local filesystem errors carry a string errno code ("ENOENT") and no HTTP status.
  if (typeof record?.code === "string" && /^E[A-Z]+$/.test(record.code) && !NETWORK.test(record.code.toLowerCase())) {
    return undefined;
  }
  const signals = readSignals(error);
  const kind = kindOf(signals);
  if (!kind) return undefined;
  const raw = error instanceof Error ? error.message : String(error ?? "");
  const providerMessage = redactDiagnosticText(raw).replace(/\s+/g, " ").trim().slice(0, MAX_PROVIDER_TEXT);
  const wait = kind === "rate_limit" || kind === "unavailable" ? retryAfterSeconds(signals.text) : undefined;
  return new ImageProviderError({
    kind,
    provider,
    ...(signals.status !== undefined ? { status: signals.status } : {}),
    ...(wait !== undefined ? { retryAfterSeconds: wait } : {}),
    providerMessage,
    cause: error,
  });
}

/** Wrap a provider call so recognizable failures become typed errors. */
export async function withImageProviderErrors<T>(provider: ImageProvider, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw classifyImageProviderError(provider, error) ?? error;
  }
}

/** What the image command stores and sends when a generation fails. */
export interface ImageFailureDescription {
  /** Redacted technical message: safe for artifact metadata, events and logs. */
  message: string;
  /** Short line stored on the artifact. */
  summary: string;
  /** Text sent to the owner session: a sentence for the person plus facts for the agent. */
  ownerNotice: string;
  /** Typed facts, present only for classified provider failures. */
  details?: { kind: string; retryable: boolean; mayHaveRun: boolean; status?: number; retryAfterSeconds?: number };
}

export function describeImageFailure(error: unknown): ImageFailureDescription {
  if (error instanceof ImageProviderError) {
    return {
      message: error.message,
      summary: `Image generation failed (${error.kind}): ${error.ownerMessage}`,
      ownerNotice: `${error.ownerMessage} [agente: ${error.agentSummary()}]`,
      details: {
        kind: error.kind,
        retryable: error.retryable,
        mayHaveRun: error.mayHaveRun,
        ...(error.status !== undefined ? { status: error.status } : {}),
        ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      },
    };
  }
  const message = redactDiagnosticText(error instanceof Error ? error.message : String(error));
  return { message, summary: `Image generation failed: ${message}`, ownerNotice: message };
}
