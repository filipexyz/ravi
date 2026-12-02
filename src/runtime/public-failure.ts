import { stripVTControlCharacters } from "node:util";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { isRuntimeCredentialUnavailableError } from "./credential-unavailable.js";
import { isTransportFailureMessage } from "./transport-failure.js";

const MAX_TURN_FAILURE_RESPONSE = 320;
const INTERNAL_RUNTIME_FAILURE_MESSAGE =
  "The agent could not complete this request because of an internal runtime error. Please try again.";
const RUNTIME_CREDENTIAL_UNAVAILABLE_MESSAGE =
  "The agent could not start because no model credential is available for it. Please contact the operator.";
export const PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE = "The agent is temporarily unavailable. Please try again later.";
const PROVIDER_MODEL_UNAVAILABLE_MESSAGE =
  "The agent's model is not available for its credential or region. Please contact the operator.";

// Managed credential pool rejections (runtime-request-builder) name internal
// credential labels and policy reasons. Operators keep the full text in logs
// and traces; chat only learns that no credential was usable.
const RUNTIME_CREDENTIAL_RESOLUTION_PATTERNS = [
  /\bNo managed runtime credential could be resolved\b/i,
  /\bRejected credentials:/i,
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

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

export function isRuntimeCredentialResolutionFailure(detail: string): boolean {
  return RUNTIME_CREDENTIAL_RESOLUTION_PATTERNS.some((pattern) => pattern.test(detail));
}

export function publicRuntimeFailureDetail(error: unknown): string {
  // The pool's outage (kind, since, next reset) is computed without labels, so
  // chat learns how long and why, not which credential.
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
  const detail = (firstLine ?? text.trim()).replace(/^(?:Error:\s*)+/i, "").trim();

  if (isRuntimeCredentialResolutionFailure(detail)) {
    return RUNTIME_CREDENTIAL_UNAVAILABLE_MESSAGE;
  }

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

  if (PROVIDER_ACCOUNT_FAILURE_PATTERNS.some((pattern) => pattern.test(detail))) {
    return PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE;
  }

  // Provider transport drops ("Connection error.", ECONNRESET, socket hang up,
  // ...) die before the provider answers. They are not actionable in chat and
  // the raw client text must never reach the user, so they map to the same
  // honest "temporarily unavailable" line as provider availability failures.
  if (isTransportFailureMessage(detail)) {
    return PROVIDER_TEMPORARILY_UNAVAILABLE_MESSAGE;
  }

  const redacted = detail.replace(UUID_PATTERN, "<id>");
  return redacted.length > MAX_TURN_FAILURE_RESPONSE
    ? `${redacted.slice(0, MAX_TURN_FAILURE_RESPONSE - 15)}... [truncated]`
    : redacted;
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

export const PROVIDER_ENDED_AFTER_TOOLS_USER_MESSAGE =
  "The model stopped after finishing tools. Send another message to continue.";

export const PROVIDER_ENDED_WITH_OPEN_TOOLS_USER_MESSAGE =
  "The model stopped while a tool was still running. The command may not have finished. Send another message to continue.";

export function formatUserFacingTurnFailure(error: unknown): string {
  return `Error: ${publicRuntimeFailureDetail(error)}`;
}

/**
 * True when a chat text is exactly the mapped provider-transport line produced
 * by {@link formatUserFacingTurnFailure} for a transport failure. Callers use
 * this to coalesce duplicate deliveries of the same failure notice; arbitrary
 * chat text never matches.
 */
export function isProviderUnavailableChatText(text: string): boolean {
  const normalized = stripControlCharacters(text)
    .trim()
    .replace(/^(?:Error:\s*)+/i, "")
    .trim();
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
