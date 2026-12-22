import type {
  RuntimeCredentialFailureConfidence,
  RuntimeCredentialFailureKind,
  RuntimeCredentialFailureScope,
  RuntimeCredentialFailureSignal,
  RuntimeCredentialLimitDimension,
  RuntimeCredentialLimitPressure,
} from "./credential-types.js";
import { normalizeProviderResetEpochMs, parseProviderResetTextEpochMs } from "./credential-reset-time.js";
import { isRuntimeProviderLoginStub } from "./provider-login-stub.js";
import type { RuntimeProviderId } from "./types.js";

export interface RuntimeCredentialClassifierInput {
  runtimeProvider: RuntimeProviderId;
  upstreamProvider?: string;
  model?: string;
  credentialId?: string;
  httpStatus?: number;
  providerCode?: string;
  providerType?: string;
  message?: string;
  headers?: Record<string, string | number | undefined>;
  requestId?: string;
  source?: RuntimeCredentialFailureSignal["source"];
  /**
   * Provider-reported reset of the limit that failed this attempt, from a
   * structured provider event (Claude `rate_limit_event.resetsAt`). Epoch
   * seconds or milliseconds; normalized here.
   */
  resetAt?: number;
  /** Provider name of the limit window that failed (Claude `rateLimitType`). */
  limitType?: string;
  /** Clock for parsing reset times written in the provider notice. */
  now?: number;
}

const REQUEST_LIMIT_HEADERS = ["x-ratelimit-limit-requests", "anthropic-ratelimit-requests-limit"];
const REQUEST_REMAINING_HEADERS = ["x-ratelimit-remaining-requests", "anthropic-ratelimit-requests-remaining"];
const TOKEN_LIMIT_HEADERS = [
  "x-ratelimit-limit-tokens",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-output-tokens-limit",
];
const TOKEN_REMAINING_HEADERS = [
  "x-ratelimit-remaining-tokens",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-output-tokens-remaining",
];

const PROVIDER_CAPACITY_CODES = new Set([
  "overloaded",
  "overloaded_error",
  "server_overloaded",
  "serveroverloaded",
  "model_capacity_exceeded",
  "capacity_exceeded",
  "flex_unavailable",
  "flexunavailable",
]);
const TRANSIENT_RATE_LIMIT_CODES = new Set([
  "rate_limit",
  "rate_limit_error",
  "rate_limit_exceeded",
  "ratelimitexceeded",
]);

/** Only structural admission failures authorize provider-capacity retries. */
export function isRuntimeProviderCapacityFailure(signal: RuntimeCredentialFailureSignal): boolean {
  if (signal.kind !== "provider_overloaded" && signal.kind !== "rate_limited") return false;
  if (
    signal.httpStatus !== undefined &&
    signal.httpStatus >= 400 &&
    signal.httpStatus < 500 &&
    signal.httpStatus !== 429
  )
    return false;
  return (
    signal.httpStatus === 429 ||
    signal.httpStatus === 503 ||
    signal.httpStatus === 529 ||
    [signal.providerCode, signal.providerType].some((value) => {
      const token = normalizeToken(value);
      return token !== undefined && (PROVIDER_CAPACITY_CODES.has(token) || TRANSIENT_RATE_LIMIT_CODES.has(token));
    })
  );
}

export function classifyRuntimeCredentialFailure(
  input: RuntimeCredentialClassifierInput,
): RuntimeCredentialFailureSignal {
  const headers = normalizeHeaders(input.headers);
  const status = input.httpStatus;
  const providerCode = normalizeToken(input.providerCode);
  const providerType = normalizeToken(input.providerType);
  const message = input.message?.trim();
  const text = `${providerCode ?? ""} ${providerType ?? ""} ${message ?? ""}`.toLowerCase();
  const retryAfterMs = parseRetryAfterMs(headers["retry-after"]);
  const classified = classifyKind({
    status,
    providerCode,
    providerType,
    text,
    provider: input.runtimeProvider,
    rejectedWindow: input.limitType,
    message,
  });
  // Reset evidence, strongest first: the provider's structured limit event,
  // response headers, then the reset time written in the provider notice. The
  // notice is read only for limit failures, so an unrelated error that happens
  // to mention a time never sets a cooldown.
  const isLimitFailure = classified.kind === "quota_exhausted" || classified.kind === "rate_limited";
  const eventResetAt = isLimitFailure ? normalizeProviderResetEpochMs(input.resetAt) : undefined;
  const resetAt =
    eventResetAt ??
    parseResetAt(headers) ??
    (isLimitFailure ? parseProviderResetTextEpochMs(message, input.now ?? Date.now()) : undefined);
  const limitDimensions = extractLimitDimensions(headers);
  const limitType = input.limitType?.trim();
  if (isLimitFailure && limitType && eventResetAt !== undefined) {
    limitDimensions.push({ name: limitType, remaining: 0, resetAt: eventResetAt });
  }
  const rawHeaders = redactHeaders(headers);

  return {
    kind: classified.kind,
    confidence: classified.confidence,
    runtimeProvider: input.runtimeProvider,
    ...(input.upstreamProvider ? { upstreamProvider: input.upstreamProvider } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.credentialId ? { credentialId: input.credentialId } : {}),
    ...(status ? { httpStatus: status } : {}),
    ...(input.providerCode ? { providerCode: input.providerCode } : {}),
    ...(input.providerType ? { providerType: input.providerType } : {}),
    ...(message ? { message: redactSecretLikeText(message) } : {}),
    ...(retryAfterMs ? { retryAfterMs } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...((input.requestId ?? headers["x-request-id"] ?? headers["request-id"])
      ? { requestId: String(input.requestId ?? headers["x-request-id"] ?? headers["request-id"]) }
      : {}),
    ...(Object.keys(rawHeaders).length > 0 ? { rawHeaders } : {}),
    scope: classified.scope,
    retryableByCredential: isRetryableByCredential(classified.kind, classified.scope),
    source: input.source ?? (status ? "http" : "heuristic"),
    ...(limitDimensions.length > 0 ? { limitDimensions } : {}),
  };
}

export function evaluateCredentialLimitPressure(
  signal: Pick<RuntimeCredentialFailureSignal, "limitDimensions">,
  thresholdRatio = 0.1,
): RuntimeCredentialLimitPressure {
  const dimensions = signal.limitDimensions ?? [];
  let minRemainingRatio: number | undefined;
  let exhausted = false;

  for (const dimension of dimensions) {
    if (typeof dimension.remaining === "number" && dimension.remaining <= 0) {
      exhausted = true;
    }
    if (
      typeof dimension.remaining === "number" &&
      typeof dimension.limit === "number" &&
      Number.isFinite(dimension.limit) &&
      dimension.limit > 0
    ) {
      const ratio = dimension.remaining / dimension.limit;
      minRemainingRatio = minRemainingRatio === undefined ? ratio : Math.min(minRemainingRatio, ratio);
    }
  }

  return {
    nearLimit: exhausted || (minRemainingRatio !== undefined && minRemainingRatio <= thresholdRatio),
    exhausted,
    ...(minRemainingRatio !== undefined ? { minRemainingRatio } : {}),
    dimensions,
  };
}

function classifyKind(input: {
  status?: number;
  providerCode?: string;
  providerType?: string;
  text: string;
  provider?: RuntimeProviderId;
  rejectedWindow?: string;
  message?: string;
}): {
  kind: RuntimeCredentialFailureKind;
  confidence: RuntimeCredentialFailureConfidence;
  scope: RuntimeCredentialFailureScope;
} {
  const text = input.text;
  const code = input.providerCode;
  const type = input.providerType;

  if (text.includes("model-broker") || text.includes("local forwarder")) {
    return { kind: "auth_invalid", confidence: "high", scope: "credential" };
  }

  if (
    input.status === 401 ||
    code === "authentication_error" ||
    type === "authentication_error" ||
    // Claude Agent SDK `SDKAssistantMessageError` code.
    code === "authentication_failed" ||
    isRuntimeProviderLoginStub(text, { provider: input.provider })
  ) {
    return { kind: "auth_invalid", confidence: "high", scope: "credential" };
  }
  if (
    input.status === 402 ||
    code === "billing_error" ||
    type === "billing_error" ||
    code === "account_on_hold" ||
    text.includes("insufficient credits") ||
    text.includes("insufficient balance")
  ) {
    return { kind: "billing_blocked", confidence: "high", scope: "account" };
  }
  // An SDK rejection for a subscription window is not a short capacity spike.
  // Only match the provider notice itself, not quoted examples in diagnostics.
  if (
    input.provider === "claude" &&
    (input.status === undefined || input.status === 429) &&
    (!code || TRANSIENT_RATE_LIMIT_CODES.has(code)) &&
    !text.includes("shared capacity") &&
    (input.rejectedWindow === "five_hour" ||
      input.rejectedWindow === "seven_day" ||
      input.rejectedWindow === "seven_day_opus" ||
      input.rejectedWindow === "seven_day_sonnet" ||
      /^(?:Claude provider error \((?:rate_limit(?:_error)?|http_429)\):\s*)?you['’]ve hit your 5-hour limit(?:\s*·\s*resets?\b|$)/i.test(
        input.message ?? "",
      ))
  ) {
    return { kind: "quota_exhausted", confidence: "high", scope: "account" };
  }
  if ((input.status === 429 || (code && TRANSIENT_RATE_LIMIT_CODES.has(code))) && text.includes("shared capacity")) {
    return { kind: "rate_limited", confidence: "high", scope: "provider" };
  }
  if (
    code === "insufficient_quota" ||
    code === "quota_exhausted" ||
    code === "usagelimitexceeded" ||
    (input.provider === "claude" && /\byou['’]ve hit your weekly limit\b/.test(text))
  ) {
    return { kind: "quota_exhausted", confidence: "high", scope: "account" };
  }
  if (
    input.status === 429 ||
    (code !== undefined && TRANSIENT_RATE_LIMIT_CODES.has(code)) ||
    (type !== undefined && TRANSIENT_RATE_LIMIT_CODES.has(type)) ||
    text.includes("out of extra usage")
  ) {
    if (text.includes("quota") || text.includes("monthly") || text.includes("exceeded your current quota")) {
      return { kind: "quota_exhausted", confidence: "high", scope: "account" };
    }
    return { kind: "rate_limited", confidence: "high", scope: inferLimitScope(text) };
  }
  if (code === "oauth_org_not_allowed") {
    return { kind: "permission_denied", confidence: "high", scope: "organization" };
  }
  if (input.status === 403 || code === "permission_error" || type === "permission_error") {
    return { kind: "permission_denied", confidence: "medium", scope: inferPermissionScope(text) };
  }
  if (
    input.status === 529 ||
    input.status === 503 ||
    (code !== undefined && PROVIDER_CAPACITY_CODES.has(code)) ||
    (type !== undefined && PROVIDER_CAPACITY_CODES.has(type))
  ) {
    return { kind: "provider_overloaded", confidence: "high", scope: "provider" };
  }
  if (input.status && input.status >= 500) {
    return { kind: "network_transient", confidence: "medium", scope: "provider" };
  }
  if (
    text.includes("context length") ||
    text.includes("context_limit") ||
    text.includes("maximum context") ||
    text.includes("context window") ||
    text.includes("ran out of room") ||
    text.includes("prompt is too long") ||
    text.includes("too many tokens")
  ) {
    return { kind: "context_limit", confidence: "medium", scope: "request" };
  }
  if (input.status === 400 || text.includes("invalid request")) {
    return { kind: "invalid_request", confidence: "medium", scope: "request" };
  }

  return { kind: "unknown", confidence: "low", scope: "unknown" };
}

/** The host and the credential store must agree before a peer can retire a session. */
export function isAccountWindow(signal: RuntimeCredentialFailureSignal): boolean {
  return (
    signal.confidence === "high" &&
    (signal.scope === "account" || signal.scope === "credential") &&
    (signal.kind === "quota_exhausted" || (signal.kind === "rate_limited" && signal.resetAt !== undefined))
  );
}

function isRetryableByCredential(kind: RuntimeCredentialFailureKind, scope: RuntimeCredentialFailureScope): boolean {
  if (kind === "rate_limited" || kind === "quota_exhausted" || kind === "billing_blocked" || kind === "auth_invalid") {
    return scope !== "request" && scope !== "provider";
  }
  if (kind === "permission_denied") {
    return scope === "credential" || scope === "account" || scope === "project" || scope === "organization";
  }
  return false;
}

function inferLimitScope(text: string): RuntimeCredentialFailureScope {
  if (text.includes("project")) return "project";
  if (text.includes("organization") || text.includes("org")) return "organization";
  if (text.includes("model")) return "model";
  if (text.includes("shared capacity") || text.includes("overloaded")) return "provider";
  if (text.includes("account") || text.includes("billing") || text.includes("credit")) return "account";
  return "unknown";
}

function inferPermissionScope(text: string): RuntimeCredentialFailureScope {
  if (text.includes("model") || text.includes("region") || text.includes("safety")) return "request";
  if (text.includes("project")) return "project";
  if (text.includes("organization") || text.includes("org")) return "organization";
  if (text.includes("account") || text.includes("entitlement")) return "account";
  return "unknown";
}

function normalizeHeaders(headers: RuntimeCredentialClassifierInput["headers"]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue;
    out[key.toLowerCase()] = String(value);
  }
  return out;
}

function redactHeaders(headers: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = isSensitiveHeader(key) ? "[redacted]" : redactSecretLikeText(value);
  }
  return out;
}

function isSensitiveHeader(key: string): boolean {
  return new Set([
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "api-key",
    "anthropic-api-key",
    "openai-api-key",
  ]).has(key.toLowerCase());
}

function normalizeToken(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized || undefined;
}

function parseRetryAfterMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  const timestamp = Date.parse(value);
  if (Number.isFinite(timestamp)) return Math.max(0, timestamp - Date.now());
  return undefined;
}

function parseResetAt(headers: Record<string, string>): number | undefined {
  for (const key of [
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset-tokens",
    "anthropic-ratelimit-requests-reset",
    "anthropic-ratelimit-tokens-reset",
  ]) {
    const parsed = parseHeaderReset(headers[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function parseHeaderReset(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    if (numeric > 1_000_000_000_000) return Math.round(numeric);
    if (numeric > 1_000_000_000) return Math.round(numeric * 1000);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function extractLimitDimensions(headers: Record<string, string>): RuntimeCredentialLimitDimension[] {
  const dimensions: RuntimeCredentialLimitDimension[] = [];
  const requestDimension = extractDimension("requests", headers, REQUEST_LIMIT_HEADERS, REQUEST_REMAINING_HEADERS);
  if (requestDimension) dimensions.push(requestDimension);
  const tokenDimension = extractDimension("tokens", headers, TOKEN_LIMIT_HEADERS, TOKEN_REMAINING_HEADERS);
  if (tokenDimension) dimensions.push(tokenDimension);
  return dimensions;
}

function extractDimension(
  name: string,
  headers: Record<string, string>,
  limitKeys: string[],
  remainingKeys: string[],
): RuntimeCredentialLimitDimension | null {
  const limit = firstNumber(headers, limitKeys);
  const remaining = firstNumber(headers, remainingKeys);
  if (limit === undefined && remaining === undefined) return null;
  return {
    name,
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(parseResetAt(headers) !== undefined ? { resetAt: parseResetAt(headers) } : {}),
  };
}

function firstNumber(headers: Record<string, string>, keys: string[]): number | undefined {
  for (const key of keys) {
    const parsed = Number(headers[key]);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function redactSecretLikeText(value: string): string {
  return value
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, "[redacted-secret]")
    .replace(/\b([A-Za-z0-9_-]{24,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,})\b/g, "[redacted-token]");
}
