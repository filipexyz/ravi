import { authorizeBridgeCommand } from "../bridge/command.js";
import { runWithContext } from "../cli/context.js";
import { getAllCommandClasses, createSdkTools } from "../cli/tool-definitions.js";
import { extractTools, type ExportedTool, type ToolResult } from "../cli/tools-export.js";
import { logger } from "../utils/logger.js";
import {
  appBlockedReason,
  appRespondedReason,
  appToolBeforeHooksOn,
  canonicalAppHookToolName,
  runAppToolBeforeChain,
} from "../apps/hooks/tool-before.js";
import { evaluateHeavyDiskCommand } from "./disk-guard.js";
import { withDynamicToolTimeout } from "./dynamic-tool-timeout.js";
import { heldTurnAppRunDenial } from "../apps/restricted-turn.js";
import {
  filterNativeDynamicTools,
  isRaviNativeToolName,
  nativeToolArgumentsRefusal,
  nativeToolSpec,
} from "./native-tools.js";

const log = logger.child("runtime:host-services");
import {
  canExecuteArbitraryShell,
  checkDangerousPatterns,
  emitBashDeniedAudit,
  evaluateBashPermission,
  extractRaviTarget,
  parseBashCommand,
  UNCONDITIONAL_BLOCKS,
} from "../bash/index.js";
import { nats } from "../nats.js";
import {
  authorizeRuntimeContext,
  emitApprovalResponseOnce,
  requestPollAnswer,
  type ApprovalTarget,
} from "../approval/service.js";
import { buildAuditContextProvenance } from "../permissions/audit-provenance.js";
import { emitPermissionDeniedAudit, recordAndEmitPermissionDenial } from "../permissions/denials.js";
import { agentCan, canWithCapabilityContext, isDelegatedAuthorityContext } from "../permissions/provider-runtime.js";
import type { ContextRecord } from "../router/index.js";
import type {
  RuntimeApprovalResult,
  RuntimeCapabilityAuthorizationRequest,
  RuntimeCapabilityAuthorizationResult,
  RuntimeCommandAuthorizationRequest,
  RuntimeDynamicToolCallContentItem,
  RuntimeDynamicToolCallRequest,
  RuntimeDynamicToolCallResult,
  RuntimeDynamicToolExecutionOptions,
  RuntimeDynamicToolSpec,
  RuntimeHostServices,
  RuntimeToolAccessMode,
  RuntimeToolPermissionResult,
  RuntimeToolUseAuthorizationRequest,
  RuntimeUserInputRequest,
  RuntimeCapabilities,
} from "./types.js";
import {
  evaluateRuntimeCommandSkillGate,
  evaluateRuntimeToolSkillGate,
  type SkillGatePersistedListener,
} from "./skill-gate.js";
import { formatSkillNotAuthorizedReason, isSkillAuthorizedForAgent } from "./skill-authorization.js";
import { isLibraryPluginSkillAllowedForTurn } from "../library/session-plugins.js";
import { isOperatorOwnTurn } from "../library/turn.js";
import {
  confinedToolDenial,
  contextCan,
  fileWriteToolTargets,
  isFileWriteTool,
  providerConfigWriteDenial,
  sessionTempRoot,
} from "../permissions/provider-config-paths.js";
import { confinedToSessionWorkspace } from "../permissions/source/hold.js";
import {
  commandLineRunsSkillRemediation,
  extractRequestedSkillsFromCommandLine,
  extractRequestedSkillsFromToolCall,
  toolCallRunsSkillRemediation,
} from "./skill-visibility.js";

const RUNTIME_BUILTIN_EXECUTABLES = new Set(["ravi"]);
let cachedRuntimeDynamicTools: ExportedTool[] | null = null;
let cachedRuntimeDynamicToolSpecs: RuntimeDynamicToolSpec[] | null = null;

type RuntimeAuditOptions = Pick<RuntimeHostServicesOptions, "context" | "agentId" | "sessionName">;

export interface RuntimeHostServicesOptions {
  context: ContextRecord;
  agentId: string;
  sessionName: string;
  resolvedSource?: ApprovalTarget;
  approvalSource?: ApprovalTarget;
  toolContext: Record<string, unknown>;
  onSkillGatePersisted?: SkillGatePersistedListener;
  /** The session's working directory, which the provider resolves relative tool paths against. */
  cwd?: string;
}

function hasUnrestrictedToolExecution(agentId: string): boolean {
  return (
    agentCan(agentId, "admin", "system", "*") ||
    (agentCan(agentId, "use", "tool", "*") && agentCan(agentId, "execute", "executable", "*"))
  );
}

function hasUnrestrictedToolSurface(agentId: string): boolean {
  return agentCan(agentId, "admin", "system", "*") || agentCan(agentId, "use", "tool", "*");
}

export function getRuntimeToolAccessMode(
  capabilities: RuntimeCapabilities,
  agentId: string,
  context?: Pick<ContextRecord, "kind" | "metadata">,
): RuntimeToolAccessMode {
  if (context && isDelegatedAuthorityContext(context)) {
    return "restricted";
  }

  const accessRequirement = capabilities.tools?.accessRequirement ?? capabilities.toolAccessRequirement;
  if (accessRequirement === "tool_surface") {
    return hasUnrestrictedToolSurface(agentId) ? "unrestricted" : "restricted";
  }

  return hasUnrestrictedToolExecution(agentId) ? "unrestricted" : "restricted";
}

function getRuntimeDynamicToolDefinitions(): ExportedTool[] {
  if (!cachedRuntimeDynamicTools) {
    cachedRuntimeDynamicTools = extractTools(getAllCommandClasses());
  }
  return cachedRuntimeDynamicTools;
}

function getRuntimeDynamicToolSpecs(): RuntimeDynamicToolSpec[] {
  if (!cachedRuntimeDynamicToolSpecs) {
    cachedRuntimeDynamicToolSpecs = createSdkTools(getAllCommandClasses()).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }
  return cachedRuntimeDynamicToolSpecs;
}

function getRuntimeDynamicToolSpecsForContext(context: ContextRecord): RuntimeDynamicToolSpec[] {
  const allowedToolNames = new Set(
    getRuntimeDynamicToolDefinitions()
      .filter((tool) => canAdvertiseRuntimeDynamicTool(context, tool))
      .map((tool) => tool.name),
  );

  return getRuntimeDynamicToolSpecs().filter((tool) => allowedToolNames.has(tool.name));
}

/** The schema a native tool is listed with: each positional that takes several values is a list of strings. */
function listedNativeToolSpec(spec: RuntimeDynamicToolSpec, definitions: Map<string, ExportedTool>) {
  return nativeToolSpec(
    spec,
    (definitions.get(spec.name)?.metadata.args ?? []).filter((arg) => arg.variadic === true).map((arg) => arg.name),
  );
}

/** The native set of the turn, each positional that takes several values listed as a list of strings. */
function listNativeDynamicToolsForContext(context: ContextRecord): RuntimeDynamicToolSpec[] {
  const definitions = new Map(getRuntimeDynamicToolDefinitions().map((tool) => [tool.name, tool]));
  return filterNativeDynamicTools(getRuntimeDynamicToolSpecsForContext(context)).map((spec) =>
    listedNativeToolSpec(spec, definitions),
  );
}

/**
 * Why a native call's input an app hook replaced cannot run, or null when it passes the same shape check the
 * provider's input passed (`nativeToolArgumentsRefusal`). An input that is not an object, or a native tool whose
 * listed schema cannot be found, is refused too: the call never runs with an input nobody checked.
 */
export function hookChangedNativeArgumentsReason(toolName: string, input: unknown): string | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return `${toolName} input is not an object.`;
  const definitions = new Map(getRuntimeDynamicToolDefinitions().map((tool) => [tool.name, tool]));
  const spec = getRuntimeDynamicToolSpecs().find((candidate) => candidate.name === toolName);
  if (!spec) return `${toolName} has no listed schema to check the new input against.`;
  const refusal = nativeToolArgumentsRefusal(listedNativeToolSpec(spec, definitions), input);
  return refusal ? (refusal.reason ?? `${toolName} input has the wrong shape.`) : null;
}

function canAdvertiseRuntimeDynamicTool(context: ContextRecord, tool: ExportedTool): boolean {
  if (!canWithCapabilityContext(context, "use", "tool", tool.name)) {
    return false;
  }

  const scope = tool.metadata.scope ?? "admin";
  switch (scope) {
    case "open":
    case "resource":
      return true;
    case "superadmin":
      return canWithCapabilityContext(context, "admin", "system", "*");
    case "writeContacts":
      return canWithCapabilityContext(context, "write_contacts", "system", "*");
    case "admin":
      return (
        canWithCapabilityContext(context, "execute", "group", tool.metadata.group) ||
        canWithCapabilityContext(context, "execute", "group", `${tool.metadata.group}_${tool.metadata.command}`)
      );
    default:
      return false;
  }
}

/**
 * The first pinned Library skill this turn may not load (spec skills/library).
 * The session's plugin was chosen for its first turn; the turn asking now may
 * be someone else's, so each load is checked against the current turn context
 * (refreshed in place before every turn).
 */
function findLibrarySkillDeniedForTurn(
  options: Pick<RuntimeHostServicesOptions, "context" | "agentId">,
  skills: readonly string[],
): string | undefined {
  let ownTurn: boolean | undefined;
  const isOwnTurn = () =>
    (ownTurn ??= isOperatorOwnTurn({
      turn: { runtimeContext: { present: true, record: options.context ?? null } },
    }));
  return skills.find(
    (skill) => !isLibraryPluginSkillAllowedForTurn({ agentId: options.agentId, skill, isOperatorOwnTurn: isOwnTurn }),
  );
}

function formatLibrarySkillDeniedForTurnReason(skill: string): string {
  return (
    `SKILL_NOT_AUTHORIZED: Library skill '${skill}' does not load in this turn. ` +
    "It is pinned to another agent, or it is not marked externalAllowed and this turn is not the operator's own."
  );
}

function emitRuntimePolicyDenied(
  options: RuntimeAuditOptions,
  input: {
    type?: string;
    denied: string;
    reason: string;
    command?: string;
    blockType: string;
    detail?: Record<string, unknown>;
  },
): void {
  const provenance = buildAuditContextProvenance({ context: options.context });
  emitPermissionDeniedAudit({
    type: input.type ?? "scope",
    agentId: options.agentId,
    denied: input.denied,
    reason: input.reason,
    command: input.command,
    blockType: input.blockType,
    detail: {
      ...(input.detail ?? {}),
      ...(provenance ? { context: provenance } : {}),
    },
    ...(provenance ? { context: provenance } : {}),
  });
}

/**
 * Why a command whose name is a flag was refused, with the fix the agent can
 * apply. Exported for tests.
 */
export function flagAsCommandReason(executable: string): string {
  return (
    `"${executable}" is not an executable: a line of this command starts with a flag, so the shell would run it ` +
    `as a separate command. End the previous line with "\\" or put the flags on the same line.`
  );
}

function recordRuntimeExecutablePolicyDenied(
  options: RuntimeAuditOptions,
  input: {
    executable: string;
    reason: string;
    command: string;
    blockType: string;
  },
): void {
  const provenance = buildAuditContextProvenance({ context: options.context });
  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: options.agentId,
    agentId: options.agentId,
    sessionKey: options.context.sessionKey,
    sessionName: options.context.sessionName ?? options.sessionName,
    contextId: options.context.contextId,
    relation: "execute",
    objectType: "executable",
    objectId: input.executable,
    reason: input.reason,
    command: input.command,
    detail: provenance ? { context: provenance } : undefined,
    audit: {
      type: "executable",
      agentId: options.agentId,
      denied: input.executable,
      reason: input.reason,
      command: input.command,
      blockType: input.blockType,
      ...(provenance ? { context: provenance } : {}),
    },
  });
}

export function createRuntimeHostServices(options: RuntimeHostServicesOptions): RuntimeHostServices {
  return {
    authorizeCapability: (request) => authorizeRuntimeCapability(options.context, request),
    authorizeCommandExecution: (request) => authorizeCommandExecutionWithAppHooks(options, request),
    authorizeToolUse: (request) => authorizeToolUseWithAppHooks(options, request),
    requestUserInput: (request) => requestRuntimeUserInput(options, request),
    listDynamicTools: () => getRuntimeDynamicToolSpecsForContext(options.context),
    // Read on every call: `options.context` is the turn's record, refreshed in place before each turn.
    listNativeDynamicTools: () => listNativeDynamicToolsForContext(options.context),
    executeDynamicTool: (request, executionOptions) => executeRuntimeDynamicTool(options, request, executionOptions),
  };
}

async function authorizeRuntimeCapability(
  context: ContextRecord,
  request: RuntimeCapabilityAuthorizationRequest,
): Promise<RuntimeCapabilityAuthorizationResult> {
  return authorizeRuntimeContext({
    context,
    permission: request.permission,
    objectType: request.objectType,
    objectId: request.objectId,
    eventData: request.eventData,
    beforeExternalApproval: request.beforeExternalApproval,
  });
}

type DynamicToolCallOptions = Pick<
  RuntimeHostServicesOptions,
  "context" | "agentId" | "sessionName" | "toolContext" | "onSkillGatePersisted"
>;

/**
 * The authority one call runs with, copied when the call starts. The turn's
 * record and tool context are rewritten in place when the next turn starts
 * (`refreshRuntimeRequestContextForTurn`), and a call can still be running
 * then (a host timeout does not cancel it, an interrupted turn does not wait
 * for it). Every check and the handler read this copy, so a call keeps the
 * authority, actor and origin of the turn that made it.
 */
export function snapshotDynamicToolCallOptions<T extends DynamicToolCallOptions>(options: T): T {
  const context = structuredClone(options.context);
  const toolContext: Record<string, unknown> = { ...options.toolContext };
  if (toolContext.context === options.context) toolContext.context = context;
  if (toolContext.source && typeof toolContext.source === "object") {
    toolContext.source = structuredClone(toolContext.source);
  }
  return { ...options, context, toolContext };
}

async function executeRuntimeDynamicTool(
  liveOptions: DynamicToolCallOptions,
  request: RuntimeDynamicToolCallRequest,
  executionOptions?: RuntimeDynamicToolExecutionOptions,
): Promise<RuntimeDynamicToolCallResult> {
  const options = snapshotDynamicToolCallOptions(liveOptions);
  const tool = getRuntimeDynamicToolDefinitions().find((candidate) => candidate.name === request.toolName);
  if (!tool) {
    return {
      success: false,
      contentItems: [{ type: "inputText", text: `Unknown Ravi dynamic tool: ${request.toolName}` }],
    };
  }

  // App tool-before hooks (spec apps/hooks) run before Ravi's guards. Here the host runs the tool itself, so a changed
  // input is the one that runs and an app's answer reaches the model as the tool's own result.
  let dynamicArguments = request.arguments;
  if (appToolBeforeHooksOn(options.agentId)) {
    const chain = await runAppToolBeforeChain(
      { agentId: options.agentId, sessionName: options.sessionName },
      {
        name: tool.name,
        canonical: canonicalAppHookToolName(tool.name, normalizeDynamicToolArguments(request.arguments)),
        input: normalizeDynamicToolArguments(request.arguments),
        callId: request.callId ?? null,
      },
    );
    if (chain.kind === "block") {
      const reason = appBlockedReason(chain.appId, chain.reason);
      recordAppHookDenial(options, { toolName: tool.name, appId: chain.appId, reason, blockType: "app_hook_block" });
      return { success: false, reason, contentItems: [{ type: "inputText", text: reason }] };
    }
    if (chain.kind === "respond") {
      // The answer is the tool's result here, still marked with its origin so the model never takes it for the
      // tool's own output, and recorded like every other app decision.
      const text = appRespondedReason(chain.appId, chain.result);
      recordAppHookDenial(options, {
        toolName: tool.name,
        appId: chain.appId,
        reason: text,
        blockType: "app_hook_respond",
      });
      return { success: true, contentItems: [{ type: "inputText", text }] };
    }
    if (chain.kind === "continue") {
      // A native tool's input was checked before the hooks ran (guardNativeToolCalls); an input an app replaced gets
      // the same check again here, before anything runs (spec apps/hooks: a changed input passes every check again).
      if (chain.modifiedBy.length > 0 && isRaviNativeToolName(tool.name)) {
        const shape = hookChangedNativeArgumentsReason(tool.name, chain.input);
        if (shape) {
          const reason = appChangedInputRefusal(chain.modifiedBy, shape, tool.name);
          recordAppHookDenial(options, {
            toolName: tool.name,
            appId: chain.modifiedBy.at(-1) ?? "unknown",
            reason,
            blockType: "app_hook_changed_input_denied",
          });
          return { success: false, reason, contentItems: [{ type: "inputText", text: reason }] };
        }
      }
      dynamicArguments = chain.input;
    }
  }

  const authorization = await authorizeRuntimeDynamicToolCall(options, tool, executionOptions?.eventData);
  if (!authorization.allowed) {
    return {
      success: false,
      contentItems: [{ type: "inputText", text: authorization.reason ?? `${request.toolName} permission denied.` }],
    };
  }

  const gateDecision = evaluateRuntimeToolSkillGate({
    context: options.context,
    toolName: tool.name,
    onSkillGatePersisted: options.onSkillGatePersisted,
  });
  if (!gateDecision.allowed) {
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `tool:${tool.name}`,
      reason: gateDecision.reason ?? `${tool.name} requires a skill.`,
      blockType: "runtime_tool_skill_gate_denied",
      detail: {
        toolName: tool.name,
        ...(gateDecision.skill ? { skill: gateDecision.skill } : {}),
        ...(gateDecision.code ? { code: gateDecision.code } : {}),
      },
    });
    return {
      success: false,
      reason: gateDecision.reason,
      contentItems: [{ type: "inputText", text: gateDecision.reason ?? `${tool.name} requires a skill.` }],
    };
  }

  const args = normalizeDynamicToolArguments(dynamicArguments);
  if (tool.name === "apps_run") {
    // A held turn runs only an app the operator trusted for restricted turns, as it did through Bash.
    // The same workspace apps_run looks the app up in (apps.ts): the one the host recorded for the turn.
    const callerCwd = options.toolContext.turnCwd;
    const heldDenial = heldTurnAppRunDenial(args.id, options.context, {
      cwd: typeof callerCwd === "string" ? callerCwd : undefined,
      env: process.env,
    });
    if (heldDenial) {
      return { success: false, reason: heldDenial, contentItems: [{ type: "inputText", text: heldDenial }] };
    }
  }
  const result = await withDynamicToolTimeout(tool.name, () =>
    runWithContext(options.toolContext, () => tool.handler(args)),
  );
  return buildRuntimeDynamicToolResult(result);
}

export {
  DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS,
  DYNAMIC_TOOL_MAX_TIMEOUT_MS,
  DYNAMIC_TOOL_TIMEOUT_MS_BY_NAME,
  DynamicToolTimeoutError,
  type DynamicToolTimers,
  dynamicToolTimeoutMs,
  withDynamicToolTimeout,
} from "./dynamic-tool-timeout.js";

async function authorizeRuntimeDynamicToolCall(
  options: Pick<RuntimeHostServicesOptions, "context" | "agentId" | "sessionName">,
  tool: ExportedTool,
  eventData: Record<string, unknown> | undefined,
): Promise<{ allowed: boolean; reason?: string }> {
  const toolAuthorization = await authorizeRuntimeContext({
    context: options.context,
    permission: "use",
    objectType: "tool",
    objectId: tool.name,
    eventData,
  });
  if (!toolAuthorization.allowed) {
    return { allowed: false, reason: toolAuthorization.reason ?? `${tool.name} tool permission denied.` };
  }

  return authorizeRuntimeDynamicToolScope(options, tool, eventData);
}

async function authorizeRuntimeDynamicToolScope(
  options: Pick<RuntimeHostServicesOptions, "context">,
  tool: ExportedTool,
  eventData?: Record<string, unknown>,
): Promise<{ allowed: boolean; reason?: string }> {
  const scope = tool.metadata.scope ?? "admin";
  if (scope === "open" || scope === "resource") {
    return { allowed: true };
  }

  if (scope === "superadmin") {
    const result = await authorizeRuntimeContext({
      context: options.context,
      permission: "admin",
      objectType: "system",
      objectId: "*",
      eventData,
    });
    return result.allowed
      ? { allowed: true }
      : { allowed: false, reason: result.reason ?? "Superadmin permission denied." };
  }

  if (scope === "writeContacts") {
    const result = await authorizeRuntimeContext({
      context: options.context,
      permission: "write_contacts",
      objectType: "system",
      objectId: "*",
      eventData,
    });
    return result.allowed
      ? { allowed: true }
      : { allowed: false, reason: result.reason ?? "Contact write permission denied." };
  }

  const group = tool.metadata.group;
  const command = tool.metadata.command;
  if (canWithCapabilityContext(options.context, "execute", "group", group)) {
    return { allowed: true };
  }

  const result = await authorizeRuntimeContext({
    context: options.context,
    permission: "execute",
    objectType: "group",
    objectId: `${group}_${command}`,
    eventData,
  });
  return result.allowed
    ? { allowed: true }
    : { allowed: false, reason: result.reason ?? `CLI tool permission denied: ${group}_${command}` };
}

function normalizeDynamicToolArguments(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

// Hard cap on the JSON-RPC payload we feed back to the runtime provider.
// Codex (app-server) emits "could not find callback" warnings and drops
// dynamic tool responses above ~1MB because the model's turn state advances
// before the response is parsed. Our own tasks_list etc. can return many MB
// when unfiltered. Truncate at the boundary instead.
const DYNAMIC_TOOL_PAYLOAD_MAX_BYTES = 256_000;
const DYNAMIC_TOOL_TRUNCATION_NOTICE =
  "\n\n[...truncated by ravi: tool output exceeded 256KB. Re-run with a tighter filter (e.g. --last 20, --status open, --text <query>).]";

function truncateContentItemText(text: string, budget: number): { text: string; truncatedBytes: number } {
  if (Buffer.byteLength(text, "utf8") <= budget) {
    return { text, truncatedBytes: 0 };
  }
  // Slice by chars conservatively (utf8 chars are <= 4 bytes); then re-check.
  let kept = text.slice(0, budget);
  while (Buffer.byteLength(kept, "utf8") > budget && kept.length > 0) {
    kept = kept.slice(0, kept.length - 1024);
  }
  return {
    text: kept + DYNAMIC_TOOL_TRUNCATION_NOTICE,
    truncatedBytes: Buffer.byteLength(text, "utf8") - Buffer.byteLength(kept, "utf8"),
  };
}

function buildRuntimeDynamicToolResult(result: ToolResult): RuntimeDynamicToolCallResult {
  return {
    success: result.isError !== true,
    contentItems: toDynamicToolContentItems(result.content),
  };
}

function toDynamicToolContentItems(content: ToolResult["content"]): RuntimeDynamicToolCallContentItem[] {
  const items: RuntimeDynamicToolCallContentItem[] = [];
  let remainingBudget = DYNAMIC_TOOL_PAYLOAD_MAX_BYTES;
  for (const item of content) {
    if (item.type !== "text") continue;
    if (remainingBudget <= 0) break;
    const { text, truncatedBytes } = truncateContentItemText(item.text, remainingBudget);
    if (truncatedBytes > 0) {
      log.warn("Dynamic tool output truncated", {
        droppedBytes: truncatedBytes,
        keptBytes: Buffer.byteLength(text, "utf8"),
      });
    }
    items.push({ type: "inputText", text });
    remainingBudget -= Buffer.byteLength(text, "utf8");
  }

  return items.length > 0 ? items : [{ type: "inputText", text: "(no output)" }];
}

async function authorizeRuntimeCommandExecution(
  options: Pick<RuntimeHostServicesOptions, "context" | "agentId" | "sessionName" | "onSkillGatePersisted" | "cwd">,
  request: RuntimeCommandAuthorizationRequest,
): Promise<RuntimeApprovalResult> {
  const command = request.command;
  if (!command.trim()) {
    emitRuntimePolicyDenied(options, {
      denied: "command:<empty>",
      reason: "Runtime command approval request did not include a command.",
      blockType: "runtime_command_empty",
    });
    return { approved: false, reason: "Runtime command approval request did not include a command." };
  }

  // A critical disk refuses commands that write a lot, for every caller,
  // bridge turns included: this only refuses, so it runs before any approval,
  // before the bridge path and also under arbitrary shell.
  const diskRefusal = evaluateHeavyDiskCommand(command);
  if (diskRefusal) {
    emitRuntimePolicyDenied(options, {
      type: "shell_syntax",
      denied: "command_policy:disk_critical",
      reason: diskRefusal.reason,
      command,
      blockType: "runtime_disk_critical_heavy_command",
    });
    return { approved: false, reason: diskRefusal.reason };
  }

  if (options.context.metadata?.bridgeTurnId !== undefined)
    return authorizeBridgeCommand(options.context, command, request.eventData, request.beforeExternalApproval);

  const eventData = request.eventData;
  const buildBashContext = () => ({
    contextId: options.context.contextId,
    context: options.context,
    agentId: options.agentId,
    kind: options.context.kind,
    metadata: options.context.metadata,
    source: options.context.source,
    ...(options.context.sessionKey ? { sessionKey: options.context.sessionKey } : {}),
    sessionName: options.context.sessionName ?? options.sessionName,
    capabilities: options.context.capabilities,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });

  const preliminary = evaluateBashPermission(command, buildBashContext());
  if (
    !preliminary.allowed &&
    (preliminary.denialType === "env_spoofing" ||
      preliminary.denialType === "shell_syntax" ||
      preliminary.denialType === "terminal_only" ||
      // A confined person without the shell permission has no shell: no executable grant would change that, so nobody is asked.
      preliminary.blockType === "bash_confined_person_shell")
  ) {
    emitBashDeniedAudit(command, preliminary, options.agentId, buildBashContext());
    return { approved: false, reason: preliminary.reason ?? "Command denied by Ravi policy." };
  }

  const deniedCommandSkill = extractRequestedSkillsFromCommandLine(command).find(
    (skill) => !isSkillAuthorizedForAgent(options.agentId, skill, { capabilities: options.context.capabilities }),
  );
  if (deniedCommandSkill) {
    const reason = formatSkillNotAuthorizedReason(deniedCommandSkill, options.agentId, {
      lineAlsoRemediates: commandLineRunsSkillRemediation(command),
    });
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `skill:${deniedCommandSkill}`,
      reason,
      command,
      blockType: "runtime_skill_not_authorized",
    });
    return { approved: false, reason };
  }

  const deniedCommandLibrarySkill = findLibrarySkillDeniedForTurn(
    options,
    extractRequestedSkillsFromCommandLine(command),
  );
  if (deniedCommandLibrarySkill) {
    const reason = formatLibrarySkillDeniedForTurnReason(deniedCommandLibrarySkill);
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `skill:${deniedCommandLibrarySkill}`,
      reason,
      command,
      blockType: "runtime_library_skill_not_for_turn",
    });
    return { approved: false, reason };
  }

  const arbitraryShell = canExecuteArbitraryShell(buildBashContext());
  const dangerous = checkDangerousPatterns(command);
  if (!dangerous.safe && !arbitraryShell) {
    emitRuntimePolicyDenied(options, {
      type: "shell_syntax",
      denied: "command_policy:dangerous_pattern",
      reason: dangerous.reason ?? "Command denied by Ravi policy.",
      command,
      blockType: "runtime_command_dangerous_pattern",
    });
    return { approved: false, reason: dangerous.reason ?? "Command denied by Ravi policy." };
  }

  // With arbitrary execution, parsing is only best-effort skill discovery.
  // A failed discovery must not become an empty, authoritative executable list.
  const parsed = parseBashCommand(command, { allowInlineCode: arbitraryShell });
  if (!parsed.success && !arbitraryShell) {
    emitRuntimePolicyDenied(options, {
      type: "shell_syntax",
      denied: "command_policy:parse_error",
      reason: parsed.error ?? "Failed to parse command for approval.",
      command,
      blockType: "runtime_command_parse_error",
    });
    return { approved: false, reason: parsed.error ?? "Failed to parse command for approval." };
  }

  let inherited = true;
  const toolAuthorization = await authorizeRuntimeContext({
    context: options.context,
    permission: "use",
    objectType: "tool",
    objectId: "Bash",
    eventData,
    beforeExternalApproval: request.beforeExternalApproval,
  });
  if (!toolAuthorization.allowed) {
    return {
      approved: false,
      reason: toolAuthorization.reason ?? "Bash tool permission denied.",
    };
  }
  inherited = inherited && toolAuthorization.inherited;

  if (!canExecuteArbitraryShell(buildBashContext())) {
    const current = evaluateBashPermission(command, buildBashContext());
    if (!current.allowed && current.denialType === "shell_syntax") {
      emitBashDeniedAudit(command, current, options.agentId, buildBashContext());
      return { approved: false, reason: current.reason ?? "Command denied by Ravi policy." };
    }
    for (const executable of parsed.executables) {
      // A command name starting with "-" is a flag the shell would run as a
      // command, almost always a continuation line missing its trailing backslash.
      // Refuse it here instead of asking someone to approve "--set" as an
      // executable. This only refuses: nothing becomes allowed.
      if (executable.startsWith("-")) {
        const reason = flagAsCommandReason(executable);
        recordRuntimeExecutablePolicyDenied(options, {
          executable,
          reason,
          command,
          blockType: "runtime_executable_flag_as_command",
        });
        return { approved: false, reason };
      }
      if (UNCONDITIONAL_BLOCKS.has(executable)) {
        const reason = `${executable} is blocked by Ravi command policy.`;
        recordRuntimeExecutablePolicyDenied(options, {
          executable,
          reason,
          command,
          blockType: "runtime_executable_unconditional_block",
        });
        return { approved: false, reason };
      }
      if (RUNTIME_BUILTIN_EXECUTABLES.has(executable)) {
        continue;
      }

      const executableAuthorization = await authorizeRuntimeContext({
        context: options.context,
        permission: "execute",
        objectType: "executable",
        objectId: executable,
        eventData: {
          ...eventData,
          runtimeExecutable: executable,
        },
        beforeExternalApproval: request.beforeExternalApproval,
      });
      if (!executableAuthorization.allowed) {
        return {
          approved: false,
          reason: executableAuthorization.reason ?? `Executable permission denied: ${executable}`,
        };
      }
      inherited = inherited && executableAuthorization.inherited;
    }
  }

  const afterExecutableApproval = evaluateBashPermission(command, buildBashContext());
  if (!afterExecutableApproval.allowed && afterExecutableApproval.denialType === "session_scope") {
    const target = extractRaviTarget(command);
    if (target) {
      const sessionAuthorization = await authorizeRuntimeContext({
        context: options.context,
        permission: "access",
        objectType: "session",
        objectId: target,
        eventData: {
          ...eventData,
          runtimeSessionTarget: target,
        },
        beforeExternalApproval: request.beforeExternalApproval,
      });
      if (!sessionAuthorization.allowed) {
        return {
          approved: false,
          reason: sessionAuthorization.reason ?? afterExecutableApproval.reason ?? `Session access denied: ${target}`,
        };
      }
      inherited = inherited && sessionAuthorization.inherited;
    }
  }

  const finalDecision = evaluateBashPermission(command, buildBashContext());
  if (!finalDecision.allowed) {
    emitBashDeniedAudit(command, finalDecision, options.agentId, buildBashContext());
    return { approved: false, reason: finalDecision.reason ?? "Command denied by Ravi policy." };
  }

  const gateDecision = evaluateRuntimeCommandSkillGate({
    commandLine: command,
    ...(parsed.success && dangerous.safe ? { executables: parsed.executables } : {}),
    context: options.context,
    toolName: "Bash",
    onSkillGatePersisted: options.onSkillGatePersisted,
  });
  if (!gateDecision.allowed) {
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: gateDecision.skill ? `skill:${gateDecision.skill}` : "skill:<required>",
      reason: gateDecision.reason ?? "Command requires a skill before execution.",
      command,
      blockType: "runtime_command_skill_gate_denied",
      detail: {
        ...(gateDecision.skill ? { skill: gateDecision.skill } : {}),
        ...(gateDecision.code ? { code: gateDecision.code } : {}),
      },
    });
    return {
      approved: false,
      reason: gateDecision.reason ?? "Command requires a skill before execution.",
    };
  }

  // Observação de intenção (ex.: uso de `gh` vira acompanhamento de PR). Este é
  // o caminho por onde pi e grok autorizam comando, e roda depois do "pode
  // rodar": comando negado não deve virar subscrição.
  if (command.includes("gh")) {
    const { observeGhBashCommand } = await import("../hooks/gh-watch.js");
    await observeGhBashCommand(command, {
      toolUseId: request.callId ?? undefined,
      agentId: options.agentId,
      sessionKey: options.context.sessionKey,
      sessionName: options.context.sessionName ?? options.sessionName,
      source: options.context.source,
    });
  }

  // Promoção automática de comando longo **não acontece aqui**.
  //
  // `updatedInput` só tem efeito onde o runtime aplica a reescrita, e nenhum dos
  // providers que passam por este caminho (pi, codex, grok) faz isso: a extensão do
  // pi lê apenas `{allowed, reason}` e não tem como trocar o comando. Promover aqui
  // produzia um log dizendo "promovendo" e **nenhum job criado** — pior que não
  // promover, porque mentia sobre o que estava acontecendo no turno.
  //
  // A promoção real vive no hook do caminho claude (`createJobPromotionHook`), onde o
  // contrato de hook aceita `updatedInput` de verdade. Nos demais runtimes o agente
  // usa `ravi jobs run` explícito.
  return { approved: true, inherited, updatedInput: request.input };
}

type AppHookHostOptions = Pick<
  RuntimeHostServicesOptions,
  "context" | "agentId" | "sessionName" | "onSkillGatePersisted" | "cwd"
>;

function recordAppHookDenial(
  options: Pick<RuntimeHostServicesOptions, "context" | "agentId" | "sessionName">,
  input: { toolName: string; appId: string; reason: string; blockType: string; command?: string },
): void {
  emitRuntimePolicyDenied(options, {
    type: "tool",
    denied: `app_hook:${input.appId}:${input.toolName}`,
    reason: input.reason,
    ...(input.command ? { command: input.command } : {}),
    blockType: input.blockType,
    detail: { toolName: input.toolName, app: input.appId },
  });
}

/** A change the caller cannot run: refused, so the input the app did not want never runs instead. */
function appChangeNotApplicableReason(modifiedBy: readonly string[], toolName: string): string {
  return `[app ${modifiedBy.join(", ")}] mudou a entrada de ${toolName}, mas este provider não roda entrada alterada nesta chamada; ela foi recusada para não rodar a entrada original. O app precisa decidir continue, block ou respond para este provider, ou o operador desliga o gancho (ravi apps hooks off).`;
}

/** Prefixes a guard's refusal of an app's changed input, so the model and the trace know where the input came from. */
function appChangedInputRefusal(modifiedBy: readonly string[], reason: string | undefined, toolName: string): string {
  return `[app ${modifiedBy.join(", ")}] mudou a entrada de ${toolName} e as guardas do Ravi recusaram a entrada nova: ${reason ?? "permission denied."}`;
}

/**
 * The tool-permission answer a provider reads (`canUseTool`), from the host's authorization. Carries the mark of an
 * app's decision, so a caller that tries other names for the same tool stops at it (spec apps/hooks).
 */
export function toolPermissionFromApproval(
  result: RuntimeApprovalResult,
  toolName: string,
  input: Record<string, unknown>,
): RuntimeToolPermissionResult {
  if (!result.approved) {
    return {
      behavior: "deny",
      reason: result.reason ?? `${toolName} permission denied.`,
      ...(result.appHookDecision ? { appHookDecision: true as const } : {}),
    };
  }
  return { behavior: "allow", updatedInput: result.updatedInput ?? input };
}

function commandOf(input: Record<string, unknown>): string | null {
  const command = input.command ?? input.cmd;
  return typeof command === "string" ? command : null;
}

/**
 * The tool-before chain (spec apps/hooks) for a tool call, then Ravi's guards. The guards always decide over the
 * input the chain left: an app never widens what the turn may do. A changed shell input also goes through the shell
 * guard (Claude's own check of the shell ran on the input the model asked for, before this point).
 */
async function authorizeToolUseWithAppHooks(
  options: AppHookHostOptions,
  request: RuntimeToolUseAuthorizationRequest,
): Promise<RuntimeApprovalResult> {
  if (!request.runAppHooks || !appToolBeforeHooksOn(options.agentId)) {
    return authorizeRuntimeToolUse(options, request);
  }
  const canonical = canonicalAppHookToolName(request.toolName, request.input ?? {});
  const chain = await runAppToolBeforeChain(
    { agentId: options.agentId, sessionName: options.sessionName },
    {
      name: request.toolName,
      canonical,
      input: request.input ?? {},
      callId: request.callId ?? null,
      aliases: request.toolAliases ?? [],
    },
  );
  if (chain.kind === "block" || chain.kind === "respond") {
    const reason =
      chain.kind === "block"
        ? appBlockedReason(chain.appId, chain.reason)
        : appRespondedReason(chain.appId, chain.result);
    recordAppHookDenial(options, {
      toolName: request.toolName,
      appId: chain.appId,
      reason,
      blockType: chain.kind === "block" ? "app_hook_block" : "app_hook_respond",
    });
    return { approved: false, reason, appHookDecision: true };
  }
  if (chain.kind === "none" || chain.modifiedBy.length === 0) {
    return authorizeRuntimeToolUse(options, request);
  }
  if (!request.inputRewritable) {
    const reason = appChangeNotApplicableReason(chain.modifiedBy, request.toolName);
    recordAppHookDenial(options, {
      toolName: request.toolName,
      appId: chain.modifiedBy.at(-1) ?? "unknown",
      reason,
      blockType: "app_hook_change_not_applicable",
    });
    return { approved: false, reason, appHookDecision: true };
  }
  const changed = await authorizeRuntimeToolUse(options, { ...request, input: chain.input });
  if (!changed.approved) {
    return {
      ...changed,
      reason: appChangedInputRefusal(chain.modifiedBy, changed.reason, request.toolName),
      appHookDecision: true,
    };
  }
  if (canonical === "Bash") {
    const command = commandOf(chain.input);
    if (command === null) {
      return {
        approved: false,
        reason: appChangedInputRefusal(chain.modifiedBy, "the new input has no command.", request.toolName),
        appHookDecision: true,
      };
    }
    const shell = await authorizeRuntimeCommandExecution(options, {
      callId: request.callId,
      command,
      input: chain.input,
      eventData: request.eventData,
      beforeExternalApproval: request.beforeExternalApproval,
    });
    if (!shell.approved) {
      return {
        ...shell,
        reason: appChangedInputRefusal(chain.modifiedBy, shell.reason, request.toolName),
        appHookDecision: true,
      };
    }
  }
  return { ...changed, updatedInput: chain.input };
}

/** The tool-before chain for a shell command (Codex, Pi, Grok), then the shell guard over the command it left. */
async function authorizeCommandExecutionWithAppHooks(
  options: AppHookHostOptions,
  request: RuntimeCommandAuthorizationRequest,
): Promise<RuntimeApprovalResult> {
  if (!request.runAppHooks || !appToolBeforeHooksOn(options.agentId)) {
    return authorizeRuntimeCommandExecution(options, request);
  }
  const input = { ...(request.input ?? {}), command: request.command };
  const chain = await runAppToolBeforeChain(
    { agentId: options.agentId, sessionName: options.sessionName },
    { name: "Bash", canonical: "Bash", input, callId: request.callId ?? null },
  );
  if (chain.kind === "block" || chain.kind === "respond") {
    const reason =
      chain.kind === "block"
        ? appBlockedReason(chain.appId, chain.reason)
        : appRespondedReason(chain.appId, chain.result);
    recordAppHookDenial(options, {
      toolName: "Bash",
      appId: chain.appId,
      reason,
      command: request.command,
      blockType: chain.kind === "block" ? "app_hook_block" : "app_hook_respond",
    });
    return { approved: false, reason, appHookDecision: true };
  }
  if (chain.kind === "none" || chain.modifiedBy.length === 0) {
    return authorizeRuntimeCommandExecution(options, request);
  }
  const command = commandOf(chain.input);
  if (!request.inputRewritable || command === null) {
    const reason =
      command === null
        ? appChangedInputRefusal(chain.modifiedBy, "the new input has no command.", "Bash")
        : appChangeNotApplicableReason(chain.modifiedBy, "Bash");
    recordAppHookDenial(options, {
      toolName: "Bash",
      appId: chain.modifiedBy.at(-1) ?? "unknown",
      reason,
      command: request.command,
      blockType: "app_hook_change_not_applicable",
    });
    return { approved: false, reason, appHookDecision: true };
  }
  const changed = await authorizeRuntimeCommandExecution(options, { ...request, command, input: chain.input });
  if (!changed.approved) {
    return {
      ...changed,
      reason: appChangedInputRefusal(chain.modifiedBy, changed.reason, "Bash"),
      appHookDecision: true,
    };
  }
  return { ...changed, updatedInput: chain.input };
}

async function authorizeRuntimeToolUse(
  options: Pick<RuntimeHostServicesOptions, "context" | "agentId" | "sessionName" | "onSkillGatePersisted" | "cwd">,
  request: RuntimeToolUseAuthorizationRequest,
): Promise<RuntimeApprovalResult> {
  const result = await authorizeRuntimeContext({
    context: options.context,
    permission: "use",
    objectType: "tool",
    objectId: request.toolName,
    eventData: request.eventData,
    beforeExternalApproval: request.beforeExternalApproval,
  });

  if (!result.allowed) {
    return { approved: false, reason: result.reason ?? `${request.toolName} permission denied.` };
  }

  const writeTargets = fileWriteToolTargets(request.toolName, request.input);
  const restrictToWorkspace = confinedToSessionWorkspace(options.context);
  // A file-change approval that names no path (e.g. a Codex change known only
  // by item id) cannot be checked against the workspace: refuse it for a
  // limited person instead of approving an unchecked write.
  const unverifiableWrite =
    restrictToWorkspace &&
    writeTargets.length === 0 &&
    isFileWriteTool(request.toolName) &&
    !contextCan(options.context)("execute", "executable", "*");
  const configWriteDenial = unverifiableWrite
    ? `Permission denied: agent:${options.agentId ?? "unknown"} cannot approve a file change without target paths for the person who asked.`
    : providerConfigWriteDenial({
        can: contextCan(options.context),
        agentId: options.agentId,
        targets: writeTargets,
        cwd: options.cwd,
        confined: restrictToWorkspace,
        sessionTempRoot: sessionTempRoot(options.context.sessionKey),
      });
  if (configWriteDenial) {
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `tool:${request.toolName}`,
      reason: configWriteDenial,
      blockType: "runtime_provider_config_write",
      detail: { toolName: request.toolName },
    });
    return { approved: false, reason: configWriteDenial };
  }

  // Reads of a person held below the agent (or narrowed to chat grants) stay in the session workspace, as in the
  // Claude tool hook: a provider's file-reading tool runs as the agent's operating-system user.
  if (confinedToSessionWorkspace(options.context)) {
    const readDenial = confinedToolDenial({
      can: contextCan(options.context),
      agentId: options.agentId,
      toolName: request.toolName,
      toolInput: request.input,
      cwd: options.cwd,
      sessionKey: options.context.sessionKey,
    });
    if (readDenial) {
      emitRuntimePolicyDenied(options, {
        type: "tool",
        denied: `tool:${request.toolName}`,
        reason: readDenial,
        blockType: "runtime_held_read_outside_workspace",
        detail: { toolName: request.toolName },
      });
      return { approved: false, reason: readDenial };
    }
  }

  const deniedToolSkill = extractRequestedSkillsFromToolCall(request.toolName, request.input).find(
    (skill) => !isSkillAuthorizedForAgent(options.agentId, skill, { capabilities: options.context.capabilities }),
  );
  if (deniedToolSkill) {
    const reason = formatSkillNotAuthorizedReason(deniedToolSkill, options.agentId, {
      lineAlsoRemediates: toolCallRunsSkillRemediation(request.input),
    });
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `skill:${deniedToolSkill}`,
      reason,
      blockType: "runtime_skill_not_authorized",
      detail: { toolName: request.toolName, skill: deniedToolSkill },
    });
    return { approved: false, reason };
  }

  const deniedToolLibrarySkill = findLibrarySkillDeniedForTurn(
    options,
    extractRequestedSkillsFromToolCall(request.toolName, request.input),
  );
  if (deniedToolLibrarySkill) {
    const reason = formatLibrarySkillDeniedForTurnReason(deniedToolLibrarySkill);
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: `skill:${deniedToolLibrarySkill}`,
      reason,
      blockType: "runtime_library_skill_not_for_turn",
      detail: { toolName: request.toolName, skill: deniedToolLibrarySkill },
    });
    return { approved: false, reason };
  }

  const gateDecision = evaluateRuntimeToolSkillGate({
    context: options.context,
    toolName: request.toolName,
    onSkillGatePersisted: options.onSkillGatePersisted,
  });
  if (!gateDecision.allowed) {
    emitRuntimePolicyDenied(options, {
      type: "tool",
      denied: gateDecision.skill ? `skill:${gateDecision.skill}` : "skill:<required>",
      reason: gateDecision.reason ?? `${request.toolName} requires a skill.`,
      blockType: "runtime_tool_skill_gate_denied",
      detail: {
        toolName: request.toolName,
        ...(gateDecision.skill ? { skill: gateDecision.skill } : {}),
        ...(gateDecision.code ? { code: gateDecision.code } : {}),
      },
    });
    return { approved: false, reason: gateDecision.reason ?? `${request.toolName} requires a skill.` };
  }

  return {
    approved: true,
    inherited: result.inherited,
    updatedInput: request.input,
  };
}

async function requestRuntimeUserInput(
  options: Pick<RuntimeHostServicesOptions, "agentId" | "sessionName" | "resolvedSource" | "approvalSource">,
  request: RuntimeUserInputRequest,
): Promise<RuntimeApprovalResult> {
  const questions = request.questions;
  const targetSource = options.resolvedSource ?? options.approvalSource;
  if (!targetSource) {
    return { approved: false, reason: "Runtime user input requires a target source." };
  }
  if (questions.length === 0) {
    return { approved: false, reason: "Runtime user input request did not include questions." };
  }
  const unsupportedQuestion = questions.find(
    (question) => (question.options?.map((option) => option.label).filter(Boolean) ?? []).length === 0,
  );
  if (unsupportedQuestion) {
    return {
      approved: false,
      reason: `Runtime user input question requires selectable options: ${unsupportedQuestion.id ?? unsupportedQuestion.question}`,
    };
  }

  const eventData = request.eventData;
  const isDelegated = !options.resolvedSource && !!options.approvalSource;
  nats
    .emit("ravi.approval.request", {
      type: "question",
      sessionName: options.sessionName,
      agentId: options.agentId,
      delegated: isDelegated,
      channel: targetSource.channel,
      chatId: targetSource.chatId,
      questionCount: questions.length,
      timestamp: Date.now(),
      ...eventData,
    })
    .catch(() => {});

  const answers: Record<string, string> = {};

  for (const question of questions) {
    const optionLabels = question.options?.map((option) => option.label).filter(Boolean) ?? [];

    const hasDescriptions = question.options?.some((option) => option.description) ?? false;
    let pollName = isDelegated ? `[${options.agentId}] ${question.question}` : question.question;
    if (hasDescriptions) {
      const descLines = (question.options ?? [])
        .map((option) => (option.description ? `• ${option.label} — ${option.description}` : `• ${option.label}`))
        .join("\n");
      pollName += "\n\n" + descLines;
    }
    pollName += "\n(responda a mensagem para outro)";

    request.beforeExternalApproval?.();
    const result = await requestPollAnswer(targetSource, pollName, optionLabels, {
      selectableCount: question.multiSelect ? optionLabels.length : 1,
    });

    const answerKey = question.id ?? question.question;
    answers[answerKey] = "selectedLabels" in result ? result.selectedLabels.join(", ") : result.freeText;
  }

  await emitApprovalResponseOnce({
    type: "question",
    sessionName: options.sessionName,
    agentId: options.agentId,
    approved: true,
    answers,
    ...eventData,
  }).catch(() => {});

  return { approved: true, answers };
}
