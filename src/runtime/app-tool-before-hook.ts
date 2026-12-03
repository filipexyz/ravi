/**
 * The app tool-before chain on the Claude path (spec apps/hooks). The Claude runtime authorizes every call with its
 * PreToolUse hooks (the session runs with `bypassPermissions`, so `canUseTool` is not called): this hook runs the
 * chain there. The hooks of one event run side by side, each over the input the model asked for, so a changed input
 * is checked here again by the same Ravi checks (page-link guard, tool permission, shell guard) before it is handed
 * back as `updatedInput`. A call the app would change but whose original input Ravi refuses is still refused (the
 * other hooks deny it): stricter, never wider. A hook never takes the turn down.
 */
import {
  appBlockedReason,
  appRespondedReason,
  appToolBeforeHooksOn,
  canonicalAppHookToolName,
  runAppToolBeforeChain,
} from "../apps/hooks/tool-before.js";
import { emitPermissionDeniedAudit } from "../permissions/denials.js";
import type { RuntimeHookMatcher } from "./types.js";

type HookInput = { tool_name?: unknown; tool_input?: unknown; [key: string]: unknown };
type HookCallback = (
  input: HookInput,
  toolUseId: string | null,
  context: { signal: AbortSignal },
) => Promise<Record<string, unknown>>;

function deny(reason: string): Record<string, unknown> {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

function deniedReason(output: Record<string, unknown>): string | null {
  const specific = output.hookSpecificOutput as Record<string, unknown> | undefined;
  if (specific?.permissionDecision === "deny") {
    return typeof specific.permissionDecisionReason === "string" ? specific.permissionDecisionReason : "denied";
  }
  if (output.decision === "block" || output.continue === false) {
    return typeof output.reason === "string" ? output.reason : "denied";
  }
  return null;
}

function matcherWants(matcher: string | undefined, toolName: string): boolean {
  if (!matcher) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    // no-cause: a matcher that is not a valid pattern is compared as a plain name.
    return matcher === toolName;
  }
}

/** Tools whose input Ravi's own PreToolUse hooks rewrite (host-hooks.ts): an app may not also change it. */
const RAVI_REWRITTEN_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

export interface AppToolBeforeHookOptions {
  getAgentId: () => string | undefined;
  sessionName: string;
  /** Ravi's own PreToolUse checks, run again over a changed input. */
  recheck: readonly RuntimeHookMatcher[];
}

export function createAppToolBeforePreToolUseHook(options: AppToolBeforeHookOptions): RuntimeHookMatcher {
  const hook: HookCallback = async (input, toolUseId, context) => {
    const agentId = options.getAgentId();
    const toolName = typeof input.tool_name === "string" ? input.tool_name : "";
    if (!agentId || !toolName || !appToolBeforeHooksOn(agentId)) return {};
    const toolInput =
      input.tool_input && typeof input.tool_input === "object" && !Array.isArray(input.tool_input)
        ? (input.tool_input as Record<string, unknown>)
        : {};
    const chain = await runAppToolBeforeChain(
      { agentId, sessionName: options.sessionName },
      { name: toolName, canonical: canonicalAppHookToolName(toolName, toolInput), input: toolInput, callId: toolUseId },
    );
    if (chain.kind === "block" || chain.kind === "respond") {
      const reason =
        chain.kind === "block"
          ? appBlockedReason(chain.appId, chain.reason)
          : appRespondedReason(chain.appId, chain.result);
      emitPermissionDeniedAudit({
        type: "tool",
        agentId,
        denied: `app_hook:${chain.appId}:${toolName}`,
        reason,
        blockType: chain.kind === "block" ? "app_hook_block" : "app_hook_respond",
        detail: { toolName, app: chain.appId },
      });
      return deny(reason);
    }
    if (chain.kind === "none" || chain.modifiedBy.length === 0) return {};
    if (RAVI_REWRITTEN_TOOLS.has(toolName)) {
      // Ravi's own hook rewrites this tool's input (the answers of a question, the plan's approval); two rewrites of one
      // call do not compose, so an app's change is refused instead of being lost or losing Ravi's.
      const reason = `[app ${chain.modifiedBy.join(", ")}] mudou a entrada de ${toolName}, que o próprio Ravi reescreve; a mudança foi recusada para não rodar a entrada original. O app pode decidir continue, block ou respond nesta ferramenta.`;
      emitPermissionDeniedAudit({
        type: "tool",
        agentId,
        denied: `app_hook:${chain.modifiedBy.at(-1)}:${toolName}`,
        reason,
        blockType: "app_hook_change_not_applicable",
        detail: { toolName, app: chain.modifiedBy.at(-1) },
      });
      return deny(reason);
    }
    const changed = { ...input, tool_input: chain.input };
    for (const matcher of options.recheck) {
      if (!matcherWants(matcher.matcher, toolName)) continue;
      for (const check of matcher.hooks as HookCallback[]) {
        const output = await check(changed, toolUseId, context);
        const refused = output ? deniedReason(output) : null;
        if (refused !== null) {
          const reason = `[app ${chain.modifiedBy.join(", ")}] mudou a entrada de ${toolName} e as guardas do Ravi recusaram a entrada nova: ${refused}`;
          emitPermissionDeniedAudit({
            type: "tool",
            agentId,
            denied: `app_hook:${chain.modifiedBy.at(-1)}:${toolName}`,
            reason,
            blockType: "app_hook_changed_input_denied",
            detail: { toolName, app: chain.modifiedBy.at(-1) },
          });
          return deny(reason);
        }
      }
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: chain.input } };
  };
  return { hooks: [hook] };
}
