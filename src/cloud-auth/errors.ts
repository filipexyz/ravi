import { isNetworkIsolationError, type ExecutionPlaneSnapshot } from "../isolation/execution-plane.js";
import { FetchCallerAbortError, isFetchTimeoutError } from "../utils/paths.js";
import type { PublicValidationIssue } from "../cli/redaction.js";

export const CLOUD_AUTH_ERROR_CODES = [
  "AUTH_REQUIRED",
  "AUTH_PENDING",
  "AUTH_EXPIRED",
  "INSTALLATION_REVOKED",
  "ORG_ACCESS_DENIED",
  "PROJECT_ACCESS_DENIED",
  "PUBLISH_NOT_ALLOWED",
  "DOMAIN_SETUP_REQUIRED",
  "PAYLOAD_INVALID",
  // HTTP 402: the Console refused for a plan, payment or project limit. Not an input error, and repeating the same call does not help.
  "CONSOLE_PAYMENT_REQUIRED",
  "RATE_LIMITED",
  "SERVER_UNAVAILABLE",
  // This process stopped waiting (its own deadline elapsed, or its caller cancelled): the Console may have received and
  // finished the request. Made only on this machine, never read from a Console response.
  "CONSOLE_REQUEST_TIMEOUT",
  "CONSOLE_REQUEST_CANCELLED",
  "HOST_UNREACHABLE",
  "CREDENTIALS_INVALID",
  "CLOUD_PUBLISH_NOT_IMPLEMENTED",
  "CONTACT_REQUIRED",
  "ACTOR_BINDING_CONFLICT",
  "LOCAL_INSTALLATION_MISSING",
  "INSTALLATION_MISMATCH",
  "LINK_APPROVAL_REQUIRED",
  "LINK_REQUESTS_UNAVAILABLE",
  "LINK_DM_UNSUPPORTED",
  "LINK_DM_FAILED",
  "NOT_FOUND",
  "CONFLICT",
  "VERSION_CONFLICT",
  "CONNECTOR_GROUP_BLOCKED",
  "CONNECTOR_SPEAKER_NOT_OWNER",
  "CONNECTOR_DISABLED_BY_ORG",
  "CONNECTOR_TOOL_BLOCKED",
  "CONNECTOR_APPROVAL_REQUIRED",
  "CONNECTOR_APPROVAL_PENDING",
  "CONNECTOR_APPROVAL_DENIED",
  "CONNECTOR_APPROVAL_INVALID",
  "CONNECTOR_CONSENT_REQUIRED",
  "CONNECTOR_NOT_LINKED",
  "CONNECTOR_CONNECTION_REQUIRED",
  "CONNECTOR_REAUTH_REQUIRED",
  "CONNECTOR_PERMISSION_REQUIRED",
  "CONNECTOR_POLICY_ABOVE_CEILING",
  "CONNECTOR_FORBIDDEN",
  "ACTOR_NOT_LINKED",
  // A runtime turn Ravi cannot attribute (another agent's turn, an unresolved
  // speaker): refused locally, never sent as the operator.
  "ACTOR_UNKNOWN",
  // Knowledge (`/api/cli/knowledge/*`): the Console refused the turn, the
  // organization has Knowledge off, or the Console has no Knowledge routes.
  "KNOWLEDGE_TURN_NOT_OPERATOR",
  "KNOWLEDGE_DISABLED",
  "KNOWLEDGE_UNAVAILABLE",
] as const;

export type CloudAuthErrorCode = (typeof CLOUD_AUTH_ERROR_CODES)[number];

/**
 * Single source of truth for retryable Console auth failures.
 * The CLI exit contract (`retryable`) and `ravi login` polling both use this set.
 */
export const RETRYABLE_CLOUD_AUTH_CODES: ReadonlySet<CloudAuthErrorCode> = new Set([
  "AUTH_PENDING",
  "RATE_LIMITED",
  "SERVER_UNAVAILABLE",
]);

/**
 * Connector policy blocks. They are the system working (exit 3), not failures:
 * the turn, the organization or the account owner decided this call does not
 * run as asked.
 */
export const CONNECTOR_POLICY_CODES: ReadonlySet<CloudAuthErrorCode> = new Set([
  "CONNECTOR_GROUP_BLOCKED",
  "CONNECTOR_SPEAKER_NOT_OWNER",
  "CONNECTOR_DISABLED_BY_ORG",
  "CONNECTOR_TOOL_BLOCKED",
  "CONNECTOR_APPROVAL_REQUIRED",
  "CONNECTOR_APPROVAL_PENDING",
  "CONNECTOR_APPROVAL_DENIED",
  "CONNECTOR_CONSENT_REQUIRED",
  "CONNECTOR_NOT_LINKED",
  // Console access calls (`ravi pages share`, `ravi invites`, `ravi access`)
  // that name a chat author with no `ravi link` binding.
  "ACTOR_NOT_LINKED",
  "ACTOR_UNKNOWN",
]);

export function isConnectorPolicyCode(code: CloudAuthErrorCode): boolean {
  return CONNECTOR_POLICY_CODES.has(code);
}

export function isRetryableCloudAuthCode(code: CloudAuthErrorCode): boolean {
  return RETRYABLE_CLOUD_AUTH_CODES.has(code);
}

/**
 * Retryability of a concrete error. An explicit `retryable` on the error wins
 * over its code, so a misconfiguration reported as `SERVER_UNAVAILABLE` is not
 * retried.
 */
export function isRetryableCloudAuthError(error: CloudAuthError): boolean {
  return error.retryable ?? isRetryableCloudAuthCode(error.code);
}

const KNOWN_CODES = new Set<string>(CLOUD_AUTH_ERROR_CODES);

/** Console `/api/cli/link` codes → CLI codes already exposed to agents. */
const CONSOLE_LINK_ERROR_ALIASES: Record<string, CloudAuthErrorCode> = {
  CONFLICT: "ACTOR_BINDING_CONFLICT",
  NOT_MEMBER: "ORG_ACCESS_DENIED",
  INSTALLATION_ORG_MISMATCH: "ORG_ACCESS_DENIED",
};

export class CloudAuthError extends Error {
  readonly code: CloudAuthErrorCode;
  readonly status?: number;
  /** Wait hint from Retry-After or a provider body. Omitted when the server did not say how long to wait. */
  readonly retryAfterMs?: number;
  /** Overrides the code's default retryability. Omitted when the code decides. */
  readonly retryable?: boolean;
  readonly issues?: PublicValidationIssue[];
  /** Structured `error.details` from the Console CLI envelope. Never serialized by `toJSON`. */
  readonly details?: Record<string, unknown>;
  readonly requestId?: string;
  /**
   * The Console's own `error.code` when it is not a {@link CloudAuthErrorCode}
   * (such as `KIT_WIDGET_UNAUDITED`), so a caller can act on it. Never serialized.
   */
  readonly consoleCode?: string;
  /**
   * The Console response named a reason of its own, in any of the places it may put one and in any shape. That makes it a
   * refusal, never a validation made on this machine, whether or not the reason is one this CLI knows. Never serialized.
   */
  readonly consoleNamedReason?: boolean;
  readonly exitCode: number;

  constructor(
    code: CloudAuthErrorCode,
    message: string,
    options: {
      status?: number;
      exitCode?: number;
      cause?: unknown;
      issues?: PublicValidationIssue[];
      retryAfterMs?: number;
      retryable?: boolean;
      details?: Record<string, unknown>;
      requestId?: string;
      consoleCode?: string;
      consoleNamedReason?: boolean;
    } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "CloudAuthError";
    this.code = code;
    this.status = options.status;
    this.retryAfterMs = normalizeRetryAfterMs(options.retryAfterMs);
    this.retryable = options.retryable;
    this.issues = options.issues;
    this.details = withoutLocalStamp(options.details);
    this.requestId = options.requestId;
    this.consoleCode = options.consoleCode;
    this.consoleNamedReason = options.consoleNamedReason;
    this.exitCode = options.exitCode ?? defaultExitCode(code);
  }

  toJSON(): { code: CloudAuthErrorCode; message: string; status?: number; issues?: PublicValidationIssue[] } {
    return {
      code: this.code,
      message: this.message,
      ...(this.status !== undefined ? { status: this.status } : {}),
      ...(this.issues ? { issues: this.issues } : {}),
    };
  }
}

/**
 * This process stopped waiting for the Console: its local deadline elapsed (`CONSOLE_REQUEST_TIMEOUT`) or its caller
 * cancelled (`CONSOLE_REQUEST_CANCELLED`). The Console is not known to be down, and for a request that changes state
 * it is not known to have refused or skipped it: `mayHaveRun` says whether the request was sent as a change.
 * The class is the mark (the contract never trusts a Console body for these fields).
 */
export class ConsoleRequestInterruptedError extends CloudAuthError {
  /** The request changes state, so the Console may have applied it before this process gave up. */
  readonly mayHaveRun: boolean;
  readonly timeoutMs?: number;
  /** Repeating the request is part of its contract (set by the call, never by a response). */
  readonly repeatable: boolean;
  /** Set when the request renewed the saved login (see `ConsoleRequestLimits.purpose`). */
  readonly purpose?: "login_refresh";
  /** The renewal was not sent (nothing left this machine) because an earlier one with the same refresh token did not finish. */
  readonly deferred: boolean;
  /** The request never left this machine (the time budget was already spent), so nothing can have run. */
  readonly beforeSend: boolean;
  /** HTTP method of the request that was interrupted (upper case, no path). */
  readonly method: string;

  constructor(
    reason: "timeout" | "cancelled",
    input: {
      method: string;
      timeoutMs?: number;
      cause?: unknown;
      mayHaveRun?: boolean;
      beforeSend?: boolean;
      /** Repeating the request is part of its contract (the login exchange reuses its token), so it stays retryable. */
      repeatable?: boolean;
      /** A request that only reads, whatever its verb (a query sent as POST): nothing can have run. */
      readOnly?: boolean;
      /** The request renews the saved login: the command that needed it did not run (see `ConsoleRequestLimits`). */
      purpose?: "login_refresh";
      /** The renewal was not sent: an earlier one with the same refresh token did not finish and is not repeated. */
      deferred?: boolean;
    },
  ) {
    const method = /^[A-Z]{3,7}$/.test(input.method.toUpperCase()) ? input.method.toUpperCase() : "REQUEST";
    const mayHaveRun =
      input.mayHaveRun ??
      (input.purpose === "login_refresh" ? false : !(input.readOnly === true || isReadMethod(method)));
    super(
      reason === "timeout" ? "CONSOLE_REQUEST_TIMEOUT" : "CONSOLE_REQUEST_CANCELLED",
      input.deferred
        ? "The login renewal is not sent again: an earlier renewal of this saved login did not finish and the Console may have changed it."
        : input.beforeSend && reason === "cancelled"
          ? `The ${method} request to the Console was cancelled before it was sent.`
          : input.purpose === "login_refresh"
            ? reason === "timeout"
              ? `Console did not answer the login renewal within ${formatDeadline(input.timeoutMs)}.`
              : "The login renewal was cancelled before the Console answered."
            : input.beforeSend
              ? `The final ${method} request to the Console was not sent: too little of the time budget was left. Earlier steps of the command (host, upload session, files) may have run.`
              : reason === "timeout"
                ? `Console did not answer the ${method} request within ${formatDeadline(input.timeoutMs)}.`
                : `The ${method} request to the Console was cancelled before it answered.`,
      {
        cause: input.cause,
        // A cancel is a decision of the caller: it is never offered for a repeat by itself.
        // A renewal that did not finish is not offered for a blind repeat either: the saved login may have been
        // rotated, and only a new login (`ravi login`) gets out of it.
        retryable:
          reason === "cancelled" || input.purpose === "login_refresh"
            ? false
            : !mayHaveRun || input.repeatable === true,
      },
    );
    this.name = "ConsoleRequestInterruptedError";
    this.method = method;
    this.beforeSend = input.beforeSend === true;
    this.repeatable = input.repeatable === true;
    this.purpose = input.purpose;
    this.deferred = input.deferred === true;
    this.mayHaveRun = mayHaveRun;
    if (input.timeoutMs !== undefined) this.timeoutMs = input.timeoutMs;
  }

  /** What is left of the cause for the diagnostic: fixed words and numbers made here, never the text of a response. */
  get causeSummary(): string {
    if (this.deferred) return "an earlier login renewal did not finish, so this one was not sent";
    if (this.beforeSend && this.code === "CONSOLE_REQUEST_CANCELLED")
      return "the caller cancelled before the request was sent";
    if (this.beforeSend) return "the caller's time budget was spent before the request was sent";
    return this.code === "CONSOLE_REQUEST_TIMEOUT"
      ? `local deadline of ${formatDeadline(this.timeoutMs)} elapsed while waiting for the Console (TimeoutError)`
      : "the caller cancelled the request while waiting for the Console (AbortError)";
  }
}

/**
 * The Console answered a login renewal with a success status, but the answer held no readable credentials (an empty
 * body, a body that is not JSON, JSON without the two tokens, or a body cut while it was read). The Console rotates the
 * refresh token when it accepts a renewal, so it may already have renewed this login. It is a renewal that did not finish
 * (`CONSOLE_REQUEST_TIMEOUT`, `purpose: "login_refresh"`, `mayHaveRun: true`), so every consumer treats it as a wait for a new
 * login: the saved login is kept, its token is not sent again, queued work keeps its attempt and the owner sweep knows it.
 * The words carry only the status, the content type and the size made here, never the text of the answer.
 */
/** `type/subtype` only, by the MIME token grammar (no parameters, no free text); anything else is not repeated. */
const MIME_TYPE = /^[a-z0-9!#$&^_.+-]{1,40}\/[a-z0-9!#$&^_.+-]{1,40}$/i;

export function mimeTypeOrNull(value: string | null | undefined): string | null {
  const type = value?.split(";")[0]?.trim();
  if (!type) return null;
  return MIME_TYPE.test(type) ? type.toLowerCase() : "an unexpected content type";
}

export class RenewalAnswerUnreadableError extends ConsoleRequestInterruptedError {
  /** HTTP status of the answer, when this process saw it (always a success status). */
  readonly httpStatus: number | null;
  readonly contentType: string | null;
  readonly bodyBytes: number | null;

  constructor(input: {
    status?: number | null;
    contentType?: string | null;
    bodyBytes?: number | null;
    cause?: unknown;
  }) {
    // A wait for a new login, like every other one: the command that needed the login did not run (`mayHaveRun: false`,
    // not transient). The doubt about the rotation lives in the renewal's own state (the token is marked uncertain).
    super("timeout", { method: "POST", purpose: "login_refresh", mayHaveRun: false, cause: input.cause });
    const status = typeof input.status === "number" ? input.status : null;
    const contentType = mimeTypeOrNull(input.contentType);
    const bodyBytes = typeof input.bodyBytes === "number" ? input.bodyBytes : null;
    const seen = [
      status !== null ? `HTTP ${status}` : "a success status",
      contentType ?? "no content type",
      bodyBytes !== null ? `${bodyBytes} bytes` : null,
    ]
      .filter(Boolean)
      .join(", ");
    this.message = `The Console answered the login renewal (${seen}) but the answer held no readable credentials. The Console may have renewed this login, so the saved one is held back from renewal; a new login is needed.`;
    this.name = "RenewalAnswerUnreadableError";
    this.httpStatus = status;
    this.contentType = contentType;
    this.bodyBytes = bodyBytes;
  }

  override get causeSummary(): string {
    return "the Console answered the login renewal with a success status but no readable credentials";
  }
}

/**
 * Why the file that names the active login (the selection) could not be told from absence when a logout read it.
 * `unreadable`: it is there and does not parse or names nobody; permanent until it is saved again. `denied`: this user cannot
 * open it (the access of the state directory); permanent until the access is restored. `transient`: the local read failed
 * for a reason that passes (I/O, a busy descriptor); the same logout can be repeated. `busy`: another process held the store
 * lock for the whole wait, so the saved logins could not be read as one; the same logout can be repeated. `lockfile`: the file
 * of that lock cannot be opened by this user (permission, or something else in its place); permanent until that is fixed.
 */
export type LocalSelectionFailure = "unreadable" | "denied" | "transient" | "busy" | "lockfile";

/**
 * The saved login of THIS machine cannot be read (not the Console): a logout that stopped before it changed anything.
 * The class is the mark: the CLI contract gives it its own words and next step instead of the catalog's "Console service is
 * unavailable. retry when the provider is available", which blames the Console for a failure that is local and, for a
 * selection that cannot be read, permanent. A Console response never builds one.
 */
export class LocalLoginStoreError extends CloudAuthError {
  readonly failure: LocalSelectionFailure;

  constructor(failure: LocalSelectionFailure) {
    const passes = failure === "transient" || failure === "busy";
    super(passes ? "SERVER_UNAVAILABLE" : "CREDENTIALS_INVALID", localSelectionMessage(failure), {
      retryable: passes,
    });
    this.name = "LocalLoginStoreError";
    this.failure = failure;
  }

  /** The next step the operator can take, said by what failed. Fixed words: no path, id, e-mail or token. */
  get nextStep(): string {
    return localSelectionNextStep(this.failure);
  }
}

function localSelectionMessage(failure: LocalSelectionFailure): string {
  if (failure === "lockfile")
    return "The lock file of the saved logins on this machine cannot be opened with the access of this user, so the logout was not completed: no saved login was removed and no session was revoked.";
  if (failure === "busy")
    return "The saved logins of this machine are being changed by another process, so the logout was not completed: no saved login was removed and no session was revoked.";
  const head =
    failure === "unreadable"
      ? "The saved selection of the active Ravi login on this machine cannot be read"
      : failure === "denied"
        ? "The saved selection of the active Ravi login on this machine cannot be opened with the access of this user"
        : "The saved logins of this machine could not be read just now";
  return `${head}, so the logout was not completed: no saved login was removed and no session was revoked.`;
}

function localSelectionNextStep(failure: LocalSelectionFailure): string {
  switch (failure) {
    case "unreadable":
      return "repeating the logout does not help: run 'ravi login' to save the selection again, then run 'ravi logout' (it logs out that new login), then run 'ravi whoami' and run 'ravi logout' again while a login you want to leave is still saved";
    case "denied":
      return "repeating the logout does not help: restore the access of this user to the Ravi cloud-auth directory in the state directory (readable and writable by this user only), then run 'ravi logout' again";
    case "transient":
      return "run 'ravi logout' again; if it keeps failing, check the disk and the state directory of this machine";
    case "lockfile":
      return "repeating the logout does not help: restore the access of this user to the Ravi cloud-auth directory in the state directory (readable and writable by this user only; if the lock file there is not a regular file, remove it), then run 'ravi logout' again";
    case "busy":
      return "run 'ravi logout' again in a moment; if it keeps failing, check that no other Ravi process is stuck changing the saved logins";
  }
}

/**
 * The Console did not answer in time and the request that waited is known to have changed nothing (a read): for a
 * consumer with a local fallback, the same as "could not reach it". A wait that ended on a request that may have
 * changed state is not: the fallback would hide an uncertain write. A login renewal that did not finish is not either
 * (see below): it did not change the command, but it may have changed the saved login.
 */
export function isReadTimeout(error: unknown): boolean {
  return (
    error instanceof ConsoleRequestInterruptedError &&
    error.code === "CONSOLE_REQUEST_TIMEOUT" &&
    !error.mayHaveRun &&
    // A login renewal that did not finish is not "the Console is unreachable": it may have rotated the login, and
    // the person needs its own words (and `ravi login`), not a local answer or a plain "unavailable, retry".
    error.purpose !== "login_refresh"
  );
}

/**
 * The wait that ended was a login renewal (or the refusal to send it again): the command that needed the login did not
 * run, and whatever was queued for the Console (sync and trace batches) must wait for a new login, without spending
 * its attempts.
 */
export function isAwaitingLoginError(error: unknown): boolean {
  return error instanceof ConsoleRequestInterruptedError && error.purpose === "login_refresh";
}

/**
 * A renewal the Console already accepted that could not be stored (the store was busy): it is kept in this process and
 * stored by the next try, so whatever waited on the login must NOT spend an attempt on it (a batch on its last attempt would
 * otherwise be dead-lettered for something that is not its failure). It is not a wait for a new login.
 */
export class RenewalNotStoredError extends CloudAuthError {
  constructor(cause: unknown) {
    super(
      "SERVER_UNAVAILABLE",
      "The renewed login could not be saved yet (the saved logins are busy or could not be written). It is kept in this process and saved on the next try; if this command ends before then, a new login is needed (the owner is told).",
      { retryable: true, cause },
    );
  }
}

/**
 * The renewal was NOT sent: the lock that would store its result cannot be opened (the lock file is in the way), so nothing
 * was asked of the Console and the login is untouched. Whatever waited on the login keeps its attempt: it did not fail.
 */
export class RenewalNotSentError extends CloudAuthError {
  constructor(cause?: unknown) {
    super(
      "SERVER_UNAVAILABLE",
      "The login was not renewed: the lock file of the saved logins cannot be opened, so a renewed login could not be saved. Nothing was sent and nothing was changed; fix or remove the lock file in the Ravi Cloud state directory and try again.",
      { retryable: true, cause },
    );
  }
}

/** The wait is for a renewal to be saved or for a new login: the work queued behind it keeps its attempt either way. */
export function keepsQueuedAttempt(error: unknown): boolean {
  return isAwaitingLoginError(error) || error instanceof RenewalNotStoredError || error instanceof RenewalNotSentError;
}

export function isConsoleRequestInterruptedError(error: unknown): error is ConsoleRequestInterruptedError {
  return error instanceof ConsoleRequestInterruptedError;
}

function isReadMethod(method: string): boolean {
  return method === "GET" || method === "HEAD";
}

function formatDeadline(timeoutMs: number | undefined): string {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs < 0) return "its local deadline";
  if (timeoutMs < 1000) return `${Math.round(timeoutMs)} ms`;
  const seconds = timeoutMs / 1000;
  return `${Number.isInteger(seconds) ? seconds : seconds.toFixed(1)} s`;
}

export function isCloudAuthError(error: unknown): error is CloudAuthError {
  return error instanceof CloudAuthError;
}

/**
 * `linkAliases: false` keeps Console codes such as `CONFLICT` as-is. Only
 * `/api/cli/link` responses use the link aliases.
 */
export function normalizeCloudAuthErrorCode(
  value: unknown,
  fallback: CloudAuthErrorCode,
  options: { linkAliases?: boolean } = {},
): CloudAuthErrorCode {
  if (typeof value !== "string") return fallback;
  const normalized = value
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_");
  const mapped = options.linkAliases === false ? normalized : (CONSOLE_LINK_ERROR_ALIASES[normalized] ?? normalized);
  // `CONSOLE_PAYMENT_REQUIRED` is only ever made by the HTTP status (402): a body that names it on another status, or
  // on a route with its own status table, is just an unknown code, and the status decides.
  if (mapped === "CONSOLE_PAYMENT_REQUIRED") return fallback;
  // The two "this process stopped waiting" codes are made only by a local deadline or a local cancel, never by a body.
  if (mapped === "CONSOLE_REQUEST_TIMEOUT" || mapped === "CONSOLE_REQUEST_CANCELLED") return fallback;
  return KNOWN_CODES.has(mapped) ? (mapped as CloudAuthErrorCode) : fallback;
}

export function cloudAuthErrorFromUnknown(error: unknown): CloudAuthError {
  if (isCloudAuthError(error)) return error;
  return new CloudAuthError("SERVER_UNAVAILABLE", "Cloud service request failed.", {
    cause: error,
  });
}

/**
 * Classify a Console HTTPS/fetch failure. Provider sandboxes that cannot
 * reach Console get `HOST_UNREACHABLE` instead of a misleading "Console is
 * down" `SERVER_UNAVAILABLE`. Host processes keep `SERVER_UNAVAILABLE`.
 *
 * Isolation is an explicit snapshot so unused built-in providers such as `pi`
 * never influence this code.
 */
export function classifyConsoleNetworkError(
  error: unknown,
  isolation: Pick<ExecutionPlaneSnapshot, "plane"> = { plane: "host" },
  request: { method?: string; repeatable?: boolean; readOnly?: boolean; purpose?: "login_refresh" } = {},
): CloudAuthError {
  if (isCloudAuthError(error)) return error;
  if (
    isolation.plane === "provider-sandbox" &&
    (isNetworkIsolationError(error) || isFetchTimeoutError(error) || isCallerAbort(error))
  ) {
    return new CloudAuthError(
      "HOST_UNREACHABLE",
      "Console is unreachable from this provider sandbox. The host CLI can reach Console.",
      { cause: error, exitCode: 1 },
    );
  }
  // This process stopped waiting: not "the Console is down". In a provider sandbox the isolation check above still
  // wins, as before: there a wait that ends in an abort is a Console the sandbox cannot reach (HOST_UNREACHABLE).
  if (isFetchTimeoutError(error)) {
    return new ConsoleRequestInterruptedError("timeout", {
      method: request.method ?? "GET",
      timeoutMs: error.timeoutMs,
      cause: error,
      repeatable: request.repeatable,
      readOnly: request.readOnly,
      purpose: request.purpose,
    });
  }
  if (isCallerAbort(error)) {
    // An already aborted signal never reached the Console: nothing ran.
    const notSent = error instanceof FetchCallerAbortError && error.beforeSend;
    return new ConsoleRequestInterruptedError("cancelled", {
      method: request.method ?? "GET",
      cause: error,
      ...(notSent ? { mayHaveRun: false, beforeSend: true } : {}),
      repeatable: request.repeatable,
      readOnly: request.readOnly,
      purpose: request.purpose,
    });
  }
  return new CloudAuthError("SERVER_UNAVAILABLE", `Console request failed: ${consoleErrorMessage(error)}`, {
    cause: error,
  });
}

function isCallerAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function consoleErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function formatCloudAuthError(error: CloudAuthError): {
  success: false;
  error: ReturnType<CloudAuthError["toJSON"]>;
} {
  return {
    success: false,
    error: error.toJSON(),
  };
}

function normalizeRetryAfterMs(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
  return Math.round(value);
}

function defaultExitCode(code: CloudAuthErrorCode): number {
  if (isConnectorPolicyCode(code)) return 3;
  switch (code) {
    case "KNOWLEDGE_TURN_NOT_OPERATOR":
    case "KNOWLEDGE_DISABLED":
      return 3;
    case "AUTH_REQUIRED":
    case "AUTH_PENDING":
    case "AUTH_EXPIRED":
    case "INSTALLATION_REVOKED":
    case "LOCAL_INSTALLATION_MISSING":
    case "INSTALLATION_MISMATCH":
    case "ORG_ACCESS_DENIED":
    case "PROJECT_ACCESS_DENIED":
      return 2;
    case "PAYLOAD_INVALID":
      return 3;
    case "RATE_LIMITED":
      return 4;
    case "SERVER_UNAVAILABLE":
      return 5;
    default:
      return 1;
  }
}

/**
 * `consoleRefusal` is the stamp the CLI itself puts on an envelope it wrote for a Console refusal. It is never a thing the
 * Console sends: whatever `details` a response carried, it is dropped here, so no path that spreads `error.details` into
 * an envelope can forge it.
 */
function withoutLocalStamp(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!details || !Object.hasOwn(details, "consoleRefusal")) return details;
  const { consoleRefusal: _stamp, ...rest } = details;
  return rest;
}
