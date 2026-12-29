import { errorDiagnostic } from "../utils/error-diagnostic.js";
/**
 * Remote gateway dispatch for the Ravi CLI.
 *
 * Spec: `runtime/context-keys`, `sdk/auth`, `sdk/gateway`.
 *
 * When `RAVI_GATEWAY_URL` is set (http(s) or `unix://`), every decorated CLI
 * command transparently turns into a `POST /api/v1/<group-segments>/<command>`
 * request authenticated with the resolved runtime context-key (`rctx_*`).
 *
 * Isolated CLIs (`RAVI_CONTEXT_KEY` set) also auto-bridge to the host unix
 * socket at `~/.ravi/cli-gateway.sock` when that socket is connectable. They
 * MUST NOT auto-open raw loopback HTTP, and they MUST NOT fall back to local
 * execution: without a reachable gateway the command fails closed with
 * `GATEWAY_REQUIRED` (see `requiresRemoteGateway`).
 *
 * The remote dispatcher is intentionally minimal: it builds a flat JSON body
 * (matching `src/sdk/gateway/dispatcher.ts`), forwards the caller cwd as
 * `x-ravi-cwd`, forwards successful responses and projects non-success
 * responses into a local canonical contract before rendering. Shell pipelines
 * still receive the same non-zero exit taxonomy as local mode without trusting
 * arbitrary remote error fields. Safe local PAYLOAD_INVALID reasons (and
 * structured issues) are preserved so file/project failures stay actionable.
 */

import { RELAY_HANDOFF_MISSES } from "../cloud-auth/turn-refusal.js";
import { projectDiagnosticContext, redactDiagnosticText } from "../utils/error-diagnostic.js";
import { request as httpRequest } from "node:http";
import { isAbsolute, join } from "node:path";
import { resolveAccountHome } from "../utils/account-home.js";
import { resolveCanonicalRaviCliPath } from "../runtime/ravi-cli-path.js";
import {
  HOST_CLI_GATEWAY_ENV,
  HOST_CLI_GATEWAY_INTERNAL_ENV,
  getHostCliGatewaySocketPath,
  probeUnixSocketDetailed,
  type UnixSocketProbeFailure,
  type UnixSocketProbeResult,
} from "../isolation/execution-plane.js";
import { DETACHED_JOB_HEADER, detachedJobId } from "./caller-job.js";
import { resolveRuntimeContext } from "../runtime/context-registry.js";
import { readCredentialsFile, selectDefaultCredentialsKey } from "../runtime/credentials-store.js";
import {
  ContractError,
  CONTRACT_EXIT_USAGE,
  permissionDeniedToContractError,
  projectAppReported,
  projectPermissionProfileInspectionCommands,
  sanitizePublicContractMessage,
  type ContractErrorDetails,
} from "./agent-contract.js";
import { APPROVAL_ID_PATTERN } from "../link/client.js";
import { CALLER_CWD_HEADER, parseCallerCwd } from "./caller-cwd.js";
import { cloudContractCatalogCopy, LOGIN_RENEWAL_NEXT_STEP, safeDomainSetupMessage } from "./cloud-error-contract.js";
import { plannedPageDomainDns, plannedPageDomainDnsLines, projectPageDomainSetups } from "../pages/domain-setup.js";
import { localMediaSendCatalogCopy } from "./media-send-auth.js";
import {
  MEDIA_TARGET_NOT_TURN_CHAT,
  MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE,
  mediaTargetNotTurnChatAction,
} from "./media-target-copy.js";
import {
  RUNTIME_CONTROL_DISABLED_REASON,
  isRetryableRuntimeControlCode,
  runtimeControlCatalogCopy,
} from "../runtime/runtime-control-errors.js";
import { turnLinkContract } from "../identity-link/turn-link-copy.js";
import { CONSOLE_REFUSAL_CODES } from "./console-refusal.js";
import { isSafeLocalPayloadMessage, looksLikeProviderDump } from "./payload-error-message.js";
import { projectPublicIssues, sanitizePublicValue } from "./redaction.js";
import { AUTOMATION_HOLD_SUGGESTED_ACTION, isAutomationHoldCause } from "../permissions/source/hold.js";
import { projectPublicationDetails, publicationFailureHeadline, publicationRecoveryAction } from "../pr/contracts.js";

export { CALLER_CWD_HEADER } from "./caller-cwd.js";

export const REMOTE_GATEWAY_URL_ENV = "RAVI_GATEWAY_URL";
export const REMOTE_GATEWAY_DEFAULT_TIMEOUT_MS = 30_000;
export const HOST_CLI_GATEWAY_URL_PREFIX = "unix://";
// The authenticated target gateway owns the protocol code. Preserve it for
// transport parity, but reject free-form strings; a shared code catalog would
// be a broader contract change than this boundary repair.
const REMOTE_CONTRACT_CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
const REMOTE_FLAG_PATTERN = /^--[a-z0-9][a-z0-9-]{0,63}$/;
const REMOTE_POSITIONAL_PATTERN = /^(?:<[a-z][A-Za-z0-9_-]{0,63}(?:\.\.\.)?>|\[[a-z][A-Za-z0-9_-]{0,63}(?:\.\.\.)?\])$/;
const REMOTE_SUGGESTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REMOTE_PROFILE_VALUE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,127}$/;
const REMOTE_PROFILE_CHOICES_MAX = 512;
const REMOTE_PROFILE_INSPECTION_MESSAGE =
  /^Unknown or empty permission profile: [a-z0-9][a-z0-9._:-]{0,159}\. Available profiles: [a-z0-9._:-]+(?:, [a-z0-9._:-]+)*\. Inspect built-ins with 'ravi skills show permissions' and stored profiles with 'ravi tags list --kind system --source permissions --json'\. Provide --capabilities <permission>:<objectType>:<objectId> to bootstrap a custom profile\.$/;
// Canonical capability (`read:pages:list`, `admin:system:*`) and denial
// metadata from the gateway envelope. Bounded so a hostile message cannot
// smuggle free-form content through the denial projection.
const REMOTE_CAPABILITY_PATTERN = /^[a-z][a-z0-9_-]*(?::[A-Za-z0-9*_.-]+){1,3}$/;
const REMOTE_CAPABILITY_MAX = 160;
const REMOTE_DENIAL_STAGE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const REMOTE_DENIAL_ID_PATTERN = /^\d{1,19}$/;
const MISSING_CAPABILITY_LINE_PATTERN = /^Missing capability:\s*([A-Za-z0-9*_.:-]+)\s*$/im;
const REMOTE_PLAN_KEY_PATTERN = /^[a-z][A-Za-z0-9]{0,63}$/;
const REMOTE_PLAN_BLOCKED_STRING_KEY_SEGMENTS = new Set([
  "body",
  "caption",
  "command",
  "content",
  "credential",
  "credentials",
  "details",
  "endpoint",
  "error",
  "file",
  "instructions",
  "issues",
  "message",
  "metadata",
  "output",
  "password",
  "path",
  "prompt",
  "query",
  "raw",
  "reason",
  "secret",
  "text",
  "token",
  "url",
]);
const REMOTE_PLAN_IDENTIFIER_KEY_PATTERN = /(?:Id|Ref)$/;
const REMOTE_PLAN_IDENTIFIER_KEYS = new Set(["project", "site", "slug"]);
const REMOTE_PLAN_IDENTIFIER_VALUE_PATTERN = /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,63}|sha256:[a-f0-9]{16})$/;
const REMOTE_PLAN_ENUM_KEY_PATTERN =
  /(?:Channel|Effect|Kind|Mode|Operation|Profile|Provider|Resource|Status|Type|Visibility)$/;
const REMOTE_PLAN_ENUM_KEYS = new Set([
  "action",
  "channel",
  "effect",
  "kind",
  "mode",
  "operation",
  "provider",
  "resource",
  "status",
  "visibility",
]);
const REMOTE_PLAN_TARGET_VALUES = new Set(["all", "main"]);
const REMOTE_PLAN_ENUM_VALUE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
const REMOTE_PLAN_TYPED_SUMMARY_KEY_PATTERN = /(?:Bytes|Chars|Configured|Count|Enabled|Length|Present|Requested)$/;
const REMOTE_PLAN_MAX_DEPTH = 3;
const REMOTE_PLAN_MAX_PROPERTIES = 64;

export interface RemoteGatewayConfig {
  url: string;
  /** Source of the configuration value, used for log/error messages. */
  source: "env" | "host-socket";
  socketPath?: string;
}

export function getRemoteGatewayConfig(env: NodeJS.ProcessEnv = process.env, op = "cli"): RemoteGatewayConfig | null {
  const raw = env[REMOTE_GATEWAY_URL_ENV]?.trim();
  if (!raw) return null;
  const unix = parseUnixGatewayUrl(raw);
  if (unix) {
    return { url: `${HOST_CLI_GATEWAY_URL_PREFIX}${unix}`, source: "env", socketPath: unix };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw invalidRemoteGatewayError(op);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw invalidRemoteGatewayError(op);
  return { url: raw.replace(/\/+$/, ""), source: "env" };
}

export interface ResolveRemoteGatewayConfigOptions {
  probeSocket?: (socketPath: string) => Promise<boolean>;
  /** Test seam for the detailed probe used when `probeSocket` is not given. */
  probeSocketDetailed?: (socketPath: string) => Promise<UnixSocketProbeResult>;
  stateDir?: string;
  /** Set only after the CLI has verified installed operator provenance. */
  installedOperator?: boolean;
}

/**
 * Resolve an explicit HTTP(S)/unix gateway, or auto-bridge to the host unix
 * socket for runtime contexts or a verified installed operator when the
 * socket is actually connectable. Never auto-sets a loopback HTTP URL.
 */
export async function resolveRemoteGatewayConfig(
  env: NodeJS.ProcessEnv = process.env,
  op = "cli",
  options: ResolveRemoteGatewayConfigOptions = {},
): Promise<RemoteGatewayConfig | null> {
  const explicit = getRemoteGatewayConfig(env, op);
  if (explicit) return explicit;
  return resolveAutoHostCliGateway(env, options);
}

/**
 * Why the last automatic host-gateway resolution found no usable socket. The CLI
 * is a short-lived process, so one slot is enough; `gatewayRequiredError` reads
 * it to tell "socket missing" from "socket there, daemon not answering".
 */
type HostGatewayFailure = {
  reason: UnixSocketProbeFailure;
  socketPath: string;
  code?: string;
  attempts?: number;
  elapsedMs?: number;
  attemptMs?: number[];
};

let lastHostGatewayFailure: HostGatewayFailure | null = null;

export function getLastHostGatewayFailure(): HostGatewayFailure | null {
  return lastHostGatewayFailure;
}

export async function resolveAutoHostCliGateway(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveRemoteGatewayConfigOptions = {},
): Promise<RemoteGatewayConfig | null> {
  lastHostGatewayFailure = null;
  if (!shouldAutoUseHostCliGateway(env, options.installedOperator)) return null;
  const stateDirs = options.stateDir ? [options.stateDir] : resolveHostCliGatewayStateDirs(env);
  for (const stateDir of stateDirs) {
    const socketPath = getHostCliGatewaySocketPath(stateDir);
    const config: RemoteGatewayConfig = {
      url: `${HOST_CLI_GATEWAY_URL_PREFIX}${socketPath}`,
      source: "host-socket",
      socketPath,
    };
    if (options.probeSocket) {
      try {
        if (!(await options.probeSocket(socketPath))) continue;
      } catch {
        continue;
      }
      return config;
    }
    const result = await (options.probeSocketDetailed ?? probeUnixSocketDetailed)(socketPath);
    if (result.ok) return config;
    // The socket file exists but the daemon did not accept within the retry
    // budget (a stalled event loop, not an absent daemon). Hand the real
    // request to the gateway transport with its normal timeout instead of
    // declaring "no gateway": it still fails closed if the daemon is truly
    // gone, and never falls back to local execution.
    // Only for a runtime context key, which has no local fallback. An operator
    // CLI (credential recovery, a stopped daemon) keeps its local path.
    if (result.reason === "timeout" && requiresRemoteGateway(env)) return config;
    lastHostGatewayFailure = {
      reason: result.reason,
      socketPath,
      ...(result.code ? { code: result.code } : {}),
      ...(result.attempts !== undefined ? { attempts: result.attempts } : {}),
      ...(result.elapsedMs !== undefined ? { elapsedMs: result.elapsedMs } : {}),
      ...(result.attemptMs ? { attemptMs: result.attemptMs } : {}),
    };
  }
  return null;
}

export function shouldAutoUseHostCliGateway(env: NodeJS.ProcessEnv = process.env, installedOperator = false): boolean {
  if (env[REMOTE_GATEWAY_URL_ENV]?.trim()) return false;
  const disabled = env[HOST_CLI_GATEWAY_ENV]?.trim();
  if (disabled === "0" || disabled?.toLowerCase() === "false" || disabled?.toLowerCase() === "off") return false;
  if (env[HOST_CLI_GATEWAY_INTERNAL_ENV]?.trim() === "1") return false;
  return Boolean(env.RAVI_CONTEXT_KEY?.trim()) || installedOperator;
}

/**
 * State dirs that may hold the host CLI gateway socket, in probe order.
 * `RAVI_STATE_DIR` wins (the daemon's sessions inherit it). Otherwise only the
 * OS account home is used, never `$HOME`: `HOME=/tmp/x ravi ...` must neither
 * lose the host socket nor reach a socket the caller planted under that HOME.
 * A daemon with a non-default state dir publishes it via `RAVI_STATE_DIR`.
 * Either way a missing socket fails closed (`requiresRemoteGateway`).
 */
export function resolveHostCliGatewayStateDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const explicit = env.RAVI_STATE_DIR?.trim();
  if (explicit) return [explicit];
  const accountHome = resolveAccountHome();
  return accountHome ? [join(accountHome, ".ravi")] : [];
}

/**
 * A process that carries `RAVI_CONTEXT_KEY` acts for a runtime context, so its
 * command must be authorized by the daemon that owns that context. Local
 * execution would authorize against whatever DB this process's env points to.
 */
export function requiresRemoteGateway(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RAVI_CONTEXT_KEY?.trim());
}

/**
 * Codex marks every command it runs inside a network-less sandbox. There the
 * gateway socket exists but connect fails, and retrying never helps: only a
 * literal Ravi CLI call approved out of the sandbox reaches it.
 */
const SANDBOX_CONNECT_ERRORS = new Set(["ECONNREFUSED", "EACCES", "EPERM"]);

/**
 * Whether this process runs inside a provider sandbox that may cut the network. Codex exports
 * `CODEX_SANDBOX_NETWORK_DISABLED=1` for a network-less sandbox and `CODEX_SANDBOX` (e.g.
 * `seatbelt`) for any sandbox it spawns a command in. Only used to explain an error, never to grant.
 */
export function isInsideProviderSandbox(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEX_SANDBOX_NETWORK_DISABLED === "1" || Boolean(env.CODEX_SANDBOX?.trim());
}

/**
 * Connect errors raised before the request left this process: the socket was never opened, so the
 * daemon ran nothing. Bun reports a refused or forbidden unix socket as `FailedToOpenSocket`.
 */
const GATEWAY_PRE_SEND_ERRORS = new Set(["ECONNREFUSED", "EACCES", "EPERM", "ConnectionRefused", "FailedToOpenSocket"]);

function errorCodeOf(error: unknown): string | null {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && code ? code : null;
}

export function isProviderSandboxBlockingGateway(env: NodeJS.ProcessEnv = process.env): boolean {
  const failure = getLastHostGatewayFailure();
  if (!isInsideProviderSandbox(env) || !failure) return false;
  // Only a connect the sandbox refuses outright. A timeout is a busy daemon and
  // keeps the transient retry path; a missing socket is a stopped daemon.
  return failure.reason === "refused" || (failure.reason === "error" && SANDBOX_CONNECT_ERRORS.has(failure.code ?? ""));
}

function sandboxEscalationAction(): string {
  const bin = resolveCanonicalRaviCliPath();
  const fallback = bin && isAbsolute(bin) ? ` (if a bare ravi is refused, use its absolute path: ${bin})` : "";
  return `Nothing was run. Ask once to run the same literal ravi command with escalated permissions, outside the sandbox${fallback}; the daemon still checks it against your access. If that escalation is refused, report the block and do not repeat the command.`;
}

/**
 * The provider sandbox kept this command from reaching the gateway. Nothing was run and a retry
 * inside the same sandbox fails the same way, so it is not retryable; the cause (the connect
 * error) is in the message, not only in the details.
 */
function sandboxBlockedGatewayError(op: string, cause: string | null): ContractError {
  const message = `The provider sandbox blocked this command from reaching the Ravi gateway${cause ? ` (connect failed: ${cause})` : ""}; nothing was run and retrying inside the sandbox will not help. Ask once to run the same literal ravi command with escalated permissions; if that is refused, report the block and do not repeat it. If this is a contact turn, the agent runs its contacts in the restricted sandbox (contactSandbox restricted): only the operator or the owner lifts it.`;
  return new ContractError(op, "GATEWAY_REQUIRED", message, 1, {
    ...errorDiagnostic(message, { operation: op }),
    ...{
      retryable: false,
      transient: false,
      suggestedAction: sandboxEscalationAction(),
    },
  });
}

export function gatewayRequiredError(
  op: string,
  installedOperator = false,
  env: NodeJS.ProcessEnv = process.env,
): ContractError {
  const failure = getLastHostGatewayFailure();
  if (isProviderSandboxBlockingGateway(env)) {
    return sandboxBlockedGatewayError(op, failure?.code ?? failure?.reason ?? null);
  }
  let detail = "";
  if (failure) {
    const what =
      failure.reason === "missing"
        ? `socket ausente: ${failure.socketPath}`
        : failure.reason === "refused"
          ? `socket presente, conexão recusada: ${failure.socketPath}; daemon parado ou reiniciando`
          : `socket presente, falha ao conectar${failure.code ? ` ${failure.code}` : ""}: ${failure.socketPath}`;
    const timing =
      failure.attempts !== undefined && failure.reason !== "missing"
        ? `; ${failure.attempts} tentativa(s) em ${failure.elapsedMs ?? 0} ms${failure.attemptMs?.length ? ` (cada uma: ${failure.attemptMs.join(", ")} ms)` : ""}`
        : "";
    detail = ` (${what}${timing})`;
  }
  const message = installedOperator
    ? `This command requires the installed Ravi gateway, and none is reachable${detail}.`
    : `Commands running with RAVI_CONTEXT_KEY must go through the Ravi gateway, and none is reachable${detail}.`;
  return new ContractError(op, "GATEWAY_REQUIRED", message, 1, {
    ...errorDiagnostic(message, { operation: op }),
    ...{
      retryable: true,
      transient: true,
      // The command never left this process: no gateway was reachable, so nothing was sent (not a guess).
      mayHaveRun: false,
      suggestedAction: `Retry the command; nothing was run. Operator: start the Ravi daemon so its host CLI gateway socket is available, or set ${REMOTE_GATEWAY_URL_ENV}`,
    },
  });
}

/**
 * The gateway request threw. That covers a refused connect, but also a
 * response timeout, an abort or a reset after the request was sent, when the
 * daemon may already have run the command. The catch cannot tell them apart,
 * so the outcome is unknown: transient, but never "nothing was run", and a
 * command that changes state is checked before it is repeated.
 */
export function gatewayTransportFailureError(
  op: string,
  caughtError: unknown,
  env: NodeJS.ProcessEnv = process.env,
): ContractError {
  if (caughtError instanceof GatewayResponseTimeoutError) return gatewayResponseTimeoutError(op, caughtError);
  const code = errorCodeOf(caughtError);
  // Inside a provider sandbox a connect that never opened is the sandbox, not a busy daemon:
  // say so, and do not ask for a retry that can only fail the same way.
  if (code && GATEWAY_PRE_SEND_ERRORS.has(code) && isInsideProviderSandbox(env)) {
    return sandboxBlockedGatewayError(op, code);
  }
  return new ContractError(op, "SERVER_UNAVAILABLE", "Remote gateway request failed.", 1, {
    ...errorDiagnostic(caughtError, { operation: op }),
    ...{
      retryable: true,
      transient: true,
      mayHaveRun: true,
      suggestedAction:
        "The command may have run. Retry only a read-only command; for one that changes state, check the state first.",
    },
  });
}

/**
 * The gateway accepted the request and did not answer within the client's wait. The command was sent, so the daemon
 * may still be running it (an app operation, a publish): the outcome is unknown and the caller checks the state
 * before repeating anything that changes state. Distinct from a refused connect, which is GATEWAY_REQUIRED.
 */
export class GatewayResponseTimeoutError extends Error {
  readonly timeoutMs: number;
  constructor(timeoutMs: number, options?: { cause?: unknown }) {
    super(`The Ravi gateway did not answer within ${formatWait(timeoutMs)}.`, options);
    this.name = "GatewayResponseTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

function formatWait(ms: number): string {
  return ms % 1000 === 0 ? `${ms / 1000} s` : `${ms} ms`;
}

export function gatewayResponseTimeoutError(op: string, error: GatewayResponseTimeoutError): ContractError {
  const message = `The Ravi gateway did not answer within ${formatWait(error.timeoutMs)}; the command may still be running.`;
  return new ContractError(op, "GATEWAY_TIMEOUT", message, 1, {
    ...errorDiagnostic(message, { operation: op }),
    ...{
      retryable: false,
      mayHaveRun: true,
      suggestedAction:
        "Do not repeat it blindly: check the state the command changes (its log, list or show) before running it again.",
    },
  });
}

/**
 * A `@CliOnly()` command inside a runtime session. It is excluded from the
 * gateway route table by design, so the dispatch could only ever answer 404; the
 * real reason is that the command belongs to the operator's terminal.
 */
export function cliOnlyCommandError(op: string): ContractError {
  return new ContractError(
    op,
    "CLI_ONLY_COMMAND",
    "This command is exclusive to the local CLI and has no remote-call semantics: it cannot run from a turn inside a runtime session.",
    2,
    {
      ...errorDiagnostic(
        "This command is exclusive to the local CLI and has no remote-call semantics: it cannot run from a turn inside a runtime session.",
        { operation: op },
      ),
      ...{
        retryable: false,
        suggestedAction: "Run it from a terminal on the host, outside a session turn.",
      },
    },
  );
}

/**
 * An `@Entrypoint` command from a runtime session: it is a process, not a
 * call, so there is nothing to run remotely. The refusal names the control
 * operation that is a gateway and SDK command (never "use a terminal").
 */
export function entrypointCommandError(op: string, control: string): ContractError {
  const message = `\`ravi ${op}\` starts a process on the host (it is an entry point, not a call). From a turn or the SDK, use \`${control}\`.`;
  return new ContractError(op, "ENTRYPOINT_COMMAND", message, 2, {
    ...errorDiagnostic(message, { operation: op }),
    ...{ retryable: false, suggestedAction: control },
  });
}

export function parseUnixGatewayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("unix:")) return null;
  let rest = trimmed.slice("unix:".length);
  if (rest.startsWith("//")) rest = rest.slice(2);
  if (!rest.startsWith("/")) return null;
  return rest.replace(/\/+$/, "") || null;
}

function invalidRemoteGatewayError(op: string): ContractError {
  return new ContractError(
    op,
    "REMOTE_GATEWAY_INVALID",
    `${REMOTE_GATEWAY_URL_ENV} must be a valid HTTP(S) or unix socket URL.`,
    CONTRACT_EXIT_USAGE,
    {
      ...errorDiagnostic(`${REMOTE_GATEWAY_URL_ENV} must be a valid HTTP(S) or unix socket URL.`, { operation: op }),
      ...{ suggestedAction: `Correct or unset ${REMOTE_GATEWAY_URL_ENV} before retrying` },
    },
  );
}

/**
 * Resolve the runtime context-key the CLI should send as `Authorization`.
 *
 * Mirrors the local-mode resolution order so a remote invocation transparently
 * works with the same `RAVI_CONTEXT_KEY` / credentials default the user already
 * has set up.
 */
export function resolveContextKeyForRemote(env: NodeJS.ProcessEnv = process.env): string | null {
  const fromEnv = env.RAVI_CONTEXT_KEY?.trim();
  if (fromEnv) return fromEnv;
  try {
    return selectDefaultCredentialsKey(readCredentialsFile());
  } catch {
    return null;
  }
}

export interface RemoteDispatchInput {
  groupSegments: string[];
  command: string;
  body: Record<string, unknown>;
  config: RemoteGatewayConfig;
  contextKey: string;
  /** Caller's working directory; sent as `x-ravi-cwd` so relative file args resolve. */
  cwd?: string;
  /**
   * Reads what this CLI process spent so far and returns it as the three declared headers (the registry passes
   * `callerProcessCostHeaders` over a fresh reading). It is called once, after the body was serialized and as the
   * request is handed to the transport, so the reading covers everything this process did before the sending. The
   * caller owns the reading so that this module, which the hook entry loads too, imports nothing for it. Only the
   * three names of `CALLER_PROCESS_COST_HEADER_NAMES` are copied from what it returns.
   */
  declareProcessCost?: () => Readonly<Record<string, string>>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface RemoteDispatchResult {
  status: number;
  ok: boolean;
  body: string;
  /** Exact response bytes, used for binary @Returns responses. */
  bodyBytes?: Uint8Array;
  contentType: string | null;
  requestId?: string;
}

/**
 * The gateway answers every successful command with a JSON body (at least `{}`; see the dispatcher), so a 2xx
 * with no bytes and no binary content type means the answer was cut on the way back. The command may have run;
 * printing nothing and exiting 0 would hide that, so it becomes a typed, retryable failure that says so.
 */
export function emptyRemoteSuccessError(op: string, result: RemoteDispatchResult): ContractError | null {
  if (!result.ok || result.body.length > 0) return null;
  if (result.bodyBytes && result.bodyBytes.length > 0) return null;
  if (isBinaryRemoteContentType(result.contentType)) return null;
  const message = "The gateway answered without a result: the command may or may not have run.";
  return new ContractError(op, "GATEWAY_EMPTY_RESPONSE", message, 1, {
    ...errorDiagnostic(message, { operation: op }),
    ...{
      retryable: true,
      transient: true,
      mayHaveRun: true,
      ...(result.requestId ? { requestId: result.requestId } : {}),
      suggestedAction:
        "Retry a read-only command. For one that changes state, check the state first (a command with a receipt or an idempotency key, like sessions thread-send, is safe to repeat as is).",
    },
  });
}

export type RemoteDispatchOutput = { kind: "bytes"; value: Uint8Array } | { kind: "text"; value: string };

export function remoteDispatchOutput(result: RemoteDispatchResult): RemoteDispatchOutput {
  if (result.bodyBytes && isBinaryRemoteContentType(result.contentType)) {
    return { kind: "bytes", value: result.bodyBytes };
  }
  if (result.body.length === 0) return { kind: "text", value: "" };
  if (!result.contentType?.includes("application/json")) {
    return { kind: "text", value: result.body.endsWith("\n") ? result.body : `${result.body}\n` };
  }
  try {
    return { kind: "text", value: `${JSON.stringify(JSON.parse(result.body), null, 2)}\n` };
  } catch {
    return { kind: "text", value: result.body.endsWith("\n") ? result.body : `${result.body}\n` };
  }
}

function isBinaryRemoteContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const normalized = contentType.toLowerCase().split(";", 1)[0]?.trim() ?? "";
  if (normalized.startsWith("text/") || normalized.includes("json") || normalized.includes("xml")) return false;
  return (
    normalized.startsWith("audio/") ||
    normalized.startsWith("image/") ||
    normalized.startsWith("video/") ||
    normalized === "application/octet-stream" ||
    normalized === "application/pdf" ||
    normalized === "application/zip"
  );
}

/** Preserve the process CLI taxonomy when a remote gateway returns a contract envelope. */
export function remoteGatewayExitCode(result: RemoteDispatchResult): 0 | 1 | 2 | 3 {
  if (result.ok) return 0;
  if (result.contentType?.includes("application/json")) {
    try {
      const body = JSON.parse(result.body) as unknown;
      if (isCompleteContractErrorBody(body)) return body.exitCode;
    } catch {
      // A malformed or legacy error response remains a generic execution failure.
    }
  }
  return 1;
}

/** Normalize legacy/non-contract gateway failures before the CLI renders them. */
export function remoteGatewayErrorToContractError(op: string, result: RemoteDispatchResult): ContractError | null {
  if (result.ok) return null;
  if (result.contentType?.includes("application/json")) {
    try {
      const body = JSON.parse(result.body) as Record<string, unknown>;
      if (isCompleteContractErrorBody(body, op) || (body.op === "gateway" && isCompleteContractErrorBody(body))) {
        const turnLink = turnLinkRemoteCopy(body.error);
        const connectorTurn = turnLink ?? connectorTurnRemoteCopy(op, body.error);
        const refusal = connectorTurn
          ? null
          : (actorUnknownRemoteCopy(body) ?? operatorOnlyRemoteCopy(op, body) ?? libraryRemoteCopy(op, body));
        const projected = remoteContractFailureMessage(
          op,
          body.outcome,
          projectPublicIssues(body.error.issues),
          body.error.message,
          body.error.code,
          body.error,
        );
        // An issue-first projection already names the field; refusal copy only replaces the generic line.
        const generic = projected === remoteFailureMessage(op, body.error.code) || projected === REMOTE_GENERIC_BLOCKED;
        const dnsHint =
          op === PAGES_DOMAINS_OP && isRemoteWriteBrake(body) ? plannedDomainDnsHint(body.error.plan) : null;
        const approvalBrake = isRemoteApprovalBrake(body);
        const ownerRequest = approvalBrake ? remoteOwnerRequestCommand(body) : null;
        const requestId = safeRequestId(body.error.requestId) ?? safeRequestId(result.requestId);
        const message = ownerRequest
          ? REMOTE_OWNER_APPROVAL_DRY_RUN_MESSAGE
          : approvalBrake
            ? REMOTE_APPROVAL_DRY_RUN_MESSAGE
            : (connectorTurn?.message ??
              (generic ? refusal?.message : undefined) ??
              (dnsHint ? `${projected}\n${dnsHint}` : projected));
        return new ContractError(op, body.error.code, message, body.exitCode, {
          ...errorDiagnostic(message, { operation: op }),
          ...{
            ...projectRemoteContractDetails(op, body, result.status),
            ...(requestId ? { requestId } : {}),
            ...(connectorTurn?.details ?? {}),
            ...(refusal?.details ?? {}),
            ...(approvalBrake
              ? {
                  suggestedAction: ownerRequest
                    ? `Ask the owner to approve it, in the channel where they are: ${ownerRequest}`
                    : REMOTE_APPROVAL_DRY_RUN_ACTION,
                }
              : {}),
          },
        });
      }
      if (body.error === "PermissionDenied") {
        const denied = permissionDeniedToContractError(
          op,
          typeof body.reason === "string" ? redactDiagnosticText(body.reason) : "Remote gateway denied the command.",
        );
        return new ContractError(denied.op, denied.code, denied.message, denied.exitCode, {
          ...errorDiagnostic(denied.message, { operation: denied.op }),
          ...{
            ...denied.details,
            status: result.status,
          },
        });
      }
      if (body.error === "Unauthorized") {
        return new ContractError(op, "AUTH_REQUIRED", "Remote gateway authentication failed.", 1, {
          ...errorDiagnostic("Remote gateway authentication failed.", { operation: op }),
          ...{
            suggestedAction: "Refresh the runtime context credential and retry",
            status: result.status,
          },
        });
      }
      const nestedError =
        body.error && typeof body.error === "object" && !Array.isArray(body.error)
          ? (body.error as Record<string, unknown>)
          : null;
      const issues = projectPublicIssues(body.issues ?? nestedError?.issues);
      if (
        body.error === "ValidationError" ||
        body.error === "BadRequest" ||
        (issues && result.status >= 400 && result.status < 500)
      ) {
        const sourceMessage = body.message ?? nestedError?.message;
        const message = remoteValidationFailureMessage(issues, sourceMessage);
        return new ContractError(op, "USAGE_ERROR", message, CONTRACT_EXIT_USAGE, {
          ...errorDiagnostic(message, { operation: op }),
          suggestedAction: `Inspect '${op} --help' and retry with valid input`,
          status: result.status,
          ...(issues ? { issues } : {}),
        });
      }
    } catch {
      // Fall through to a redacted transport failure.
    }
  }
  return new ContractError(
    op,
    "SERVER_UNAVAILABLE",
    `${op}: gateway returned HTTP ${result.status} without a valid error envelope. Report the requestId to the operator.`,
    1,
    {
      ...errorDiagnostic(
        `${op}: gateway returned HTTP ${result.status} without a valid error envelope. Report the requestId to the operator.`,
        { operation: op },
      ),
      ...{
        retryable: false,
        ...(safeRequestId(result.requestId) ? { requestId: safeRequestId(result.requestId) } : {}),
        suggestedAction: "Check gateway availability and report this response; do not automatically retry a write",
        status: result.status,
      },
    },
  );
}

interface CompleteContractErrorBody {
  success: false;
  op: string;
  exitCode: 1 | 2 | 3;
  outcome: "failed" | "usage_error" | "blocked" | "denied";
  error: { code: string; message: string; retryable: boolean; [key: string]: unknown };
}

/** `ravi link` failures are relayed to people, so they keep the local cloud copy instead of a generic line. */
const IDENTITY_LINK_OPS = new Set(["identity link", "identity unlink"]);

function taskProfileCatalogCopy(op: string, code: string) {
  if (!op.startsWith("tasks ") || code !== "TASK_PROFILE_NOT_FOUND") return undefined;
  return {
    message: "Task profile was not found in this runtime.",
    suggestedAction:
      "Check the profile id and the runtime's profile catalog with 'ravi tasks profiles list --json', then retry",
  };
}

/**
 * `sessions runtime *` refusals carry a RUNTIME_* code (or SESSION_NOT_FOUND,
 * which also covers a session the caller may not modify). The relay renders
 * local catalog copy for the code and keeps only typed state, never the
 * daemon's free text.
 */
const SESSIONS_RUNTIME_OP_PREFIX = "sessions runtime ";
const RUNTIME_SESSION_NOT_FOUND_COPY = {
  message: "Session not found, or not visible to this context.",
  suggestedAction:
    "List visible sessions with: ravi sessions list --json (mutating runtime controls also need modify access)",
};
const RUNTIME_REMOTE_OPERATION_PATTERN = /^[a-z]+\.[a-z_]+$/;
const RUNTIME_REMOTE_TURN_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function sessionsRuntimeCatalogCopy(
  op: string,
  code: string,
): { message: string; suggestedAction: string } | undefined {
  if (op.startsWith("sessions ") && code === "SESSION_NOT_FOUND") return RUNTIME_SESSION_NOT_FOUND_COPY;
  if (!op.startsWith(SESSIONS_RUNTIME_OP_PREFIX)) return undefined;
  return runtimeControlCatalogCopy(code);
}

/**
 * Slack thread commands and task dispatch refuse with typed THREAD_* /
 * TASK_SESSION_THREAD_IDENTITY_CONFLICT codes (channels/slack/thread-lifecycle.ts,
 * tasks/service.ts). The relay renders local copy for them instead of the
 * daemon's free text, which names sessions and threads.
 */
const SESSIONS_THREAD_OPS = new Set([
  "sessions create-thread",
  "sessions report",
  "sessions close-thread",
  "sessions thread-send",
]);
const TASK_DISPATCH_OPS = new Set(["tasks dispatch"]);
const THREAD_COMMAND_COPY: Readonly<Record<string, { message: string; suggestedAction: string }>> = {
  THREAD_MODEL_INVALID: {
    message: "Thread was not created: the requested model is invalid or incompatible with its runtime provider.",
    suggestedAction:
      "Pass a compatible --provider and --model together (for example --provider codex --model gpt-6-astra).",
  },
  THREAD_IDEMPOTENCY_KEY_REUSED: {
    message:
      "Thread was not created: this idempotency key already created a thread with a different message or runtime.",
    suggestedAction:
      "Reuse the same message and options to get the existing request back, or pass a new --idempotency-key for a different thread.",
  },
  THREAD_NO_SLACK_SURFACE: {
    message:
      "Thread was not created: there is no Slack chat to open it in (no Slack chat on this session, no Slack DM of the operator on the agent's main session, or a disabled Slack connection).",
    suggestedAction:
      "Ask from a Slack chat of this agent, talk to the agent once in your own Slack DM, or check the Slack connection with: ravi channels list",
  },
  THREAD_HOME_NOT_OPERATOR: {
    message:
      "Thread was not created: only the operator, in their own direct chat, can open a Slack thread from a chat outside Slack.",
    suggestedAction: "Ask the operator to request it from their own direct chat, or from Slack.",
  },
  THREAD_NOT_THREAD_CHILD: {
    message: "This command is available only inside a Slack thread child session.",
    suggestedAction: "Run it from the Slack thread's own session, or pass --session <thread session>",
  },
  THREAD_IDENTITY_MISMATCH: {
    message:
      "This session has the name of an open Slack thread but is not that thread's session; the thread lost its session.",
    suggestedAction: "Check the thread with: ravi sessions threads --session <parent session>",
  },
  THREAD_NOT_CHANNEL_ROOT: {
    message: "Only the channel session that owns these threads can send to them; this session is a thread.",
    suggestedAction: "Send from the parent channel session, or use ravi sessions report from the thread",
  },
  THREAD_NOT_FOUND: {
    message: "Slack thread not found for this session.",
    suggestedAction: "List the session's threads with: ravi sessions threads --all --session <parent session>",
  },
  THREAD_NOT_STARTED: {
    message: "The Slack thread has not started yet.",
    suggestedAction: "Retry once the thread is open: ravi sessions threads",
  },
  THREAD_SESSION_MISSING: {
    message: "The Slack thread's session no longer exists.",
    suggestedAction: "Start a new thread instead of sending to this one",
  },
  THREAD_PARENT_MISSING: {
    message: "The Slack thread's parent session no longer exists.",
    suggestedAction: "Check the parent channel session with: ravi sessions list --json",
  },
  THREAD_DECISIONS_PENDING: {
    message: "Thread has open decisions or an undelivered answer.",
    suggestedAction: "Answer pending decisions and verify delivery before closing.",
  },
  THREAD_TRIGGERS_PENDING: {
    message: "Thread still receives active triggers and cannot close.",
    suggestedAction:
      "Repoint each trigger with ravi triggers set <id> replySession <parent-session>, verify the destination, then retry sessions close-thread.",
  },
  THREAD_PARENT_RETURN_PENDING: {
    message: "A previous return to the parent session is still pending.",
    suggestedAction: "Retry after the parent session receives the pending return",
  },
};
/**
 * The same code means different things per command: `thread-send` refuses new work for a closed or idle
 * thread (src/sessions/thread-reuse.ts), while `close-thread --return` on an already closed thread
 * reports a return that was not delivered. Each gets its own copy, chosen by operation first.
 */
const THREAD_SEND_REUSE_COPY: Readonly<Record<string, { message: string; suggestedAction: string }>> = {
  THREAD_CLOSED: {
    message: "The thread is closed: it finished its work. New work goes to a new thread.",
    suggestedAction:
      'Start a new thread that carries it as context: ravi sessions create-thread "<request>" --from <thread>. Only if the message continues the same objective, send it again with --continue.',
  },
  THREAD_STALE: {
    message: "The thread has had no activity for days. New work goes to a new thread.",
    suggestedAction:
      'Start a new thread that carries it as context: ravi sessions create-thread "<request>" --from <thread>. Only if the message continues the same objective, send it again with --continue.',
  },
};
const CLOSE_THREAD_RETURN_UNDELIVERED_COPY = {
  message: "The thread was already closed; this return was not delivered to the parent session.",
  suggestedAction:
    'Send it with ravi sessions report --session <thread session> "<result>", or ask the parent session to relay it.',
};
const TASK_DISPATCH_COPY: Readonly<Record<string, { message: string; suggestedAction: string }>> = {
  TASK_SESSION_THREAD_IDENTITY_CONFLICT: {
    message:
      "The session name belongs to an open Slack thread whose session is gone or runs under another key; dispatching would create a session outside the thread.",
    suggestedAction:
      "Dispatch with another --session, or check the thread with: ravi sessions threads --session <parent session>",
  },
};

const DECISION_COMMAND_COPY: Readonly<Record<string, { message: string; suggestedAction: string }>> = {
  DECISION_NOT_FOUND: {
    message: "Decision or origin not found in this scope.",
    suggestedAction: "Use ravi decisions list from the authorized originating session.",
  },
  DECISION_NOT_OPEN: {
    message: "The decision is not open; answers are immutable.",
    suggestedAction: "Read ravi decisions show before recording a new question.",
  },
  DECISION_SELF_ANSWER: {
    message: "The waiting worker cannot answer its own decision.",
    suggestedAction: "Record the answer from the authorized parent session or operator CLI.",
  },
  DECISION_ORIGIN_MISMATCH: {
    message: "The originating thread or waiting session binding changed.",
    suggestedAction: "Inspect the thread and restore its original binding before retrying.",
  },
  DECISION_DELIVERY_UNCERTAIN: {
    message: "Runtime admission is uncertain; the answer will not be repeated automatically.",
    suggestedAction: "Have the local operator inspect the trace and use decisions resolve-delivery with evidence.",
  },
  DECISION_INVALID_KEY: {
    message: "Invalid decision key.",
    suggestedAction:
      "Use a slug of 1 to 64 lowercase letters, digits, dots, underscores or dashes, starting with a letter or digit.",
  },
  DECISION_INVALID_OWNER: {
    message: "Invalid decision owner.",
    suggestedAction: "Use human:<contact>, agent:<id> or unassigned.",
  },
  DECISION_INVALID_ASK: {
    message: "A non-empty question is required.",
    suggestedAction: "Pass --ask with the explicit question.",
  },
  DECISION_INVALID_ANSWER: {
    message: "A non-empty answer is required.",
    suggestedAction: "Pass --text with the explicit outcome.",
  },
};

/** `THREAD_NO_SLACK_SURFACE` by its `refusalReason`: each cause has its own next step. */
const THREAD_NO_SLACK_SURFACE_COPY: Readonly<Record<string, { message: string; suggestedAction: string }>> = {
  no_slack_chat: {
    message: "Thread was not created: this session has no Slack chat to open it in.",
    suggestedAction:
      "Ask for it from a Slack chat of this agent, or attach one to this session: ravi sessions attach <session> --chat <slack-chat-id>",
  },
  home_missing: {
    message: "Thread was not created: the agent's main session has no Slack DM of the operator to open it in.",
    suggestedAction: "Talk to the agent once in your own Slack DM, then ask again.",
  },
  home_in_channel: {
    message: "Thread was not created: the agent's main session answers in a Slack channel, not in the operator's DM.",
    suggestedAction: "Talk to the agent once in your own Slack DM, then ask again.",
  },
  no_owner: {
    message: "Thread was not created: this installation has no owner, so no Slack DM is proven to be the operator's.",
    suggestedAction: "Claim the installation from the operator's terminal (ravi owner claim), then ask again.",
  },
  owner_unreadable: {
    message: "Thread was not created: the installation owner could not be read.",
    suggestedAction: "Check the installation with: ravi doctor; then ask again.",
  },
  home_not_owners: {
    message: "Thread was not created: no Slack DM of the agent's main session belongs to the installation owner.",
    suggestedAction:
      "Talk to the agent once from your own Slack DM, with your Slack account linked to your contact (ravi link), then ask again.",
  },
  connection_disabled: {
    message: "Thread was not created: the Slack connection of the chat is disabled or has no credential.",
    suggestedAction: "Check and enable the Slack connection with: ravi channels list",
  },
  chat_incomplete: {
    message: "Thread was not created: the session's Slack chat has no channel id or account.",
    suggestedAction: "Check the chat with: ravi sessions subscriptions <session>",
  },
};

function threadCommandCatalogCopy(
  op: string,
  code: string,
  remote?: Record<string, unknown>,
): { message: string; suggestedAction: string } | undefined {
  if (
    SESSIONS_THREAD_OPS.has(op) &&
    code === "THREAD_NO_SLACK_SURFACE" &&
    typeof remote?.refusalReason === "string" &&
    Object.hasOwn(THREAD_NO_SLACK_SURFACE_COPY, remote.refusalReason)
  ) {
    return THREAD_NO_SLACK_SURFACE_COPY[remote.refusalReason];
  }
  if (op === "sessions thread-send" && Object.hasOwn(THREAD_SEND_REUSE_COPY, code)) return THREAD_SEND_REUSE_COPY[code];
  if (op === "sessions close-thread" && code === "THREAD_CLOSED") return CLOSE_THREAD_RETURN_UNDELIVERED_COPY;
  const table = SESSIONS_THREAD_OPS.has(op)
    ? THREAD_COMMAND_COPY
    : TASK_DISPATCH_OPS.has(op)
      ? TASK_DISPATCH_COPY
      : op.startsWith("decisions ")
        ? DECISION_COMMAND_COPY
        : undefined;
  return table && Object.hasOwn(table, code) ? table[code] : undefined;
}

function projectSessionsRuntimeDetails(remote: Record<string, unknown>): ContractErrorDetails {
  const details: ContractErrorDetails = {};
  const operation =
    typeof remote.operation === "string" && RUNTIME_REMOTE_OPERATION_PATTERN.test(remote.operation)
      ? remote.operation
      : undefined;
  if (
    typeof remote.code === "string" &&
    (remote.code === "RUNTIME_CONTROL_TIMEOUT" || remote.code === "RUNTIME_CONTROL_UNAVAILABLE")
  ) {
    details.retryable = isRetryableRuntimeControlCode(remote.code, operation);
  }
  if (typeof remote.activeTurn === "boolean") details.activeTurn = remote.activeTurn;
  if (typeof remote.turnId === "string" && RUNTIME_REMOTE_TURN_ID_PATTERN.test(remote.turnId)) {
    details.turnId = remote.turnId;
  }
  if (operation) details.operation = operation;
  if (remote.disabledReason === RUNTIME_CONTROL_DISABLED_REASON) details.disabledReason = remote.disabledReason;
  return details;
}

/**
 * Personal-connector commands. Their blocks tell the agent what to say and
 * where (a chat line, the reply target, a reconnect link), so the relay keeps
 * that copy instead of a generic line. Other failures get the local catalog.
 */
function isConnectorOp(op: string): boolean {
  return op.startsWith("gmail ") || op.startsWith("connectors ");
}

const CONNECTOR_REMOTE_MESSAGE_MAX = 1_200;
const CONNECTOR_CHAT_LINE_MAX = 300;
const CONNECTOR_REPLY_TO_VALUES = new Set(["same_chat"]);

/**
 * A connector block built by the daemon's turn classification: it is the only
 * kind that carries a chat line. Errors relayed from Link or the Console were
 * already reduced to catalog copy there and carry none.
 */
/**
 * A refusal for a person with no `ravi link` names what the daemon set in
 * motion (`linkFlow`, a fixed value); the copy is rebuilt here from it.
 */
function turnLinkRemoteCopy(
  remote: CompleteContractErrorBody["error"],
): { message: string; details: ContractErrorDetails } | null {
  return remote.code === "ACTOR_NOT_LINKED" ? turnLinkContract(remote.linkFlow) : null;
}

function connectorTurnRemoteCopy(
  op: string,
  remote: CompleteContractErrorBody["error"],
): { message: string; details: ContractErrorDetails } | null {
  if (!isConnectorOp(op) || !remote.code.startsWith("CONNECTOR_")) return null;
  const chatLine = boundedRemoteLine(remote.chatLine, CONNECTOR_CHAT_LINE_MAX, "chatLine");
  if (!chatLine) return null;
  const message = boundedRemoteLine(remote.message, CONNECTOR_REMOTE_MESSAGE_MAX);
  if (!message) return null;
  const details: ContractErrorDetails = { chatLine };
  const chatLinePt = boundedRemoteLine(remote.chatLinePt, CONNECTOR_CHAT_LINE_MAX, "chatLinePt");
  if (chatLinePt) details.chatLinePt = chatLinePt;
  if (typeof remote.replyTo === "string" && CONNECTOR_REPLY_TO_VALUES.has(remote.replyTo)) {
    details.replyTo = remote.replyTo;
  }
  const reconnectLink = connectorConsoleLink(remote.reconnectLink, "/connectors");
  if (reconnectLink) details.reconnectLink = reconnectLink;
  Object.assign(details, connectorApprovalDetails(remote));
  Object.assign(details, connectorConsentDetails(remote));
  return { message, details };
}

/**
 * Library and Console-backed commands whose refusals the daemon writes for
 * the agent: a Library conflict (`conflict`), an item out of the session's
 * view (`view`), a missing view, a private Page on a turn that is not the
 * operator's own. Their message and next step are the public envelope the
 * daemon already built (local copy, or Console copy it sanitized), so the
 * relay keeps them and a few typed details instead of "Remote command failed".
 */
const LIBRARY_REMOTE_GROUPS = ["skills ", "themes ", "widgets ", "agents requests"];
const LIBRARY_REMOTE_OPS = new Set([
  "agents search",
  "agents install",
  "agents update",
  "agents publish",
  "agents directory",
  "agents ask",
  "pages read",
]);
function remoteFailureMessage(op: string, code?: string): string {
  return `${op} failed (${code ?? "COMMAND_FAILED"}). Check the input with '${op} --help'; report the requestId if it persists.`;
}

function safeRequestId(value: unknown): string | undefined {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value) ? value : undefined;
}
// `pages domains` relays Console's DNS instruction: the code says external DNS
// work is pending, and the steps are projected field by field (domain-setup.ts).
const PAGES_DOMAINS_OP = "pages domains";
const DOMAIN_SETUP_SUGGESTED_ACTION =
  "complete the displayed DNS action, wait for propagation, then rerun the same command";
const REMOTE_GENERIC_BLOCKED = "Remote command was blocked by policy.";
const LIBRARY_REMOTE_MESSAGE_MAX = 1_200;
const LIBRARY_REMOTE_ACTION_MAX = 600;
const LIBRARY_REMOTE_TOKEN_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const LIBRARY_REMOTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,63}$/;
const LIBRARY_REMOTE_FILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LIBRARY_REMOTE_REF_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}\/[a-z0-9][a-z0-9-]{0,63}$/;

export function isLibraryRemoteOp(op: string): boolean {
  return LIBRARY_REMOTE_OPS.has(op) || LIBRARY_REMOTE_GROUPS.some((prefix) => op.startsWith(prefix));
}

/**
 * `meetings read` and `agenda` refuse turns that are not the operator's own
 * (meetings/read.ts). The daemon wrote the refusal for the agent: the rule
 * that decided (`turn`), the next step and, when the operator asked in a
 * group, the line to send them to their own chat. The relay keeps that copy
 * instead of "Remote command was blocked by policy."
 */
const OPERATOR_ONLY_REMOTE_CODES: ReadonlyMap<string, (op: string) => boolean> = new Map([
  ["MEETING_ACCESS_DENIED", (op: string) => op === "meetings read"],
  ["CALENDAR_ACCESS_DENIED", (op: string) => op.startsWith("agenda ")],
]);

function isOperatorOnlyRefusal(op: string, code: string): boolean {
  return OPERATOR_ONLY_REMOTE_CODES.get(code)?.(op) ?? false;
}

/** Preserve the daemon's public actor refusal without copying arbitrary remote details. */
function actorUnknownRemoteCopy(
  body: CompleteContractErrorBody,
): { message: string; details: ContractErrorDetails } | null {
  const remote = body.error;
  if (body.outcome !== "blocked" || remote.code !== "ACTOR_UNKNOWN") return null;
  const message = boundedRemoteLine(remote.message, LIBRARY_REMOTE_MESSAGE_MAX);
  if (!message) return null;
  const details: ContractErrorDetails = {};
  const suggestedAction = boundedRemoteLine(remote.suggestedAction, LIBRARY_REMOTE_ACTION_MAX, "suggestedAction");
  if (suggestedAction) details.suggestedAction = suggestedAction;
  switch (remote.refusalReason) {
    case "agent_relay":
      details.refusalReason = remote.refusalReason;
      if (typeof remote.handoff === "string" && (RELAY_HANDOFF_MISSES as readonly string[]).includes(remote.handoff)) {
        details.handoff = remote.handoff;
      }
      break;
    case "ended":
    case "unknown":
      details.refusalReason = remote.refusalReason;
      break;
    case "routine_not_operator_owned": {
      details.refusalReason = remote.refusalReason;
      if (remote.routine === "cron" || remote.routine === "trigger") details.routine = remote.routine;
      const jobId = boundedRemoteField(remote, ["jobId"], /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 128);
      // A routine created from another routine's turn is owned by that automation.
      const ownerPrincipal = boundedRemoteField(
        remote,
        ["ownerPrincipal"],
        /^(?:unknown|(?:agent|contact):[A-Za-z0-9][A-Za-z0-9._-]{0,127}|automation:[A-Za-z0-9][A-Za-z0-9._:-]{0,123})$/,
        136,
      );
      if (jobId) details.jobId = jobId;
      if (ownerPrincipal) details.ownerPrincipal = ownerPrincipal;
      break;
    }
    case "routine_shared_session":
    case "routine_answers_elsewhere": {
      details.refusalReason = remote.refusalReason;
      if (remote.routine === "trigger") details.routine = remote.routine;
      const jobId = boundedRemoteField(remote, ["jobId"], /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 128);
      if (jobId) details.jobId = jobId;
      break;
    }
  }
  return { message, details };
}

function operatorOnlyRemoteCopy(
  op: string,
  body: CompleteContractErrorBody,
): { message: string; details: ContractErrorDetails } | null {
  const remote = body.error;
  if (body.outcome !== "blocked" || !isOperatorOnlyRefusal(op, remote.code)) return null;
  const message = boundedRemoteLine(remote.message, LIBRARY_REMOTE_MESSAGE_MAX);
  if (!message) return null;
  const details: ContractErrorDetails = {};
  const suggestedAction = boundedRemoteLine(remote.suggestedAction, LIBRARY_REMOTE_ACTION_MAX, "suggestedAction");
  if (suggestedAction) details.suggestedAction = suggestedAction;
  for (const key of ["refusal", "turn"] as const) {
    const value = remote[key];
    if (typeof value === "string" && LIBRARY_REMOTE_TOKEN_PATTERN.test(value)) details[key] = value;
  }
  const chatLine = boundedRemoteLine(remote.chatLine, CONNECTOR_CHAT_LINE_MAX, "chatLine");
  if (chatLine) {
    details.chatLine = chatLine;
    const chatLinePt = boundedRemoteLine(remote.chatLinePt, CONNECTOR_CHAT_LINE_MAX, "chatLinePt");
    if (chatLinePt) details.chatLinePt = chatLinePt;
    if (typeof remote.replyTo === "string" && CONNECTOR_REPLY_TO_VALUES.has(remote.replyTo)) {
      details.replyTo = remote.replyTo;
    }
  }
  return { message, details };
}

/**
 * Text mode prints the message and the issues; a public refusal's next step
 * is printed too when no issue already carries it.
 */
export function remoteNextStepLine(error: ContractError): string | null {
  if (
    !isLibraryRemoteOp(error.op) &&
    !isOperatorOnlyRefusal(error.op, error.code) &&
    error.code !== "ACTOR_UNKNOWN" &&
    !safeRequestId(error.details.requestId)
  )
    return null;
  const next = error.details.suggestedAction;
  if (typeof next !== "string" || !next.trim()) return null;
  const issues = Array.isArray(error.details.issues) ? error.details.issues : [];
  const carried = issues.some(
    (issue) => issue && typeof issue === "object" && (issue as { code?: unknown }).code === "SUGGESTED_ACTION",
  );
  const requestId = safeRequestId(error.details.requestId);
  const diagnosticId = safeRequestId(error.details.diagnosticRequestId);
  return carried
    ? requestId
      ? `requestId: ${requestId}`
      : null
    : `Next: ${next}${requestId ? ` (requestId: ${requestId}${diagnosticId ? `; diagnosticRequestId: ${diagnosticId}` : ""})` : ""}`;
}

function libraryRemoteCopy(
  op: string,
  body: CompleteContractErrorBody,
): { message: string; details: ContractErrorDetails } | null {
  // Usage errors keep their issue-first projection; denials and the write brake keep theirs.
  if (!isLibraryRemoteOp(op) || body.outcome === "denied" || body.outcome === "usage_error") return null;
  if (isRemoteWriteBrake(body)) return null;
  const remote = body.error;
  const message = boundedRemoteLine(remote.message, LIBRARY_REMOTE_MESSAGE_MAX);
  if (!message) return null;
  const details: ContractErrorDetails = {};
  const suggestedAction = boundedRemoteLine(remote.suggestedAction, LIBRARY_REMOTE_ACTION_MAX, "suggestedAction");
  if (suggestedAction) details.suggestedAction = suggestedAction;
  // `reason` never arrives: the envelope redacts it as free text, so `conflict` carries the code.
  for (const key of ["conflict", "proposalStatus", "turn"] as const) {
    const value = remote[key];
    if (typeof value === "string" && LIBRARY_REMOTE_TOKEN_PATTERN.test(value)) details[key] = value;
  }
  for (const key of ["currentVersion", "baseVersion", "errors", "warnings"] as const) {
    const value = remote[key];
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) details[key] = value;
  }
  if (typeof remote.ref === "string" && LIBRARY_REMOTE_REF_PATTERN.test(remote.ref)) details.ref = remote.ref;
  if (remote.scope === "org" || remote.scope === "project") details.scope = remote.scope;
  if (typeof remote.project === "string" && LIBRARY_REMOTE_FILE_PATTERN.test(remote.project)) {
    details.project = remote.project;
  }
  if (typeof remote.viewProject === "string" && LIBRARY_REMOTE_FILE_PATTERN.test(remote.viewProject)) {
    details.viewProject = remote.viewProject;
  }
  if (typeof remote.archived === "boolean") details.archived = remote.archived;
  const view = libraryRemoteView(remote.view);
  if (view) details.view = view;
  const existing = boundedStringList(remote.existing, LIBRARY_REMOTE_FILE_PATTERN);
  if (existing) details.existing = existing;
  return { message, details };
}

/** `{ organization, project, source }`: names only, each a short identifier or null. */
function libraryRemoteView(value: unknown): Record<string, string | null> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const view: Record<string, string | null> = {};
  for (const key of ["organization", "project", "source"] as const) {
    const entry = record[key];
    view[key] = typeof entry === "string" && LIBRARY_REMOTE_NAME_PATTERN.test(entry) ? entry : null;
  }
  return view.organization || view.project ? view : undefined;
}

const CONNECTOR_CONSENT_PATH = /\/connectors\/consent\/([A-Za-z0-9_-]{16,256})$/;

/**
 * What a consent answer needs to be acted on: the person's consent page (only
 * a Console `/connectors/consent/<token>` page, under the link rules below)
 * and its expiry.
 */
function connectorConsentDetails(remote: CompleteContractErrorBody["error"]): ContractErrorDetails {
  if (remote.code !== "CONNECTOR_CONSENT_REQUIRED" || typeof remote.consentLink !== "string") return {};
  let pathname: string;
  try {
    pathname = new URL(remote.consentLink).pathname;
  } catch {
    return {};
  }
  const token = CONNECTOR_CONSENT_PATH.exec(pathname)?.[1];
  const consentLink = token ? connectorConsoleLink(remote.consentLink, `/connectors/consent/${token}`) : undefined;
  if (!consentLink) return {};
  const details: ContractErrorDetails = { consentLink };
  const expiresAt = connectorExpiresAt(remote.expiresAt);
  if (expiresAt) details.expiresAt = expiresAt;
  return details;
}

const CONNECTOR_EXPIRES_AT_MAX = 64;

/**
 * What an approval answer needs to be acted on: the approval id, its Console
 * page, its expiry and the flag to re-run with. Each is kept only in the
 * shape the daemon builds: the page is the approval page of that id and the
 * flag names that id.
 */
function connectorApprovalDetails(remote: CompleteContractErrorBody["error"]): ContractErrorDetails {
  const approvalId = remote.approvalId;
  if (typeof approvalId !== "string" || !APPROVAL_ID_PATTERN.test(approvalId)) return {};
  const details: ContractErrorDetails = { approvalId };
  const approvalLink = connectorConsoleLink(remote.approvalLink, `/connectors/approvals/${approvalId}`);
  if (approvalLink) details.approvalLink = approvalLink;
  if (remote.retryWith === `--approval ${approvalId}`) details.retryWith = remote.retryWith;
  const expiresAt = connectorExpiresAt(remote.expiresAt);
  if (expiresAt) details.expiresAt = expiresAt;
  return details;
}

function connectorExpiresAt(value: unknown): string | undefined {
  return typeof value === "string" &&
    value.length <= CONNECTOR_EXPIRES_AT_MAX &&
    !hasControlCharacters(value) &&
    Number.isFinite(Date.parse(value))
    ? value
    : undefined;
}

/** A message, or a chat line under `detailKey` (sanitized as the envelope sanitizes that detail, links kept). */
function boundedRemoteLine(value: unknown, max: number, detailKey?: string): string | undefined {
  if (typeof value !== "string" || value.length > max || hasControlCharacters(value)) return undefined;
  if (/^Inspect redacted (?:remote|runtime) logs/.test(value)) return undefined;
  const safe = detailKey ? sanitizePublicValue(value, detailKey) : sanitizePublicContractMessage(value);
  return typeof safe === "string" && safe.trim() && safe.length <= max ? safe : undefined;
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Only a Console page whose path ends with `suffix` (the connectors page, an
 * approval or consent page): https (http on localhost), no credentials, query
 * or fragment.
 */
function connectorConsoleLink(value: unknown, suffix: string): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) return undefined;
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.endsWith(suffix) ||
    !/^(?:\/[A-Za-z0-9._-]+)*$/.test(url.pathname.slice(0, url.pathname.length - suffix.length))
  ) {
    return undefined;
  }
  return `${url.origin}${url.pathname}`;
}

const REMOTE_DRY_RUN_MESSAGE = "Dry-run: nothing was written. Re-run with --execute to perform the write.";
// A preview of a write that break-glass refuses from an agent turn: --execute from this turn would be refused too.
const REMOTE_APPROVAL_DRY_RUN_MESSAGE =
  "Dry-run: nothing was written. Applying this change needs the operator: an agent turn cannot apply it, so --execute from here is refused.";
const REMOTE_APPROVAL_DRY_RUN_ACTION =
  "Show the plan to the operator and ask them to run this same command with --execute from the host terminal";

const REMOTE_OWNER_APPROVAL_DRY_RUN_MESSAGE =
  "Dry-run: nothing was written. This change needs the owner's approval: --execute from an agent turn is refused, and the owner approves it in their own channel.";
const REMOTE_AGENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** The owner request a preview names, rebuilt locally from a validated agent id only. */
function remoteOwnerRequestCommand(body: CompleteContractErrorBody): string | null {
  const plan = body.error.plan as Record<string, unknown> | undefined;
  if (!plan || plan.approvalMode !== "owner-request") return null;
  const agentId = plan.agentId;
  if (typeof agentId !== "string" || !REMOTE_AGENT_ID_PATTERN.test(agentId)) return null;
  return `ravi permissions request full-access --to agent:${agentId} --execute`;
}

/** The write brake of a preview that break-glass would refuse (plan.approvalRequired, set by break-glass.ts). */
function isRemoteApprovalBrake(body: CompleteContractErrorBody): boolean {
  const plan = body.error.plan;
  return (
    isRemoteWriteBrake(body) &&
    Boolean(plan) &&
    typeof plan === "object" &&
    !Array.isArray(plan) &&
    (plan as Record<string, unknown>).approvalRequired === true
  );
}

function isRemoteWriteBrake(body: CompleteContractErrorBody): boolean {
  return body.outcome === "blocked" && body.error.code === "WRITE_REQUIRES_EXECUTE";
}

function remoteContractFailureMessage(
  op: string,
  outcome: CompleteContractErrorBody["outcome"],
  issues?: ReturnType<typeof projectPublicIssues>,
  sourceMessage?: string,
  code?: string,
  remote?: Record<string, unknown>,
): string {
  if (outcome === "denied") return sanitizePublicContractMessage(sourceMessage) ?? "Remote gateway denied the command.";
  // A Console refusal keeps the title the CLI that met it wrote, whatever the code and whatever structured issues come
  // with it: the decision is the stamp in the envelope, never a phrase in the message. The guards of the other paths still
  // apply to the text.
  if (remote?.consoleRefusal === true && typeof code === "string" && CONSOLE_REFUSAL_CODES.has(code)) {
    const refusalTitle = boundedRemoteLine(sourceMessage, LIBRARY_REMOTE_MESSAGE_MAX);
    if (
      refusalTitle &&
      typeof sourceMessage === "string" &&
      !looksLikeProviderDump(sourceMessage) &&
      !/\bctx_/.test(sourceMessage)
    ) {
      return refusalTitle;
    }
  }
  if (outcome === "usage_error") return remoteValidationFailureMessage(issues, sourceMessage, true);
  if (op === PAGES_DOMAINS_OP && code === "DOMAIN_SETUP_REQUIRED" && sourceMessage) {
    return safeDomainSetupMessage(sourceMessage);
  }
  if (isConnectorOp(op) && code && (outcome === "failed" || code.startsWith("CONNECTOR_"))) {
    const catalog = cloudContractCatalogCopy(code);
    if (catalog) return catalog.message;
  }
  // The write brake is a dry-run, not a policy denial: say how to proceed with local copy.
  if (outcome === "blocked" && code === "WRITE_REQUIRES_EXECUTE") return REMOTE_DRY_RUN_MESSAGE;
  // The turn-chat refusal of a media sender: fixed local copy, whatever the daemon wrote and whichever sender met it.
  if (outcome === "blocked" && code === MEDIA_TARGET_NOT_TURN_CHAT) return MEDIA_TARGET_NOT_TURN_CHAT_MESSAGE;
  if (outcome === "blocked") return REMOTE_GENERIC_BLOCKED;
  if (issues?.[0]) return remoteValidationFailureMessage(issues, sourceMessage);
  if (code === "PAYLOAD_INVALID") return remoteValidationFailureMessage(issues, sourceMessage);
  if (op === "media send" && code) {
    const catalog = localMediaSendCatalogCopy(code);
    if (catalog) return catalog.message;
  }
  if (code) {
    const catalog =
      sessionsRuntimeCatalogCopy(op, code) ??
      threadCommandCatalogCopy(op, code, remote) ??
      taskProfileCatalogCopy(op, code);
    if (catalog) return catalog.message;
  }
  if (IDENTITY_LINK_OPS.has(op) && code) {
    const catalog = cloudContractCatalogCopy(code);
    if (catalog) return catalog.message;
  }
  // The daemon's text never crosses for a publication; a known code still reads what happened, from typed fields.
  if (op === "pr publish") {
    return (
      (code && publicationFailureHeadline(code, projectPublicationDetails(remote ?? {}))) ||
      remoteFailureMessage(op, code)
    );
  }
  const safe = boundedRemoteLine(sourceMessage, LIBRARY_REMOTE_MESSAGE_MAX);
  return safe &&
    !/^(?:Remote command failed\.?|Command could not be completed\.?|Command failed unexpectedly\.?)$/.test(safe)
    ? safe
    : remoteFailureMessage(op, code);
}

function remoteValidationFailureMessage(
  issues?: ReturnType<typeof projectPublicIssues>,
  sourceMessage?: unknown,
  canonical = false,
): string {
  const first = issues?.[0];
  if (first) {
    const path = first.path.filter((item) => item !== "<unknown>").join(".");
    return path ? `${path}: ${first.message}` : first.message;
  }
  // A validated contract already declares a public diagnostic. Keep the bounded
  // single-line redactor, not a vocabulary allowlist that can erase handler guidance.
  // Unstructured responses still need the narrower local-validation projection.
  const safe = boundedRemoteLine(sourceMessage, LIBRARY_REMOTE_MESSAGE_MAX);
  if (
    safe &&
    typeof sourceMessage === "string" &&
    !looksLikeProviderDump(sourceMessage) &&
    !/\bctx_/.test(sourceMessage)
  ) {
    if (canonical) return safe;
    if (
      safe === sourceMessage &&
      (REMOTE_PROFILE_INSPECTION_MESSAGE.test(safe) ||
        safe ===
          "No capabilities found for this profile. Provide --capabilities <permission>:<objectType>:<objectId> to create or bootstrap it." ||
        safe === "Profile is unknown. Run 'ravi skills show permissions' to inspect built-in profiles.")
    )
      return safe;
    const projected = projectPublicIssues([{ path: [], code: "invalid", message: safe }])?.[0]?.message;
    if (projected && isSafeLocalPayloadMessage(projected)) return projected;
  }
  return "Remote gateway rejected the command input.";
}

function projectRemoteProfileChoices(
  value: unknown,
): { acceptedValues: string[]; acceptedValuesTruncated?: true } | undefined {
  if (!Array.isArray(value)) return undefined;
  const choices: string[] = [];
  for (const item of value) {
    if (
      typeof item !== "string" ||
      !REMOTE_PROFILE_VALUE_PATTERN.test(item) ||
      /\b(?:ctx_|rctx_|sk-)/.test(item) ||
      redactDiagnosticText(item) !== item
    )
      continue;
    if (choices.length === REMOTE_PROFILE_CHOICES_MAX)
      return { acceptedValues: choices, acceptedValuesTruncated: true };
    choices.push(item);
  }
  return choices.length ? { acceptedValues: choices } : undefined;
}

function remoteSuggestedAction(op: string, outcome: CompleteContractErrorBody["outcome"], code?: string): string {
  if (outcome === "denied") return "Request the required remote permission before retrying the command";
  if (outcome === "usage_error" && code === "PAYLOAD_INVALID") return "Correct the command input and retry";
  if (outcome === "usage_error") return `Inspect '${op} --help' and retry with valid input`;
  if (outcome === "blocked" && code === "WRITE_REQUIRES_EXECUTE")
    return `Re-run '${op}' adding --execute to perform the write`;
  if (outcome === "blocked" && code === "FULL_ACCESS_APPROVAL_REQUIRED" && /^permissions (allow|resolve)$/.test(op))
    return "Full access needs an approver's decision: run 'ravi permissions request full-access --to contact:<id> --chat <chat-id> --agent <executor> --execute'";
  if (outcome === "blocked") return "Review the remote policy block before retrying the command";
  return `Check '${op} --help' and report code ${code ?? "COMMAND_FAILED"} with requestId to the operator before retrying`;
}

function boundedStringList(value: unknown, pattern: RegExp): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === "string" && pattern.test(item))
    .map((item) => sanitizePublicValue(item))
    .filter((item): item is string => typeof item === "string" && pattern.test(item))
    .slice(0, 32);
  return items.length > 0 ? items : undefined;
}

/**
 * The gateway never serves this command (stage `terminal_only`, set by the dispatcher): no grant changes the refusal,
 * so the advice is where it runs, never "request the permission" (11/12: an agent reported it as a missing grant).
 */
const REMOTE_TERMINAL_ONLY_STAGE = "terminal_only";

function isRemoteTerminalOnlyDenial(body: CompleteContractErrorBody): boolean {
  return (
    body.outcome === "denied" &&
    body.error.code === "PERMISSION_DENIED" &&
    boundedRemoteField(body.error, ["stage"], REMOTE_DENIAL_STAGE_PATTERN) === REMOTE_TERMINAL_ONLY_STAGE
  );
}

/** Fixed copy, same as the dispatcher's: never a command line rebuilt from the request (a preview's flags would drop). */
const REMOTE_TERMINAL_ONLY_SUGGESTED_ACTION =
  "No permission grant changes this: ask the operator to run the original request in a terminal on the Ravi host, outside an agent turn";

function projectRemoteDenial(body: CompleteContractErrorBody): ContractErrorDetails | undefined {
  if (body.outcome !== "denied") return undefined;
  const remote = body.error;
  const details: ContractErrorDetails = { authorizationDecision: "denied" };
  const capability = remoteCapability(remote);
  if (capability) details.capability = capability;
  const stage = boundedRemoteField(remote, ["stage", "denialStage", "denial_stage"], REMOTE_DENIAL_STAGE_PATTERN);
  if (stage) details.stage = stage;
  const denialId = remoteDenialId(remote);
  if (denialId !== undefined) details.denialId = denialId;
  return details;
}

/** Canonical capability from a structured field or from the server's `Missing capability:` line. */
function remoteCapability(remote: Record<string, unknown>): string | undefined {
  const structured = boundedRemoteField(
    remote,
    ["capability", "requiredCapability", "missingCapability"],
    REMOTE_CAPABILITY_PATTERN,
    REMOTE_CAPABILITY_MAX,
  );
  if (structured) return structured;
  if (typeof remote.message !== "string") return undefined;
  const match = remote.message.match(MISSING_CAPABILITY_LINE_PATTERN);
  const candidate = match?.[1]?.trim();
  if (!candidate || candidate.length > REMOTE_CAPABILITY_MAX) return undefined;
  return REMOTE_CAPABILITY_PATTERN.test(candidate) ? candidate : undefined;
}

function boundedRemoteField(
  record: Record<string, unknown>,
  keys: string[],
  pattern: RegExp,
  max = 64,
): string | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.length <= max && pattern.test(value)) return value;
  }
  return undefined;
}

function remoteDenialId(remote: Record<string, unknown>): number | undefined {
  for (const key of ["denialId", "denial_id"]) {
    const value = remote[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
    if (typeof value === "string" && REMOTE_DENIAL_ID_PATTERN.test(value)) {
      const parsed = Number(value);
      if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

function isRemoteLoginWait(remote: CompleteContractErrorBody["error"]): boolean {
  return (
    (remote.code === "CONSOLE_REQUEST_TIMEOUT" || remote.code === "CONSOLE_REQUEST_CANCELLED") &&
    remote.transient === false &&
    remote.mayHaveRun === false
  );
}

function projectRemoteContractDetails(
  op: string,
  body: CompleteContractErrorBody,
  status: number,
): ContractErrorDetails {
  const remote = body.error;
  const details: ContractErrorDetails = {
    retryable: remote.retryable,
    // A transient failure that may have run (a busy daemon, a timeout after the effect) must reach the agent as
    // such, or it treats the outcome as a plain failure and repeats a write blind. Booleans only, and an explicit
    // `false` ("nothing ran") stays `false`: it is a different decision from the field being absent.
    // `transient: false` next to a known `mayHaveRun` is a failure that is not temporary (a wait for a new login): it
    // keeps both, so the remote JSON says what the local envelope says.
    ...(typeof remote.transient === "boolean" ? { transient: remote.transient } : {}),
    ...(typeof remote.transient === "boolean" && typeof remote.mayHaveRun === "boolean"
      ? { mayHaveRun: remote.mayHaveRun }
      : {}),
    status,
    ...(typeof remote.cause === "string" ? { cause: redactDiagnosticText(remote.cause) } : {}),
    ...(remote.context ? { context: projectDiagnosticContext(remote.context) } : {}),
    ...(body.outcome === "denied" && typeof remote.cause !== "string"
      ? {
          cause: redactDiagnosticText(remote.message),
          context: { ...projectDiagnosticContext(remote.context), operation: op, status },
        }
      : {}),
  };
  if (safeRequestId(remote.diagnosticRequestId))
    details.diagnosticRequestId = safeRequestId(remote.diagnosticRequestId);
  if (remote.consoleRefusal === true && CONSOLE_REFUSAL_CODES.has(remote.code)) details.consoleRefusal = true;
  const denial = projectRemoteDenial(body);
  if (denial) Object.assign(details, denial);
  const mediaCatalog = op === "media send" ? localMediaSendCatalogCopy(remote.code) : undefined;
  const runtimeCatalog = sessionsRuntimeCatalogCopy(op, remote.code);
  // A missing/hidden resource is intentionally indistinguishable. A remote
  // diagnostic must not reintroduce the resource name removed by access policy.
  if (runtimeCatalog && remote.code === "SESSION_NOT_FOUND") {
    details.cause = runtimeCatalog.message;
    details.context = { operation: op, status };
  }
  const threadCatalog = threadCommandCatalogCopy(op, remote.code, remote);
  const profileCatalog = body.outcome === "failed" ? taskProfileCatalogCopy(op, remote.code) : undefined;
  const identityCatalog = IDENTITY_LINK_OPS.has(op) ? cloudContractCatalogCopy(remote.code) : undefined;
  const connectorCatalog =
    isConnectorOp(op) && (body.outcome === "failed" || remote.code.startsWith("CONNECTOR_"))
      ? cloudContractCatalogCopy(remote.code)
      : undefined;
  // An automation guard refusal names its cause; its advice is fixed copy, never the generic
  // "request the permission", which sent an agent to ask full access for the operator (24/11).
  const automationHold =
    body.outcome === "denied" && remote.code === "PERMISSION_DENIED" && isAutomationHoldCause(remote.automationHold)
      ? remote.automationHold
      : undefined;
  if (automationHold) {
    details.automationHold = automationHold;
    details.suggestedAction = AUTOMATION_HOLD_SUGGESTED_ACTION[automationHold];
  } else if (isRemoteTerminalOnlyDenial(body)) {
    details.suggestedAction = REMOTE_TERMINAL_ONLY_SUGGESTED_ACTION;
  } else if (op === PAGES_DOMAINS_OP && remote.code === "DOMAIN_SETUP_REQUIRED") {
    details.suggestedAction = DOMAIN_SETUP_SUGGESTED_ACTION;
    const domainSetup = projectPageDomainSetups(remote.domainSetup);
    if (domainSetup) details.domainSetup = domainSetup;
  } else if (body.outcome === "blocked" && remote.code === MEDIA_TARGET_NOT_TURN_CHAT) {
    details.suggestedAction = mediaTargetNotTurnChatAction(remote.field);
  } else if (mediaCatalog) {
    details.suggestedAction = mediaCatalog.suggestedAction;
  } else if (runtimeCatalog) {
    details.suggestedAction = runtimeCatalog.suggestedAction;
    Object.assign(details, projectSessionsRuntimeDetails(remote));
  } else if (threadCatalog) {
    details.suggestedAction = threadCatalog.suggestedAction;
    if (op === "sessions close-thread" && remote.code === "THREAD_TRIGGERS_PENDING") {
      const triggerIds = boundedStringList(remote.triggerIds, /^[a-f0-9]{8}$/);
      if (triggerIds) {
        details.triggerIds = triggerIds;
        details.suggestedAction = `Active triggers: ${triggerIds.join(", ")}. ${threadCatalog.suggestedAction}`;
      }
    }
  } else if (profileCatalog) {
    details.suggestedAction = profileCatalog.suggestedAction;
  } else if (isRemoteLoginWait(remote) && (identityCatalog || connectorCatalog)) {
    // A wait for a new login (the one pair this process's own classifier produces: not transient, nothing ran): the local
    // words say what to do. The generic catalog line of an identity or connector op would send the person to repeat a read.
    // Any other op keeps the words the daemon sent (a partial import says how many rows exist and how to resume it).
    details.suggestedAction = LOGIN_RENEWAL_NEXT_STEP;
  } else if (identityCatalog && body.outcome === "failed") {
    details.suggestedAction = identityCatalog.suggestedAction;
  } else if (connectorCatalog) {
    details.suggestedAction = connectorCatalog.suggestedAction;
  } else if (typeof remote.suggestedAction === "string" || isRemoteWriteBrake(body)) {
    const usageAction =
      body.outcome === "usage_error" &&
      typeof remote.suggestedAction === "string" &&
      !looksLikeProviderDump(remote.suggestedAction) &&
      !/\bctx_/.test(remote.suggestedAction)
        ? boundedRemoteLine(remote.suggestedAction, LIBRARY_REMOTE_ACTION_MAX)
        : undefined;
    details.suggestedAction =
      body.outcome === "usage_error"
        ? (usageAction ?? remoteSuggestedAction(op, body.outcome, remote.code))
        : body.outcome === "failed"
          ? (boundedRemoteLine(remote.suggestedAction, LIBRARY_REMOTE_ACTION_MAX) ??
            remoteSuggestedAction(op, body.outcome, remote.code))
          : remoteSuggestedAction(op, body.outcome, remote.code);
  }
  if (!details.suggestedAction) details.suggestedAction = remoteSuggestedAction(op, body.outcome, remote.code);
  for (const key of ["field", "argument"] as const) {
    const value = remote[key];
    if (
      typeof value === "string" &&
      (key === "argument" ? REMOTE_FLAG_PATTERN : /^[a-z][A-Za-z0-9_]{0,63}$/).test(value)
    )
      details[key] = value;
  }
  const suggestions = boundedStringList(remote.suggestions, REMOTE_SUGGESTION_ID_PATTERN);
  if (suggestions) details.suggestions = suggestions;
  const acceptedFlags = boundedStringList(remote.acceptedFlags, REMOTE_FLAG_PATTERN);
  if (acceptedFlags) details.acceptedFlags = acceptedFlags;
  const acceptedPositionals = boundedStringList(remote.acceptedPositionals, REMOTE_POSITIONAL_PATTERN);
  if (acceptedPositionals) details.acceptedPositionals = acceptedPositionals;
  const profileChoices = projectRemoteProfileChoices(remote.acceptedValues);
  if (profileChoices) {
    Object.assign(details, profileChoices);
    if (remote.acceptedValuesTruncated === true) details.acceptedValuesTruncated = true;
  }
  const inspectCommands = projectPermissionProfileInspectionCommands(remote.inspectCommands);
  if (inspectCommands) details.inspectCommands = inspectCommands;
  // A Ravi App CLI that ran and failed (spec apps/router, "Failed App Output"): its exit status is a bare integer and
  // what it reported is labeled data (`appReported`), not the envelope's message or next step. Both exist for
  // `apps run` only, and the `cause` already crossed with the other diagnostics.
  if (op === "apps run") {
    if (typeof remote.appExitCode === "number" && Number.isSafeInteger(remote.appExitCode) && remote.appExitCode >= 0) {
      details.appExitCode = remote.appExitCode;
    }
    const appReported = projectAppReported(remote.appReported);
    if (appReported) details.appReported = appReported;
  }
  if (typeof remote.dryRun === "boolean") details.dryRun = remote.dryRun;
  const issues = projectPublicIssues(remote.issues);
  if (issues) details.issues = issues;
  const plan = projectRemotePlan(remote.plan);
  const plannedDns = op === PAGES_DOMAINS_OP ? projectPlannedDomainDns(remote.plan) : undefined;
  if (plan || plannedDns) details.plan = { ...(plan ?? {}), ...(plannedDns ? { dnsSetup: plannedDns } : {}) };
  if (op === "pr publish") {
    delete details.plan;
    Object.assign(details, projectPublicationDetails(remote));
    details.suggestedAction =
      body.outcome === "failed"
        ? publicationRecoveryAction(remote.code, details)
        : remoteSuggestedAction(op, body.outcome, remote.code);
  }
  return details;
}

/** The planned CNAMEs of a `pages domains` dry-run, rebuilt locally from validated hostnames only. */
function projectPlannedDomainDns(plan: unknown): ReturnType<typeof plannedPageDomainDns> | undefined {
  const entries =
    plan && typeof plan === "object" && !Array.isArray(plan) ? (plan as Record<string, unknown>).dnsSetup : null;
  if (!Array.isArray(entries)) return undefined;
  const setups = projectPageDomainSetups(
    entries.map((entry) => ({ ...(entry && typeof entry === "object" ? entry : {}), state: "ownership_pending" })),
  );
  return setups ? plannedPageDomainDns(setups.map((setup) => setup.hostname)) : undefined;
}

function plannedDomainDnsHint(plan: unknown): string | null {
  const planned = projectPlannedDomainDns(plan);
  return planned?.length ? plannedPageDomainDnsLines(planned.map((entry) => entry.hostname)).join("\n") : null;
}

function projectRemotePlan(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value) || depth > REMOTE_PLAN_MAX_DEPTH) return undefined;
  const projected: Record<string, unknown> = {};
  for (const [key, candidate] of Object.entries(value as Record<string, unknown>).slice(
    0,
    REMOTE_PLAN_MAX_PROPERTIES,
  )) {
    if (!REMOTE_PLAN_KEY_PATTERN.test(key)) continue;
    const blockedStringKey = isBlockedRemotePlanStringKey(key);
    if (typeof candidate === "boolean") {
      if (blockedStringKey && !REMOTE_PLAN_TYPED_SUMMARY_KEY_PATTERN.test(key)) continue;
      projected[key] = candidate;
      continue;
    }
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      if (blockedStringKey && !REMOTE_PLAN_TYPED_SUMMARY_KEY_PATTERN.test(key)) continue;
      projected[key] = candidate;
      continue;
    }
    if (blockedStringKey) continue;
    const safeString = typeof candidate === "string" ? projectRemotePlanString(candidate) : undefined;
    if (key === "target" && safeString !== undefined && REMOTE_PLAN_TARGET_VALUES.has(safeString)) {
      projected[key] = safeString;
      continue;
    }
    if (
      (REMOTE_PLAN_ENUM_KEYS.has(key) || REMOTE_PLAN_ENUM_KEY_PATTERN.test(key)) &&
      safeString !== undefined &&
      REMOTE_PLAN_ENUM_VALUE_PATTERN.test(safeString)
    ) {
      projected[key] = safeString;
      continue;
    }
    if (
      (REMOTE_PLAN_IDENTIFIER_KEYS.has(key) || REMOTE_PLAN_IDENTIFIER_KEY_PATTERN.test(key)) &&
      safeString !== undefined &&
      REMOTE_PLAN_IDENTIFIER_VALUE_PATTERN.test(safeString)
    ) {
      projected[key] = safeString;
      continue;
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const nested = projectRemotePlan(candidate, depth + 1);
      if (nested) projected[key] = nested;
    }
  }
  return Object.keys(projected).length > 0 ? projected : undefined;
}

function projectRemotePlanString(value: string): string | undefined {
  const sanitized = sanitizePublicValue(value);
  return typeof sanitized === "string" && sanitized === value ? value : undefined;
}

function isBlockedRemotePlanStringKey(key: string): boolean {
  const segments = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[._-]/)
    .flatMap((segment) => segment.split(" "))
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
  return segments.some((segment) => REMOTE_PLAN_BLOCKED_STRING_KEY_SEGMENTS.has(segment));
}

/**
 * Commands whose handler names its own operation differently from the registry operation the CLI dispatches
 * (`ravi update` raises its errors as "ravi update", the route is "daemon update"). The envelope is theirs.
 */
const REMOTE_ENVELOPE_OP_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "daemon update": ["ravi update"],
};

function envelopeOpMatches(expectedOp: string, bodyOp: string): boolean {
  return bodyOp === expectedOp || (REMOTE_ENVELOPE_OP_ALIASES[expectedOp]?.includes(bodyOp) ?? false);
}

function isCompleteContractErrorBody(value: unknown, expectedOp?: string): value is CompleteContractErrorBody {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (
    body.success !== false ||
    typeof body.op !== "string" ||
    (expectedOp !== undefined && !envelopeOpMatches(expectedOp, body.op))
  ) {
    return false;
  }
  if (body.exitCode !== 1 && body.exitCode !== 2 && body.exitCode !== 3) return false;
  const expectedOutcomes =
    body.exitCode === 1 ? ["failed", "denied"] : body.exitCode === 2 ? ["usage_error"] : ["blocked"];
  if (typeof body.outcome !== "string" || !expectedOutcomes.includes(body.outcome)) return false;
  if (!body.error || typeof body.error !== "object" || Array.isArray(body.error)) return false;
  const error = body.error as Record<string, unknown>;
  if (
    typeof error.code !== "string" ||
    !REMOTE_CONTRACT_CODE_PATTERN.test(error.code) ||
    typeof error.message !== "string" ||
    typeof error.retryable !== "boolean"
  ) {
    return false;
  }
  if (body.outcome === "denied" && error.code !== "PERMISSION_DENIED") return false;
  if (error.code === "PERMISSION_DENIED" && body.outcome !== "denied") return false;
  return true;
}

export async function dispatchRemote(input: RemoteDispatchInput): Promise<RemoteDispatchResult> {
  const path = `/api/v1/${[...input.groupSegments, input.command].join("/")}`;
  const socketPath = input.config.socketPath ?? parseUnixGatewayUrl(input.config.url);
  const url = socketPath ? `http://ravi-cli-gateway.local${path}` : `${input.config.url}${path}`;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    authorization: `Bearer ${input.contextKey}`,
    ...(socketPath ? { "x-ravi-gateway-internal": "1" } : {}),
  };
  const callerJobId = detachedJobId(process.env.RAVI_DETACHED_JOB_ID);
  if (callerJobId) headers[DETACHED_JOB_HEADER] = callerJobId;
  const parsedCwd = parseCallerCwd(input.cwd ?? process.cwd());
  if (parsedCwd.ok && parsedCwd.cwd) {
    headers[CALLER_CWD_HEADER] = parsedCwd.cwd;
  }
  const body = JSON.stringify(input.body);
  const timeoutMs = input.timeoutMs ?? REMOTE_GATEWAY_DEFAULT_TIMEOUT_MS;

  if (socketPath && !input.fetchImpl) {
    return fetchViaUnixSocket({
      socketPath,
      path,
      // Read here, as the last thing before the transport gets the request.
      headers: withDeclaredProcessCost(headers, input.declareProcessCost),
      body,
      timeoutMs,
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const fetchFn = input.fetchImpl ?? fetch;
    const response = await fetchFn(url, {
      method: "POST",
      // Read here, as the last thing before the transport gets the request.
      headers: withDeclaredProcessCost(headers, input.declareProcessCost),
      body,
      signal: controller.signal,
      ...(socketPath ? { unix: socketPath } : {}),
    } as RequestInit);
    return await remoteResultFromResponse(response);
  } catch (error) {
    if (timedOut) throw new GatewayResponseTimeoutError(timeoutMs, { cause: error });
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The names of the three headers in which a CLI process declares its cost to the gateway. They repeat the ones the
 * header writer of `./audit.js` writes, so that this module does not import it; a test holds the two lists equal.
 */
export const CALLER_PROCESS_COST_HEADER_NAMES = [
  "x-ravi-cli-startup-ms",
  "x-ravi-cli-cpu-user-ms",
  "x-ravi-cli-cpu-system-ms",
] as const;

// Copies the three named headers and nothing else: whatever else the reader returns cannot add or replace a header.
function withDeclaredProcessCost(
  headers: Record<string, string>,
  declare: RemoteDispatchInput["declareProcessCost"],
): Record<string, string> {
  if (!declare) return headers;
  const declared = declare();
  const withCost = { ...headers };
  for (const name of CALLER_PROCESS_COST_HEADER_NAMES) {
    const value = declared[name];
    if (typeof value === "string") withCost[name] = value;
  }
  return withCost;
}

async function fetchViaUnixSocket(input: {
  socketPath: string;
  path: string;
  headers: Record<string, string>;
  body: string;
  timeoutMs: number;
}): Promise<RemoteDispatchResult> {
  // Settles exactly once. Bun emits `timeout` but no `error` after `req.destroy(error)`, so a promise that waited for
  // `error` never settled and the CLI exited 0 with no output while the daemon kept running the command (02/12, app
  // operations longer than the 30 s default). The timer and every terminal event reject through `fail` themselves.
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      reject(error);
    };
    const succeed = (value: RemoteDispatchResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const deadline = setTimeout(() => {
      const error = new GatewayResponseTimeoutError(input.timeoutMs);
      fail(error);
      req.destroy(error);
    }, input.timeoutMs);
    const req = httpRequest(
      {
        socketPath: input.socketPath,
        path: input.path,
        method: "POST",
        headers: input.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on("error", (error) => fail(error));
        res.on("end", () => {
          const bytes = new Uint8Array(Buffer.concat(chunks));
          succeed({
            status: res.statusCode ?? 500,
            ok: (res.statusCode ?? 500) >= 200 && (res.statusCode ?? 500) < 300,
            body: new TextDecoder().decode(bytes),
            bodyBytes: bytes,
            contentType: typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : null,
            requestId: safeRequestId(res.headers["x-request-id"]),
          });
        });
      },
    );
    req.on("error", (error) => fail(error));
    req.write(input.body);
    req.end();
  });
}

async function remoteResultFromResponse(response: Response): Promise<RemoteDispatchResult> {
  const bytes = new Uint8Array(await response.arrayBuffer());
  return {
    status: response.status,
    ok: response.ok,
    body: new TextDecoder().decode(bytes),
    bodyBytes: bytes,
    contentType: response.headers.get("content-type"),
    requestId: safeRequestId(response.headers.get("x-request-id")),
  };
}

/**
 * If a runtime context key resolves locally, also prove it is still live in
 * the local registry. Returns the live context-key when available so the CLI
 * can surface a friendly error instead of letting the gateway return 401.
 */
export function probeLocalRuntimeContext(contextKey: string): boolean {
  try {
    const record = resolveRuntimeContext(contextKey, { touch: false, readOnly: true });
    return Boolean(record);
  } catch {
    return false;
  }
}
