import { isExplicitConnect, nats } from "../nats.js";
import {
  ContractError,
  contractFailureOutcome,
  mapExecutionErrorToContractError,
  renderContractError,
} from "./agent-contract.js";
import { isCloudAuthError } from "../cloud-auth/errors.js";
import { cloudErrorToContractError, commandOperation, renderCloudContractError } from "./cloud-error-contract.js";
import { buildCliInvocationMetadata } from "./provenance.js";
import { sanitizePublicValue } from "./redaction.js";

const MAX_INPUT_LENGTH = 500;
const auditedContractErrors = new WeakSet<ContractError>();

export function wasContractErrorAudited(error: ContractError): boolean {
  return auditedContractErrors.has(error);
}

export type CliAuditOutcome = "succeeded" | "blocked" | "usage_error" | "denied" | "failed";

/**
 * What one CLI process spent to run one command: three numbers and nothing else. It never carries an argument, a
 * path or an id. Both readers below use `process` only, so measuring adds no import to the start of the CLI.
 */
export interface CliProcessCost {
  /** Milliseconds from the start of this process to the call of the command's method. */
  startupMs: number;
  /** User CPU time of this whole process, in milliseconds, read after the command's method ended. */
  cpuUserMs: number;
  /** System CPU time of this whole process, in milliseconds, read after the command's method ended. */
  cpuSystemMs: number;
}

/** Milliseconds since this process started. */
export function cliProcessUptimeMs(): number {
  return Math.round(process.uptime() * 1000);
}

/** The cost of this process so far, with the startup time the caller took before it called the command's method. */
export function readCliProcessCost(startupMs: number): CliProcessCost {
  const cpu = process.cpuUsage();
  return { startupMs, cpuUserMs: Math.round(cpu.user / 1000), cpuSystemMs: Math.round(cpu.system / 1000) };
}

export interface CliAuditEventOptions {
  group: string;
  name: string;
  tool?: string;
  input?: Record<string, unknown>;
  isError?: boolean;
  outcome?: CliAuditOutcome;
  exitCode?: number;
  errorCode?: string;
  status?: "started" | "completed";
  durationMs?: number;
  /**
   * Cost of the CLI process that ran the command. Only the CLI process that ran a command's method itself passes it:
   * the gateway runs many requests in one process, so its CPU time is not the cost of one of them.
   */
  processCost?: CliProcessCost;
  closeLazyConnection?: boolean;
  /** Public context id (`ctx_*`). Never pass the secret context key. */
  contextId?: string | null;
  /** Public parent context id (`ctx_*`) when this context was issued by another. */
  parentContextId?: string | null;
  /** Agent bound to the context. */
  agentId?: string | null;
  /**
   * The command ran in a trigger's own session. Its event is marked as coming
   * from a trigger's turn, which no trigger fires on: what such a turn does
   * is not another trigger's to act on.
   */
  fromTriggerOwnSession?: boolean;
}

export async function emitCliAuditEvent(options: CliAuditEventOptions): Promise<void> {
  // The variable stops the audit event, not the cleanup: a command that opened its NATS connection lazily (a
  // `ravi.config.changed` notification, say) must still close it, or the open socket keeps the process alive after
  // the command printed its result.
  if (process.env.RAVI_SUPPRESS_AUDIT_EVENTS !== "1") {
    const tool = options.tool ?? `${options.group}_${options.name}`;
    const payload = buildCliAuditPayload(options, tool);

    // Best effort: without a daemon there is no one to receive it, so don't print a NATS error.
    await nats.emit(`ravi._cli.cli.${options.group}.${options.name}`, payload, { quietConnect: true }).catch(() => {});
  }

  if (options.closeLazyConnection && !isExplicitConnect()) {
    await nats.close().catch(() => {});
  }
}

export function buildCliAuditPayload(options: CliAuditEventOptions, explicitTool?: string): Record<string, unknown> {
  const tool = explicitTool ?? options.tool ?? `${options.group}_${options.name}`;
  const outcome = options.outcome ?? (options.isError ? "failed" : "succeeded");
  const isError = options.isError ?? (outcome !== "succeeded" && outcome !== "blocked");
  const cliInvocation = sanitizeCliAuditValue(
    safeBuildCliInvocationMetadata({
      group: options.group,
      name: options.name,
      tool,
    }),
  );

  return {
    tool,
    input: truncate(sanitizeCliAuditValue(options.input ?? {})),
    isError,
    outcome,
    ...(options.exitCode !== undefined ? { exitCode: options.exitCode } : {}),
    ...(options.errorCode !== undefined ? { errorCode: options.errorCode } : {}),
    ...(options.status ? { status: options.status } : {}),
    ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
    ...(options.status === "completed" ? processCostFields(options.processCost) : {}),
    ...(options.contextId !== undefined ? { contextId: options.contextId } : {}),
    ...(options.parentContextId !== undefined ? { parentContextId: options.parentContextId } : {}),
    ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
    ...(options.fromTriggerOwnSession
      ? { _turnProvenance: { origin: "trigger", reason: "command.trigger_own_session" } }
      : {}),
    timestamp: new Date().toISOString(),
    sessionKey: "_cli",
    cliInvocation,
  };
}

// All three or none: a reader never gets a startup time without the CPU time of the same process. Anything that is
// not a non-negative whole number is left out instead of published as a measurement.
function processCostFields(cost: CliProcessCost | undefined): Partial<CliProcessCost> {
  if (!cost) return {};
  const { startupMs, cpuUserMs, cpuSystemMs } = cost;
  const measured = [startupMs, cpuUserMs, cpuSystemMs].every((value) => Number.isSafeInteger(value) && value >= 0);
  return measured ? { startupMs, cpuUserMs, cpuSystemMs } : {};
}

function safeBuildCliInvocationMetadata(input: { group: string; name: string; tool: string }) {
  // try/catch cannot rescue a blocking stdin read. TTY detection must use
  // isatty(fd) and never instantiate process.stdin on the daemon/gateway path.
  try {
    return buildCliInvocationMetadata(input);
  } catch {
    return {
      group: input.group,
      name: input.name,
      tool: input.tool,
    };
  }
}

export async function runWithCliAudit<T>(
  options: Omit<CliAuditEventOptions, "isError" | "outcome" | "durationMs" | "status">,
  fn: () => T | Promise<T>,
): Promise<T> {
  const startTime = Date.now();
  let outcome: CliAuditOutcome = "succeeded";
  let exitCode = options.exitCode;
  let errorCode = options.errorCode;
  let caughtContractError: ContractError | null = null;

  try {
    return await fn();
  } catch (error) {
    const op = commandOperation(options.group, options.name);
    const contractError =
      error instanceof ContractError
        ? error
        : isCloudAuthError(error)
          ? cloudErrorToContractError(op, error)
          : mapExecutionErrorToContractError(op, error);
    if (!(error instanceof ContractError)) {
      const asJson = options.input?.json === true;
      if (isCloudAuthError(error)) renderCloudContractError(contractError, asJson);
      else renderContractError(contractError, asJson);
    }
    outcome = contractFailureOutcome(contractError);
    exitCode = contractError.exitCode;
    errorCode = contractError.code;
    caughtContractError = contractError;
    throw contractError;
  } finally {
    await emitCliAuditEvent({
      ...options,
      status: "completed",
      outcome,
      exitCode,
      errorCode,
      durationMs: Date.now() - startTime,
    });
    if (caughtContractError) auditedContractErrors.add(caughtContractError);
  }
}

function truncate(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MAX_INPUT_LENGTH ? `${value.slice(0, MAX_INPUT_LENGTH)}...` : value;
  }
  if (Array.isArray(value)) return value.map((item) => truncate(item));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) out[key] = truncate(nested);
    return out;
  }
  return value;
}

export function sanitizeCliAuditValue(value: unknown, key?: string): unknown {
  return sanitizePublicValue(value, key);
}
