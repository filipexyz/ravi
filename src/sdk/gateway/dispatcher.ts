import { runtimeCommandSource } from "../../runtime/context-source.js";
import { trackInFlightWork } from "../../utils/event-loop-lag.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
/**
 * Generic dispatcher for the SDK gateway.
 *
 * Pipeline: parse flat body → validate via Zod → command authorization → invoke handler →
 * optionally validate return shape → emit audit when useful → return JSON.
 *
 * Body shape: flat-only. Args and options are merged into top-level keys
 * (e.g. `{ id, limit }`). The wrapped CLI invocation form (`{ args, options }`)
 * is intentionally rejected because it leaks CLI grammar into the API surface.
 * `cwd` is reserved protocol metadata when the command does not declare it:
 * it is stripped before unknown-key validation and threaded into tool context
 * so relative file arguments resolve against the caller, not the daemon.
 *
 * Gateway dispatches emit audits through the central audit path here. The
 * transport layer (server.ts) never emits command audits, so transport does
 * not duplicate gateway audit events.
 *
 * Context binding: when the gateway resolves a runtime context-key, it threads
 * the resolved `ContextRecord` into the dispatcher so audit events carry the
 * public `contextId`, the lineage's `parentContextId`, and the `agentId`. The
 * raw context-key (`rctx_*`) never crosses this boundary.
 */

import { ZodError, type ZodTypeAny, type ZodIssue } from "zod";
import type { CommandRegistryEntry } from "../../cli/registry-snapshot.js";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { enforceCliCommandAuthorization, redactCommandAccessInput } from "../../cli/command-access.js";
import {
  emitCliAuditEvent,
  sanitizeCliAuditValue,
  type CliAuditOutcome,
  type CliProcessCost,
} from "../../cli/audit.js";
import { isTriggerOwnSessionKey } from "../../triggers/authority.js";
import type { ScopeContext } from "../../permissions/scope.js";
import type { ContextRecord } from "../../router/router-db.js";
import { RaviAppError } from "../../apps/types.js";
import { raviAppErrorToContractError } from "../../apps/error-contract.js";
import {
  ContractError,
  binaryResponseToContractError,
  CONTRACT_EXIT_USAGE,
  contractFailureOutcome,
  mapExecutionErrorToContractError,
  permissionDeniedToContractError,
} from "../../cli/agent-contract.js";
import { isCloudAuthError } from "../../cloud-auth/errors.js";
import { cloudErrorToContractError, commandOperation } from "../../cli/cloud-error-contract.js";
import { parseCallerCwd } from "../../cli/caller-cwd.js";
import { projectPublicIssues, publicValidationFieldName } from "../../cli/redaction.js";
import { enforceWriteAfterRead, writeAfterReadContractError } from "../../knowledge/safety/write-after-read.js";
import { contractErrorResponse, json, returnShapeError, type JsonIssue } from "./errors.js";

import { gatewayRequestContext, withGatewayRequest } from "./request-context.js";
import { logGatewayFailure } from "./diagnostics.js";
import { enforceReturnContract, reportReturnContractViolation } from "./return-contract.js";
import { CONSOLE_CONTROL_KIND } from "../../console-control/kind.js";

export interface DispatchOptions {
  /** Allow `superadmin`-scoped commands. Off by default. */
  allowSuperadmin?: boolean;
  /** Override the audit emitter (tests). */
  emitAudit?: (event: AuditEvent) => Promise<void> | void;
  /** Resolved runtime context record for audit lineage and contextId fields. */
  contextRecord?: ContextRecord | null;
  /** Caller working directory for relative file arguments (from `x-ravi-cwd`). */
  cwd?: string;
  /** Correlates a refused call with the originating wrapper only. */
  callerJobId?: string;
  /**
   * What the caller declared about its own CLI process, already read and bounded by the gateway. It is copied to the
   * audit event under its own name and read by nothing else: not by authorization, not by `durationMs`.
   */
  callerDeclaredProcessCost?: CliProcessCost;
  /**
   * Called once the caller may run this command (scope, command access and the write gate all
   * passed), right before the handler runs. The gateway uses it to give the request the command's
   * declared wait only when the command will actually run.
   */
  onCommandAuthorized?: () => void;
}

export interface AuditEvent {
  group: string;
  name: string;
  tool: string;
  input: Record<string, unknown>;
  isError: boolean;
  outcome: CliAuditOutcome;
  exitCode?: number;
  errorCode?: string;
  durationMs: number;
  /** Declared by the caller about its own process; never part of `durationMs`. */
  callerDeclaredProcessCost?: CliProcessCost;
  contextId: string | null;
  parentContextId: string | null;
  agentId: string | null;
  /** The command ran in a trigger's own session: its audit event fires no trigger. */
  fromTriggerOwnSession?: boolean;
  /** The command ran under the Console control credential: its audit event fires no trigger either. */
  fromConsoleControl?: boolean;
}

export interface DispatchResult {
  response: Response;
  /** Audit event emitted for this dispatch, or null when exposure gating/quiet-success policy suppressed it. */
  audit: AuditEvent | null;
}

interface NormalizedInput {
  positional: unknown[];
  named: Record<string, unknown>;
}

interface NormalizeOk {
  ok: true;
  input: NormalizedInput;
}

interface NormalizeErr {
  ok: false;
  issues: JsonIssue[];
}

type NormalizeResult = NormalizeOk | NormalizeErr;

/** Denial stage of a command the gateway never serves; the CLI turns it into fixed local advice. */
export const TERMINAL_ONLY_DENIAL_STAGE = "terminal_only";
export const TERMINAL_ONLY_REFUSAL_MESSAGE =
  "Nothing was run: this command runs only in a terminal on the Ravi host; the gateway does not serve it to agent turns or remote clients.";
/**
 * Fixed advice: it never echoes the command line, whose flags could turn a preview into a write on the host
 * (`db prune --dry-run` read back as `db prune`).
 */
export const TERMINAL_ONLY_SUGGESTED_ACTION =
  "No permission grant changes this: ask the operator to run the original request in a terminal on the Ravi host, outside an agent turn";

export async function dispatch(
  cmd: CommandRegistryEntry,
  body: unknown,
  scopeContext: ScopeContext,
  opts: DispatchOptions = {},
): Promise<DispatchResult> {
  return withGatewayRequest(commandOperation(cmd.groupSegments.join("_"), cmd.command), async () => {
    // Named in the event-loop lag report: which commands were running when the daemon fell behind.
    const release = trackInFlightWork(`gateway:${commandOperation(cmd.groupSegments.join("_"), cmd.command)}`);
    try {
      return await dispatchCommand(cmd, body, scopeContext, opts);
    } catch (error) {
      const contract =
        error instanceof ContractError
          ? error
          : mapExecutionErrorToContractError(commandOperation(cmd.groupSegments.join("_"), cmd.command), error);
      const status = error instanceof ContractError ? undefined : 500;
      if (status === 500) logGatewayFailure(error, contract.code);
      return { response: contractErrorResponse(contract, status), audit: null };
    } finally {
      release();
    }
  });
}

async function dispatchCommand(
  cmd: CommandRegistryEntry,
  body: unknown,
  scopeContext: ScopeContext,
  opts: DispatchOptions,
): Promise<DispatchResult> {
  const tool = `${cmd.groupSegments.join("_")}_${cmd.command}`;
  const group = cmd.groupSegments.join("_");
  const lineage: AuditLineage = {
    ...extractLineage(opts.contextRecord),
    ...(opts.callerDeclaredProcessCost ? { callerDeclaredProcessCost: opts.callerDeclaredProcessCost } : {}),
  };
  const startedAt = Date.now();

  if (cmd.scope === "superadmin" && !opts.allowSuperadmin) {
    // No grant changes this refusal: say where the command runs instead of "request the permission",
    // without naming the scope or the daemon switch that would expose it (see the dispatcher tests).
    const error = permissionDeniedToContractError(commandOperation(group, cmd.command), TERMINAL_ONLY_REFUSAL_MESSAGE, {
      stage: TERMINAL_ONLY_DENIAL_STAGE,
      suggestedAction: TERMINAL_ONLY_SUGGESTED_ACTION,
    });
    const response = contractErrorResponse(error, 403, "denied");
    const audit = buildAuditEvent(cmd, tool, {}, "denied", startedAt, lineage, 1, "PERMISSION_DENIED");
    const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
    return { response, audit: auditEmitted ? audit : null };
  }

  const protocol = takeProtocolFields(cmd, body);
  if (!protocol.ok) {
    return usageErrorResult(cmd, tool, group, protocol.issues, startedAt, lineage, opts.emitAudit);
  }

  const normalized = normalizeBody(cmd, protocol.commandBody);
  if (!normalized.ok) {
    return usageErrorResult(cmd, tool, group, normalized.issues, startedAt, lineage, opts.emitAudit);
  }

  const validation = validateAndPack(cmd, normalized.input);
  if (!validation.ok) {
    return usageErrorResult(cmd, tool, group, validation.issues, startedAt, lineage, opts.emitAudit);
  }
  const auditInput = redactCommandAccessInput(cmd.access, validation.inputForAudit);

  const toolContext = asToolContext(scopeContext, opts.contextRecord ?? null, opts.cwd ?? protocol.cwd);
  const accessResult = runWithContext(toolContext, () =>
    enforceCliCommandAuthorization({
      canonicalName: cmd.fullName,
      group,
      command: cmd.command,
      access: cmd.access,
      input: validation.inputForAudit,
      callerJobId: opts.callerJobId,
      source: "gateway",
      scope: cmd.scope,
    }),
  );
  if (!accessResult.allowed) {
    // Structured denial for the CLI: the same details the tool and local CLI
    // surfaces carry, so op/code/details/outcome stay in parity.
    const error = permissionDeniedToContractError(
      commandOperation(group, cmd.command),
      accessResult.errorMessage,
      accessResult.denialDetails ?? {},
    );
    const response = contractErrorResponse(error, 403, "denied");
    const audit = buildAuditEvent(cmd, tool, auditInput, "denied", startedAt, lineage, 1, "PERMISSION_DENIED");
    const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
    return { response, audit: auditEmitted ? audit : null };
  }

  // Inside the tool context: outside it the turn looks like the terminal.
  const writeGate = runWithContext(toolContext, () =>
    enforceWriteAfterRead({ group, command: cmd.command, options: validation.inputForAudit, access: cmd.access }),
  );
  if (!writeGate.allowed) {
    const error = writeAfterReadContractError(commandOperation(group, cmd.command), writeGate);
    const response = contractErrorResponse(error);
    const audit = buildAuditEvent(cmd, tool, auditInput, "blocked", startedAt, lineage, error.exitCode, error.code);
    const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
    return { response, audit: auditEmitted ? audit : null };
  }

  opts.onCommandAuthorized?.();

  let outcome: CliAuditOutcome = "succeeded";
  let auditExitCode: number | undefined;
  let auditErrorCode: string | undefined;
  let response: Response;
  let returnValue: unknown;

  try {
    returnValue = await runWithContext(
      toolContext,
      () =>
        new Promise<unknown>((resolve, reject) => {
          try {
            const instance = new cmd.cls();
            const method = (instance as unknown as Record<string, Function>)[cmd.method];
            const result = method.apply(instance, validation.callArgs);
            if (result && typeof (result as PromiseLike<unknown>).then === "function") {
              (result as Promise<unknown>).then(resolve, reject);
            } else {
              resolve(result);
            }
          } catch (err) {
            reject(err);
          }
        }),
    );
  } catch (err) {
    if (err instanceof RaviAppError) {
      const appError = raviAppErrorToContractError(commandOperation(group, cmd.command), err);
      outcome = contractFailureOutcome(appError);
      auditExitCode = appError.exitCode;
      auditErrorCode = appError.code;
      if (err.status >= 500) logGatewayFailure(err, appError.code);
      response = contractErrorResponse(appError, err.status);
    } else {
      const knownContractError =
        err instanceof ContractError
          ? err
          : isCloudAuthError(err)
            ? cloudErrorToContractError(commandOperation(group, cmd.command), err)
            : mapExecutionErrorToContractError(commandOperation(group, cmd.command), err);
      outcome = contractFailureOutcome(knownContractError);
      auditExitCode = knownContractError.exitCode;
      auditErrorCode = knownContractError.code;
      const providerStatus = isCloudAuthError(err) ? err.status : undefined;
      const cloudStatus =
        typeof providerStatus === "number" &&
        Number.isInteger(providerStatus) &&
        providerStatus >= 400 &&
        providerStatus <= 599
          ? providerStatus
          : undefined;
      const isUnexpected =
        !(err instanceof ContractError) && !isCloudAuthError(err) && knownContractError.code === "UNHANDLED_ERROR";
      if (isUnexpected || (cloudStatus && cloudStatus >= 500)) logGatewayFailure(err, knownContractError.code);
      response = contractErrorResponse(knownContractError, cloudStatus ?? (isUnexpected ? 500 : undefined));
    }
    const audit = buildAuditEvent(cmd, tool, auditInput, outcome, startedAt, lineage, auditExitCode, auditErrorCode);
    const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
    return { response, audit: auditEmitted ? audit : null };
  }

  if (cmd.binary) {
    if (!(returnValue instanceof Response)) {
      response = returnShapeError(commandOperation(group, cmd.command), [
        {
          path: [],
          code: "invalid_type",
          message: `Command "${cmd.fullName}" is declared @Returns.binary() but handler returned ${describeReturnValue(returnValue)} instead of a Response.`,
        },
      ]);
      const audit = buildAuditEvent(cmd, tool, auditInput, "failed", startedAt, lineage, 1, "RETURN_SHAPE_ERROR");
      const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
      return { response, audit: auditEmitted ? audit : null };
    }
    if (!returnValue.ok) {
      const error = binaryResponseToContractError(commandOperation(group, cmd.command), returnValue.status);
      const binaryOutcome = error.code === "PERMISSION_DENIED" ? "denied" : contractFailureOutcome(error);
      const responseStatus = returnValue.status >= 400 ? returnValue.status : 502;
      if (responseStatus >= 500) logGatewayFailure(error, error.code);
      response = contractErrorResponse(error, responseStatus, binaryOutcome);
      const audit = buildAuditEvent(
        cmd,
        tool,
        auditInput,
        binaryOutcome,
        startedAt,
        lineage,
        error.exitCode,
        error.code,
      );
      const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
      return { response, audit: auditEmitted ? audit : null };
    }
    const audit = buildAuditEvent(cmd, tool, auditInput, "succeeded", startedAt, lineage);
    const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
    return { response: returnValue, audit: auditEmitted ? audit : null };
  }

  let responseValue = returnValue ?? {};

  if (cmd.returns && cmd.access?.kind === "mutate") {
    // The effect is already applied: a result that misses its declared shape is drift telemetry,
    // never a failure the caller could retry into a second effect.
    const enforced = enforceReturnContract(cmd.returns, responseValue);
    if (enforced.violation) {
      reportReturnContractViolation(
        commandOperation(group, cmd.command),
        gatewayRequestContext().requestId,
        enforced.violation,
      );
      responseValue = enforced.value as typeof responseValue;
    }
  } else if (cmd.returns) {
    const returnIssues = checkReturnShape(cmd.returns, responseValue);
    if (returnIssues) {
      response = returnShapeError(commandOperation(group, cmd.command), returnIssues);
      const audit = buildAuditEvent(cmd, tool, auditInput, "failed", startedAt, lineage, 1, "RETURN_SHAPE_ERROR");
      const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
      return { response, audit: auditEmitted ? audit : null };
    }
  }

  response = json(200, responseValue);
  const audit = buildAuditEvent(cmd, tool, auditInput, "succeeded", startedAt, lineage);
  const auditEmitted = await emitDispatchAudit(audit, opts.emitAudit);
  return { response, audit: auditEmitted ? audit : null };
}

function describeReturnValue(value: unknown): string {
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}

interface AuditLineage {
  contextId: string | null;
  parentContextId: string | null;
  agentId: string | null;
  /** The context belongs to a trigger's own session. */
  fromTriggerOwnSession: boolean;
  /** The context is the Console control credential. */
  fromConsoleControl: boolean;
  /** Carried with the lineage so that every event of the request has it; it says nothing about the context. */
  callerDeclaredProcessCost?: CliProcessCost;
}

function extractLineage(record: ContextRecord | null | undefined): AuditLineage {
  if (!record)
    return {
      contextId: null,
      parentContextId: null,
      agentId: null,
      fromTriggerOwnSession: false,
      fromConsoleControl: false,
    };
  const parentContextId = typeof record.metadata?.parentContextId === "string" ? record.metadata.parentContextId : null;
  return {
    contextId: record.contextId,
    parentContextId,
    agentId: record.agentId ?? null,
    fromTriggerOwnSession: isTriggerOwnSessionKey(record.sessionKey),
    fromConsoleControl: record.kind === CONSOLE_CONTROL_KIND,
  };
}

function buildAuditEvent(
  cmd: CommandRegistryEntry,
  tool: string,
  input: Record<string, unknown>,
  outcome: CliAuditOutcome,
  startedAt: number,
  lineage: AuditLineage,
  exitCode?: number,
  errorCode?: string,
): AuditEvent {
  return {
    group: cmd.groupSegments.join("_"),
    name: cmd.command,
    tool,
    input: sanitizeCliAuditValue(input) as Record<string, unknown>,
    isError: outcome !== "succeeded" && outcome !== "blocked",
    outcome,
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    durationMs: Date.now() - startedAt,
    ...(lineage.callerDeclaredProcessCost ? { callerDeclaredProcessCost: lineage.callerDeclaredProcessCost } : {}),
    contextId: lineage.contextId,
    parentContextId: lineage.parentContextId,
    agentId: lineage.agentId,
    ...(lineage.fromTriggerOwnSession ? { fromTriggerOwnSession: true } : {}),
    ...(lineage.fromConsoleControl ? { fromConsoleControl: true } : {}),
  };
}

async function usageErrorResult(
  cmd: CommandRegistryEntry,
  tool: string,
  group: string,
  issues: JsonIssue[],
  startedAt: number,
  lineage: AuditLineage,
  emitAudit: DispatchOptions["emitAudit"],
): Promise<DispatchResult> {
  const op = commandOperation(group, cmd.command);
  const error = new ContractError(op, "USAGE_ERROR", `Invalid input for ${op}.`, CONTRACT_EXIT_USAGE, {
    ...errorDiagnostic(`Invalid input for ${op}.`, { operation: op }),
    ...{
      suggestedAction: `Correct the request body and retry ${op}`,
      issues: redactValidationIssues(cmd, issues),
    },
  });
  const outcome = contractFailureOutcome(error);
  const audit = buildAuditEvent(cmd, tool, {}, outcome, startedAt, lineage, error.exitCode, error.code);
  const auditEmitted = await emitDispatchAudit(audit, emitAudit);
  return {
    response: contractErrorResponse(error),
    audit: auditEmitted ? audit : null,
  };
}

function redactValidationIssues(cmd: CommandRegistryEntry, issues: JsonIssue[]): JsonIssue[] {
  const redactions = new Set(cmd.access?.redactions ?? []);
  if (redactions.size === 0) return issues;
  return issues.map((issue) =>
    typeof issue.path[0] === "string" && redactions.has(issue.path[0])
      ? { ...issue, message: "Invalid redacted value." }
      : issue,
  );
}

function commandFieldNames(cmd: CommandRegistryEntry): Set<string> {
  const allowed = new Set<string>();
  for (const arg of cmd.args) allowed.add(arg.name);
  for (const option of cmd.options) allowed.add(option.name);
  return allowed;
}

function takeProtocolFields(
  cmd: CommandRegistryEntry,
  body: unknown,
): { ok: true; commandBody: unknown; cwd?: string } | { ok: false; issues: JsonIssue[] } {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: true, commandBody: body };
  }
  const record = body as Record<string, unknown>;
  if (!("cwd" in record) || commandFieldNames(cmd).has("cwd")) {
    return { ok: true, commandBody: body };
  }
  const parsed = parseCallerCwd(record.cwd);
  if (!parsed.ok) {
    return {
      ok: false,
      issues: [{ path: ["cwd"], code: "invalid_type", message: parsed.reason }],
    };
  }
  const commandBody = { ...record };
  delete commandBody.cwd;
  return { ok: true, commandBody, cwd: parsed.cwd };
}

function normalizeBody(cmd: CommandRegistryEntry, body: unknown): NormalizeResult {
  if (body === undefined || body === null) {
    return { ok: true, input: { positional: [], named: {} } };
  }
  if (typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      issues: [
        {
          path: [],
          code: "invalid_type",
          message: "Request body must be a JSON object.",
        },
      ],
    };
  }
  const obj = body as Record<string, unknown>;

  const allowed = new Set<string>();
  for (const a of cmd.args) allowed.add(a.name);
  for (const o of cmd.options) allowed.add(o.name);

  const named: Record<string, unknown> = {};
  const positional: unknown[] = [];
  const unknownKeys: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (!allowed.has(k)) {
      unknownKeys.push(k);
      continue;
    }
    named[k] = v;
  }

  if (unknownKeys.length > 0) {
    const issues: JsonIssue[] = unknownKeys.slice(0, 32).map((key) => ({
      path: [publicValidationFieldName(key) ?? "<unknown>"],
      code: "unrecognized_keys",
      message: `Unknown field for ${cmd.fullName}.`,
    }));
    return { ok: false, issues };
  }

  for (const arg of cmd.args) {
    if (arg.name in named) {
      positional[arg.index] = named[arg.name];
    }
  }

  return { ok: true, input: { positional, named } };
}

interface PackOk {
  ok: true;
  callArgs: unknown[];
  inputForAudit: Record<string, unknown>;
}

interface PackErr {
  ok: false;
  issues: JsonIssue[];
}

function validateAndPack(cmd: CommandRegistryEntry, input: NormalizedInput): PackOk | PackErr {
  const issues: JsonIssue[] = [];
  const totalParams = cmd.args.length + cmd.options.length;
  const callArgs: unknown[] = new Array(totalParams).fill(undefined);
  const auditInput: Record<string, unknown> = {};

  for (const arg of cmd.args) {
    const fromPositional = input.positional[arg.index];
    const value = fromPositional !== undefined ? fromPositional : input.named[arg.name];
    const out = applySchema(arg.schema, value);
    if (out.ok) {
      callArgs[arg.index] = out.value;
      if (out.value !== undefined) auditInput[arg.name] = out.value;
    } else {
      pushIssues(issues, [arg.name], out.issues);
    }
  }

  // A body key names one field. When an option shares its name with an arg
  // (`slack messages-send <channel> --channel <name>`), the arg owns the key,
  // as in the OpenAPI and SDK shapes; the option stays unset over the gateway.
  const argNames = new Set(cmd.args.map((arg) => arg.name));
  for (const opt of cmd.options) {
    const value = argNames.has(opt.name) ? undefined : input.named[opt.name];
    const out = applySchema(opt.schema, value);
    if (out.ok) {
      callArgs[opt.index] = out.value;
      if (out.value !== undefined) auditInput[opt.name] = out.value;
    } else {
      pushIssues(issues, [opt.name], out.issues);
    }
  }

  if (issues.length > 0) {
    return { ok: false, issues };
  }
  return { ok: true, callArgs, inputForAudit: auditInput };
}

function pushIssues(target: JsonIssue[], prefix: (string | number)[], issues: ZodIssue[]): void {
  for (const issue of issues) {
    if (issue.code === "unrecognized_keys") {
      for (const projected of projectPublicIssues([issue]) ?? []) {
        target.push({ ...projected, path: [...prefix, ...projected.path] });
      }
      continue;
    }
    target.push({
      path: [...prefix, ...issue.path.map(coerceKey)],
      code: issue.code,
      message: issue.message,
    });
  }
}

function coerceKey(value: PropertyKey): string | number {
  if (typeof value === "number") return value;
  return String(value);
}

interface SchemaOk {
  ok: true;
  value: unknown;
}

interface SchemaErr {
  ok: false;
  issues: ZodIssue[];
}

function applySchema(schema: ZodTypeAny, value: unknown): SchemaOk | SchemaErr {
  const result = schema.safeParse(value);
  if (result.success) {
    return { ok: true, value: result.data };
  }
  return { ok: false, issues: (result.error as ZodError).issues };
}

function checkReturnShape(schema: ZodTypeAny, value: unknown): JsonIssue[] | null {
  const result = schema.safeParse(value);
  if (result.success) return null;
  const issues = (result.error as ZodError).issues.map<JsonIssue>((i) => ({
    path: i.path.map(coerceKey),
    code: i.code,
    message: i.message,
  }));
  return issues;
}

function asToolContext(scope: ScopeContext, record: ContextRecord | null, cwd?: string): ToolContext {
  const ctx: ToolContext = { suppressCliOutput: true, transport: "gateway" };
  const parsedCwd = parseCallerCwd(cwd);
  if (parsedCwd.ok && parsedCwd.cwd) ctx.cwd = parsedCwd.cwd;
  if (scope.agentId ?? record?.agentId) ctx.agentId = scope.agentId ?? record?.agentId;
  if (scope.sessionKey ?? record?.sessionKey) ctx.sessionKey = scope.sessionKey ?? record?.sessionKey;
  if (scope.sessionName ?? record?.sessionName) ctx.sessionName = scope.sessionName ?? record?.sessionName;
  if (record) {
    ctx.contextId = record.contextId;
    ctx.context = record;
    const source = runtimeCommandSource(record);
    if (source) {
      ctx.source = {
        channel: source.channel,
        accountId: source.accountId,
        chatId: source.chatId,
        ...(source.threadId ? { threadId: source.threadId } : {}),
        ...(source.instanceId ? { instanceId: source.instanceId } : {}),
        ...(source.canonicalChatId ? { canonicalChatId: source.canonicalChatId } : {}),
      };
    }
  }
  return ctx;
}

async function emitDispatchAudit(event: AuditEvent, override: DispatchOptions["emitAudit"]): Promise<boolean> {
  if (override) {
    await override(event);
    return true;
  }
  await emitCliAuditEvent({
    group: event.group,
    name: event.name,
    tool: event.tool,
    input: event.input,
    isError: event.isError,
    outcome: event.outcome,
    exitCode: event.exitCode,
    errorCode: event.errorCode,
    status: "completed",
    durationMs: event.durationMs,
    callerDeclaredProcessCost: event.callerDeclaredProcessCost,
    contextId: event.contextId,
    parentContextId: event.parentContextId,
    agentId: event.agentId,
    // The command ran inside the caller's context, but this event is built
    // outside it, so the session it ran in is said here.
    fromTriggerOwnSession: event.fromTriggerOwnSession,
    fromConsoleControl: event.fromConsoleControl,
    closeLazyConnection: false,
  });
  return true;
}
