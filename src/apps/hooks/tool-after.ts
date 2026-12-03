/**
 * The `toolAfter` hooks of a finished tool call (spec apps/hooks, "Tool-after hook"): for every app whose `toolAfter`
 * hook is on for the turn's agent and whose `match.tools` names the tool, the runtime hands the app the call (input,
 * output, error flag, duration) and goes on. The app only observes: the runtime never waits for it, never reads what it
 * answers, and a hook that fails or hangs only leaves a line in the session trace. The app is trusted (operator
 * decision, 02/12): the core does not filter what the app is told; the limits only protect the machine.
 *
 * Channel-free: `chat.channel` is repeated opaque, nothing is decided by it.
 */
import { randomUUID } from "node:crypto";
import { normalizeRuntimeBuiltinToolName } from "../../cli/tool-registry.js";
import type { RuntimeMessageTarget } from "../../runtime/host-session.js";
import type { TurnProvenance } from "../../runtime/turn-provenance.js";
import { recordSessionEvent } from "../../session-trace/session-trace-db.js";
import { getAppManifest } from "../service.js";
import { manifestFileSha256 } from "../trust.js";
import type { RaviAppManifestRecord } from "../types.js";
import { listRunnableBindings } from "./activation.js";
import type { AppHookBinding } from "./bindings.js";
import { toolAfterHookCommand, toolAfterHookOf, toolAfterMatches } from "./manifest.js";
import { appHookErrorCause, runAppToolAfterHook } from "./runner.js";
import {
  APP_TOOL_AFTER_MAX_IN_FLIGHT,
  APP_TOOL_AFTER_MAX_INPUT_BYTES,
  APP_TOOL_AFTER_MAX_OUTPUT_BYTES,
  APP_TOOL_AFTER_REQUEST_SCHEMA,
  type AppHookTurnKind,
  type AppToolAfterHookDeclaration,
  type AppToolAfterHookOutcome,
  type AppToolAfterHookRequest,
} from "./types.js";

/** The finished tool call as the event loop knows it. */
export interface AppToolAfterCall {
  readonly sessionKey: string;
  readonly sessionName: string;
  readonly agentId: string;
  readonly toolId: string;
  readonly toolName: string;
  readonly toolInput: unknown;
  /** The tool's content as the provider delivered it (text, or a structure). */
  readonly content: unknown;
  readonly isError: boolean;
  readonly durationMs: number | undefined;
  readonly source: RuntimeMessageTarget | undefined;
  readonly provenance: TurnProvenance | undefined;
  readonly at: number;
}

/** What the trace keeps for one app on one tool call (`apps.tool_after`, group `apps`). */
export interface AppToolAfterTraceEvent {
  readonly call: AppToolAfterCall;
  readonly appId: string;
  readonly appVersion: string | null;
  readonly outcome: AppToolAfterHookOutcome;
}

export interface AppToolAfterDeps {
  bindings?: (agentId: string) => AppHookBinding[];
  manifest?: (appId: string) => RaviAppManifestRecord;
  /** The sha256 of the manifest file as it is on disk now. */
  manifestSha256?: (record: RaviAppManifestRecord) => string;
  maxInFlight?: number;
  run?: typeof runAppToolAfterHook;
  record?: (event: AppToolAfterTraceEvent) => void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
}

/** The turn kind the hook is told, from the provenance the event loop already classified. */
export function appHookTurnKindFromProvenance(
  provenance: TurnProvenance | undefined,
  source?: RuntimeMessageTarget,
): AppHookTurnKind {
  switch (provenance?.origin) {
    case "cron":
      return "cron";
    case "trigger":
      return "trigger";
    case "session-followup":
      return "followup";
    case "heartbeat":
      return "heartbeat";
    case "observer":
      return "observer";
    case "task":
      return "task";
    case "agent":
      return "relay";
    case "human":
      return "chat";
    default:
      // No origin signal: a turn that came from a chat is a chat turn; one with no chat came from the CLI.
      return source?.chatId ? "chat" : "cli";
  }
}

function actorTypeOf(call: AppToolAfterCall, kind: AppHookTurnKind): AppToolAfterHookRequest["actor"]["type"] {
  const declared = call.source?.actorType;
  if (declared === "contact") return "contact";
  if (declared === "agent") return "agent";
  if (declared === "system") return "system";
  if (kind === "cron" || kind === "trigger" || kind === "followup" || kind === "heartbeat") return "automation";
  if (kind === "observer" || kind === "task" || kind === "decision") return "system";
  return "unknown";
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content === undefined || content === null) return "";
  try {
    return JSON.stringify(content) ?? "";
  } catch {
    // no-cause: a structure that cannot be written as JSON is told to the hook as unreadable, never thrown at the turn.
    return "[output not representable as text]";
  }
}

/** The output text capped at the limit on a character boundary, with the size the tool really wrote. */
export function boundedToolOutput(content: unknown): { text: string; truncated: boolean; bytes: number } {
  const full = contentToText(content);
  const bytes = Buffer.byteLength(full, "utf8");
  if (bytes <= APP_TOOL_AFTER_MAX_OUTPUT_BYTES) return { text: full, truncated: false, bytes };
  const cut = Buffer.from(full, "utf8").subarray(0, APP_TOOL_AFTER_MAX_OUTPUT_BYTES).toString("utf8");
  // A cut inside a multi-byte character leaves a replacement character at the end; drop it.
  return { text: cut.replace(/�+$/u, ""), truncated: true, bytes };
}

/** The input as the tool ran with it, or a marker with its size when it is too big to hand over whole. */
export function boundedToolInput(input: unknown): unknown {
  if (input === undefined) return null;
  let text: string;
  try {
    text = JSON.stringify(input) ?? "null";
  } catch {
    // no-cause: an input that is not JSON-serializable is marked, not thrown at the turn.
    return { truncated: true, bytes: null };
  }
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > APP_TOOL_AFTER_MAX_INPUT_BYTES) return { truncated: true, bytes };
  return input;
}

export function buildAppToolAfterRequest(
  call: AppToolAfterCall,
  app: RaviAppManifestRecord,
  canonical: string,
): AppToolAfterHookRequest {
  const kind = appHookTurnKindFromProvenance(call.provenance, call.source);
  const source = call.source;
  return {
    schema: APP_TOOL_AFTER_REQUEST_SCHEMA,
    requestId: `apt_${randomUUID()}`,
    app: { id: app.manifest?.id ?? app.id, version: app.version },
    turn: { kind, at: new Date(call.at).toISOString() },
    agent: { id: call.agentId },
    session: { name: call.sessionName, key: call.sessionKey },
    chat: source?.chatId
      ? {
          id: source.chatId,
          canonicalId: source.canonicalChatId ?? null,
          kind: null,
          channel: source.channel ?? null,
          threadId: source.threadId ?? null,
        }
      : null,
    actor: {
      type: actorTypeOf(call, kind),
      contactId: source?.contactId ?? null,
      agentId: source?.actorAgentId ?? null,
    },
    tool: {
      callId: call.toolId,
      name: call.toolName,
      canonical,
      input: boundedToolInput(call.toolInput),
      output: boundedToolOutput(call.content),
      isError: call.isError,
      durationMs: call.durationMs ?? null,
      interceptedBy: [],
    },
  };
}

function recordTrace(event: AppToolAfterTraceEvent): void {
  const outcome = event.outcome;
  const call = event.call;
  recordSessionEvent({
    sessionKey: call.sessionKey,
    sessionName: call.sessionName,
    agentId: call.agentId,
    eventType: "apps.tool_after",
    eventGroup: "apps",
    status: outcome.ok ? "ok" : "failed",
    payloadJson: {
      app: event.appId,
      version: event.appVersion,
      hook: "toolAfter",
      tool: call.toolName,
      toolId: call.toolId,
      ms: outcome.ms,
      result: outcome.ok ? "ok" : outcome.code,
      ...(outcome.ok
        ? {}
        : {
            code: outcome.code,
            cause: outcome.cause,
            ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
          }),
    },
    preview: outcome.ok
      ? `${event.appId}: ${call.toolName} observed in ${outcome.ms} ms`
      : `${event.appId}: ${outcome.code} — ${outcome.cause}`,
  });
}

/** Runs of each app that have not ended yet; the hook is fire and forget, so this is the only thing that bounds it. */
const inFlightByApp = new Map<string, number>();

function failure(
  code: "APP_HOOK_SPAWN_FAILED" | "APP_HOOK_FAILED" | "APP_HOOK_MANIFEST_CHANGED" | "APP_HOOK_DROPPED",
  cause: string,
  ms: number,
): AppToolAfterHookOutcome {
  return { ok: false, code, cause, ms };
}

/** Whether any app's `toolAfter` hook is on for the agent; a read error counts as none. */
export function appToolAfterHooksOn(agentId: string): boolean {
  try {
    return listRunnableBindings(agentId, "toolAfter").length > 0;
  } catch {
    // no-cause: an unreadable hook table means no hook is known to be on; the tool call goes as it would without apps.
    return false;
  }
}

/**
 * Hands the finished tool call to every app whose `toolAfter` hook is on for the agent and names the tool, in
 * parallel. Resolves when every app ended (or timed out); never throws. The event loop does NOT await it.
 */
export async function runAppToolAfterHooks(call: AppToolAfterCall, deps: AppToolAfterDeps = {}): Promise<void> {
  let bindings: AppHookBinding[];
  try {
    // A store app's binding counts only while the app is still installed and shown to this agent (read now).
    bindings = (deps.bindings ?? ((agentId: string) => listRunnableBindings(agentId, "toolAfter")))(
      call.agentId,
    ).filter((binding) => binding.hook === "toolAfter");
  } catch {
    // no-cause: an unreadable hook table means no hook is known to be on; the tool call goes as it would without apps.
    return;
  }
  if (bindings.length === 0) return;
  const canonical = normalizeRuntimeBuiltinToolName(call.toolName) ?? call.toolName;
  const names = [...new Set([call.toolName, canonical])];
  const now = deps.now ?? Date.now;
  const record = deps.record ?? recordTrace;
  const appIds = [...new Set(bindings.map((binding) => binding.appId))].sort();

  await Promise.all(
    appIds.map(async (appId) => {
      const startedAt = now();
      const emit = (version: string | null, outcome: AppToolAfterHookOutcome) => {
        try {
          record({ call, appId, appVersion: version, outcome });
        } catch {
          // no-cause: the trace is diagnostics; failing to write it never reaches the turn.
        }
      };
      let app: RaviAppManifestRecord;
      let hook: AppToolAfterHookDeclaration | null;
      try {
        app = (deps.manifest ?? ((id: string) => getAppManifest(id)))(appId);
        hook = toolAfterHookOf(app);
      } catch (error) {
        emit(
          null,
          failure(
            "APP_HOOK_SPAWN_FAILED",
            `the app is not available: ${appHookErrorCause(error, "apps.hooks.tool-after.manifest")}`,
            Math.max(0, now() - startedAt),
          ),
        );
        return;
      }
      if (!hook) {
        emit(app.version, {
          ok: false,
          code: "APP_HOOK_SPAWN_FAILED",
          cause: app.valid
            ? "the manifest no longer declares hooks.toolAfter."
            : `the manifest is invalid: ${app.errors.join(" ")}`,
          ms: Math.max(0, now() - startedAt),
        });
        return;
      }
      // The owner approved one manifest; what runs is whatever the file says now. A hook runs only while the file is the
      // approved one (the sha256 pinned when it was switched on), whichever tool this is: a changed `match` or `command`
      // is exactly what the approval did not cover.
      const binding = bindings.find((candidate) => candidate.appId === appId);
      const pinned = binding?.manifestSha256 || null;
      let live: string | null = null;
      try {
        live = (deps.manifestSha256 ?? ((record: RaviAppManifestRecord) => manifestFileSha256(record.path)))(app);
      } catch (error) {
        emit(
          app.version,
          failure(
            "APP_HOOK_MANIFEST_CHANGED",
            `the manifest could not be read to compare it with the approved one (${appHookErrorCause(error, "apps.hooks.tool-after.pin")}); nothing ran. Ask again: ravi apps hooks on ${appId} --agent ${call.agentId} --hook tool-after.`,
            Math.max(0, now() - startedAt),
          ),
        );
        return;
      }
      if (pinned && pinned === live && binding && toolAfterHookCommand(app) !== binding.command) {
        emit(
          app.version,
          failure(
            "APP_HOOK_MANIFEST_CHANGED",
            `the hook's command changed after the hook was switched on; nothing ran. Ask again so the owner sees the current one: ravi apps hooks on ${appId} --agent ${call.agentId} --hook tool-after.`,
            Math.max(0, now() - startedAt),
          ),
        );
        return;
      }
      if (!pinned || pinned !== live) {
        emit(
          app.version,
          failure(
            "APP_HOOK_MANIFEST_CHANGED",
            pinned
              ? `the manifest of ${appId} is not the one the owner approved (approved sha256 ${pinned.slice(0, 12)}, on disk ${live.slice(0, 12)}); nothing ran. Ask again so the owner sees the current one: ravi apps hooks on ${appId} --agent ${call.agentId} --hook tool-after.`
              : `this hook was switched on before manifests were pinned, so there is nothing to compare the manifest with; nothing ran. Switch it on again: ravi apps hooks on ${appId} --agent ${call.agentId} --hook tool-after.`,
            Math.max(0, now() - startedAt),
          ),
        );
        return;
      }
      if (!toolAfterMatches(hook, names)) return;
      const cap = deps.maxInFlight ?? APP_TOOL_AFTER_MAX_IN_FLIGHT;
      const running = inFlightByApp.get(appId) ?? 0;
      if (running >= cap) {
        emit(
          app.version,
          failure(
            "APP_HOOK_DROPPED",
            `${running} runs of this hook were still going (the limit is ${cap} at once), so this call was not handed over. The hook is too slow for the rate of tool calls; make it return sooner.`,
            Math.max(0, now() - startedAt),
          ),
        );
        return;
      }
      inFlightByApp.set(appId, running + 1);
      try {
        const request = buildAppToolAfterRequest(call, app, canonical);
        const outcome = await (deps.run ?? runAppToolAfterHook)(app, hook, request, { env: deps.env, now });
        emit(app.version, outcome);
      } catch (error) {
        emit(
          app.version,
          failure(
            "APP_HOOK_FAILED",
            `the runtime could not run the hook: ${appHookErrorCause(error, "apps.hooks.tool-after.run")}`,
            Math.max(0, now() - startedAt),
          ),
        );
      } finally {
        const left = (inFlightByApp.get(appId) ?? 1) - 1;
        if (left <= 0) inFlightByApp.delete(appId);
        else inFlightByApp.set(appId, left);
      }
    }),
  );
}

/**
 * Fire and forget: schedules the hooks after the current event-loop step so the tool result reaches the model first,
 * and keeps any failure out of the turn. This is what the event loop calls.
 */
export function fireAppToolAfterHooks(call: AppToolAfterCall, deps: AppToolAfterDeps = {}): void {
  setImmediate(() => {
    runAppToolAfterHooks(call, deps).catch(() => {
      // no-cause: runAppToolAfterHooks never rejects by contract; this only guards the event loop against a future change.
    });
  });
}
