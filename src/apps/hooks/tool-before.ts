/**
 * The tool-before chain (spec apps/hooks, "Tool hook: before"): for every app whose `toolBefore` hook is on for the
 * turn's agent and wants this tool, the runtime asks the app what to do with the call before Ravi's own guards run.
 * The apps run one after another in `order` (then id); each sees the input the previous one left. `block` and
 * `respond` end the chain. A failing hook is skipped (the input stays as it was) and the chain goes on: a hook never
 * takes the turn down.
 *
 * The app is trusted (decision of the operator, 02/12): the core does not judge its decision. It only makes sure the
 * app never widens what the turn may do: whatever input the chain leaves is checked again by Ravi's guards as if the
 * model had asked for it. At the neutral point (runtime host services) that is the tool permission (with its
 * workspace-write check) and, for a shell, the command guard; on Claude it is the session's own PreToolUse checks
 * (Pages link guard, tool permission, shell guard; `runtime/app-tool-before-hook.ts`). The re-check lives with the
 * guards, not here.
 *
 * Channel-free: nothing here knows a channel.
 */
import { createHash, randomUUID } from "node:crypto";
import { normalizeRuntimeBuiltinToolName } from "../../cli/tool-registry.js";
import { getSessionByName } from "../../router/index.js";
import { recordSessionEvent } from "../../session-trace/session-trace-db.js";
import { getAppManifest } from "../service.js";
import type { RaviAppManifestRecord } from "../types.js";
import { listRunnableBindings } from "./activation.js";
import type { AppHookBinding } from "./bindings.js";
import { manifestFileSha256 } from "../trust.js";
import { toolBeforeHookCommand, toolBeforeHookOf, toolBeforeMatches } from "./manifest.js";
import { appHookErrorCause, runAppToolBeforeHook } from "./runner.js";
import {
  APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA,
  APP_TOOL_BEFORE_CHAIN_MAX_MS,
  type AppToolBeforeHookDeclaration,
  type AppToolBeforeHookOutcome,
  type AppToolBeforeHookRequest,
} from "./types.js";

const MCP_CALL_DYNAMIC_TOOL = "mcp_call";
const MCP_SERVER_NAME = /^[a-z][a-z0-9-]{0,23}$/;
const MCP_REMOTE_TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The canonical name `match.tools` is matched against: `Bash` for every shell the providers name (`exec_command`,
 * `bash`), and `mcp__<server>__<tool>` for an MCP call whether it comes by its exposed name (Claude) or through the
 * `mcp_call` dynamic tool (Codex, Pi, Grok), so `mcp__ravi__*` means the same on every provider.
 */
export function canonicalAppHookToolName(toolName: string, input: Record<string, unknown> = {}): string {
  if (toolName === MCP_CALL_DYNAMIC_TOOL) {
    const server = typeof input.server === "string" ? input.server.trim() : "";
    let tool = typeof input.tool === "string" ? input.tool.trim() : "";
    if (tool.startsWith(`mcp__${server}__`)) tool = tool.slice(`mcp__${server}__`.length);
    if (MCP_SERVER_NAME.test(server) && MCP_REMOTE_TOOL_NAME.test(tool)) return `mcp__${server}__${tool}`;
    return toolName;
  }
  return normalizeRuntimeBuiltinToolName(toolName) ?? toolName;
}

export interface AppToolCall {
  /** The name the provider used. */
  readonly name: string;
  /** The canonical name (`Bash` for every shell). */
  readonly canonical: string;
  readonly input: Record<string, unknown>;
  readonly callId?: string | null;
  /** Other names of the same tool (Grok's aliases): an app that matches any of them sees the call. */
  readonly aliases?: readonly string[];
}

/** What the chain decided for one call. `modify` carries the final input and the apps that changed it. */
export type AppToolChainResult =
  | { readonly kind: "none" }
  | { readonly kind: "continue"; readonly input: Record<string, unknown>; readonly modifiedBy: readonly string[] }
  | {
      readonly kind: "block";
      readonly appId: string;
      readonly reason: string;
      readonly modifiedBy: readonly string[];
    }
  | {
      readonly kind: "respond";
      readonly appId: string;
      readonly result: string;
      readonly modifiedBy: readonly string[];
    };

/** What the trace keeps for one app on one call (`apps.tool_hook`, group `apps`). */
export interface AppToolHookTraceEvent {
  readonly sessionName: string;
  readonly agentId: string;
  readonly appId: string;
  readonly appVersion: string | null;
  readonly tool: { readonly name: string; readonly canonical: string; readonly callId: string | null };
  readonly position: number;
  readonly outcome: AppToolBeforeHookOutcome;
  readonly inputBefore: Record<string, unknown>;
  /** The input this app left (the same as before unless it modified it). */
  readonly inputAfter: Record<string, unknown>;
}

export interface AppToolBeforeDeps {
  bindings?: (agentId: string) => AppHookBinding[];
  manifest?: (appId: string) => RaviAppManifestRecord;
  run?: typeof runAppToolBeforeHook;
  record?: (event: AppToolHookTraceEvent) => void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
  /** The sha256 of a manifest file; the chain compares it with what was approved. */
  manifestSha256?: (path: string) => string;
}

interface ChainEntry {
  readonly appId: string;
  readonly app: RaviAppManifestRecord;
  readonly hook: AppToolBeforeHookDeclaration;
  /** Why the app on disk is not the one approved (manifest sha256 or command), or null when it is. */
  readonly changedSinceApproval: string | null;
}

/**
 * What differs between the approved hook and the app on disk now, or null when both still match: the sha256 of the
 * manifest file and the hook's command. A manifest that cannot be read counts as changed.
 */
function approvalMismatch(
  app: RaviAppManifestRecord,
  binding: AppHookBinding,
  sha256: (path: string) => string,
): string | null {
  let current: string;
  try {
    current = sha256(app.path);
  } catch (error) {
    return `the manifest cannot be read to compare it with the approved one (${appHookErrorCause(error, "apps.hooks.tool-before.pins")})`;
  }
  if (!binding.manifestSha256 || current !== binding.manifestSha256) {
    return `the manifest changed after the hook was switched on (approved sha256 ${binding.manifestSha256 || "none"}, now ${current})`;
  }
  if (toolBeforeHookCommand(app) !== binding.command) {
    return "the hook's command changed after the hook was switched on";
  }
  return null;
}

function sha256(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function recordTrace(event: AppToolHookTraceEvent): void {
  const session = getSessionByName(event.sessionName);
  if (!session) return;
  const outcome = event.outcome;
  const changed = sha256(event.inputBefore) !== sha256(event.inputAfter);
  recordSessionEvent({
    sessionKey: session.sessionKey,
    sessionName: event.sessionName,
    agentId: event.agentId,
    eventType: "apps.tool_hook",
    eventGroup: "apps",
    status: outcome.ok ? "ok" : "failed",
    payloadJson: {
      app: event.appId,
      version: event.appVersion,
      hook: "toolBefore",
      tool: event.tool.name,
      canonical: event.tool.canonical,
      callId: event.tool.callId,
      position: event.position,
      ms: outcome.ms,
      result: outcome.ok ? outcome.decision.decision : outcome.code,
      ...(outcome.ok
        ? outcome.decision.decision === "block"
          ? { reason: outcome.decision.reason }
          : outcome.decision.decision === "respond"
            ? { response: outcome.decision.result }
            : {}
        : {
            code: outcome.code,
            cause: outcome.cause,
            ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
          }),
      inputChanged: changed,
      inputBeforeSha256: sha256(event.inputBefore),
      inputAfterSha256: sha256(event.inputAfter),
      inputBefore: event.inputBefore,
      inputAfter: event.inputAfter,
    },
    preview: outcome.ok
      ? `${event.appId} on ${event.tool.canonical}: ${outcome.decision.decision} in ${outcome.ms} ms`
      : `${event.appId} on ${event.tool.canonical}: ${outcome.code} — ${outcome.cause}`,
  });
}

/** The apps whose tool-before hook is on for the agent and wants `canonical`, in chain order. */
function chainFor(
  agentId: string,
  canonical: string,
  deps: AppToolBeforeDeps,
  aliases: readonly string[] = [],
): ChainEntry[] {
  let bindings: AppHookBinding[];
  try {
    // A store app's binding counts only while the app is still installed and shown to this agent (read now).
    bindings = (deps.bindings ?? ((id: string) => listRunnableBindings(id, "toolBefore")))(agentId).filter(
      (binding) => binding.hook === "toolBefore",
    );
  } catch {
    // no-cause: an unreadable hook table means no hook is known to be on; the call goes as it would without apps.
    return [];
  }
  const entries: ChainEntry[] = [];
  // One binding per app: the tool-before hook of an agent is a single row per app (primary key app, agent, hook).
  for (const binding of new Map(bindings.map((row) => [row.appId, row])).values()) {
    const appId = binding.appId;
    let app: RaviAppManifestRecord;
    try {
      app = (deps.manifest ?? ((id: string) => getAppManifest(id)))(appId);
    } catch {
      // no-cause: an app that is no longer installed has no hook to run; the chain goes on without it.
      continue;
    }
    const hook = toolBeforeHookOf(app);
    if (!hook || ![canonical, ...aliases].some((name) => toolBeforeMatches(hook, name))) continue;
    entries.push({
      appId,
      app,
      hook,
      changedSinceApproval: approvalMismatch(app, binding, deps.manifestSha256 ?? manifestFileSha256),
    });
  }
  return entries.sort((left, right) => left.hook.order - right.hook.order || left.appId.localeCompare(right.appId));
}

/**
 * Whether some app's tool-before hook on for the agent wants `canonical`. While it does, Claude's own rewrites of the
 * call (RTK, the job promotion) run inside the app hook instead of in their own hooks: two hooks' rewrites of one call
 * do not compose (runtime/app-tool-before-hook.ts).
 */
export function appToolBeforeHookWants(agentId: string, canonical: string, deps: AppToolBeforeDeps = {}): boolean {
  return chainFor(agentId, canonical, deps).length > 0;
}

/** Whether any app's tool-before hook is on for the agent; a read error counts as none. */
export function appToolBeforeHooksOn(agentId: string): boolean {
  try {
    return listRunnableBindings(agentId, "toolBefore").length > 0;
  } catch {
    // no-cause: an unreadable hook table means no hook is known to be on; the call goes as it would without apps.
    return false;
  }
}

/**
 * Runs the tool-before chain for one call. Never throws. `none` when no app's hook wants the call: the caller then
 * goes on exactly as it would without apps.
 */
export async function runAppToolBeforeChain(
  ctx: { agentId: string; sessionName: string },
  call: AppToolCall,
  deps: AppToolBeforeDeps = {},
): Promise<AppToolChainResult> {
  const chain = chainFor(ctx.agentId, call.canonical, deps, call.aliases ?? []);
  if (chain.length === 0) return { kind: "none" };

  let sessionKey: string | null = null;
  try {
    sessionKey = getSessionByName(ctx.sessionName)?.sessionKey ?? null;
  } catch {
    // no-cause: the session key is informative for the hook; an unreadable session leaves it null.
    sessionKey = null;
  }

  const record = deps.record ?? recordTrace;
  const now = deps.now ?? Date.now;
  const startedAt = now();
  let input = call.input;
  const modifiedBy: string[] = [];
  for (const [index, entry] of chain.entries()) {
    const left = APP_TOOL_BEFORE_CHAIN_MAX_MS - Math.max(0, now() - startedAt);
    const request: AppToolBeforeHookRequest = {
      schema: APP_HOOK_TOOL_BEFORE_REQUEST_SCHEMA,
      requestId: `atb_${randomUUID()}`,
      app: { id: entry.app.manifest?.id ?? entry.appId, version: entry.app.version },
      agent: { id: ctx.agentId },
      session: { name: ctx.sessionName, key: sessionKey },
      tool: { callId: call.callId ?? null, name: call.name, canonical: call.canonical, input },
      chain: { position: index + 1, modifiedBy: [...modifiedBy] },
    };
    const outcome: AppToolBeforeHookOutcome = entry.changedSinceApproval
      ? {
          ok: false,
          code: "APP_HOOK_MANIFEST_CHANGED",
          cause: `${entry.changedSinceApproval}; the hook does not run until it is switched on again (ravi apps hooks on ${entry.appId} --agent ${ctx.agentId} --hook tool-before).`,
          reason: "o app mudou depois da aprovação e espera uma nova",
          ms: 0,
        }
      : left < APP_TOOL_BEFORE_CHAIN_MIN_SLOT_MS
        ? {
            ok: false,
            code: "APP_HOOK_TIMEOUT",
            cause: `the chain's ${APP_TOOL_BEFORE_CHAIN_MAX_MS} ms for this call were spent before this app ran.`,
            reason: "tempo da cadeia de ganchos esgotado",
            ms: 0,
          }
        : await (deps.run ?? runAppToolBeforeHook)(
            entry.app,
            { ...entry.hook, timeoutMs: Math.min(entry.hook.timeoutMs, left) },
            request,
            { env: deps.env, now: deps.now },
          );
    const before = input;
    if (outcome.ok && outcome.decision.decision === "modify") {
      input = outcome.decision.input;
      modifiedBy.push(entry.appId);
    }
    try {
      record({
        sessionName: ctx.sessionName,
        agentId: ctx.agentId,
        appId: entry.appId,
        appVersion: entry.app.version,
        tool: { name: call.name, canonical: call.canonical, callId: call.callId ?? null },
        position: index + 1,
        outcome,
        inputBefore: before,
        inputAfter: input,
      });
    } catch {
      // no-cause: the trace is diagnostics; failing to write it never changes the decision.
    }
    if (!outcome.ok) continue;
    if (outcome.decision.decision === "block") {
      return { kind: "block", appId: entry.appId, reason: outcome.decision.reason, modifiedBy };
    }
    if (outcome.decision.decision === "respond") {
      return { kind: "respond", appId: entry.appId, result: outcome.decision.result, modifiedBy };
    }
  }
  return { kind: "continue", input, modifiedBy };
}

/** Below this, an app is not started: it could not answer in time. */
const APP_TOOL_BEFORE_CHAIN_MIN_SLOT_MS = 50;

/** The refusal text the model reads when an app blocked the call. */
export function appBlockedReason(appId: string, reason: string): string {
  return `[app ${appId}] bloqueou esta chamada: ${reason}`;
}

/**
 * The text the model reads when an app answered in the tool's place. In this version the neutral authorization point
 * only knows allow, deny and a new input, so the answer reaches the model as a refusal carrying the app's text
 * (spec apps/hooks; a native answer needs a provider that offers it).
 */
export function appRespondedReason(appId: string, result: string): string {
  return `[app ${appId}] respondeu no lugar da ferramenta (a ferramenta não rodou):\n${result}`;
}
