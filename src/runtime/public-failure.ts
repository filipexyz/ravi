import { stripVTControlCharacters } from "node:util";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { classifyRuntimeCredentialFailure } from "./credential-classifier.js";
import { parseProviderResetTextEpochMs } from "./credential-reset-time.js";
import { isRuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import {
  isFixedPersonFailureSentence,
  PERSON_FAILURE_PREFIX,
  PERSON_FAILURE_SENTENCES,
  type PersonFailure,
  personFailureSentence,
} from "./person-failure-sentence.js";
import { isTransportFailureMessage } from "./transport-failure.js";

// What a person in the chat reads is Portuguese, a friendly reason and, when known, when the
// service comes back; never the provider's raw text (decision dec_51454dff79b149eda3ea514ba4483c12,
// 02/12/2026). The agent and the operator read the cause through operatorRuntimeFailureDetail.
const INTERNAL_RUNTIME_FAILURE_MESSAGE: string = PERSON_FAILURE_SENTENCES.internal;
export const PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE: string = PERSON_FAILURE_SENTENCES.providerUnavailable;
const PROVIDER_MODEL_UNAVAILABLE_MESSAGE: string = PERSON_FAILURE_SENTENCES.modelUnavailable;

// Managed credential pool rejections (runtime-request-builder) name internal
// credential labels and policy reasons. Operators keep the full text in logs
// and traces; chat only learns that no credential was usable.
const RUNTIME_CREDENTIAL_RESOLUTION_PATTERNS = [
  /\bNo managed runtime credential could be resolved\b/i,
  /\bRejected credentials:/i,
  /\bPool refused \d+ entr(?:y|ies)\b/i,
];

// Provider account, quota and availability failures (Claude SDK error frames
// surfaced by claude-provider as `Claude provider error (<code>)`) describe the
// operator's subscription, billing or organization state, not the user's request.
const PROVIDER_ACCOUNT_FAILURE_PATTERNS = [
  /^Claude provider error \((?:rate_limit|authentication_failed|oauth_org_not_allowed|account_on_hold|billing_error|overloaded|server_error|http_(?:401|402|403|429|5\d\d))\)/i,
  /\bout of extra usage\b/i,
  // OpenAI-compatible clients (pi with DeepSeek, OpenRouter, ...) prefix the
  // HTTP status: "402 Insufficient Balance", "429 Rate limit reached".
  /^(?:401|402|403|429|5\d\d)\s/,
  /\binsufficient (?:balance|credits|quota)\b/i,
  /\b(?:authentication_failed|oauth_org_not_allowed|account_on_hold|billing_error)\b/i,
  /\b(?:invalid|expired|revoked)\s+(?:api[ _-]?key|oauth token|credentials?)\b/i,
];

// A 403 that names the model or region is request-scoped (credential-classifier
// `inferPermissionScope`), so credential failover will not fix it and "try again
// later" would be misleading. The operator has to change the model or credential.
const PROVIDER_REQUEST_SCOPED_DENIAL_PATTERN = /^Claude provider error \(http_403\)/i;
const PROVIDER_REQUEST_SCOPED_DENIAL_DETAIL_PATTERN = /\b(?:models?|regions?)\b/i;

const INTERNAL_ERROR_PATTERNS = [
  /\b(?:ENOENT|EACCES|EPERM|ENOTDIR|EISDIR|EMFILE|ENFILE|scandir|ERR_[A-Z0-9_]+)\b/i,
  // Local SQLite storage failures (bun:sqlite `SQLiteError`, SQLITE_* codes,
  // "out of memory", lock/disk/corruption messages) are operator problems and
  // are never actionable in chat.
  /\bSQLiteError\b/i,
  /\bSQLITE_[A-Z][A-Z0-9_]*\b/,
  /\bout of memory\b/i,
  /\b(?:database (?:is locked|table is locked|or disk is full|disk image is malformed)|disk I\/O error|unable to open database file|no such (?:table|column)|(?:UNIQUE|NOT NULL|CHECK|FOREIGN KEY) constraint failed)\b/i,
  /\b(?:Type|Reference|Range|Syntax|Aggregate|URI|Eval|Internal|Invariant|Assertion)Error(?:\s+\[[^\]]+\])?:/i,
  /^(?:Cannot (?:read|set) properties of (?:undefined|null)|Cannot access [A-Za-z_$][\w$]* before initialization|(?:[A-Za-z_$][\w$]*|\([^)]+\)) is not (?:defined|a function)|Maximum call stack size exceeded|Cannot find (?:module|package)|Unexpected token|Invalid or unexpected token|require\(\) of ES Module|Cannot use import statement)\b/i,
  /\bfile:\/\/[^\s'"`]+/i,
  /['"`](?:~\/|[A-Za-z]:[\\/]|\\\\|\/(?!(?:docs?|v\d+|api|oauth|auth)(?:\/|$)))[^'"`\r\n]+['"`]/i,
  /\b(?:path|cwd|directory|file)\s*(?:[=:]\s*|\s+)(?:~\/|[A-Za-z]:[\\/]|\\\\|\/(?!(?:docs?|v\d+|api|oauth|auth)(?:\/|$)|\/))\S+/i,
  /(?:^|[\s"=:(])(?:~\/[^\s'"`]+|[A-Za-z]:[\\/][^\s'"`]+|\\\\[^\\\s'"`]+\\[^\s'"`]+|\/(?:Users|home|private|tmp|var|opt|etc|Applications|Volumes|workspace|root|srv|usr|mnt|data|app|code|Library|nix|run|System|builds)(?:\/[^\s'"`]*)?(?=$|[\s'"`),:;.]))/i,
  /\bInternal plugins?\b/i,
  /\b(?:sk-[A-Za-z0-9_-]{8,}|gh[oprsu]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|Bearer\s+\S+)/i,
  /(?:^|[\s'"?&])(?:(?:[A-Z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|CLIENTSECRET|ACCESSTOKEN|REFRESHTOKEN|SESSIONTOKEN|SECRETACCESSKEY)(?:[_-][A-Z0-9]+)*)\s*[=:]\s*[^\s&'"]+/i,
  /["'](?:(?:[A-Z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|API[_-]?KEY|ACCESS[_-]?KEY|AUTH|CLIENTSECRET|ACCESSTOKEN|REFRESHTOKEN|SESSIONTOKEN|SECRETACCESSKEY)(?:[_-][A-Z0-9]+)*)["']\s*:\s*["'][^"']+["']/i,
  /\b(?:Proxy-)?Authorization\s*:\s*Basic\s+\S+/i,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:[^@\s/]+@/i,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis):\/\/\S+/i,
];

// Native runtime diagnostics: tracing log lines (`<ts> WARN crate::module: ...`),
// Rust module paths, Codex thread-store failures and process exits without a
// terminal event. They belong to logs and traces; chat gets the generic message.
const NATIVE_DIAGNOSTIC_PATTERNS = [
  /^(?:\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\s+)?(?:TRACE|DEBUG|INFO|WARN|WARNING|ERROR)\s+[A-Za-z_][\w]*(?:::[\w]+)*\s*:/,
  /\b[A-Za-z_][A-Za-z0-9_]*(?:::[A-Za-z_][A-Za-z0-9_]*)+/,
  /\bthread-store internal error\b/i,
  /^Codex (?:CLI|app-server) (?:exited|connection closed)\b/i,
  /^codex websocket (?:error|closed)\b/i,
];

// A leading notice marker (this module's own prefix, or the English "Error:" of older releases).
const LEADING_NOTICE_PREFIX = /^(?:(?:\u26A0\uFE0F?|Error:)\s*)+/i;

// Limits the provider wrote in its own words; the credential classifier types the rest.
const USAGE_LIMIT_TEXT = /\b(?:usage|weekly|daily|monthly|session) limit\b|\bout of extra usage\b/i;
const RATE_LIMIT_TEXT = /\brate[ _-]?limit/i;
const MODEL_MISSING_TEXT = /\bmodel_not_found\b|\bunknown model\b|\bmodel (?:not found|does not exist)\b/i;
const ACCESS_REFUSED_TEXT =
  /\b(?:invalid|expired|revoked)\s+(?:api[ _-]?key|oauth token|credentials?)\b|\bAuthenticationError\b|\b(?:sign|log) ?in again\b/i;
const PERMISSION_TEXT = /\bPermissionError\b/;
const MODEL_OR_REGION_TEXT = /\b(?:models?|regions?)\b/i;
const ACCOUNT_ON_HOLD_TEXT = /\b(?:account[ _]on[ _]hold|on hold)\b/i;
// RuntimeProviderUnavailableError (provider-unavailable.ts): the provider CLI is missing or not executable.
const RUNTIME_MISSING_TEXT = /\bruntime (?:is not installed|cannot be executed) on this host\b/i;

// Text that carries a model provider's signature: its name, its error envelope ("provider error (...)",
// "API Error", one of the providers' own error types) or its API path. An unclassified failure carrying
// it reads as the AI service's problem; anything else is Ravi's own (`internal`). Words and codes that
// Ravi's own errors use too ("provider", "account", "organization", `usage_error`, `safe_error`) are
// not a signature on their own.
const PROVIDER_TEXT_SIGNAL =
  /\b(?:anthropic|openai|claude|codex|gemini|deepseek|openrouter|xai|grok)\b|\bprovider error\b|\bAPI Error\b|\b(?:api|overloaded|rate_limit|authentication|invalid_request|permission|not_found|billing|server|timeout|api_connection)_error\b|\brequest_too_large\b|\/v1\//i;

/** Whether a failure text carries a model provider's signature (see PROVIDER_TEXT_SIGNAL). */
export function hasProviderTextSignature(text: string): boolean {
  return PROVIDER_TEXT_SIGNAL.test(text);
}

// Whole reason phrases proxies and gateways write in lowercase after the status ("503 upstream connect
// error", "502 bad gateway"); a capitalized phrase or a JSON body is read as a status on its own. A
// single common word ("not found", "upstream") is not enough: "404 not found in registry" is text.
const LOWERCASE_STATUS_PHRASE =
  /(?:bad gateway|bad request|service unavailable|gateway time-?out|upstream connect error|upstream request timeout|too many requests|internal server error|request time-?out|unprocessable entity)\b/;
// Ordinary words that are also reason phrases count only as the whole reason: at the end of the text or of
// its line, or before a separator, a JSON body or " - " ("401 unauthorized", "403 forbidden: scope",
// "401 unauthorized\n    at ...", "401 unauthorized {...}"), never inside a sentence ("403 forbidden words in
// text") or a hyphenated word ("403 forbidden-by-policy").
const LOWERCASE_STATUS_WORD =
  /(?:unauthorized|forbidden|overloaded|payment required)(?=[ \t]*(?:$|[\r\n{:.,;!()[\]])|[ \t]+-\s)/;
const LEADING_STATUS_REASON = new RegExp(
  `^(?:[A-Z{]|status code\\b|${LOWERCASE_STATUS_PHRASE.source}|${LOWERCASE_STATUS_WORD.source})`,
);

/**
 * Provider SDKs put the HTTP status in the message: OpenAI-compatible clients (pi) as
 * "402 Insufficient Balance" or "429 status code (no body)", Anthropic's as "529 {...}",
 * claude-provider as "(http_402)", proxies as "503 upstream connect error". A leading number
 * followed by ordinary text ("404 arquivos processados") is not a status.
 */
export function providerFailureStatus(text: string): number | undefined {
  const leading = /^(?:Error:\s*)?([45]\d\d)\s+(.*)$/s.exec(text);
  if (leading && LEADING_STATUS_REASON.test(leading[2]!)) return Number(leading[1]);
  const match = /\bhttp_([45]\d\d)\b/i.exec(text) ?? /\b(?:HTTP|status(?: code)?)[\s:=]+([45]\d\d)\b/i.exec(text);
  return match ? Number(match[1]) : undefined;
}

/**
 * The reason a person reads for a provider failure written as text, with the reset time the
 * provider gave when there is one; `null` when the text is not a recognizable provider failure.
 * Shared by the chat sentence below and the channel-backend safe error (runtime-events).
 */
export function classifyPersonFailureText(detail: string, now = Date.now()): PersonFailure | null {
  const httpStatus = providerFailureStatus(detail);
  const providerCode = /provider error \(([a-z0-9_]+)\)/i.exec(detail)?.[1];
  // Only the failure class is used; the text does not say which provider wrote it.
  const signal = classifyRuntimeCredentialFailure({
    runtimeProvider: "claude",
    message: detail,
    now,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(providerCode ? { providerCode } : {}),
  });
  const resetAt =
    signal.resetAt ?? (USAGE_LIMIT_TEXT.test(detail) ? parseProviderResetTextEpochMs(detail, now) : undefined);
  const usageLimit = (): PersonFailure => ({
    reason: "usage_limit",
    ...(resetAt !== undefined ? { retryAt: resetAt } : {}),
  });
  switch (signal.kind) {
    case "quota_exhausted":
      return usageLimit();
    case "rate_limited":
      // A limit with a reset time, or one the provider calls a usage limit, is a usage window.
      if (resetAt !== undefined || USAGE_LIMIT_TEXT.test(detail)) return usageLimit();
      return { reason: "rate_limited", ...(signal.retryAfterMs ? { retryAt: now + signal.retryAfterMs } : {}) };
    case "billing_blocked":
      return { reason: ACCOUNT_ON_HOLD_TEXT.test(detail) ? "account_problem" : "no_credit" };
    case "auth_invalid":
      return { reason: "access_blocked" };
    case "permission_denied":
      return { reason: signal.scope === "request" ? "model_unavailable" : "access_blocked" };
    case "provider_overloaded":
    case "network_transient":
      return { reason: "provider_unavailable" };
    case "context_limit":
    case "invalid_request":
      return { reason: MODEL_MISSING_TEXT.test(detail) ? "model_unavailable" : "invalid_request" };
    default:
      if (MODEL_MISSING_TEXT.test(detail)) return { reason: "model_unavailable" };
      if (USAGE_LIMIT_TEXT.test(detail)) return usageLimit();
      if (RATE_LIMIT_TEXT.test(detail)) return { reason: "rate_limited" };
      if (ACCESS_REFUSED_TEXT.test(detail)) return { reason: "access_blocked" };
      if (PERMISSION_TEXT.test(detail))
        return { reason: MODEL_OR_REGION_TEXT.test(detail) ? "model_unavailable" : "access_blocked" };
      return null;
  }
}

/**
 * The pool's refusal written as text ("Rejected credentials: <id>: status:exhausted; ..."), for a
 * path that only has the text. A credential that comes back by itself is what the person waits for,
 * so it decides even next to credentials that need a person: any cooldown reads as a rate limit
 * (the soonest to free up), else any exhausted credential as a usage limit. Only refused sign-ins
 * read as blocked access; anything else, no access.
 */
export function classifyCredentialResolutionFailureText(detail: string): PersonFailure {
  const reasons = [...detail.matchAll(/:\s*((?:status:)?[a-z_]+(?::[A-Za-z0-9_.*[\]-]+)*)\s*(?=[;,.]|$)/g)].map(
    (match) => match[1]!,
  );
  const failed = reasons.filter((reason) => !/_not_allowed$|^model_denied$|^upstream_mismatch$|_lease$/.test(reason));
  const relevant = failed.length > 0 ? failed : reasons;
  if (relevant.some((reason) => reason === "status:cooldown" || reason === "cooldown"))
    return { reason: "rate_limited" };
  if (relevant.some((reason) => reason === "status:exhausted")) return { reason: "usage_limit" };
  if (
    relevant.length > 0 &&
    relevant.every((reason) => /^(?:status:(?:needs_reauth|invalid|disabled)|disabled)$/.test(reason))
  )
    return { reason: "access_blocked" };
  return { reason: "access_unavailable" };
}

export function isRuntimeCredentialResolutionFailure(detail: string): boolean {
  return RUNTIME_CREDENTIAL_RESOLUTION_PATTERNS.some((pattern) => pattern.test(detail));
}

export function publicRuntimeFailureDetail(error: unknown, now = Date.now()): string {
  // The pool's outage (kind and next reset) is computed without labels, so the chat learns why
  // and when, never which credential.
  if (isRuntimeCredentialUnavailableError(error)) return error.publicMessage;
  const raw = runtimeFailureText(error);
  if (raw === null) {
    return INTERNAL_RUNTIME_FAILURE_MESSAGE;
  }

  const text = stripControlCharacters(raw);
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);
  const detail = (firstLine ?? text.trim()).replace(LEADING_NOTICE_PREFIX, "").trim();

  // Already a sentence for a person (a turn that stopped after tools, a capacity notice, ...).
  if (isFixedPersonFailureSentence(detail)) return detail;

  if (isRuntimeCredentialResolutionFailure(detail)) {
    return personFailureSentence(classifyCredentialResolutionFailureText(detail), now);
  }

  if (RUNTIME_MISSING_TEXT.test(detail)) return PERSON_FAILURE_SENTENCES.runtimeUnavailable;

  if (
    !detail ||
    INTERNAL_ERROR_PATTERNS.some((pattern) => pattern.test(detail)) ||
    NATIVE_DIAGNOSTIC_PATTERNS.some((pattern) => pattern.test(detail))
  ) {
    return INTERNAL_RUNTIME_FAILURE_MESSAGE;
  }

  if (
    PROVIDER_REQUEST_SCOPED_DENIAL_PATTERN.test(detail) &&
    PROVIDER_REQUEST_SCOPED_DENIAL_DETAIL_PATTERN.test(detail)
  ) {
    return PROVIDER_MODEL_UNAVAILABLE_MESSAGE;
  }

  const providerFailure = classifyPersonFailureText(detail, now);
  if (providerFailure) return personFailureSentence(providerFailure, now);

  if (PROVIDER_ACCOUNT_FAILURE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE;
  }

  // Provider transport drops ("Connection error.", ECONNRESET, socket hang up, ...) die before
  // the provider answers; they read as the service being down for a moment.
  if (isTransportFailureMessage(detail)) {
    return PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE;
  }

  // Anything else is the provider's or the runtime's own text: internal detail a person cannot
  // act on. The agent and the operator read it in full (operatorRuntimeFailureDetail). Text that
  // names a provider is the AI service's problem; the rest is Ravi's own error.
  return providerFailureStatus(detail) !== undefined || hasProviderTextSignature(detail)
    ? PERSON_FAILURE_SENTENCES.unknown
    : INTERNAL_RUNTIME_FAILURE_MESSAGE;
}

const MAX_OPERATOR_FAILURE_DETAIL = 600;

/**
 * The failure as the agent and the operator read it: the real cause chain on one line, with
 * secrets removed by the shared diagnostic redactor and nothing replaced by a chat sentence.
 * Credential labels, pool reasons, provider text and paths stay: the agent and the operator act
 * on them. People in the chat read {@link publicRuntimeFailureDetail} instead
 * (spec quality/error-contract: "Agent and operator see the whole cause").
 */
export function operatorRuntimeFailureDetail(error: unknown): string {
  const oneLine = stripControlCharacters(errorDiagnostic(error).cause)
    .replace(/\s*\n\s*Caused by:\s*/g, "; caused by: ")
    .replace(/\s+/g, " ")
    .trim();
  return oneLine.length > MAX_OPERATOR_FAILURE_DETAIL
    ? `${oneLine.slice(0, MAX_OPERATOR_FAILURE_DETAIL)} [truncated]`
    : oneLine;
}

export const PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE: string = PERSON_FAILURE_SENTENCES.endedAfterTools;

export const PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE: string = PERSON_FAILURE_SENTENCES.endedWithOpenTools;

/**
 * What the operator alone reads under the sentence, when the chat is their own direct chat or the
 * terminal: the cause (operatorRuntimeFailureDetail) and where to find the turn. A person anywhere
 * else, including the owner in a group, reads the sentence only (spec quality/error-contract).
 */
export interface OperatorFailureNote {
  cause: string;
  /** The trace turn id, for `ravi sessions trace`. */
  reference?: string;
}

export function formatUserFacingTurnFailure(error: unknown, now = Date.now(), operator?: OperatorFailureNote): string {
  return appendOperatorFailureNote(`${PERSON_FAILURE_PREFIX}${publicRuntimeFailureDetail(error, now)}`, operator);
}

/** A person-facing notice with the operator's note (cause, then turn) under it, when there is one. */
export function appendOperatorFailureNote(notice: string, operator?: OperatorFailureNote): string {
  if (!operator?.cause) return notice;
  const lines = [notice, `Causa: ${operator.cause}`];
  if (operator.reference) lines.push(`Turno: ${operator.reference}`);
  return lines.join("\n");
}

/**
 * True when a chat text is exactly the mapped provider-transport line produced
 * by {@link formatUserFacingTurnFailure} for a transport failure. Callers use
 * this to coalesce duplicate deliveries of the same failure notice; arbitrary
 * chat text never matches.
 */
export function isProviderUnavailableChatText(text: string): boolean {
  const normalized = stripControlCharacters(text).trim().replace(LEADING_NOTICE_PREFIX, "").trim();
  return normalized === PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE;
}

export function isOpenToolsTurnFailure(error: unknown): boolean {
  return publicRuntimeFailureDetail(error) === PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE;
}

/**
 * Recoverable open-tools / interrupt-class failures belong on the existing
 * `suppressedRecoverable` path: no chat `Error:`, stash pending inbound, and
 * restart the session. Fatal (`recoverable: false`) stays user-visible.
 */
export function isRecoverableOpenToolsOrInterruptFailure(input: {
  error: unknown;
  recoverable?: boolean;
  interrupted?: boolean;
  internalAbortReason?: string | null;
}): boolean {
  if (input.recoverable === false) {
    return false;
  }
  return isOpenToolsTurnFailure(input.error) || Boolean(input.interrupted) || Boolean(input.internalAbortReason);
}

/**
 * Classic WhatsApp/omni chat delivery policy for `turn.failed`.
 * Recoverable open-tools / interrupt-class failures must not emit a
 * user-facing `Error: …` line. The host folds those into
 * `suppressedRecoverable` so this is defense in depth at the emit site.
 */
export function shouldEmitUserFacingTurnFailure(input: {
  error: unknown;
  recoverable?: boolean;
  suppressedRecoverable?: boolean;
  interrupted?: boolean;
  internalAbortReason?: string | null;
}): boolean {
  if (input.suppressedRecoverable) {
    return false;
  }
  return !isRecoverableOpenToolsOrInterruptFailure(input);
}

/**
 * Removes ANSI escapes, C0/C1 control characters (except tab and newline) and
 * bidi formatting characters, which could reorder or spoof visible text.
 */
export function stripControlCharacters(text: string): string {
  return stripVTControlCharacters(text).replace(
    /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g,
    "",
  );
}

function runtimeFailureText(error: unknown): string | null {
  if (typeof error === "string") {
    return error;
  }
  if (error instanceof Error) {
    return error.name && error.name !== "Error" ? `${error.name}: ${error.message}` : error.message;
  }
  return null;
}
