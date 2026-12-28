import type { ContractErrorEnvelope } from "../cli/agent-contract.js";
import { renderAgentErrorText } from "../cli/agent-text.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextCapability } from "../router/router-db.js";
import { buildWrappedBashCommand, shouldWrapBashCommand } from "../jobs/detach.js";
import { ensureDetachScript, resolveDetachScriptPath } from "../jobs/detach-script.js";
import { getRaviStateDir } from "../utils/paths.js";
import { formatSkillNotAuthorizedReason, isSkillAuthorizedForAgent } from "./skill-authorization.js";
import {
  extractRequestedSkillsFromToolCall,
  isSkillNameAuthorizedOnAllowlist,
  toolCallRunsSkillRemediation,
} from "./skill-visibility.js";
import type {
  RuntimeApprovalHandler,
  RuntimeApprovalQuestion,
  RuntimeApprovalRequest,
  RuntimeApprovalResult,
  RuntimeDynamicToolCallResult,
  RuntimeHostServices,
  RuntimeToolPermissionHandler,
} from "./types.js";

export const PI_PERMISSION_UI_TITLE = "ravi.permission.request";
export const PI_PERMISSION_EXTENSION_FILENAME = "ravi-permission-extension.js";
export const PI_PERMISSION_HOOKS_READY_MESSAGE = "ravi.permission.hooks.ready";
export const PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE =
  "Pi permission extension did not confirm ravi-host hooks are live. Refusing to run an ungoverned Pi session.";
export const DEFAULT_PI_PERMISSION_HOOKS_READY_TIMEOUT_MS = 5_000;
/** Last-resort fallback only. Prefer the host/capability/bash/skill/bridge sub-reason. */
export const PI_PERMISSION_OPAQUE_DENY_REASON = "Denied by Ravi tool permission policy.";
export const PI_PERMISSION_DECISION_VERSION = 1;
export const PI_PERMISSION_ALLOW_TOKEN = "allow";
export const PI_PERMISSION_MISSING_DECISION_REASON = "Pi permission UI returned no host decision.";
export const PI_PERMISSION_UNREADABLE_DECISION_REASON = "Pi permission UI returned an unreadable host decision.";
export const PI_PERMISSION_UI_FAILED_REASON = "Pi permission UI request failed.";

export class PiPermissionBridgeError extends Error {
  readonly failureKind = "transport" as const;

  constructor(message = PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE) {
    super(message);
    this.name = "PiPermissionBridgeError";
  }
}

export const PI_DYNAMIC_TOOL_UI_TITLE = "ravi_dynamic_tool";

export const PI_RAVI_PERMISSION_EXTENSION_SOURCE = `/**
 * Ravi-owned Pi permission bridge.
 *
 * Pi RPC events are observational. This extension registers the in-process
 * tool_call gate (Pi's beforeToolCall equivalent) and asks the Ravi host
 * over the RPC extension UI protocol before any built-in tool executes.
 *
 * Pi's confirm() only returns boolean, so a deny would collapse to a fixed
 * string. input() returns the host decision value and keeps the sub-reason.
 * Overlapping tool_call hooks are serialized so a single-outstanding-dialog
 * UI cannot cancel a sibling as an unexplained deny.
 */
const TITLE = ${JSON.stringify(PI_PERMISSION_UI_TITLE)};
const READY = ${JSON.stringify(PI_PERMISSION_HOOKS_READY_MESSAGE)};
const OPAQUE = ${JSON.stringify(PI_PERMISSION_OPAQUE_DENY_REASON)};
const ALLOW = ${JSON.stringify(PI_PERMISSION_ALLOW_TOKEN)};
const MISSING = ${JSON.stringify(PI_PERMISSION_MISSING_DECISION_REASON)};
const UNREADABLE = ${JSON.stringify(PI_PERMISSION_UNREADABLE_DECISION_REASON)};
const FAILED = ${JSON.stringify(PI_PERMISSION_UI_FAILED_REASON)};
const DYNAMIC_TITLE = ${JSON.stringify(PI_DYNAMIC_TOOL_UI_TITLE)};
const DYNAMIC_TOOLS = readDynamicTools();

function readDynamicTools() {
  try {
    const file = process.env.RAVI_PI_DYNAMIC_TOOLS_FILE;
    let raw = process.env.RAVI_PI_DYNAMIC_TOOLS;
    if (file) {
      const fs = typeof process.getBuiltinModule === "function" ? process.getBuiltinModule("node:fs") : null;
      if (fs) raw = fs.readFileSync(file, "utf8");
    }
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((tool) => tool && typeof tool.name === "string") : [];
  } catch {
    return [];
  }
}

function parseDynamicToolResult(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function runDynamicTool(ctx, toolName, toolCallId, params) {
  const payload = JSON.stringify({
    version: 1,
    toolName: toolName,
    toolCallId: toolCallId,
    arguments: params || {},
  });
  // Serialize against the permission dialogs: Pi keeps one outstanding dialog
  // per session, and a late permission answer would otherwise cancel the tool
  // call (the host reply then never reaches this promise).
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let raw = null;
    try {
      raw = await withPermissionGate(() => ctx.ui.input(DYNAMIC_TITLE, payload));
    } catch {
      raw = null;
    }
    const parsed = parseDynamicToolResult(raw);
    if (parsed) {
      return parsed;
    }
  }
  return null;
}

function parseDecision(value) {
  if (value === true || value === ALLOW) return { allowed: true };
  if (value === false || value == null || value === "") {
    return { allowed: false, reason: MISSING };
  }
  if (typeof value !== "string") {
    return { allowed: false, reason: UNREADABLE };
  }
  const trimmed = value.trim();
  if (trimmed === ALLOW) return { allowed: true };
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && typeof parsed.allowed === "boolean") {
      if (parsed.allowed) {
        // O host pode devolver uma reescrita do comando (detach de comando longo).
        // Ela vale só para uma decisão já autorizada: a permissão viu o comando real.
        const command = typeof parsed.command === "string" && parsed.command.trim() ? parsed.command : undefined;
        return { allowed: true, command };
      }
      const reason = typeof parsed.reason === "string" && parsed.reason.trim() ? parsed.reason.trim() : OPAQUE;
      return { allowed: false, reason };
    }
  } catch {
    // Fall through to deny: / raw-string handling.
  }
  if (trimmed.startsWith("deny:")) {
    return { allowed: false, reason: trimmed.slice(5).trim() || OPAQUE };
  }
  return { allowed: false, reason: trimmed };
}

let permissionGate = Promise.resolve();

function withPermissionGate(work) {
  const previous = permissionGate;
  let release = () => {};
  permissionGate = new Promise((resolve) => {
    release = resolve;
  });
  return previous.then(work).finally(release);
}

export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    if (!ctx.ui?.notify) {
      throw new Error("Ravi permission bridge UI is unavailable");
    }
    ctx.ui.notify(READY, "info");
  });

  pi.on("tool_call", async (event, ctx) => {
    const payload = JSON.stringify({
      version: 1,
      toolName: event.toolName,
      toolCallId: event.toolCallId,
      input: event.input ?? {},
    });
    return withPermissionGate(async () => {
      let decision;
      try {
        if (!ctx.ui?.input) {
          throw new Error("Pi permission bridge UI input is unavailable");
        }
        decision = parseDecision(await ctx.ui.input(TITLE, payload));
      } catch (error) {
        decision = {
          allowed: false,
          reason: error instanceof Error && error.message ? error.message : FAILED,
        };
      }
      if (!decision.allowed) {
        return { block: true, reason: decision.reason || OPAQUE };
      }
      if (decision.command && event.input && typeof event.input === "object") {
        // Pi garante que mutação de event.input afeta a execução. Aplicada depois
        // da autorização, de propósito: o gate nunca autoriza o wrapper.
        event.input.command = decision.command;
      }
      return undefined;
    });
  });

  // Observational afterToolCall equivalent. Authorization happens in tool_call.
  pi.on("tool_result", async () => {});

  for (const dynamicTool of DYNAMIC_TOOLS) {
    pi.registerTool({
      name: dynamicTool.name,
      label: dynamicTool.label || dynamicTool.name,
      description: dynamicTool.description || dynamicTool.name,
      parameters: dynamicTool.parameters || { type: "object", properties: {}, additionalProperties: true },
      async execute(toolCallId, params, _signal, _onUpdate, ctx) {
        if (!ctx.ui || !ctx.ui.input) {
          throw new Error("Ravi dynamic tool bridge UI input is unavailable");
        }
        const parsed = await runDynamicTool(ctx, dynamicTool.name, toolCallId, params);
        if (!parsed) {
          return {
            content: [
              {
                type: "text",
                text: "Ravi dynamic tool bridge did not answer; retry this tool call once.",
              },
            ],
            details: {},
            isError: true,
          };
        }
        if (!parsed.success) {
          // The reason may be missing from an older host: the failed result carries the cause as text.
          const failureItems = Array.isArray(parsed.contentItems) ? parsed.contentItems : [];
          const failureText = failureItems.find((item) => item && typeof item.text === "string" && item.text.trim());
          throw new Error(
            typeof parsed.reason === "string" && parsed.reason
              ? parsed.reason
              : failureText
                ? Array.from(failureText.text.trim()).slice(0, 600).join("")
                : "Ravi host tool failed",
          );
        }
        const items = Array.isArray(parsed.contentItems) ? parsed.contentItems : [];
        const content = items
          .filter((item) => item && typeof item.text === "string")
          .map((item) => ({ type: "text", text: item.text }));
        return {
          content: content.length > 0 ? content : [{ type: "text", text: "ok" }],
          details: {},
        };
      },
    });
  }
}
`;

export interface PiToolPermissionHandlers {
  onCommandRewrite?: (toolUseId: string, originalCommand: string, command: string) => void;
  canUseTool?: RuntimeToolPermissionHandler;
  approveRuntimeRequest?: RuntimeApprovalHandler;
  /**
   * Canonical allowlist already applied to the Pi catalog. When present and
   * non-empty, skill invocation is gated against this list (hard deny).
   * Absent/empty keeps Invariant F grandfather behavior.
   */
  allowedSkills?: readonly string[];
  /** Executor agent — used to authorize official gated skills from capabilities. */
  agentId?: string;
  capabilities?: readonly ContextCapability[];
  /**
   * The host dynamic tools registered in Pi. Their call reaches the host's own executor, which runs the app
   * tool-before chain itself (and applies a changed input there): this permission check must not run it a second time.
   */
  dynamicToolNames?: ReadonlySet<string>;
}

export interface PiToolPermissionDecision {
  allowed: boolean;
  reason?: string;
  /**
   * Reescrita do comando aprovado (detach de comando longo). Nunca é um comando
   * novo: é o mesmo comando, rodando através do wrapper.
   */
  command?: string;
}

export function formatPiPermissionUiDecisionValue(decision: PiToolPermissionDecision): string {
  if (decision.allowed) {
    return JSON.stringify({
      v: PI_PERMISSION_DECISION_VERSION,
      allowed: true,
      ...(decision.command ? { command: decision.command } : {}),
    });
  }
  return JSON.stringify({
    v: PI_PERMISSION_DECISION_VERSION,
    allowed: false,
    reason: decision.reason?.trim() || PI_PERMISSION_OPAQUE_DENY_REASON,
  });
}

export function parsePiPermissionUiDecisionValue(value: unknown): PiToolPermissionDecision {
  if (value === true || value === PI_PERMISSION_ALLOW_TOKEN) {
    return { allowed: true };
  }
  if (value === false || value == null || value === "") {
    return { allowed: false, reason: PI_PERMISSION_MISSING_DECISION_REASON };
  }
  if (typeof value !== "string") {
    return { allowed: false, reason: PI_PERMISSION_UNREADABLE_DECISION_REASON };
  }
  const trimmed = value.trim();
  if (trimmed === PI_PERMISSION_ALLOW_TOKEN) {
    return { allowed: true };
  }
  const parsed = parseJsonRecord(trimmed);
  if (parsed && typeof parsed.allowed === "boolean") {
    if (parsed.allowed) {
      // O host pode ter reescrito o comando (detach). Quem lê a decisão precisa
      // receber a reescrita: o espelho da extensão já a aplica, e descartar aqui
      // faria o mesmo valor significar coisas diferentes nos dois lados.
      const command = firstString(parsed.command);
      return command ? { allowed: true, command } : { allowed: true };
    }
    return {
      allowed: false,
      reason: firstString(parsed.reason) ?? PI_PERMISSION_OPAQUE_DENY_REASON,
    };
  }
  if (trimmed.startsWith("deny:")) {
    return { allowed: false, reason: trimmed.slice("deny:".length).trim() || PI_PERMISSION_OPAQUE_DENY_REASON };
  }
  return { allowed: false, reason: trimmed };
}

export type PiExtensionUiKind = "permission" | "dialog" | "fire-and-forget" | "unknown";

export interface PiExtensionUiRequest {
  kind: PiExtensionUiKind;
  id?: string;
  method?: string;
  title?: string;
  message?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  rawRequest: Record<string, unknown>;
}

const PI_DIALOG_UI_METHODS = new Set(["confirm", "select", "input", "editor"]);
const PI_FIRE_AND_FORGET_UI_METHODS = new Set([
  "notify",
  "setstatus",
  "setwidget",
  "settitle",
  "set_editor_text",
  "seteditortext",
]);

/**
 * Pi has no native MCP tools in Ravi (`mcp` spec): registered servers reach Pi
 * only as the dynamic tools `mcp_tools` / `mcp_call`. A tool named
 * `mcp__<server>__<tool>` therefore came from somewhere else (an extension)
 * and passed no gateway check. The prefix is matched without regard to case.
 */
export function isPiNativeMcpToolName(name?: string): boolean {
  return typeof name === "string" && name.trim().toLowerCase().startsWith("mcp__");
}

export function mapPiToolNameToRavi(name?: string): string {
  const raw = name?.trim();
  const normalized = raw?.toLowerCase().replace(/[\s_-]+/g, "") ?? "";
  if (!normalized) {
    return "tool";
  }
  // Substring rules below must not turn `mcp__a__webfetch_x` into WebFetch or
  // `mcp__a__run_terminal` into Bash.
  if (raw && isPiNativeMcpToolName(raw)) {
    return raw;
  }
  if (
    normalized === "bash" ||
    normalized === "shell" ||
    normalized === "execute" ||
    normalized === "terminal" ||
    normalized.includes("runterminal")
  ) {
    return "Bash";
  }
  if (normalized === "read" || normalized === "listdir" || normalized === "ls") {
    return "Read";
  }
  if (normalized === "write") {
    return "Write";
  }
  if (normalized === "edit" || normalized.includes("searchreplace") || normalized.includes("strreplace")) {
    return "Edit";
  }
  if (normalized === "grep" || normalized.includes("searchcontent")) {
    return "Grep";
  }
  if (normalized === "glob" || normalized === "find") {
    return "Glob";
  }
  if (normalized.includes("webfetch") || normalized.includes("webget")) {
    return "WebFetch";
  }
  if (normalized.includes("websearch") || normalized.includes("webquery")) {
    return "WebSearch";
  }
  if (normalized === "skill" || normalized === "skillshow" || normalized.includes("skillshow")) {
    return "Skill";
  }
  return raw || "tool";
}

export function isPiBashTool(name?: string): boolean {
  return mapPiToolNameToRavi(name) === "Bash";
}

export function createPiPermissionHooksReadyEvent(id = "ravi-hooks-ready"): Record<string, unknown> {
  return {
    type: "extension_ui_request",
    id,
    method: "notify",
    message: PI_PERMISSION_HOOKS_READY_MESSAGE,
    notifyType: "info",
  };
}

export function isPiPermissionHooksReadyEvent(event: Record<string, unknown>): boolean {
  if (firstString(event.type) !== "extension_ui_request") {
    return false;
  }
  const request = parsePiPermissionUiRequest(event);
  return (
    request.kind === "fire-and-forget" &&
    request.method === "notify" &&
    request.message === PI_PERMISSION_HOOKS_READY_MESSAGE
  );
}

export function isPiPermissionBridgeError(error: unknown): error is PiPermissionBridgeError {
  return error instanceof PiPermissionBridgeError;
}

export function parsePiPermissionUiRequest(event: Record<string, unknown>): PiExtensionUiRequest {
  const method = firstString(event.method)?.toLowerCase();
  const title = firstString(event.title);
  const message = firstString(event.message, event.placeholder, event.prefill);
  const id = firstString(event.id);
  const payload = extractPiPermissionPayload(title, message, event);

  if (payload) {
    return {
      kind: "permission",
      id,
      method,
      title,
      message,
      toolName: firstString(payload.toolName, payload.tool_name, payload.name) ?? "tool",
      toolInput: asRecord(payload.input) ?? asRecord(payload.args) ?? asRecord(payload.rawInput) ?? {},
      // The extension puts the tool ID inside the payload. The outer id
      // belongs to the UI dialog and cannot identify a shell execution.
      rawRequest: { ...event, toolCallId: firstString(payload.toolCallId, payload.tool_call_id, event.toolCallId) },
    };
  }

  if (method && PI_FIRE_AND_FORGET_UI_METHODS.has(method)) {
    return { kind: "fire-and-forget", id, method, title, message, rawRequest: event };
  }
  if (method && PI_DIALOG_UI_METHODS.has(method)) {
    return { kind: "dialog", id, method, title, message, rawRequest: event };
  }
  return { kind: "unknown", id, method, title, message, rawRequest: event };
}

export async function authorizePiToolCall(
  toolName: string,
  input: Record<string, unknown>,
  handlers: PiToolPermissionHandlers,
  rawRequest: Record<string, unknown> = {},
): Promise<PiToolPermissionDecision> {
  const mapped = mapPiToolNameToRavi(toolName);
  if (isPiNativeMcpToolName(mapped)) {
    return {
      allowed: false,
      reason: `MCP tool ${mapped} is not served by Ravi. Registered MCP servers are reached through mcp_tools and mcp_call.`,
    };
  }
  if (!handlers.canUseTool) {
    return { allowed: false, reason: "Pi tool permission handler is unavailable." };
  }

  let toolResult: Awaited<ReturnType<RuntimeToolPermissionHandler>>;
  const toolCallId = firstString(rawRequest.toolCallId, rawRequest.tool_call_id);
  const originalCommand = firstString(input.command, input.cmd);
  try {
    // A call the model made: the app tool-before chain runs here, once (spec apps/hooks). Pi applies a changed shell
    // command (the decision's `command`) and nothing else, so only a shell call's input may change.
    // A host dynamic tool runs the chain in the host's executor, where a changed input applies: not here too.
    const hostRunsChain = handlers.dynamicToolNames?.has(toolName) === true;
    toolResult = await handlers.canUseTool(
      mapped,
      input,
      hostRunsChain
        ? {}
        : {
            runAppHooks: true,
            inputRewritable: mapped === "Bash" || Boolean(originalCommand),
            ...(toolCallId ? { callId: toolCallId } : {}),
          },
    );
  } catch (error) {
    return {
      allowed: false,
      reason: error instanceof Error ? error.message : `Pi tool authorization threw for ${mapped}.`,
    };
  }
  if (toolResult.behavior !== "allow") {
    return { allowed: false, reason: toolResult.reason ?? `${mapped} permission denied.` };
  }
  if (toolResult.updatedInput && toolResult.updatedInput !== input) {
    const changedCommand = firstString(toolResult.updatedInput.command, toolResult.updatedInput.cmd);
    // Pi runs the new command with the call's other fields as they were; a change to any other field would be checked
    // by the guards but not run, so it is refused (spec apps/hooks).
    const otherFieldChanged = [...new Set([...Object.keys(input), ...Object.keys(toolResult.updatedInput)])].some(
      (key) =>
        key !== "command" &&
        key !== "cmd" &&
        JSON.stringify(input[key]) !== JSON.stringify(toolResult.updatedInput?.[key]),
    );
    if (!changedCommand || otherFieldChanged) {
      return {
        allowed: false,
        reason: `An app changed the input of ${mapped} in a way Pi cannot run (Pi runs only a changed shell command, with the call's other fields as they were); the call was refused.`,
      };
    }
    input = { ...input, command: changedCommand };
  }

  const command = firstString(input.command, input.cmd);
  if (mapped === "Bash" || command) {
    if (!command) {
      return { allowed: false, reason: "Pi bash permission request did not include a command." };
    }
    if (!handlers.approveRuntimeRequest) {
      return { allowed: false, reason: "Pi command execution authorizer is unavailable." };
    }
    try {
      const commandResult = await handlers.approveRuntimeRequest({
        kind: "command_execution",
        method: "pi.extension_ui_request",
        toolName: "Bash",
        input: { ...input, command },
        rawRequest,
      });
      if (!commandResult.approved) {
        return { allowed: false, reason: commandResult.reason ?? "Command denied by Ravi policy." };
      }
    } catch (error) {
      return {
        allowed: false,
        reason: error instanceof Error ? error.message : "Pi command authorization threw.",
      };
    }
  }

  const deniedSkill = extractRequestedSkillsFromToolCall(mapped, input).find(
    (skill) => !isPiSkillAuthorized(skill, handlers),
  );
  if (deniedSkill) {
    return {
      allowed: false,
      reason: formatSkillNotAuthorizedReason(deniedSkill, handlers.agentId, {
        lineAlsoRemediates: toolCallRunsSkillRemediation(input),
      }),
    };
  }

  // Pi has already emitted tool_execution_start with the old arguments.
  // Report the actual approved input, never the detach wrapper or a denied edit.
  if (mapped === "Bash" && toolCallId && originalCommand && command && command !== originalCommand) {
    handlers.onCommandRewrite?.(toolCallId, originalCommand, command);
  }

  // Autorizado. Só agora o comando pode ganhar o wrapper de detach: o gate de
  // permissão decide sobre o comando que o agente pediu, nunca sobre o wrapper.
  const detachCommand = buildPiDetachCommand(mapped, command);
  if (detachCommand) return { allowed: true, command: detachCommand };
  // An app changed the shell command and every guard approved the new one: Pi runs it (the extension applies it).
  return command && command !== originalCommand ? { allowed: true, command } : { allowed: true };
}

/**
 * Pi não suporta `updatedInput` como o caminho Claude; o que ele suporta é mutação
 * de `event.input` dentro de `tool_call`. A política mora aqui (testável) e a
 * extensão só aplica a string devolvida.
 *
 * Falha do detach nunca derruba a tool call: sem wrapper o comando roda igual.
 */
function buildPiDetachCommand(toolName: string, command: string | undefined): string | null {
  if (toolName !== "Bash" || !command) return null;
  try {
    const scriptPath = resolveDetachScriptPath();
    if (!shouldWrapBashCommand(command, { scriptPath })) return null;
    const resolvedPath = ensureDetachScript();
    return buildWrappedBashCommand({ scriptPath: resolvedPath, command });
  } catch {
    return null;
  }
}

function isPiSkillAuthorized(skillName: string, handlers: PiToolPermissionHandlers): boolean {
  if (!handlers.allowedSkills || handlers.allowedSkills.length === 0) {
    return true;
  }
  if (isSkillNameAuthorizedOnAllowlist(skillName, handlers.allowedSkills)) {
    return true;
  }
  if (!handlers.agentId) {
    return false;
  }
  return isSkillAuthorizedForAgent(handlers.agentId, skillName, {
    capabilities: handlers.capabilities,
  });
}

export async function resolvePiExtensionUiResponse(
  event: Record<string, unknown>,
  handlers: PiToolPermissionHandlers,
): Promise<Record<string, unknown> | null> {
  const request = parsePiPermissionUiRequest(event);
  if (request.kind === "fire-and-forget") {
    return null;
  }
  if (!request.id) {
    return null;
  }
  if (request.kind !== "permission") {
    return { type: "extension_ui_response", id: request.id, cancelled: true };
  }

  const decision = await authorizePiToolCall(
    request.toolName ?? "tool",
    request.toolInput ?? {},
    handlers,
    request.rawRequest,
  );
  return buildPiPermissionUiResponse(request.id, request.method, decision);
}

export function buildPiPermissionUiResponse(
  id: string,
  method: string | undefined,
  decision: boolean | PiToolPermissionDecision,
): Record<string, unknown> {
  const normalized: PiToolPermissionDecision = typeof decision === "boolean" ? { allowed: decision } : decision;
  const value = formatPiPermissionUiDecisionValue(normalized);
  if (method === "select") {
    return { type: "extension_ui_response", id, value: normalized.allowed ? "Allow" : value };
  }
  if (method === "confirm") {
    // Legacy confirm() can only return boolean. Keep confirmed for old
    // extensions and still attach value so a newer extension/parser can read
    // the host sub-reason if the response object is forwarded.
    return { type: "extension_ui_response", id, confirmed: normalized.allowed === true, value };
  }
  return { type: "extension_ui_response", id, value };
}

export interface PiDynamicToolUiRequest {
  id: string;
  toolName: string;
  toolCallId?: string;
  arguments: Record<string, unknown>;
}

/** True when the extension-UI request carries the Pi bridge's host-tool title. */
export function isPiDynamicToolUiTitle(event: Record<string, unknown>): boolean {
  return event.title === PI_DYNAMIC_TOOL_UI_TITLE;
}

/**
 * Detect the extension-UI call the Pi bridge makes to execute a host tool.
 *
 * Pi RPC sends `ctx.ui.input(title, placeholder)` as `{ method: "input", title,
 * placeholder }`, so the payload is read from the same fields as a permission
 * request (message, placeholder, prefill), not from `message` alone.
 */
export function parsePiDynamicToolUiRequest(event: Record<string, unknown>): PiDynamicToolUiRequest | null {
  if (!isPiDynamicToolUiTitle(event)) {
    return null;
  }
  const id = typeof event.id === "string" ? event.id : undefined;
  if (!id) {
    return null;
  }
  const payload = parseJsonRecord(firstString(event.message, event.placeholder, event.prefill));
  const toolName = firstString(payload?.toolName);
  if (!toolName) {
    return null;
  }
  const toolCallId = firstString(payload?.toolCallId);
  return {
    id,
    toolName,
    ...(toolCallId ? { toolCallId } : {}),
    arguments: asRecord(payload?.arguments) ?? {},
  };
}

/** Longest plain failure text the bridge hands back to the model as the tool error. */
const PI_DYNAMIC_TOOL_FAILURE_TEXT_MAX_CHARS = 600;
/**
 * Longest rendered failure envelope. The renderer already bounds every field, and the lines that say whether the
 * command may have run and whether it may be repeated come after the message, so they must not be cut off.
 */
const PI_DYNAMIC_TOOL_FAILURE_ENVELOPE_MAX_CHARS = 2000;

function truncateByCodePoint(text: string, max: number): string {
  const points = Array.from(text);
  return points.length > max ? points.slice(0, max).join("") : text;
}

/**
 * A command failure reaches the result text as the canonical envelope
 * `{success:false, op, error:{code, message, ...}}`. Render it with the same renderer an agent gets from the CLI, so
 * the model keeps "may have run" (`mayHaveRun`), "temporary failure" (`transient`) and "may repeat" (`retryable`):
 * without them it could repeat an effect that already happened. The logger would also redact the raw nested JSON as
 * an opaque body. Anything that is not a failure envelope is left to the caller as plain text.
 */
function renderFailureEnvelope(text: string): string | undefined {
  if (!text.startsWith("{")) return undefined;
  let parsed: { success?: unknown; error?: { code?: unknown; message?: unknown } };
  try {
    parsed = JSON.parse(text);
  } catch {
    // no-cause: text that only looks like JSON is shown as plain text
    return undefined;
  }
  const error = parsed?.error;
  if (parsed?.success !== false || !error || typeof error !== "object") return undefined;
  if (typeof error.code !== "string" || !error.code.trim() || typeof error.message !== "string") return undefined;
  try {
    const rendered = renderAgentErrorText(parsed as unknown as ContractErrorEnvelope).trim();
    return rendered || undefined;
  } catch {
    // no-cause: an envelope the renderer cannot read is shown as plain text, which carries every field
    return undefined;
  }
}

/**
 * The reason a failed host tool call is shown with. A handler that fails through its result (`isError`) puts the
 * cause in the result content, not in `reason`; the Pi bridge only reads `reason`, so without this the model saw
 * "Ravi host tool failed" and nothing else. An explicit `reason` is passed as it is.
 */
export function piDynamicToolFailureReason(result: RuntimeDynamicToolCallResult): string | undefined {
  if (result.success) return undefined;
  const explicit = result.reason?.trim();
  if (explicit) return explicit;
  for (const item of result.contentItems ?? []) {
    const text = typeof (item as { text?: unknown })?.text === "string" ? (item as { text: string }).text.trim() : "";
    if (!text) continue;
    const envelope = renderFailureEnvelope(text);
    return envelope
      ? truncateByCodePoint(envelope, PI_DYNAMIC_TOOL_FAILURE_ENVELOPE_MAX_CHARS)
      : truncateByCodePoint(text, PI_DYNAMIC_TOOL_FAILURE_TEXT_MAX_CHARS);
  }
  return undefined;
}

/** The daemon log line for a host tool call the Pi bridge asked for: a failure carries its reason on one line. */
export function piDynamicToolLogEntry(
  toolName: string,
  result: RuntimeDynamicToolCallResult,
): { level: "info" | "warn"; message: string; data: Record<string, unknown> } {
  if (result.success) {
    return { level: "info", message: "Answered Pi dynamic tool request", data: { toolName, success: true } };
  }
  const reason = piDynamicToolFailureReason(result);
  return {
    level: "warn",
    message: "Pi dynamic tool request failed",
    data: {
      toolName,
      success: false,
      reason: reason ? reason.replace(/\s*\n\s*/g, " | ") : "no reason or text in the failed result",
    },
  };
}

/** Encode a host tool result as the extension-UI value the Pi bridge parses. */
export function formatPiDynamicToolUiResponse(
  request: PiDynamicToolUiRequest,
  result: RuntimeDynamicToolCallResult,
): Record<string, unknown> {
  const reason = piDynamicToolFailureReason(result);
  return {
    type: "extension_ui_response",
    id: request.id,
    value: JSON.stringify({
      success: result.success,
      contentItems: result.contentItems,
      ...(reason ? { reason } : {}),
    }),
  };
}

export function createPiApprovalHandler(hostServices: RuntimeHostServices): RuntimeApprovalHandler {
  return async (request) => authorizePiHostApproval(hostServices, request);
}

/** Durable hook dir. `/tmp/ravi-pi-hooks` is cleaned by tmpwatch and breaks respawn. */
export function resolvePiPermissionExtensionDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(getRaviStateDir(env), "pi-hooks");
}

export function materializePiPermissionExtensionFile(directory = resolvePiPermissionExtensionDirectory()): string {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, PI_PERMISSION_EXTENSION_FILENAME);
  writeFileSync(path, PI_RAVI_PERMISSION_EXTENSION_SOURCE, "utf8");
  return path;
}

async function authorizePiHostApproval(
  hostServices: RuntimeHostServices,
  request: RuntimeApprovalRequest,
): Promise<RuntimeApprovalResult> {
  switch (request.kind) {
    case "command_execution": {
      const command = firstString(request.input?.command, request.input?.cmd);
      if (!command) {
        return { approved: false, reason: "Pi command approval request did not include a command." };
      }
      return hostServices.authorizeCommandExecution({
        command,
        input: request.input,
        callId: firstString(request.rawRequest?.toolCallId, request.rawRequest?.tool_call_id),
        eventData: buildPiApprovalEventData(request),
      });
    }
    case "file_change":
    case "permission":
      return hostServices.authorizeToolUse({
        toolName: request.toolName ?? (request.kind === "file_change" ? "Edit" : "tool"),
        input: request.input,
        eventData: buildPiApprovalEventData(request),
      });
    case "user_input":
      return hostServices.requestUserInput({
        questions: Array.isArray(request.input?.questions)
          ? (request.input.questions as RuntimeApprovalQuestion[])
          : [],
        eventData: buildPiApprovalEventData(request),
      });
  }
}

function buildPiApprovalEventData(request: RuntimeApprovalRequest): Record<string, unknown> {
  return {
    runtimeApproval: {
      provider: "pi",
      kind: request.kind,
      method: request.method,
      toolName: request.toolName,
      input: request.input,
    },
  };
}

function extractPiPermissionPayload(
  title: string | undefined,
  message: string | undefined,
  event: Record<string, unknown>,
): Record<string, unknown> | null {
  if (title === PI_PERMISSION_UI_TITLE) {
    return parseJsonRecord(message) ?? asRecord(event.payload) ?? { toolName: "tool", input: {} };
  }
  if (title?.startsWith(`${PI_PERMISSION_UI_TITLE}:`)) {
    return parseJsonRecord(title.slice(PI_PERMISSION_UI_TITLE.length + 1));
  }
  const titled = parseJsonRecord(title);
  if (titled && firstString(titled.type, titled.title) === PI_PERMISSION_UI_TITLE) {
    return titled;
  }
  return null;
}

function parseJsonRecord(value: string | undefined): Record<string, unknown> | null {
  if (!value) {
    return null;
  }
  try {
    return asRecord(JSON.parse(value));
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}
