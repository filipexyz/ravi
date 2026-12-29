import { filterAgentRuntimeBaseEnv } from "./agent-env-policy.js";
import {
  CONFINED_CODEX_FEATURES_OFF,
  unreviewedCodexFeatures,
  unreviewedCodexRefusal,
} from "./codex-confined-features.js";
import type { RuntimeGoal, RuntimeGoalStatus } from "./types.js";
import { RUNTIME_OPERATION_UNSUPPORTED } from "./runtime-control-errors.js";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { syncCodexSkills } from "../plugins/codex-skills.js";
import {
  agentContactSandboxIsAgent,
  getAgentRuntimePermissionsConfigFromDefaults,
  type AgentRuntimePermissionsConfig,
} from "../permissions/agent-default-capabilities-provider.js";
import { type ContextRecord, dbGetAgent } from "../router/router-db.js";
import { logger } from "../utils/logger.js";
import { errorDiagnostic, redactDiagnosticText } from "../utils/error-diagnostic.js";
import { ensureCodexBashHookConfig } from "./codex-hooks.js";
import {
  CODEX_BASH_GATE_UNVERIFIED_MESSAGE,
  CodexBashGateUnverifiedError,
  ensureCodexHookGuard,
} from "./codex-hook-guard.js";
import {
  CodexMcpIsolationError,
  type CodexMcpIsolationPlan,
  codexMcpToolCallError,
  isCodexMcpToolCallMessage,
  resolveCodexMcpIsolation,
  verifyCodexMcpServersDisabled,
} from "./codex-mcp-isolation.js";
import {
  CodexAppServerRequestError,
  CodexAppServerRequestTimeoutError,
  isCodexCapacityError,
  normalizeCodexProviderError,
} from "./codex-provider-error.js";
import { prepareBridgeCodexProfile } from "../bridge/codex-profile.js";
import {
  createCodexTransport,
  resolveCodexTransportKind,
  signalCodexTransportProcess,
  type CodexTransport,
  type CodexTransportKind,
} from "./codex-transport.js";

const log = logger.child("codex");
import { ensureAgentInstructionFiles, loadAgentWorkspaceInstructions } from "./agent-instructions.js";
import { stripControlCharacters } from "./public-failure.js";
import { buildRaviRulesPromptSection } from "./ravi-rules.js";
import {
  buildCodexSkillVisibilitySnapshot,
  filterSkillNamesByAllowlist,
  markLoadedFromInstructionSources,
} from "./skill-visibility.js";
import type {
  RuntimeApprovalEvent,
  RuntimeApprovalHandler,
  RuntimeApprovalKind,
  RuntimeApprovalQuestion,
  RuntimeApprovalRequest,
  RuntimeApprovalResult,
  RuntimeBillingType,
  RuntimeControlOperation,
  RuntimeControlRequest,
  RuntimeControlResult,
  RuntimeControlState,
  RuntimeDynamicToolCallContentItem,
  RuntimeDynamicToolCallHandler,
  RuntimeDynamicToolCallRequest,
  RuntimeDynamicToolCallResult,
  RuntimeDynamicToolSpec,
  RuntimeExecutionMetadata,
  RuntimeEvent,
  RuntimeEventMetadata,
  RuntimeHostServices,
  RuntimeItemMetadata,
  RuntimePlugin,
  RuntimePrepareSessionRequest,
  RuntimePrepareSessionResult,
  RuntimePromptMessage,
  RuntimeSessionState,
  RuntimeSessionHandle,
  RuntimeSkillVisibilitySnapshot,
  RuntimeStartRequest,
  RuntimeStatus,
  RuntimeThreadMetadata,
  RuntimeTurnMetadata,
  RuntimeToolUse,
  RuntimeUsage,
  SessionRuntimeProvider,
} from "./types.js";
import { toCodexRuntimeEffort } from "./effort.js";
import {
  authorizeRestrictedAppCommand,
  authorizeRestrictedRaviCommand,
  canEscalateRestrictedRaviCli,
  hasCallableRestrictedApp,
  restrictedLiteralArgv,
} from "../apps/restricted-turn.js";
import { confinedShellDenial, contextCan } from "../permissions/provider-config-paths.js";
import { resolveRuntimeContext } from "./context-registry.js";
import { filterNativeDynamicTools, nativeToolErrorText } from "./native-tools.js";
import {
  RAVI_TURN_HELD_BELOW_AGENT_ENV,
  RAVI_TURN_NO_SHELL_ENV,
  RAVI_TURN_OWNER_AUTHORITY_ENV,
} from "../permissions/source/hold.js";
import type { ChildProcess, ChildProcessWithoutNullStreams } from "node:child_process";
import {
  providerUnavailableTerminalInput,
  spawnProviderProcess,
  RuntimeProviderUnavailableError,
} from "./provider-unavailable.js";
import { createRuntimeTerminalEventTracker, type RuntimeFailedTerminalInput } from "./terminality.js";
import { materializeRuntimeModelBroker } from "./model-broker-materializer.js";

const DEFAULT_CODEX_MODEL = "gpt-5";
const INTERRUPT_GRACE_MS = 1_500;
const CODEX_APP_SERVER_SANDBOX = "danger-full-access";
const CODEX_SUB_AGENT_DIRECT_INPUT_ERROR = "direct app-server input is not allowed for multi-agent v2 sub-agents";
const CODEX_APP_SERVER_ENV_KEY_PREFIXES = ["RAVI_"];
const CODEX_APP_SERVER_ENV_KEYS = new Set(["CODEX_HOME", "PATH", "BRIDGE_MODEL_API_KEY"]);
const CODEX_SHELL_ENV_INCLUDE_ONLY = [
  "RAVI_*",
  "CODEX_HOME",
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TMP",
  "TEMP",
  "LANG",
  "LC_*",
];
const CODEX_RUNTIME_CONTROL_OPERATIONS: RuntimeControlOperation[] = [
  "goal.get",
  "goal.set",
  "goal.clear",
  "thread.list",
  "thread.read",
  "thread.rollback",
  "thread.fork",
  "turn.steer",
  "turn.interrupt",
];
const CODEX_SKILL_DISCOVERY_NOTE = [
  "Ravi may install native Codex skills under ~/.codex/skills (or $CODEX_HOME/skills).",
  "If the task clearly matches a skill, prefer `ravi skills show <skill-name> --json` (or repo `bin/ravi`) to inspect it, then follow the returned SKILL.md instructions.",
].join(" ");

interface CodexCliUsage {
  input_tokens?: unknown;
  cached_input_tokens?: unknown;
  output_tokens?: unknown;
}

interface CodexCliEvent extends Record<string, unknown> {
  type: string;
}

interface CodexJsonRpcMessage extends Record<string, unknown> {
  id?: unknown;
  method?: unknown;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

interface CodexCliTurnRequest {
  cwd: string;
  /** `skip` for a clean-context session: the app-server starts with Codex's AGENTS.md discovery off. */
  workspaceInstructions?: "load" | "skip";
  /** Sandbox and native tool switches for this agent's thread (contract §13.10). */
  security?: CodexThreadSecurity;
  /** The turn's person is held below the agent: this turn runs in the read-only sandbox. */
  heldBelowAgent?: boolean;
  env: NodeJS.ProcessEnv;
  model?: string;
  effort?: string;
  prompt: string;
  clientMessageId?: string;
  replay?: boolean;
  terminalReplayAllowed?: boolean;
  resume?: string;
  forkFrom?: string;
  systemPromptAppend: string;
  allowedSkills?: string[];
  hiddenSkills?: string[];
  approveRuntimeRequest?: RuntimeApprovalHandler;
  dynamicTools?: RuntimeDynamicToolSpec[];
  handleRuntimeToolCall?: RuntimeDynamicToolCallHandler;
}

interface CodexCliTurnResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stderr: string;
}

interface CodexCliTurnHandle {
  events: AsyncIterable<CodexCliEvent>;
  result: Promise<CodexCliTurnResult>;
  interrupt(): Promise<void> | void;
  control?(request: RuntimeControlRequest): Promise<RuntimeControlResult>;
}

interface CodexCliTransport {
  initializeControl?(input: CodexCliTurnRequest): Promise<void>;
  startTurn(input: CodexCliTurnRequest): CodexCliTurnHandle;
  control?(request: RuntimeControlRequest): Promise<RuntimeControlResult>;
  close?(): Promise<void>;
}

export type CodexSandboxMode = "read-only" | "danger-full-access";

/** What a Codex thread may touch: the sandbox plus native tool switches sent as thread config. */
export interface CodexThreadSecurity {
  sandbox: CodexSandboxMode;
  /** Merged into the thread `config` (app-server) or passed as `-c` overrides (`codex exec`). */
  config: Record<string, unknown>;
  /** True for `chat-only` and for `explicit-only` without exec capabilities. */
  restricted: boolean;
}

const UNRESTRICTED_CODEX_THREAD_SECURITY: CodexThreadSecurity = Object.freeze({
  sandbox: CODEX_APP_SERVER_SANDBOX,
  config: Object.freeze({}) as Record<string, unknown>,
  restricted: false,
}) as CodexThreadSecurity;

/**
 * Restricted agents get the read-only sandbox (so `apply_patch` cannot write)
 * and no `web_search` or `view_image`. The Bash hook matcher stays global
 * (`codex-hooks.ts`); `shell` remains gated by it.
 */
const RESTRICTED_CODEX_THREAD_SECURITY: CodexThreadSecurity = Object.freeze({
  sandbox: "read-only",
  config: Object.freeze({
    "tools.web_search": false,
    web_search: "disabled",
    "tools.view_image": false,
  }) as Record<string, unknown>,
  restricted: true,
}) as CodexThreadSecurity;

/** Capability prefixes that count as exec for `explicit-only` (contract §11.3, `agentHasNoExec`). */
const CODEX_EXEC_CAPABILITY_PREFIXES = [
  "use:tool:",
  "use:toolgroup:",
  "execute:executable:",
  "execute:group:",
  "admin:system:",
];

function runtimeCapabilityKey(capability: unknown): string | null {
  if (typeof capability === "string") return capability.trim();
  const record = asRecord(capability);
  if (!record) return null;
  const permission = firstString(record.permission);
  const objectType = firstString(record.objectType);
  if (!permission || !objectType) return null;
  return `${permission}:${objectType}:${firstString(record.objectId) ?? ""}`;
}

/** `chat-only`, or `explicit-only` holding no tool or exec capability at all. */
export function isCodexRestrictedRuntimeProfile(config: AgentRuntimePermissionsConfig | null | undefined): boolean {
  if (config?.profile === "chat-only") return true;
  if (config?.profile !== "explicit-only") return false;
  return !(config.capabilities ?? []).some((capability) => {
    const key = runtimeCapabilityKey(capability);
    return key === null || CODEX_EXEC_CAPABILITY_PREFIXES.some((prefix) => key.startsWith(prefix));
  });
}

/**
 * The sandbox one turn runs in. A turn of a person held below the agent (no
 * grant in the chat, or a held relay) never gets `danger-full-access`: the
 * Ravi Bash hook gates `shell`, but `apply_patch` and the sandbox are Codex's,
 * so the sandbox is what keeps that person from writing. Pure.
 */
export function resolveCodexTurnSandbox(
  security: CodexThreadSecurity | undefined,
  heldBelowAgent: boolean | undefined,
): CodexSandboxMode {
  if (heldBelowAgent) return "read-only";
  return (security ?? UNRESTRICTED_CODEX_THREAD_SECURITY).sandbox;
}

/**
 * The thread security one turn opens with. A bridge turn is always restricted. A turn carrying owner
 * authority (`permissions/owner-authority`, set per turn by the daemon and never for a held turn) is
 * not bounded by the agent profile. Anything else follows the agent profile.
 */
export function resolveCodexTurnSecurity(
  env: Record<string, string | undefined> | undefined,
  agentId: string | null | undefined,
  resolveAgentSecurity: (agentId: string | null | undefined) => CodexThreadSecurity = resolveCodexThreadSecurity,
): CodexThreadSecurity {
  if (env?.RAVI_BRIDGE_TURN === "1") return RESTRICTED_CODEX_THREAD_SECURITY;
  const ownerTurn = env?.[RAVI_TURN_OWNER_AUTHORITY_ENV] === "1";
  const heldTurn = env?.[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1";
  if (ownerTurn && !heldTurn) return UNRESTRICTED_CODEX_THREAD_SECURITY;
  return resolveAgentSecurity(agentId);
}

/**
 * Codex tools that read files without asking the host, switched off for a person confined to the session workspace
 * (the held mark the daemon sets for a person held below the agent, or narrowed to chat grants without break-glass),
 * whichever sandbox the agent's `contactSandbox` picks: `view_image` opens any path the agent's user can read, and
 * the native features that outlive the turn (goals, memories, subagents, plugins, automations...) are off.
 */
/** Whether this Codex turn is a person's confined to the session workspace (the held mark the daemon sets). */
export function isConfinedCodexTurn(env: Record<string, string | undefined> | undefined): boolean {
  return env?.[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1";
}

export function confinedCodexToolConfig(env: Record<string, string | undefined> | undefined): Record<string, unknown> {
  // The shell follows the turn's shell permission, not the held mark: a contact narrowed to chat grants that run every
  // executable but without `use:tool:Bash` is not held, and still does not see the shell (spec runtime/native-tools).
  const noShell = codexNoShellToolConfig(env);
  if (!isConfinedCodexTurn(env)) return noShell;
  // Every native feature that outlives the turn or acts outside the host's checks is off: goals, memories, subagents,
  // plugins, apps, automations, browser and computer use... (`CONFINED_CODEX_FEATURES_OFF`).
  return {
    "tools.view_image": false,
    ...Object.fromEntries(CONFINED_CODEX_FEATURES_OFF.map((feature) => [`features.${feature}`, false])),
    ...noShell,
  };
}

/** Codex's shell tools, not shown to a turn the daemon marked without shell (`RAVI_TURN_NO_SHELL_ENV`). */
export const CODEX_SHELL_FEATURES: readonly string[] = ["shell_tool", "unified_exec"];

/**
 * A turn without shell does not see Codex's shell at all, held or not: it reaches Ravi through the native tools the turn
 * may use (spec runtime/native-tools). A change of the mark respawns the app-server (`RAVI_*` is in the env signature).
 */
export function codexNoShellToolConfig(env: Record<string, string | undefined> | undefined): Record<string, unknown> {
  if (env?.[RAVI_TURN_NO_SHELL_ENV] !== "1") return {};
  return Object.fromEntries(CODEX_SHELL_FEATURES.map((feature) => [`features.${feature}`, false]));
}

/**
 * Why Codex's `apply_patch` is refused for a person confined to the session workspace, or null. Codex's file-change
 * approval names no path (`FileChangeRequestApprovalParams`: thread, turn, item id, reason), so the host cannot check
 * where it writes: the confined person changes no file through it. They write in the session's scratch directory only,
 * which no Codex tool reaches without a path the host can check.
 */
export function confinedCodexFileChangeDenial(env: Record<string, string | undefined> | undefined): string | null {
  return env?.[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1"
    ? "Permissão negada: o turno de quem pediu não altera arquivos pelo apply_patch do Codex, porque o pedido não diz quais arquivos muda; quem pediu não escreve no workspace."
    : null;
}

/**
 * Whether this codex turn runs in the contact sandbox. Only a held turn (a person below the agent) of
 * an agent whose `contactSandbox` is explicitly "restricted" does; by default the contact turn runs in
 * the agent's own sandbox and approval policy, so a chat grant never moves a person into a sandbox
 * nobody asked for. The Ravi gateway still bounds every ravi call by the contact's ceiling (the held
 * env stays). A held turn with no agent, an agent that no longer exists, or a read that fails twice
 * keeps the contact sandbox (fail closed).
 */
export function resolveCodexHeldBelowAgent(
  env: Record<string, string | undefined> | undefined,
  agentId: string | null | undefined,
  getAgent: (id: string) => { defaults?: Record<string, unknown> | null } | null = dbGetAgent,
): boolean {
  if (env?.[RAVI_TURN_HELD_BELOW_AGENT_ENV] !== "1") return false;
  const id = agentId?.trim();
  if (!id) return true;
  const read = () => {
    const agent = getAgent(id);
    if (!agent) return false;
    return agentContactSandboxIsAgent(getAgentRuntimePermissionsConfigFromDefaults(agent.defaults ?? null));
  };
  // A busy database fails one read now and then: two attempts, then the contact sandbox.
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      return !read();
    } catch (error) {
      lastError = error;
    }
  }
  log.warn("codex contactSandbox unreadable; keeping the contact sandbox", {
    agentId: id,
    error: lastError instanceof Error ? lastError.message : String(lastError),
  });
  return true;
}

/** The app-server `SandboxPolicy` for a sandbox mode. Sent on every turn: an override sticks to later turns. */
export function toCodexSandboxPolicy(sandbox: CodexSandboxMode): { type: "readOnly" | "dangerFullAccess" } {
  return sandbox === "read-only" ? { type: "readOnly" } : { type: "dangerFullAccess" };
}

/** The thread security for a runtime permissions config. Pure. */
export function buildCodexThreadSecurity(
  config: AgentRuntimePermissionsConfig | null | undefined,
): CodexThreadSecurity {
  return isCodexRestrictedRuntimeProfile(config)
    ? RESTRICTED_CODEX_THREAD_SECURITY
    : UNRESTRICTED_CODEX_THREAD_SECURITY;
}

/**
 * The thread security for an agent, read from `agents.defaults.runtimePermissions`.
 * No agent id keeps today's behaviour; a read that fails twice fails closed.
 */
export function resolveCodexThreadSecurity(
  agentId: string | null | undefined,
  getAgent: (id: string) => { defaults?: Record<string, unknown> | null } | null = dbGetAgent,
): CodexThreadSecurity {
  const id = agentId?.trim();
  if (!id) return UNRESTRICTED_CODEX_THREAD_SECURITY;
  const read = () =>
    buildCodexThreadSecurity(getAgentRuntimePermissionsConfigFromDefaults(getAgent(id)?.defaults ?? null));
  try {
    try {
      return read();
    } catch {
      // A busy database fails one read now and then: try once more.
      return read();
    }
  } catch (error) {
    log.warn("codex runtime profile unreadable; using the read-only sandbox", {
      agentId: id,
      error: error instanceof Error ? error.message : String(error),
    });
    return RESTRICTED_CODEX_THREAD_SECURITY;
  }
}

function isCodexSubAgentDirectInputError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes(CODEX_SUB_AGENT_DIRECT_INPUT_ERROR);
}

interface CodexSessionState {
  activeTurn: CodexCliTurnHandle | null;
  interrupted: boolean;
}

interface AsyncQueue<T> extends AsyncIterable<T> {
  push(value: T): void;
  end(): void;
  fail(error: unknown): void;
}

interface ToolCompletedEvent {
  syntheticStart?: RuntimeToolUse;
  toolUseId?: string;
  toolName?: string;
  content?: unknown;
  isError?: boolean;
}

type PendingRequest = {
  method: string;
  resolve(value: Record<string, unknown>): void;
  reject(error: unknown): void;
  timeout?: ReturnType<typeof setTimeout>;
  onResponse?(value: Record<string, unknown>): void;
};

interface AppServerApprovalTurn {
  threadId?: string;
  turnId?: string;
}

interface PendingDynamicToolResult {
  success: boolean;
  contentItems: RuntimeDynamicToolCallContentItem[];
}

interface CodexSkillVisibilityByCwd {
  syncedSkillNames: string[];
}

export interface CreateCodexRuntimeProviderOptions {
  transport?: CodexCliTransport;
  defaultModel?: string;
  command?: string;
  syncSkills?: (plugins: RuntimePlugin[]) => string[] | undefined;
}

export interface CodexRuntimeProvider extends SessionRuntimeProvider {
  startSession(input: RuntimeStartRequest): RuntimeSessionHandle;
}

export function createCodexRuntimeProvider(options: CreateCodexRuntimeProviderOptions = {}): CodexRuntimeProvider {
  const defaultModel = options.defaultModel ?? process.env.RAVI_CODEX_MODEL ?? DEFAULT_CODEX_MODEL;
  const syncSkills = options.syncSkills ?? syncCodexSkills;
  const skillVisibilityByCwd = new Map<string, CodexSkillVisibilityByCwd>();

  return {
    id: "codex",
    getCapabilities() {
      return {
        runtimeControl: {
          supported: true,
          operations: CODEX_RUNTIME_CONTROL_OPERATIONS,
        },
        dynamicTools: {
          // Only the short native set (spec runtime/native-tools): the whole CLI would fill the context.
          mode: "host",
          set: "native",
        },
        execution: {
          mode: "subprocess-rpc",
        },
        sessionState: {
          mode: "thread-id",
          requiresCwdMatch: true,
        },
        usage: {
          semantics: "terminal-event",
        },
        tools: {
          permissionMode: "ravi-host",
          accessRequirement: "tool_surface",
          supportsParallelCalls: false,
        },
        systemPrompt: {
          mode: "append",
        },
        terminalEvents: {
          guarantee: "adapter",
        },
        skillVisibility: {
          availability: "codex-skills",
          loadedState: "instruction-sources",
        },
        modelBroker: {
          protocols: ["openai-responses"],
          principalIsolation: "none",
        },
        // A held turn always opens a fresh, confined thread (see bootstrap), so its history must come from the host.
        resumesHeldTurns: false,
        supportsSessionResume: true,
        supportsSessionFork: true,
        supportsPartialText: true,
        supportsToolHooks: true,
        supportsHostSessionHooks: false,
        supportsPlugins: false,
        supportsMcpServers: false,
        supportsRemoteSpawn: false,
        toolAccessRequirement: "tool_surface",
      };
    },
    prepareSession(input: RuntimePrepareSessionRequest): RuntimePrepareSessionResult {
      ensureAgentInstructionFiles(input.cwd);
      const materialized = input.modelBroker
        ? materializeRuntimeModelBroker(input.modelBroker)
        : input.humanBridge
          ? prepareBridgeCodexProfile(input.cwd)
          : undefined;
      ensureCodexBashHookConfig(materialized?.configDir, input.humanBridge);
      const syncedSkills = materialized
        ? syncCodexSkills(input.plugins ?? [], {
            codexSkillsDir: join(materialized.configDir, "skills"),
            manifestPath: join(materialized.configDir, ".ravi-skills-manifest.json"),
          })
        : syncSkills(input.plugins ?? []);
      const syncedSkillNames = Array.isArray(syncedSkills) ? syncedSkills : [];
      skillVisibilityByCwd.set(input.cwd, { syncedSkillNames });
      return {
        ...(materialized
          ? { env: { ...materialized.env, ...(input.humanBridge ? { RAVI_BRIDGE_TURN: "1" } : {}) } }
          : {}),
        ...(input.hostServices ? { startRequest: createCodexRuntimeStartRequest(input.hostServices) } : {}),
      };
    },
    async controlSession(input, request) {
      const transport = options.transport ?? createCodexAppServerTransport({ command: options.command });
      try {
        if (!transport.initializeControl || !transport.control)
          throw new Error("Stored-session control is unavailable");
        await transport.initializeControl({
          cwd: input.cwd,
          // Same boundary as a turn: never the whole daemon env (see agent-env-policy.ts).
          env: {
            ...filterAgentRuntimeBaseEnv(process.env, { runtimeProviderId: "codex" }),
            ...input.env,
            ...(typeof input.sessionParams?.codexHome === "string"
              ? { CODEX_HOME: input.sessionParams.codexHome }
              : {}),
          },
          resume: input.sessionId,
          prompt: "",
          systemPromptAppend: "",
        });
        return await transport.control({ ...request, threadId: input.sessionId });
      } finally {
        await transport.close?.();
      }
    },
    startSession(input) {
      const transport = options.transport ?? createCodexAppServerTransport({ command: options.command });
      let closePromise: Promise<void> | null = null;
      const closeTransport = (): Promise<void> => {
        closePromise ??= (async () => {
          await transport.close?.();
        })();
        return closePromise;
      };
      const state: CodexSessionState = {
        activeTurn: null,
        interrupted: false,
      };
      const allSyncedSkillNames = skillVisibilityByCwd.get(input.cwd)?.syncedSkillNames ?? [];
      const hidden = new Set(input.hiddenSkills ?? []);
      const syncedSkillNames = (
        input.allowedSkills?.length
          ? filterSkillNamesByAllowlist(allSyncedSkillNames, input.allowedSkills)
          : allSyncedSkillNames
      ).filter((name) => !hidden.has(name));
      const skillVisibility = buildCodexSkillVisibilitySnapshot(syncedSkillNames);

      return {
        provider: "codex",
        ambiguousTurnRecoveryStrategy: "reconcile_by_client_message_id",
        concurrentInputStrategy: "interrupt",
        skillVisibility,
        events: normalizeCodexEvents(input, transport, defaultModel, state, syncedSkillNames, closeTransport),
        interrupt: async () => {
          if (!state.activeTurn) {
            return;
          }
          state.interrupted = true;
          await state.activeTurn.interrupt();
        },
        close: closeTransport,
        control: async (request) => {
          if (transport.control) {
            return transport.control(request);
          }
          if (state.activeTurn?.control) {
            return state.activeTurn.control(request);
          }
          return {
            ok: false,
            operation: request.operation,
            state: {
              provider: "codex",
              activeTurn: Boolean(state.activeTurn),
              supportedOperations: [],
            },
            error: "Codex runtime control is unavailable for this transport.",
          };
        },
      };
    },
  };
}

export function createCodexRuntimeStartRequest(
  hostServices: RuntimeHostServices,
): NonNullable<RuntimePrepareSessionResult["startRequest"]> {
  return {
    approveRuntimeRequest: createCodexApprovalHandler(hostServices),
  };
}

/**
 * `skills.config` entries disabling every inventory skill outside the
 * allowlist (when one is given) and every skill named in `hiddenSkills`
 * (pinned Library skills that are not this session's).
 */
export function buildCodexDisabledSkillConfig(
  inventory: unknown,
  cwd: string,
  allowedSkills: readonly string[] | undefined,
  hiddenSkills: readonly string[] = [],
): Array<{ path: string; enabled: false }> {
  const root = asRecord(inventory);
  const rows = Array.isArray(root?.data) ? root.data : [];
  const targetCwd = resolve(cwd);
  const row = rows
    .map(asRecord)
    .find((candidate) => typeof candidate?.cwd === "string" && resolve(candidate.cwd) === targetCwd);
  if (!row || !Array.isArray(row.skills)) {
    throw new Error("Codex skill inventory is unavailable for allowlist enforcement.");
  }

  const entries = row.skills.map((entry) => {
    const skill = asRecord(entry);
    const path = firstString(skill?.path);
    const name = firstString(skill?.name);
    if (!path || !name) {
      throw new Error("Codex skill inventory contains an invalid entry.");
    }
    return { path, identity: basename(dirname(path)) };
  });
  const identities = entries.map((entry) => entry.identity);
  const selectedNames = new Set(allowedSkills ? filterSkillNamesByAllowlist(identities, allowedSkills) : identities);
  const hidden = new Set(hiddenSkills);
  return entries.flatMap((entry) =>
    selectedNames.has(entry.identity) && !hidden.has(entry.identity)
      ? []
      : [{ path: entry.path, enabled: false as const }],
  );
}

function createCodexApprovalHandler(hostServices: RuntimeHostServices): RuntimeApprovalHandler {
  return async (request) => {
    switch (request.kind) {
      case "command_execution":
        return authorizeCodexCommandExecution(hostServices, request);
      case "file_change":
        return authorizeCodexFileChange(hostServices, request);
      case "permission":
        return authorizeCodexPermissionRequest(hostServices, request);
      case "user_input":
        return requestCodexUserInput(hostServices, request);
    }
  };
}

async function authorizeCodexCommandExecution(
  hostServices: RuntimeHostServices,
  request: RuntimeApprovalRequest,
): Promise<RuntimeApprovalResult> {
  const command = typeof request.input?.command === "string" ? request.input.command : "";
  if (!command.trim()) {
    return { approved: false, reason: "Codex command approval request did not include a command." };
  }

  // Only the execution item ID pairs with tool.started. Approval request
  // IDs and the JSON-RPC envelope ID have separate lifetimes.
  const raw = request.rawRequest;
  const itemId = firstString(asRecord(raw?.item)?.id, request.metadata?.item?.id);
  const requestedItem = firstString(raw?.itemId, raw?.item_id);
  const callId =
    itemId && requestedItem && itemId !== requestedItem
      ? undefined
      : (itemId ??
        requestedItem ??
        (request.method === "execCommandApproval" ? firstString(raw?.call_id, raw?.callId) : undefined));
  return hostServices.authorizeCommandExecution({
    command,
    callId,
    input: request.input,
    eventData: buildCodexApprovalEventData(request),
    // A call the model made; Codex cannot run a changed command, so an app's change is refused (spec apps/hooks).
    runAppHooks: true,
  });
}

async function authorizeCodexFileChange(
  hostServices: RuntimeHostServices,
  request: RuntimeApprovalRequest,
): Promise<RuntimeApprovalResult> {
  return hostServices.authorizeToolUse({
    toolName: request.toolName ?? "Edit",
    input: request.input,
    eventData: buildCodexApprovalEventData(request),
    runAppHooks: true,
  });
}

async function authorizeCodexPermissionRequest(
  hostServices: RuntimeHostServices,
  request: RuntimeApprovalRequest,
): Promise<RuntimeApprovalResult> {
  const capabilities = extractRuntimeApprovalCapabilities(request);
  if (capabilities.length === 0) {
    return {
      approved: false,
      reason: "Unsupported Codex permission approval request shape.",
      permissions: {},
    };
  }

  let inherited = true;
  const eventData = buildCodexApprovalEventData(request);
  for (const capability of capabilities) {
    const result = await hostServices.authorizeCapability({
      ...capability,
      eventData,
    });
    if (!result.allowed) {
      return {
        approved: false,
        reason: result.reason ?? `${capability.permission} ${capability.objectType}:${capability.objectId} denied.`,
        permissions: {},
      };
    }
    inherited = inherited && result.inherited;
  }

  return {
    approved: true,
    inherited,
    permissions: buildGrantedPermissionsPayload(request.input?.permissions),
  };
}

function requestCodexUserInput(
  hostServices: RuntimeHostServices,
  request: RuntimeApprovalRequest,
): Promise<RuntimeApprovalResult> {
  const questions = Array.isArray(request.input?.questions)
    ? (request.input.questions as RuntimeApprovalQuestion[])
    : [];
  return hostServices.requestUserInput({
    questions,
    eventData: buildCodexApprovalEventData(request),
  });
}

function buildCodexApprovalEventData(request: RuntimeApprovalRequest): Record<string, unknown> {
  return {
    runtimeApproval: {
      provider: "codex",
      kind: request.kind,
      method: request.method,
      toolName: request.toolName,
      input: truncateRuntimeEventData(request.input),
    },
    runtimeMetadata: request.metadata,
  };
}

function extractRuntimeApprovalCapabilities(
  request: RuntimeApprovalRequest,
): Array<{ permission: string; objectType: string; objectId: string }> {
  const permissions = request.input?.permissions ?? request.rawRequest;
  const candidates = collectRuntimeApprovalCapabilityCandidates(permissions);
  return candidates.flatMap((candidate) => parseRuntimeApprovalCapability(candidate));
}

function collectRuntimeApprovalCapabilityCandidates(value: unknown): unknown[] {
  if (!value) {
    return [];
  }
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value !== "object") {
    return [];
  }

  const direct = parseRuntimeApprovalCapability(value);
  if (direct.length > 0) {
    return [value];
  }

  return Object.entries(value as Record<string, unknown>).flatMap(([key, entry]) => {
    if (entry === true || entry === null || entry === undefined) {
      return [key];
    }
    if (entry === false) {
      return [];
    }
    return [entry, key];
  });
}

function parseRuntimeApprovalCapability(
  candidate: unknown,
): Array<{ permission: string; objectType: string; objectId: string }> {
  if (typeof candidate === "string") {
    const match = candidate.match(/^([a-z_]+)(?:\s+|:)([a-z_]+):(.+)$/i);
    if (!match) {
      return [];
    }
    return [{ permission: match[1], objectType: match[2], objectId: match[3] }];
  }

  const record = asRecord(candidate);
  if (!record) {
    return [];
  }

  const permission = firstString(record.permission, record.action, record.verb);
  const objectType = firstString(record.objectType, record.object_type, record.resourceType, record.type);
  const objectId = firstString(record.objectId, record.object_id, record.resourceId, record.id, record.name);
  if (permission && objectType && objectId) {
    return [{ permission, objectType, objectId }];
  }

  const toolName = firstString(record.toolName, record.tool_name, record.tool);
  if (toolName) {
    return [{ permission: "use", objectType: "tool", objectId: toolName }];
  }

  return [];
}

function buildGrantedPermissionsPayload(value: unknown): Record<string, unknown> {
  if (!value) {
    return {};
  }

  if (typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }

  const capabilities = collectRuntimeApprovalCapabilityCandidates(value).flatMap((candidate) =>
    parseRuntimeApprovalCapability(candidate),
  );
  return Object.fromEntries(
    capabilities.map((capability) => [
      `${capability.permission}:${capability.objectType}:${capability.objectId}`,
      true,
    ]),
  );
}

function truncateRuntimeEventData(value: unknown): unknown {
  if (typeof value === "string" && value.length > 1000) {
    return value.slice(0, 1000) + "... [truncated]";
  }
  if (Array.isArray(value)) {
    return value.map((item) => truncateRuntimeEventData(item));
  }
  if (!value || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, truncateRuntimeEventData(entry)]),
  );
}

async function* normalizeCodexEvents(
  input: RuntimeStartRequest,
  transport: CodexCliTransport,
  defaultModel: string,
  state: CodexSessionState,
  syncedSkillNames: string[],
  closeTransport: () => Promise<void>,
): AsyncGenerator<RuntimeEvent> {
  const resumeSessionId = resolveCodexResumeId(input.resumeSession, input.resume, input.cwd);
  // The fork's origin (the parent's thread) and the session's own thread are kept apart. The session's thread is the
  // last one a turn of other power ran on, recorded as soon as the provider names it (even if that turn is then
  // interrupted); a confined turn's thread never is. A forked session has none until a turn of other power names its
  // fork: until then the fork stays pending, and the parent's thread is never resumed nor reported as the session's.
  let forkFromSessionId = input.forkSession ? resumeSessionId : undefined;
  let previousSessionId = input.forkSession ? undefined : resumeSessionId;
  const recordSessionThread = (threadId: string | undefined): void => {
    if (!threadId || isConfinedCodexTurn(input.env)) return;
    previousSessionId = threadId;
    forkFromSessionId = undefined;
  };
  const outerAbortSignal = input.abortController.signal;
  const systemPromptAppend = await buildCodexSystemPromptAppend(
    input.cwd,
    input.systemPromptAppend,
    input.omitAdvertisedSkillCatalog ? [] : syncedSkillNames,
    input.workspaceInstructions,
  );
  const effort = toCodexRuntimeEffort(input.effort);

  try {
    for await (const promptMessage of input.prompt) {
      if (outerAbortSignal.aborted) {
        break;
      }

      const promptText = extractPromptText(promptMessage);
      if (!promptText) {
        continue;
      }

      // The host refreshed the turn's context before yielding it: read the list for this turn.
      const turnDynamicTools = readCodexTurnDynamicTools(input);

      const turn = transport.startTurn({
        cwd: input.cwd,
        security: resolveCodexTurnSecurity(input.env, input.agentId),
        heldBelowAgent: resolveCodexHeldBelowAgent(input.env, input.agentId),
        env: input.env ?? process.env,
        model: resolveCodexModelArg(
          promptMessage.runtimeOptions?.model && !input.modelBroker ? promptMessage.runtimeOptions.model : input.model,
          defaultModel,
        ),
        effort: promptMessage.runtimeOptions ? toCodexRuntimeEffort(promptMessage.runtimeOptions.effort) : effort,
        prompt: promptText,
        clientMessageId: promptMessage.clientMessageId,
        replay: promptMessage.replay,
        terminalReplayAllowed: promptMessage.terminalReplayAllowed,
        resume: previousSessionId,
        forkFrom: forkFromSessionId,
        systemPromptAppend,
        ...(input.workspaceInstructions ? { workspaceInstructions: input.workspaceInstructions } : {}),
        allowedSkills: input.allowedSkills,
        ...(input.hiddenSkills?.length ? { hiddenSkills: input.hiddenSkills } : {}),
        approveRuntimeRequest: input.approveRuntimeRequest,
        // The turn's own list: a session can change speakers between turns.
        dynamicTools: turnDynamicTools,
        handleRuntimeToolCall: turnDynamicTools.length > 0 ? input.handleRuntimeToolCall : undefined,
      });

      state.activeTurn = turn;

      const interruptOnAbort = () => {
        void turn.interrupt();
      };
      outerAbortSignal.addEventListener("abort", interruptOnAbort, { once: true });

      const terminalTracker = createRuntimeTerminalEventTracker();
      let turnSessionId = previousSessionId;
      let activeTurnId: string | undefined;
      let lastErrorMessage: string | undefined;
      let lastErrorEvent: Record<string, unknown> | undefined;
      const startedToolUseIds = new Set<string>();
      const completedToolUseIds = new Set<string>();

      try {
        for await (const event of turn.events) {
          const rawEvent = event as Record<string, unknown>;
          const metadata = buildCodexEventMetadata(rawEvent, {
            threadId: turnSessionId,
            turnId: activeTurnId,
          });
          if (event.type !== "agent_message.delta" && event.type !== "tool.progress") {
            yield { type: "provider.raw", rawEvent, metadata };
          }

          const status = mapStatusFromCliEvent(event.type);
          if (status) {
            yield { type: "status", status, rawEvent, metadata };
          }

          if (event.type === "thread.goal.updated") {
            yield { type: "goal.updated", goal: normalizeCodexGoal(event.goal), metadata };
            continue;
          }

          if (event.type === "agent_message.delta") {
            const delta = firstString(event.delta);
            if (delta) {
              yield {
                type: "text.delta",
                text: delta,
                metadata,
              };
            }
            continue;
          }

          if (event.type === "tool.progress") {
            const toolUseId = firstString(event.tool_use_id, event.toolUseId, event.item_id, event.itemId);
            if (toolUseId) {
              yield {
                type: "tool.progress",
                toolUseId,
                metadata,
              };
            }
            continue;
          }

          if (event.type === "thread.started") {
            const thread = metadata.thread ?? extractRuntimeThreadMetadata(rawEvent);
            const threadId = thread?.id;
            if (threadId) {
              turnSessionId = threadId;
              recordSessionThread(threadId);
            }
            if (thread) {
              yield {
                type: "thread.started",
                thread,
                rawEvent,
                metadata,
              };
            }
            continue;
          }

          if (event.type === "turn.started") {
            const turnMetadata = metadata.turn ?? extractRuntimeTurnMetadata(rawEvent);
            if (turnMetadata?.id) {
              activeTurnId = turnMetadata.id;
            }
            // The thread the provider started this turn on: the one it names, never a fallback.
            recordSessionThread(extractRuntimeThreadMetadata(rawEvent)?.id);
            if (turnMetadata) {
              yield {
                type: "turn.started",
                turn: turnMetadata,
                rawEvent,
                metadata,
              };
            }
            continue;
          }

          if (event.type === "item.started") {
            const itemMetadata = metadata.item ?? extractRuntimeItemMetadata(event.item);
            if (itemMetadata) {
              yield {
                type: "item.started",
                item: itemMetadata,
                rawEvent,
                metadata,
              };
            }

            const toolStart = extractCliToolStarted(event.item);
            if (toolStart) {
              if (!startedToolUseIds.has(toolStart.id)) {
                startedToolUseIds.add(toolStart.id);
                yield {
                  type: "tool.started",
                  toolUse: toolStart,
                  rawEvent,
                  metadata,
                };
              }
            }
            continue;
          }

          if (event.type === "tool.result_delivered") {
            yield { type: "tool.result_delivered", toolCallId: String(event.toolCallId ?? "") };
            continue;
          }

          if (event.type === "item.completed") {
            const itemMetadata = metadata.item ?? extractRuntimeItemMetadata(event.item);
            if (itemMetadata) {
              yield {
                type: "item.completed",
                item: itemMetadata,
                rawEvent,
                metadata,
              };
            }

            const assistantText = extractAssistantText(event.item);
            if (assistantText) {
              yield {
                type: "assistant.message",
                text: assistantText,
                rawEvent,
                metadata,
              };
            }

            const toolCompleted = extractCliToolCompleted(event.item);
            const toolUseId = toolCompleted?.toolUseId ?? toolCompleted?.syntheticStart?.id;
            if (toolCompleted?.syntheticStart && !(toolUseId && startedToolUseIds.has(toolUseId))) {
              if (toolUseId) {
                startedToolUseIds.add(toolUseId);
              }
              yield {
                type: "tool.started",
                toolUse: toolCompleted.syntheticStart,
                rawEvent,
                metadata,
              };
            }
            if (toolCompleted) {
              const completionId = toolUseId ?? toolCompleted.toolUseId;
              if (!completionId || !completedToolUseIds.has(completionId)) {
                if (completionId) {
                  completedToolUseIds.add(completionId);
                }
                yield {
                  type: "tool.completed",
                  toolUseId: toolCompleted.toolUseId,
                  toolName: toolCompleted.toolName,
                  content: toolCompleted.content,
                  isError: toolCompleted.isError,
                  rawEvent,
                  metadata,
                };
              }
            }
            continue;
          }

          if (event.type === "approval.requested" || event.type === "approval.resolved") {
            const approval = extractRuntimeApprovalEvent(rawEvent);
            if (approval) {
              yield {
                type: event.type,
                approval,
                rawEvent,
                metadata,
              };
            }
            continue;
          }

          if (event.type === "error") {
            lastErrorMessage = extractCliErrorMessage(event) ?? lastErrorMessage;
            lastErrorEvent = rawEvent;
            continue;
          }

          if (event.type === "turn.interrupted") {
            const terminal: RuntimeEvent = {
              type: "turn.interrupted",
              usage: event.usage ? mapCliUsage(event.usage) : undefined,
              rawEvent,
              metadata,
            };
            if (terminalTracker.accept(terminal)) {
              yield terminal;
            }
            break;
          }

          if (event.type === "turn.failed") {
            // A confined turn's thread is never the session's to resume: keep the last thread opened without the mark.
            // Only a thread the event names for this turn: never the fallback of an earlier one.
            recordSessionThread(extractRuntimeThreadMetadata(rawEvent)?.id);
            // While the fork waits, the session has no thread of its own yet: the parent's is never reported as its own.
            const sessionThreadId = previousSessionId;
            const terminal: RuntimeEvent = {
              type: "turn.failed",
              providerSessionId: sessionThreadId,
              session: buildCodexSessionState(
                sessionThreadId,
                input.cwd,
                buildCodexSkillVisibilitySnapshot(syncedSkillNames),
                input.env?.CODEX_HOME,
              ),
              ...(event.preExecutionRejected === true ? { preExecutionRejected: true } : {}),
              error: extractCliFailureMessage(event) ?? lastErrorMessage ?? "Codex turn failed",
              usage: event.usage ? mapCliUsage(event.usage) : undefined,
              recoverable: true,
              rawEvent,
              metadata,
            };
            if (terminalTracker.accept(terminal)) {
              yield terminal;
            }
            break;
          }

          if (event.type === "turn.completed") {
            // A confined turn's thread is never the session's to resume: keep the last thread opened without the mark.
            // Only a thread the event names for this turn: never the fallback of an earlier one.
            recordSessionThread(extractRuntimeThreadMetadata(rawEvent)?.id);
            const skillVisibility = markLoadedFromInstructionSources(
              buildCodexSkillVisibilitySnapshot(syncedSkillNames),
              stringArray(event.instruction_sources),
            );
            const sessionThreadId = previousSessionId;
            const terminal: RuntimeEvent = {
              type: "turn.complete",
              providerSessionId: sessionThreadId,
              session: buildCodexSessionState(sessionThreadId, input.cwd, skillVisibility, input.env?.CODEX_HOME),
              execution: buildCodexExecutionMetadata(
                input,
                defaultModel,
                firstString(event.model),
                firstString(event.model_provider),
              ),
              usage: mapCliUsage(event.usage),
              rawEvent,
              metadata,
            };
            if (terminalTracker.accept(terminal)) {
              yield terminal;
            }
            break;
          }
        }

        const result = await turn.result;
        if (terminalTracker.terminalEmitted) {
          state.interrupted = false;
          continue;
        }

        if (outerAbortSignal.aborted && !state.interrupted) {
          break;
        }

        if (state.interrupted || result.signal === "SIGINT" || result.signal === "SIGTERM") {
          state.interrupted = false;
          const metadata = buildCodexEventMetadata(
            { type: "turn.interrupted", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.interrupt({ metadata });
          if (terminal) {
            yield { type: "status", status: "idle", metadata };
            yield terminal;
          }
          continue;
        }

        // The native process ended without a terminal event. Its stderr is
        // tracing output (ANSI colors, Rust module paths, thread ids): it stays
        // in logs and the trace, never in the turn error a channel may show.
        const stderrTail = codexStderrTail(result.stderr);
        const exitDetail = describeCodexExit(result.exitCode, result.signal);
        log.warn("Codex app-server exited without a terminal event", {
          threadId: turnSessionId,
          turnId: activeTurnId,
          exitCode: result.exitCode,
          signal: result.signal,
          ...(lastErrorMessage ? { lastError: lastErrorMessage } : {}),
          ...(stderrTail ? { stderr: stderrTail } : {}),
        });
        const metadata = buildCodexEventMetadata(
          { type: "turn.failed", thread_id: turnSessionId, turn_id: activeTurnId },
          { threadId: turnSessionId, turnId: activeTurnId },
        );
        const terminal = terminalTracker.fail({
          // The session's own thread, as every completed or failed terminal reports it (none while a fork waits).
          ...(previousSessionId ? { providerSessionId: previousSessionId } : {}),
          error: lastErrorMessage ?? `Codex CLI exited without a terminal event (${exitDetail})`,
          recoverable: true,
          failureKind: lastErrorMessage ? undefined : "transport",
          rawEvent: { ...buildCodexExitRawEvent(result, stderrTail), ...lastErrorEvent },
          metadata,
        });
        if (terminal) {
          yield terminal;
        }
      } catch (error) {
        if (outerAbortSignal.aborted && !state.interrupted) {
          break;
        }

        if (error instanceof CodexAppServerTransportError && !state.interrupted) {
          // The websocket (or JSON-RPC stream) can drop before the child's exit
          // is observed. Same outcome as an exit without a terminal event.
          const result = await turn.result;
          const stderrTail = codexStderrTail(result.stderr);
          log.warn("Codex app-server transport failed without a terminal event", {
            threadId: turnSessionId,
            turnId: activeTurnId,
            error: error.message,
            ...(stderrTail ? { stderr: stderrTail } : {}),
          });
          const metadata = buildCodexEventMetadata(
            { type: "turn.failed", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.fail({
            ...buildCodexTransportFailure(error, { result, stderrTail, lastErrorMessage, lastErrorEvent, metadata }),
            ...(previousSessionId ? { providerSessionId: previousSessionId } : {}),
          });
          if (terminal) {
            yield terminal;
          }
          continue;
        }

        const unavailable = !state.interrupted && error instanceof RuntimeProviderUnavailableError ? error : null;
        if (unavailable) {
          // Missing or non-executable binary: a typed, non-recoverable turn failure,
          // never a thrown error that leaves the host stream or process in limbo.
          log.warn("Codex runtime binary unavailable", {
            reason: unavailable.reason,
            error: errorDiagnostic(error, { provider: "codex", operation: "spawn" }),
          });
          const metadata = buildCodexEventMetadata(
            { type: "turn.failed", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.fail({ ...providerUnavailableTerminalInput(unavailable), metadata });
          if (terminal) {
            yield terminal;
          }
          continue;
        }

        if (error instanceof CodexBashGateUnverifiedError && !state.interrupted) {
          // A refused session, not a dropped transport: one terminal failure the
          // host delivers like any other, and no automatic retry.
          const metadata = buildCodexEventMetadata(
            { type: "turn.failed", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.fail(buildCodexGateRefusalFailure(error, metadata));
          if (terminal) {
            yield terminal;
          }
          continue;
        }

        if (error instanceof CodexMcpIsolationError && !state.interrupted) {
          // Codex loaded (or would load) an MCP server of its own. Starting the
          // same configuration again fails the same way: one typed, final turn
          // failure with the cause and the fix, never a closed loop that the
          // host restarts.
          log.warn("Codex MCP isolation refused the session", {
            code: error.code,
            servers: error.servers,
            transient: error.transient,
            // The full message names the file or plugin directory; it stays in the log.
            message: error.message,
          });
          const metadata = buildCodexEventMetadata(
            { type: "turn.failed", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.fail(buildCodexMcpIsolationFailure(error, metadata));
          if (terminal) {
            yield terminal;
          }
          continue;
        }

        if (state.interrupted || isAbortLikeError(error)) {
          state.interrupted = false;
          const metadata = buildCodexEventMetadata(
            { type: "turn.interrupted", thread_id: turnSessionId, turn_id: activeTurnId },
            { threadId: turnSessionId, turnId: activeTurnId },
          );
          const terminal = terminalTracker.interrupt({ metadata });
          if (terminal) {
            yield { type: "status", status: "idle", metadata };
            yield terminal;
          }
          continue;
        }

        throw error;
      } finally {
        outerAbortSignal.removeEventListener("abort", interruptOnAbort);
        if (state.activeTurn === turn) {
          state.activeTurn = null;
        }
      }
    }
  } finally {
    await closeTransport();
  }
}

const CODEX_STDERR_TAIL_MAX = 2_000;

/** A failure of the app-server connection itself, not of the native turn. */
export class CodexAppServerTransportError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CodexAppServerTransportError";
  }
}

/** The last part of native stderr, without terminal escapes, for logs and traces only. */
export function codexStderrTail(stderr: string): string | undefined {
  const clean = stripControlCharacters(stderr).trim();
  if (!clean) return undefined;
  return clean.length > CODEX_STDERR_TAIL_MAX ? `...${clean.slice(-CODEX_STDERR_TAIL_MAX)}` : clean;
}

function describeCodexExit(exitCode: number | null, signal: NodeJS.Signals | null): string {
  return signal ? `signal ${signal}` : `code ${exitCode ?? "unknown"}`;
}

function buildCodexExitRawEvent(result: CodexCliTurnResult, stderrTail: string | undefined): Record<string, unknown> {
  return {
    type: "process.exit",
    exitCode: result.exitCode,
    signal: result.signal,
    ...(stderrTail ? { message: stderrTail } : {}),
  };
}

function buildCodexTransportFailure(
  cause: CodexAppServerTransportError,
  input: {
    result: CodexCliTurnResult;
    stderrTail?: string;
    lastErrorMessage?: string;
    lastErrorEvent?: Record<string, unknown>;
    metadata: RuntimeEventMetadata;
  },
): RuntimeFailedTerminalInput {
  const diagnostic = errorDiagnostic(cause, { provider: "codex", operation: "app-server transport" });
  return {
    error: input.lastErrorMessage ?? "Codex app-server connection closed without a terminal event",
    recoverable: true,
    // A provider error already explains the failure; replaying it would fail again.
    failureKind: input.lastErrorMessage ? undefined : "transport",
    rawEvent: {
      ...buildCodexExitRawEvent(input.result, input.stderrTail),
      error: redactDiagnosticText(cause.message),
      ...input.lastErrorEvent,
      ...diagnostic,
    },
    metadata: input.metadata,
  };
}

function createCodexAppServerTransport(options: { command?: string } = {}): CodexCliTransport {
  const command = options.command ?? "codex";

  type AppServerTurnState = {
    originalPrompt: string;
    clientMessageId?: string;
    queue: AsyncQueue<CodexCliEvent>;
    result: Promise<CodexCliTurnResult>;
    resolveResult: (result: CodexCliTurnResult) => void;
    stderrOffset: number;
    // Sum of every model call's usage in the current physical turn. A turn
    // with tool calls makes several model calls, each reported separately.
    turnUsage?: CodexCliUsage;
    // Last cumulative thread total seen, to skip repeated usage notifications
    // that report no new model call.
    lastUsageTotal?: CodexCliUsage;
    turnId?: string;
    threadId?: string;
    heldBelowAgent?: boolean;
    heldEnv?: NodeJS.ProcessEnv;
    cwd?: string;
    approveRuntimeRequest?: RuntimeApprovalHandler;
    handleRuntimeToolCall?: RuntimeDynamicToolCallHandler;
    settled: boolean;
    interruptRequested: boolean;
    interruptPromise?: Promise<void>;
    turnStartedEmitted: boolean;
    goalContinuation?: CodexCliEvent;
    completedNativeTurnIds: Set<string>;
    chainUsage?: CodexCliUsage;
    lastFailure?: Record<string, unknown>;
    failurePending?: boolean;
  };

  let child: ChildProcess | null = null;
  let transport: CodexTransport | null = null;
  let closed = true;
  let metadataControlOnly = false;
  let forcedKillTimer: ReturnType<typeof setTimeout> | null = null;
  let nextRequestId = 1;
  let currentThreadId: string | undefined;
  // Whether the thread in use was opened by a confined turn. The session's own thread is the provider's (`resume`):
  // one identity, recorded when Codex names it for a turn of other power, replays and recoveries included.
  let currentThreadConfined = false;

  /** Refuses a confined turn on a Codex whose feature list this review does not cover (fail closed). */
  const assertConfinedCodexFeaturesReviewed = async (): Promise<void> => {
    const names: string[] = [];
    let cursor: string | null = null;
    // Every page must be read whole: a page without its list, an item without a name or a cursor that is not text
    // is a list that could not be read (one unreadable feature could be one this review never saw).
    let unreadable = false;
    try {
      for (let page = 0; page < 50; page++) {
        const response = await sendRequest("experimentalFeature/list", { cursor, limit: 500 }, { timeoutMs: 10_000 });
        if (!Array.isArray(response.data)) unreadable = true;
        for (const item of Array.isArray(response.data) ? response.data : []) {
          const name = asRecord(item)?.name;
          if (typeof name === "string" && name.trim()) names.push(name);
          else unreadable = true;
        }
        // Only an absent cursor ends the list: an empty one (or one not text) is a list whose end is not confirmed.
        const next = response.nextCursor;
        if (next !== undefined && next !== null && (typeof next !== "string" || next === "")) unreadable = true;
        cursor = typeof next === "string" && next ? next : null;
        if (unreadable || !cursor) break;
      }
    } catch (error) {
      throw new Error(unreviewedCodexRefusal(null), { cause: error });
    }
    // An empty list, one with an unreadable page or item, or one still unfinished after the last page read, is a list
    // that could not be read.
    if (unreadable || names.length === 0 || cursor) throw new Error(unreviewedCodexRefusal(null));
    const unreviewed = unreviewedCodexFeatures(names);
    if (unreviewed.length > 0) throw new Error(unreviewedCodexRefusal(unreviewed));
  };
  // The security of the thread this transport opened; the control thread.fork reuses it.
  let currentSecurity: CodexThreadSecurity = UNRESTRICTED_CODEX_THREAD_SECURITY;
  let currentInstructionSources: string[] = [];
  let currentGoalStatus: string | undefined;
  let resolvedModel: string | null = null;
  // The model the thread runs with: set at thread start/resume, switched per turn by turn/start.
  let appliedTurnModel: string | null = null;
  // The model the thread first started with, restored by a turn that names none.
  // A resume after an app-server restart can report a task turn's model, so it
  // does not overwrite this.
  let threadBaseModel: string | null = null;
  let resolvedModelProvider = "openai";
  let pendingRequests = new Map<string, PendingRequest>();
  const pendingDynamicToolResults = new Map<string, PendingDynamicToolResult>();
  let bootstrapPromise: Promise<void> | null = null;
  let activeTurn: AppServerTurnState | null = null;
  let activeSpawnEnvSignature: string | null = null;
  let activeHookConfigSignature: string | null = null;
  let activeMcpIsolationSignature: string | null = null;
  // The Ravi native tools the open thread was started with (spec runtime/native-tools).
  let activeDynamicToolsSignature: string | null = null;
  let intentionalChildRestart = false;
  let closePromise: Promise<void> | null = null;
  let resumedThreadResponse: Record<string, unknown> | null = null;
  let bufferingThreadNotifications = false;
  const bufferedThreadNotifications: CodexJsonRpcMessage[] = [];

  // The app-server broadcasts notifications for the top-level turn and every
  // multi-agent child over the same connection. Child events must never mutate
  // or complete the canonical Ravi turn that owns provider session continuity.
  const notificationThreadId = (params: Record<string, unknown>): string | undefined =>
    firstString(params.threadId, params.thread_id);

  const notificationTurnId = (params: Record<string, unknown>): string | undefined =>
    firstString(params.turnId, params.turn_id, asRecord(params.turn)?.id);

  const notificationMatchesActiveTurn = (turn: AppServerTurnState, params: Record<string, unknown>): boolean => {
    const eventThreadId = notificationThreadId(params);
    const activeThreadId = turn.threadId ?? currentThreadId;
    if (eventThreadId && activeThreadId && eventThreadId !== activeThreadId) {
      return false;
    }

    const eventTurnId = notificationTurnId(params);
    if (eventTurnId && turn.completedNativeTurnIds.has(eventTurnId)) return false;
    if (eventTurnId && turn.turnId && eventTurnId !== turn.turnId) {
      return false;
    }

    return true;
  };

  const clearForcedKillTimer = () => {
    if (forcedKillTimer) {
      clearTimeout(forcedKillTimer);
      forcedKillTimer = null;
    }
  };

  const getStderr = (): string => transport?.getStderr() ?? "";
  const getStderrLength = (): number => transport?.getStderrOffset() ?? 0;

  const settleTurn = (
    turn: AppServerTurnState,
    result: Partial<CodexCliTurnResult> = {},
    options?: { failQueue?: unknown },
  ) => {
    if (turn.settled) {
      return;
    }
    turn.settled = true;
    if (activeTurn === turn) {
      activeTurn = null;
      // An interrupt escalation armed for this turn must not outlive it.
      if (!closePromise) clearForcedKillTimer();
    }

    if (options?.failQueue !== undefined) {
      turn.queue.fail(options.failQueue);
    } else {
      turn.queue.end();
    }

    turn.resolveResult({
      exitCode: result.exitCode ?? 0,
      signal: result.signal ?? null,
      stderr: result.stderr ?? getStderr().slice(turn.stderrOffset),
    });
  };

  const rejectPendingRequests = (error: Error) => {
    for (const pending of pendingRequests.values()) {
      if (pending.timeout) {
        clearTimeout(pending.timeout);
      }
      pending.reject(error);
    }
    pendingRequests.clear();
  };

  const handleChildTermination = (
    expectedTransport: CodexTransport,
    exitCode: number | null,
    signal: NodeJS.Signals | null,
    error?: Error,
  ) => {
    // A planned env refresh replaces the process and transport. Late close or
    // websocket callbacks from the retired generation must not tear down or
    // fail the turn already owned by its replacement.
    if (transport !== expectedTransport) {
      return;
    }
    if (closed && child === null && transport === null) {
      // Already cleaned up — guard against duplicate close/error events from
      // both the child process and the websocket layer.
      return;
    }
    closed = true;
    clearForcedKillTimer();
    const disconnectError =
      error ?? new Error(`Codex app-server exited unexpectedly (${signal ?? exitCode ?? "unknown"})`);
    rejectPendingRequests(disconnectError);
    if (!intentionalChildRestart && activeTurn) {
      settleTurn(
        activeTurn,
        {
          exitCode,
          signal,
          stderr: getStderr().slice(activeTurn.stderrOffset),
        },
        error ? { failQueue: error } : undefined,
      );
    }
    if (transport) {
      try {
        transport.closeChannel();
      } catch {
        // ignore
      }
      transport = null;
    }
    child = null;
    activeSpawnEnvSignature = null;
    activeHookConfigSignature = null;
    activeMcpIsolationSignature = null;
    activeDynamicToolsSignature = null;
  };

  const spawnChild = async (input: CodexCliTurnRequest, mcpIsolation: CodexMcpIsolationPlan): Promise<void> => {
    const hookResult = shouldMaterializeCodexHookForCommand(command)
      ? ensureCodexBashHookConfig(input.env?.CODEX_HOME, input.env?.RAVI_BRIDGE_TURN === "1")
      : null;
    // RUST_LOG defaults to `warn` so only warnings/errors from codex reach our stderr forwarder.
    // Override via `RAVI_CODEX_RUST_LOG` (e.g. "codex_app_server=debug,codex=info,warn") when
    // diagnosing silent hangs in the JSON-RPC layer.
    const spawnEnv = {
      ...input.env,
      RUST_LOG: input.env?.RUST_LOG ?? input.env?.RAVI_CODEX_RUST_LOG ?? "warn",
    };

    const transportKind: CodexTransportKind = resolveCodexTransportKind(input.env);
    // Failures before the channel is ready (spawn errors, a listener that never
    // appears) are setup problems and are not recoverable transport failures: a
    // missing or non-executable binary becomes the typed RUNTIME_PROVIDER_UNAVAILABLE
    // turn failure, anything else fails the turn as a thrown error. Only a ready
    // connection that drops is a recoverable transport failure.
    let channelReady = false;
    const newTransport = createCodexTransport(transportKind, {
      command,
      baseArgs: [
        ...buildCodexAppServerBaseArgs(input.env?.RAVI_BRIDGE_TURN === "1", mcpIsolation.args),
        ...buildCodexWorkspaceInstructionArgs(input.workspaceInstructions),
      ],
      cwd: input.cwd,
      env: spawnEnv,
      onMessage: (line: string) => {
        if (transport !== newTransport || intentionalChildRestart) {
          return;
        }
        try {
          const parsed = JSON.parse(line) as CodexJsonRpcMessage;
          routeAppServerMessage(parsed);
        } catch (error) {
          if (activeTurn) {
            settleTurn(
              activeTurn,
              { exitCode: 1, stderr: getStderr().slice(activeTurn.stderrOffset) },
              { failQueue: new CodexAppServerTransportError(error) },
            );
          }
          signalCodexTransportProcess(newTransport.child, "SIGKILL");
        }
      },
      onTransportError: (error) => {
        if (transport !== newTransport || intentionalChildRestart) {
          return;
        }
        if (activeTurn) {
          settleTurn(
            activeTurn,
            { exitCode: 1, stderr: getStderr().slice(activeTurn.stderrOffset) },
            { failQueue: channelReady ? new CodexAppServerTransportError(error) : error },
          );
        }
        signalCodexTransportProcess(newTransport.child, "SIGKILL");
      },
    });

    transport = newTransport;
    child = newTransport.child;
    activeSpawnEnvSignature = buildCodexAppServerEnvSignature(input.env);
    activeHookConfigSignature = hookResult?.signature ?? null;
    activeMcpIsolationSignature = mcpIsolation.signature;
    closed = false;
    nextRequestId = 1;
    pendingRequests = new Map();
    bufferedThreadNotifications.splice(0, bufferedThreadNotifications.length);
    clearForcedKillTimer();

    log.info("codex spawn", { pid: newTransport.child.pid, transport: newTransport.kind });

    newTransport.child.on("error", (error) => {
      handleChildTermination(newTransport, 1, null, error);
    });

    newTransport.child.on("close", (exitCode, signal) => {
      handleChildTermination(newTransport, exitCode, signal);
    });

    // For WebSocket transport, we must wait for the listener to be ready
    // before any caller attempts writeJsonRpc. Stdio resolves immediately.
    try {
      await newTransport.ready;
      channelReady = true;
    } catch (error) {
      handleChildTermination(newTransport, 1, null, error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
  };

  async function writeJsonRpc(message: Record<string, unknown>): Promise<void> {
    if (!transport || closed) {
      throw new Error("Codex app-server transport is not connected");
    }
    await transport.send(JSON.stringify(message));
  }

  function sendRequest(
    method: string,
    params: Record<string, unknown>,
    options: { timeoutMs?: number; onResponse?(value: Record<string, unknown>): void } = {},
  ): Promise<Record<string, unknown>> {
    const id = String(nextRequestId++);
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const pending: PendingRequest = { method, resolve, reject, onResponse: options.onResponse };
      if (options.timeoutMs !== undefined) {
        pending.timeout = setTimeout(() => {
          if (pendingRequests.get(id) !== pending) {
            return;
          }
          pendingRequests.delete(id);
          reject(new CodexAppServerRequestTimeoutError(method));
        }, options.timeoutMs);
        pending.timeout.unref?.();
      }
      pendingRequests.set(id, pending);
      void writeJsonRpc({ jsonrpc: "2.0", id, method, params }).catch((error) => {
        const current = pendingRequests.get(id);
        if (current === pending) {
          pendingRequests.delete(id);
          if (pending.timeout) {
            clearTimeout(pending.timeout);
          }
        }
        reject(error);
      });
    });
  }

  async function finishCapacityFailure(
    turn: AppServerTurnState,
    terminal: CodexCliEvent,
    nativeTurn: Record<string, unknown> | null,
    threadId: string,
    turnId: string,
  ): Promise<void> {
    // A notification may intentionally omit all items. Only a full snapshot
    // (or an explicit full-history read) proves that no execution occurred.
    const hasOnlyOriginalInput = (items: unknown): boolean => {
      if (!Array.isArray(items)) return false;
      if (items.length === 0) return true;
      if (items.length !== 1) return false;
      const item = asRecord(items[0]);
      const content = Array.isArray(item?.content) ? item.content : [];
      const text = content.length === 1 ? asRecord(content[0]) : null;
      return (
        item?.type === "userMessage" &&
        text?.type === "text" &&
        text.text === turn.originalPrompt &&
        (item.clientId === undefined || item.clientId === null || item.clientId === turn.clientMessageId)
      );
    };
    let rejectedBeforeExecution = nativeTurn?.itemsView === "full" && hasOnlyOriginalInput(nativeTurn.items);
    if (!rejectedBeforeExecution) {
      try {
        const response = await sendRequest("thread/read", { threadId, includeTurns: true }, { timeoutMs: 2_000 });
        const thread = asRecord(response.thread);
        const turns = Array.isArray(thread?.turns) ? thread.turns : [];
        const persisted = turns.map(asRecord).find((candidate) => candidate?.id === turnId);
        rejectedBeforeExecution =
          thread?.id === threadId &&
          persisted?.status === "failed" &&
          (persisted.itemsView === undefined || persisted.itemsView === "full") &&
          hasOnlyOriginalInput(persisted.items);
      } catch (error) {
        // Readback is optional evidence. Failure must never authorize replay.
        log.debug("Codex capacity readback unavailable; replay remains unproven", {
          ...errorDiagnostic(error, { provider: "codex", operation: "thread/read" }),
        });
      }
    }
    if (turn.settled || activeTurn !== turn) return;
    turn.queue.push({
      ...terminal,
      ...(rejectedBeforeExecution && !turn.interruptRequested ? { preExecutionRejected: true } : {}),
    });
    pendingDynamicToolResults.clear();
    settleTurn(turn);
  }

  async function handleServerRequest(
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (isCodexApprovalRequestMethod(method)) {
      const request = buildRuntimeApprovalRequest(method, params, activeTurn, currentThreadId);
      activeTurn?.queue.push(buildApprovalTraceEvent("approval.requested", request));

      let approvalResult: RuntimeApprovalResult;
      const confinedFileChange =
        request.kind === "file_change" ? confinedCodexFileChangeDenial(activeTurn?.heldEnv) : null;
      if (confinedFileChange) {
        approvalResult = { approved: false, reason: confinedFileChange };
      } else if (activeTurn?.heldBelowAgent) {
        // Resolve the credential of THIS held turn anew for every approval. Never use the agent's ceiling.
        const key = activeTurn.heldEnv?.RAVI_CONTEXT_KEY;
        const context = key ? resolveRuntimeContext(key, { touch: false }) : null;
        const command = restrictedCodexApprovalCommand(params.command);
        const sameTurn = params.threadId === activeTurn.threadId && params.turnId === activeTurn.turnId;
        const sameCwd = params.cwd === undefined || params.cwd === activeTurn.cwd;
        const shell = restrictedCodexApprovalShell(params.command);
        const options = { cwd: activeTurn.cwd, env: activeTurn.heldEnv, ...(shell ? { shell } : {}) };
        // Only a held turn that has the shell may take an exception out of the sandbox (spec apps/manifest).
        const shellDenial = heldCodexEscalationShellDenial(context);
        const appResult =
          !shellDenial && sameTurn && sameCwd && request.kind === "command_execution" && command
            ? authorizeRestrictedAppCommand(command, context, options)
            : null;
        // A literal Ravi CLI call is the other exception: the daemon still authorizes it as the held person.
        approvalResult = shellDenial
          ? { approved: false, reason: shellDenial }
          : !appResult
            ? {
                approved: false,
                reason: "Only a trusted app command or a literal Ravi CLI call may leave a restricted turn's sandbox.",
              }
            : appResult.approved
              ? appResult
              : authorizeRestrictedRaviCommand(command!, context, options);
      } else if (!activeTurn?.approveRuntimeRequest) {
        approvalResult = {
          approved: false,
          reason: "No Ravi approval handler is available for this Codex request.",
        };
      } else {
        try {
          approvalResult = await activeTurn.approveRuntimeRequest(request);
        } catch (error) {
          approvalResult = {
            approved: false,
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }

      activeTurn?.queue.push(buildApprovalTraceEvent("approval.resolved", request, approvalResult));
      await writeJsonRpc({
        jsonrpc: "2.0",
        id,
        result: buildCodexApprovalResponse(method, params, approvalResult, activeTurn?.heldBelowAgent === true),
      });
      return;
    }

    switch (method) {
      case "item/tool/call":
        await handleDynamicToolCall(id, params);
        return;
      default:
        await writeJsonRpc({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            message: `Unsupported Codex app-server request: ${method}`,
          },
        });
    }
  }

  async function handleDynamicToolCall(id: string | number, params: Record<string, unknown>): Promise<void> {
    // The call belongs to the turn and the transport it arrived on. A native call can outlive its turn (an interrupt
    // while the handler awaits): its completion then goes nowhere, never into the next turn's queue nor through a
    // transport that was replaced or closed meanwhile.
    const ownerTurn = activeTurn;
    const ownerTransport = transport;
    const ownerStillCurrent = (): boolean =>
      transport === ownerTransport &&
      !closed &&
      (ownerTurn === null || (!ownerTurn.settled && activeTurn === ownerTurn));
    const request = buildRuntimeDynamicToolCallRequest(params, ownerTurn, currentThreadId);
    ownerTurn?.queue.push(buildDynamicToolTraceEvent("item.started", request));

    let result: RuntimeDynamicToolCallResult;
    if (!ownerTurn?.handleRuntimeToolCall) {
      result = {
        success: false,
        contentItems: [
          { type: "inputText", text: "No Ravi dynamic tool handler is available for this Codex request." },
        ],
      };
    } else {
      try {
        result = await ownerTurn.handleRuntimeToolCall(request);
      } catch (error) {
        result = codexDynamicToolErrorResult(request.toolName, error);
      }
    }

    const response = buildCodexDynamicToolCallResponse(result);
    const toolSucceeded = result.success === true;
    const toolItemId = request.callId ?? `${request.toolName}-unknown`;
    if (!ownerStillCurrent()) {
      log.warn("Codex native tool call finished after its turn ended; its result is not delivered", {
        toolName: request.toolName,
        callId: request.callId,
        success: toolSucceeded,
      });
      return;
    }
    // Emit a synthetic item.completed event BEFORE writing the response. Codex's
    // app-server has a race where TurnComplete fires `abort_pending_server_requests`
    // which silently drops our reply ("could not find callback for String(...)" WARN).
    // Pushing the trace event up front keeps the agent's tool lifecycle moving even
    // when codex's native item/completed never arrives.
    ownerTurn?.queue.push(
      buildDynamicToolTraceEvent("item.completed", request, {
        success: toolSucceeded,
        contentItems: response.contentItems,
      }),
    );
    await writeJsonRpc({ jsonrpc: "2.0", id, result: response });
    // Releases the owner's delivery barrier; a turn that settled during the write has no queue to release.
    if (ownerTurn && !ownerTurn.settled)
      ownerTurn.queue.push({ type: "tool.result_delivered", toolCallId: toolItemId });
  }

  const requestTurnInterrupt = async (turn: AppServerTurnState) => {
    if (turn.settled || !turn.turnId) {
      return;
    }
    if (turn.interruptPromise) {
      return turn.interruptPromise;
    }

    const threadId = turn.threadId ?? currentThreadId;
    if (!threadId) {
      return;
    }

    turn.interruptPromise = (async () => {
      try {
        await sendRequest(
          "turn/interrupt",
          {
            threadId,
            turnId: turn.turnId,
          },
          { timeoutMs: INTERRUPT_GRACE_MS },
        );
      } catch (error) {
        // Only escalate against the process that ran this turn, and only while
        // the turn is still the active one: a late timeout from an earlier
        // attempt must never signal the process now running the next turn.
        const targetChild = child;
        if (!targetChild || closed || turn.settled || activeTurn !== turn) {
          return;
        }
        log.warn("Codex turn/interrupt did not answer; signalling app-server", {
          pid: targetChild.pid,
          threadId,
          turnId: turn.turnId,
          error: error instanceof Error ? error.message : String(error),
        });
        signalCodexTransportProcess(targetChild, "SIGINT");
        clearForcedKillTimer();
        forcedKillTimer = setTimeout(() => {
          forcedKillTimer = null;
          if (!closed && child === targetChild && !turn.settled && activeTurn === turn) {
            signalCodexTransportProcess(targetChild, "SIGKILL");
          }
        }, INTERRUPT_GRACE_MS);
        forcedKillTimer.unref?.();
      }
    })();
    return turn.interruptPromise;
  };

  const buildRuntimeControlState = (): RuntimeControlState => ({
    provider: "codex",
    threadId: activeTurn?.threadId ?? currentThreadId,
    turnId: activeTurn?.turnId,
    activeTurn: Boolean(activeTurn && !activeTurn.settled),
    supportedOperations: CODEX_RUNTIME_CONTROL_OPERATIONS,
  });

  const buildRuntimeControlSuccess = (
    request: RuntimeControlRequest,
    data: Record<string, unknown> = {},
  ): RuntimeControlResult => ({
    ok: true,
    operation: request.operation,
    data,
    state: buildRuntimeControlState(),
  });

  const buildRuntimeControlError = (request: RuntimeControlRequest, error: unknown): RuntimeControlResult => ({
    ok: false,
    operation: request.operation,
    error: error instanceof Error ? error.message : String(error),
    state: buildRuntimeControlState(),
  });

  const resolveControlThreadId = (request: RuntimeControlRequest): string => {
    const threadId = request.threadId ?? activeTurn?.threadId ?? currentThreadId;
    if (!threadId) {
      throw new Error(`${request.operation} requires a Codex thread id.`);
    }
    return threadId;
  };

  const resolveActiveTurnForControl = (request: RuntimeControlRequest): AppServerTurnState => {
    if (!activeTurn || activeTurn.settled) {
      throw new Error(`${request.operation} requires an active Codex turn.`);
    }
    return activeTurn;
  };

  const normalizeRuntimeControlUserInput = (request: RuntimeControlRequest): unknown[] => {
    if (Array.isArray(request.input) && request.input.length > 0) {
      return request.input;
    }

    const text = typeof request.text === "string" ? request.text : "";
    if (!text.trim()) {
      throw new Error("turn.steer requires text or input.");
    }

    return [
      {
        type: "text",
        text,
        text_elements: [],
      },
    ];
  };

  const assertNoActiveTurnForThreadMutation = (request: RuntimeControlRequest) => {
    if (activeTurn && !activeTurn.settled) {
      throw new Error(`${request.operation} cannot run while a Codex turn is active.`);
    }
  };

  const handleRuntimeControl = async (request: RuntimeControlRequest): Promise<RuntimeControlResult> => {
    try {
      switch (request.operation) {
        case "goal.get":
        case "goal.set":
        case "goal.clear": {
          const threadId = resolveControlThreadId(request);
          const activates =
            request.operation === "goal.set" &&
            (request.goal?.status === "active" || (!!request.goal?.objective && request.goal.status === undefined));
          if (activates && !metadataControlOnly && (!activeTurn || activeTurn.settled)) {
            return {
              ...buildRuntimeControlError(request, new Error("Goal activation requires a managed runtime wake")),
              data: { execution: "requires_managed_wake" },
            };
          }
          if (request.operation === "goal.set" && request.goal?.createOnly) {
            const existing = await sendRequest("thread/goal/get", { threadId });
            if (!("goal" in existing)) throw new Error("Codex did not confirm the stored goal");
            if (existing.goal)
              return {
                ...buildRuntimeControlSuccess(request, { changed: false }),
                goal: normalizeCodexGoal(existing.goal),
              };
          }
          const update = request.goal;
          if (request.operation === "goal.set" && !update) throw new Error("goal.set requires a goal update");
          const data = await sendRequest(
            request.operation === "goal.get"
              ? "thread/goal/get"
              : request.operation === "goal.clear"
                ? "thread/goal/clear"
                : "thread/goal/set",
            {
              threadId,
              ...(request.operation === "goal.set"
                ? {
                    ...(update?.objective !== undefined ? { objective: update.objective } : {}),
                    ...(update?.status !== undefined ? { status: codexGoalStatus(update.status) } : {}),
                    ...(update?.tokenBudget !== undefined ? { tokenBudget: update.tokenBudget } : {}),
                  }
                : {}),
            },
          );
          if (request.operation !== "goal.clear" && !("goal" in data))
            throw new Error("Codex did not confirm the goal operation");
          const goal = request.operation === "goal.clear" ? null : normalizeCodexGoal(data.goal);
          if (request.operation === "goal.set" && !goal) throw new Error("Codex did not confirm the goal update");
          currentGoalStatus = goal ? codexGoalStatus(goal.status) : undefined;
          return { ...buildRuntimeControlSuccess(request, { changed: request.operation !== "goal.get" }), goal };
        }

        case "thread.list": {
          const data = await sendRequest("thread/list", {
            cursor: request.cursor ?? null,
            limit: request.limit ?? null,
            sortKey: request.sortKey ?? null,
            modelProviders: request.modelProviders ?? null,
            sourceKinds: request.sourceKinds ?? null,
            archived: request.archived ?? null,
            cwd: request.cwd ?? null,
            searchTerm: request.searchTerm ?? null,
          });
          return buildRuntimeControlSuccess(request, data);
        }

        case "thread.read": {
          const threadId = resolveControlThreadId(request);
          const data = await sendRequest("thread/read", {
            threadId,
            includeTurns: request.includeTurns ?? true,
          });
          return buildRuntimeControlSuccess(request, data);
        }

        case "thread.rollback": {
          assertNoActiveTurnForThreadMutation(request);
          const threadId = resolveControlThreadId(request);
          const numTurns = request.numTurns ?? 1;
          if (!Number.isInteger(numTurns) || numTurns < 1) {
            throw new Error("thread.rollback requires numTurns >= 1.");
          }

          const data = await sendRequest("thread/rollback", {
            threadId,
            numTurns,
          });
          return buildRuntimeControlSuccess(request, data);
        }

        case "thread.fork": {
          assertNoActiveTurnForThreadMutation(request);
          const threadId = resolveControlThreadId(request);
          const data = await sendRequest("thread/fork", {
            threadId,
            path: request.path ?? null,
            model: null,
            modelProvider: null,
            serviceTier: null,
            cwd: request.cwd ?? null,
            approvalPolicy: "never",
            approvalsReviewer: null,
            sandbox: currentSecurity.sandbox,
            config: currentSecurity.restricted ? { ...currentSecurity.config } : null,
            baseInstructions: null,
            developerInstructions: null,
            ephemeral: false,
            persistExtendedHistory: true,
          });
          return buildRuntimeControlSuccess(request, data);
        }

        case "turn.steer": {
          const turn = resolveActiveTurnForControl(request);
          const threadId = request.threadId ?? turn.threadId ?? currentThreadId;
          const turnId = request.expectedTurnId ?? request.turnId ?? turn.turnId;
          if (!threadId || !turnId) {
            throw new Error("turn.steer requires an active Codex thread and turn id.");
          }

          const data = await sendRequest("turn/steer", {
            threadId,
            input: normalizeRuntimeControlUserInput(request),
            responsesapiClientMetadata: null,
            expectedTurnId: turnId,
          });
          return buildRuntimeControlSuccess(request, data);
        }

        case "turn.interrupt": {
          const turn = resolveActiveTurnForControl(request);
          turn.interruptRequested = true;
          const threadId = request.threadId ?? turn.threadId ?? currentThreadId;
          const turnId = request.turnId ?? turn.turnId;
          if (!threadId) {
            throw new Error("turn.interrupt requires an active Codex thread id.");
          }

          if (turnId) {
            if (turnId === turn.turnId) {
              await requestTurnInterrupt(turn);
            } else {
              await sendRequest("turn/interrupt", { threadId, turnId });
            }
          }

          return buildRuntimeControlSuccess(request, {
            interrupted: Boolean(turnId),
            pending: !turnId,
            threadId,
            turnId: turnId ?? null,
          });
        }

        default:
          return {
            ...buildRuntimeControlError(request, `Unsupported Codex runtime control operation: ${request.operation}`),
            code: RUNTIME_OPERATION_UNSUPPORTED,
          };
      }
    } catch (error) {
      return buildRuntimeControlError(request, error);
    }
  };

  const emitTurnStarted = (turn: AppServerTurnState, rawTurn: Record<string, unknown>, threadId?: string): void => {
    turn.threadId = firstString(threadId, turn.threadId, currentThreadId);
    turn.turnId = firstString(rawTurn.id, turn.turnId);
    if (turn.turnStartedEmitted || !turn.turnId) {
      return;
    }
    turn.turnStartedEmitted = true;
    turn.goalContinuation = undefined;
    turn.queue.push({
      type: "turn.started",
      source: "codex.app-server",
      thread_id: turn.threadId,
      turn_id: turn.turnId,
      turn: normalizeAppServerTurn(rawTurn),
    });
    if (turn.interruptRequested) {
      void requestTurnInterrupt(turn);
    }
  };

  function routeAppServerMessage(message: CodexJsonRpcMessage, skipNotificationBuffer = false): void {
    if (typeof message.id === "string" || typeof message.id === "number") {
      if (typeof message.method === "string") {
        // JSON-RPC request ids are type-sensitive in the Codex app-server
        // callback registry. Preserve the original string/number representation
        // when replying to a server-initiated request.
        void handleServerRequest(message.id, message.method, asRecord(message.params) ?? {}).catch((error) => {
          if (activeTurn) {
            settleTurn(activeTurn, { exitCode: 1, stderr: getStderr() }, { failQueue: error });
          }
        });
        return;
      }

      const requestId = String(message.id);
      const pending = pendingRequests.get(requestId);
      if (pending) {
        pendingRequests.delete(requestId);
        if (pending.timeout) {
          clearTimeout(pending.timeout);
        }
        if (message.error) {
          pending.reject(new CodexAppServerRequestError(message.error, pending.method));
        } else {
          const result = asRecord(message.result) ?? {};
          try {
            pending.onResponse?.(result);
            pending.resolve(result);
          } catch (error) {
            pending.reject(error);
          }
        }
      }
      return;
    }

    const method = typeof message.method === "string" ? message.method : undefined;
    const params = asRecord(message.params) ?? {};
    if (!method) {
      return;
    }
    if (!skipNotificationBuffer && (bootstrapPromise || bufferingThreadNotifications)) {
      bufferedThreadNotifications.push(message);
      return;
    }

    const turn = activeTurn;

    if (isCodexMcpToolCallMessage(method, params)) {
      // Codex has no MCP server Ravi allowed, so this call reached no Ravi
      // permission decision: stop the turn and the process running it.
      const error = codexMcpToolCallError(params);
      log.warn("codex MCP tool call outside Ravi; failing the turn", { method, servers: error.servers });
      if (turn) {
        settleTurn(turn, { exitCode: 1, stderr: getStderr().slice(turn.stderrOffset) }, { failQueue: error });
      }
      if (child && !closed) {
        signalCodexTransportProcess(child, "SIGKILL");
      }
      return;
    }

    switch (method) {
      case "thread/goal/updated":
      case "thread/goal/cleared": {
        // Goals are thread-scoped. Their turnId may refer to the predecessor,
        // so do not apply the active-turn filter to goal state notifications.
        if (notificationThreadId(params) !== (turn?.threadId ?? currentThreadId)) break;
        currentGoalStatus = method === "thread/goal/cleared" ? undefined : firstString(asRecord(params.goal)?.status);
        if (turn) {
          turn.queue.push({
            type: "thread.goal.updated",
            thread_id: turn.threadId,
            goal: method === "thread/goal/cleared" ? null : params.goal,
            goal_status: currentGoalStatus,
          });
          if (currentGoalStatus !== "active" && turn.goalContinuation) {
            turn.queue.push(turn.goalContinuation);
            settleTurn(turn);
          }
        }
        break;
      }
      case "error": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          turn.lastFailure = normalizeCodexProviderError(params.error ?? params);
          turn.queue.push({
            type: "error",
            source: "codex.app-server",
            ...turn.lastFailure,
            message: extractAppServerErrorMessage(params) ?? "Codex app-server error",
          });
        }
        break;
      }
      case "thread/started": {
        const thread = normalizeAppServerThread(params.thread);
        const threadId = thread?.id;
        if (threadId) {
          const activeThreadId = turn?.threadId ?? currentThreadId;
          if (activeThreadId && threadId !== activeThreadId) {
            break;
          }
          currentThreadId = threadId;
          if (turn) {
            turn.threadId = threadId;
            turn.queue.push({
              type: "thread.started",
              source: "codex.app-server",
              thread_id: threadId,
              thread,
            });
            if (turn.interruptRequested && turn.turnId) {
              void requestTurnInterrupt(turn);
            }
          }
        }
        break;
      }
      case "turn/started": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const startedTurn = asRecord(params.turn);
          if (startedTurn) {
            emitTurnStarted(turn, startedTurn, firstString(params.threadId));
          }
        }
        break;
      }
      case "item/started": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const item = normalizeAppServerItem(params.item);
          if (item) {
            const threadId = firstString(notificationThreadId(params), turn.threadId, currentThreadId);
            const turnId = firstString(notificationTurnId(params), turn.turnId);
            if (item.type === "context_compaction") {
              turn.queue.push({
                type: "thread.compaction.started",
                source: "codex.app-server",
                thread_id: threadId,
                turn_id: turnId,
                item,
              });
            }
            turn.queue.push({
              type: "item.started",
              source: "codex.app-server",
              thread_id: threadId,
              turn_id: turnId,
              item,
            });
          }
        }
        break;
      }
      case "item/completed": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const item = applyPendingDynamicToolResult(normalizeAppServerItem(params.item), pendingDynamicToolResults);
          if (item) {
            const threadId = firstString(notificationThreadId(params), turn.threadId, currentThreadId);
            const turnId = firstString(notificationTurnId(params), turn.turnId);
            turn.queue.push({
              type: "item.completed",
              source: "codex.app-server",
              thread_id: threadId,
              turn_id: turnId,
              item,
            });
            if (item.type === "context_compaction") {
              turn.queue.push({
                type: "thread.compacted",
                source: "codex.app-server",
                thread_id: threadId,
                turn_id: turnId,
                item,
              });
            }
          }
        }
        break;
      }
      case "item/agentMessage/delta": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const delta = firstString(params.delta);
          if (delta) {
            turn.queue.push({
              type: "agent_message.delta",
              source: "codex.app-server",
              thread_id: firstString(notificationThreadId(params), turn.threadId, currentThreadId),
              turn_id: firstString(notificationTurnId(params), turn.turnId),
              delta,
              item_id: firstString(params.itemId),
            });
          }
        }
        break;
      }
      case "item/commandExecution/outputDelta":
      case "item/commandExecution/terminalInteraction": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const toolUseId = firstString(params.itemId);
          if (toolUseId) {
            // Output and progress content can be large or sensitive. The host
            // only needs an identity-scoped liveness signal.
            turn.queue.push({
              type: "tool.progress",
              native_event: method,
              source: "codex.app-server",
              thread_id: firstString(notificationThreadId(params), turn.threadId, currentThreadId),
              turn_id: firstString(notificationTurnId(params), turn.turnId),
              item_id: toolUseId,
              tool_use_id: toolUseId,
            });
          }
        }
        break;
      }
      case "thread/tokenUsage/updated": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          accumulateAppServerUsage(turn, params.tokenUsage);
        }
        break;
      }
      case "thread/compacted": {
        if (turn && notificationMatchesActiveTurn(turn, params)) {
          const threadId = firstString(notificationThreadId(params), turn.threadId, currentThreadId);
          turn.queue.push({
            type: "thread.compacted",
            source: "codex.app-server",
            thread_id: threadId,
            turn_id: firstString(notificationTurnId(params), turn.turnId),
          });
        }
        break;
      }
      case "turn/completed": {
        if (!turn || !notificationMatchesActiveTurn(turn, params)) {
          break;
        }

        const completedTurn = asRecord(params.turn);
        const threadId = firstString(notificationThreadId(params), turn.threadId, currentThreadId);
        const turnId = firstString(notificationTurnId(params), turn.turnId);
        const status = typeof completedTurn?.status === "string" ? completedTurn.status : "completed";
        if (status === "completed") {
          const usage: CodexCliUsage = {
            input_tokens: toNumber(turn.chainUsage?.input_tokens) + toNumber(turn.turnUsage?.input_tokens),
            output_tokens: toNumber(turn.chainUsage?.output_tokens) + toNumber(turn.turnUsage?.output_tokens),
            cached_input_tokens:
              toNumber(turn.chainUsage?.cached_input_tokens) + toNumber(turn.turnUsage?.cached_input_tokens),
          };
          const terminal: CodexCliEvent = {
            type: "turn.completed",
            source: "codex.app-server",
            thread_id: threadId,
            turn_id: turnId,
            turn: normalizeAppServerTurn(completedTurn),
            usage,
            model: resolvedModel,
            model_provider: resolvedModelProvider,
            instruction_sources: currentInstructionSources,
          };
          if (currentGoalStatus === "active" && !turn.interruptRequested) {
            // Codex owns automatic goal continuation. Keep the logical Ravi
            // delivery active across physical turns; never inject a new prompt.
            turn.queue.push({ ...terminal, type: "turn.goal_continuation" });
            turn.goalContinuation = terminal;
            if (turnId) turn.completedNativeTurnIds.add(turnId);
            turn.chainUsage = usage;
            turn.turnUsage = undefined;
            turn.turnId = undefined;
            turn.turnStartedEmitted = false;
            pendingDynamicToolResults.clear();
            break;
          }
          turn.queue.push(terminal);
        } else if (status === "interrupted") {
          turn.queue.push({
            type: "turn.interrupted",
            source: "codex.app-server",
            thread_id: threadId,
            turn_id: turnId,
            turn: normalizeAppServerTurn(completedTurn),
            usage:
              turn.turnUsage || turn.chainUsage
                ? {
                    input_tokens: toNumber(turn.chainUsage?.input_tokens) + toNumber(turn.turnUsage?.input_tokens),
                    output_tokens: toNumber(turn.chainUsage?.output_tokens) + toNumber(turn.turnUsage?.output_tokens),
                    cached_input_tokens:
                      toNumber(turn.chainUsage?.cached_input_tokens) + toNumber(turn.turnUsage?.cached_input_tokens),
                  }
                : undefined,
          });
        } else {
          const failure = completedTurn?.error
            ? normalizeCodexProviderError(completedTurn.error)
            : (turn.lastFailure ?? normalizeCodexProviderError({ message: `Codex turn ${status}` }));
          const terminal: CodexCliEvent = {
            type: "turn.failed",
            source: "codex.app-server",
            thread_id: threadId,
            turn_id: turnId,
            turn: normalizeAppServerTurn(completedTurn),
            ...failure,
            usage:
              turn.turnUsage || turn.chainUsage
                ? {
                    input_tokens: toNumber(turn.chainUsage?.input_tokens) + toNumber(turn.turnUsage?.input_tokens),
                    output_tokens: toNumber(turn.chainUsage?.output_tokens) + toNumber(turn.turnUsage?.output_tokens),
                    cached_input_tokens:
                      toNumber(turn.chainUsage?.cached_input_tokens) + toNumber(turn.turnUsage?.cached_input_tokens),
                  }
                : undefined,
          };
          if (isCodexCapacityError(failure) && turnId && threadId && !turn.failurePending) {
            turn.failurePending = true;
            void finishCapacityFailure(turn, terminal, completedTurn, threadId, turnId);
            break;
          }
          if (turn.failurePending) break;
          turn.queue.push(terminal);
        }
        pendingDynamicToolResults.clear();
        settleTurn(turn);
        break;
      }
      default:
        break;
    }
  }

  const flushBufferedThreadNotifications = (): void => {
    const notifications = bufferedThreadNotifications.splice(0, bufferedThreadNotifications.length);
    for (const notification of notifications) {
      routeAppServerMessage(notification, true);
    }
  };

  async function bootstrapThread(
    input: CodexCliTurnRequest,
    resumeThreadId: string | null,
    forkThreadId: string | null = null,
    forkBeforeTurnId: string | null = null,
  ): Promise<void> {
    if (input.env?.RAVI_BRIDGE_TURN === "1") {
      const { ensureBridgeCodexGuard } = await import("../bridge/codex-trust.js");
      if (!input.env.CODEX_HOME) throw new Error("Missing private bridge profile");
      await ensureBridgeCodexGuard(sendRequest, input.cwd, input.env.CODEX_HOME);
    } else if (shouldMaterializeCodexHookForCommand(command)) {
      // Writing hooks.json is not enough: an untrusted hash, a feature key the
      // installed Codex ignores or a changed matcher would skip the gate with no
      // denial and no audit. Ask the app-server, and refuse when it can't confirm.
      try {
        await ensureCodexHookGuard(sendRequest, input.cwd, input.env?.CODEX_HOME);
      } catch (error) {
        log.warn("codex bash permission gate unverified; refusing the session", {
          cwd: input.cwd,
          reason: error instanceof CodexBashGateUnverifiedError ? error.reason : String(error),
        });
        throw error;
      }
    }
    const effort = toCodexRuntimeEffort(input.effort);
    const security = input.security ?? UNRESTRICTED_CODEX_THREAD_SECURITY;
    currentSecurity = security;
    // A thread opened by a held turn never starts in full access, not even before turn/start.
    const threadSandbox = resolveCodexTurnSandbox(security, input.heldBelowAgent);
    const approvalPolicy = restrictedCodexApprovalPolicy(input.heldBelowAgent, input.env, input.cwd);
    // Codex's native web_search and view_image run outside its sandbox: a held turn gets the
    // restricted switches too. A change of the held mark respawns the app-server
    // (`RAVI_*` is in the env signature), so the thread reopens here with the turn's config.
    const config: Record<string, unknown> = {
      model_reasoning_effort: effort,
      ...security.config,
      ...(input.heldBelowAgent ? RESTRICTED_CODEX_THREAD_SECURITY.config : {}),
      ...confinedCodexToolConfig(input.env),
    };
    if (input.allowedSkills?.length || input.hiddenSkills?.length) {
      const inventory = await sendRequest("skills/list", { cwds: [input.cwd], forceReload: true });
      config["skills.config"] = buildCodexDisabledSkillConfig(
        inventory,
        input.cwd,
        input.allowedSkills?.length ? input.allowedSkills : undefined,
        input.hiddenSkills,
      );
    }
    // The thread in use is the one this request opens, or none: a thread of an earlier turn (a confined one's, a
    // rejected resume's, a fork's origin) never stands for it, not even in the failure of this request.
    currentThreadId = undefined;

    const threadResponse = forkThreadId
      ? await sendRequest("thread/fork", {
          threadId: forkThreadId,
          beforeTurnId: forkBeforeTurnId,
          path: null,
          model: null,
          modelProvider: null,
          serviceTier: null,
          cwd: input.cwd,
          approvalPolicy,
          approvalsReviewer: null,
          sandbox: threadSandbox,
          config,
          baseInstructions: null,
          developerInstructions: null,
          ephemeral: false,
          persistExtendedHistory: true,
        })
      : resumeThreadId
        ? await sendRequest("thread/resume", {
            threadId: resumeThreadId,
            model: input.model ?? null,
            modelProvider: null,
            cwd: input.cwd,
            approvalPolicy,
            sandbox: threadSandbox,
            config,
            baseInstructions: null,
            developerInstructions: input.systemPromptAppend || null,
            dynamicTools: codexThreadDynamicTools(input.dynamicTools),
            personality: null,
            persistExtendedHistory: false,
          })
        : await sendRequest("thread/start", {
            model: input.model ?? null,
            modelProvider: null,
            cwd: input.cwd,
            approvalPolicy,
            sandbox: threadSandbox,
            config,
            serviceName: null,
            baseInstructions: null,
            developerInstructions: input.systemPromptAppend || null,
            dynamicTools: codexThreadDynamicTools(input.dynamicTools),
            personality: null,
            ephemeral: false,
            experimentalRawEvents: false,
            persistExtendedHistory: false,
          });

    currentGoalStatus = undefined;
    activeDynamicToolsSignature = codexThreadOpenedToolsSignature(input.dynamicTools, Boolean(forkThreadId));
    resumedThreadResponse = resumeThreadId && !forkThreadId ? threadResponse : null;

    const nextThreadId = firstString(asRecord(threadResponse.thread)?.id);
    if (forkThreadId && !nextThreadId) {
      throw new Error("Codex app-server did not return a forked thread id");
    }
    currentThreadId = firstString(nextThreadId, forkThreadId ? undefined : (resumeThreadId ?? undefined));
    currentThreadConfined = isConfinedCodexTurn(input.env);
    if (resumeThreadId && currentThreadId) {
      // A persisted goal need not emit an update on resume. Older servers may
      // not implement goal/get; bound this optional capability probe.
      try {
        const response = await sendRequest("thread/goal/get", { threadId: currentThreadId }, { timeoutMs: 1_000 });
        currentGoalStatus = firstString(asRecord(response.goal)?.status);
        activeTurn?.queue.push({
          type: "thread.goal.updated",
          thread_id: currentThreadId,
          goal: response.goal ?? null,
        });
      } catch {
        currentGoalStatus = undefined;
      }
    }
    if (!currentThreadId) {
      throw new Error("Codex app-server did not return a thread id");
    }
    // Every thread start, resume and fork proves that Codex loaded no MCP
    // server of its own before a turn can run on it.
    await verifyCodexMcpServersDisabled(sendRequest, currentThreadId);
    currentInstructionSources = stringArray(threadResponse.instructionSources);
    resolvedModel = firstString(threadResponse.model, input.model) ?? null;
    threadBaseModel ??= resolvedModel;
    // thread/fork does not take a model, so a fork runs on the inherited one
    // until a turn/start switches it.
    appliedTurnModel = forkThreadId ? resolvedModel : (input.model ?? resolvedModel);
    resolvedModelProvider = firstString(threadResponse.modelProvider, resolvedModelProvider) ?? "openai";
  }

  async function ensureClient(input: CodexCliTurnRequest, controlOnly = false): Promise<void> {
    metadataControlOnly = controlOnly;
    const hookResult = shouldMaterializeCodexHookForCommand(command)
      ? ensureCodexBashHookConfig(input.env?.CODEX_HOME, input.env?.RAVI_BRIDGE_TURN === "1")
      : null;
    // Reads Codex's configuration layers every turn; an unreadable file or a
    // server key `-c` cannot address throws here and the turn fails closed.
    const mcpIsolation = resolveCodexMcpIsolation({ cwd: input.cwd, env: input.env });
    const nextEnvSignature = buildCodexAppServerEnvSignature(input.env);
    const hookChanged =
      hookResult !== null && activeHookConfigSignature !== null && hookResult.signature !== activeHookConfigSignature;
    const mcpIsolationChanged =
      activeMcpIsolationSignature !== null && activeMcpIsolationSignature !== mcpIsolation.signature;
    // Codex keeps the tools a thread was opened with: a turn whose Ravi native tools differ
    // (someone else is asking) reopens the thread with its own list.
    const dynamicToolsChanged =
      !controlOnly &&
      activeDynamicToolsSignature !== null &&
      activeDynamicToolsSignature !== codexDynamicToolsSignature(input.dynamicTools);
    if (
      !closed &&
      child &&
      !bootstrapPromise &&
      (activeSpawnEnvSignature !== nextEnvSignature || hookChanged || mcpIsolationChanged || dynamicToolsChanged)
    ) {
      log.info(
        hookChanged
          ? "codex hooks changed; respawning app-server"
          : mcpIsolationChanged
            ? "codex MCP configuration changed; respawning app-server"
            : dynamicToolsChanged
              ? "codex native tools changed; respawning app-server"
              : "codex env changed; respawning app-server",
        {
          pid: child.pid,
          envKeys: listCodexAppServerEnvSignatureKeys(input.env),
          hookChanged,
          mcpIsolationChanged,
          dynamicToolsChanged,
        },
      );
      intentionalChildRestart = true;
      try {
        await close();
      } finally {
        intentionalChildRestart = false;
      }
    }

    if (!closed && child && !bootstrapPromise) {
      return;
    }
    if (bootstrapPromise) {
      await bootstrapPromise;
      return;
    }

    if (!child || closed) {
      await spawnChild(input, mcpIsolation);
    }

    bootstrapPromise = (async () => {
      try {
        await sendRequest("initialize", {
          clientInfo: {
            name: "ravi",
            version: "0.0.0",
          },
          capabilities: {
            experimentalApi: true,
            optOutNotificationMethods: CODEX_APP_SERVER_OPTOUT_METHODS,
          },
        });

        await writeJsonRpc({
          jsonrpc: "2.0",
          method: "initialized",
          params: {},
        });

        if (controlOnly) currentThreadId = input.resume;
        else {
          // A confined turn never reopens a thread: Codex keeps native tools of the config a thread was opened with,
          // so it always starts a fresh one with the confined config. A turn of other power never reopens a thread a
          // confined turn opened: it goes back to the session's own thread, the one the provider resumes (the last
          // one Codex named for a turn of other power, interrupted, replayed or recovered ones included).
          const confined = isConfinedCodexTurn(input.env);
          if (confined) await assertConfinedCodexFeaturesReviewed();
          const reusable = confined
            ? null
            : currentThreadConfined
              ? (input.resume ?? null)
              : (currentThreadId ?? input.resume ?? null);
          await bootstrapThread(input, reusable, confined ? null : (input.forkFrom ?? null));
        }
      } finally {
        bootstrapPromise = null;
      }
    })();

    await bootstrapPromise;
  }

  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    if (!child || closed) {
      return Promise.resolve();
    }
    const targetChild = child;
    closePromise = (async () => {
      transport?.closeChannel();
      signalCodexTransportProcess(targetChild, "SIGTERM");
      clearForcedKillTimer();
      forcedKillTimer = setTimeout(() => {
        if (child === targetChild && !closed) {
          signalCodexTransportProcess(targetChild, "SIGKILL");
        }
      }, INTERRUPT_GRACE_MS);
      forcedKillTimer.unref?.();

      await new Promise<void>((resolve) => {
        if (closed || child !== targetChild) {
          resolve();
          return;
        }
        targetChild.once("close", () => resolve());
      });
    })().finally(() => {
      closePromise = null;
    });
    return closePromise;
  };

  return {
    initializeControl: (input) => ensureClient(input, true),
    control: handleRuntimeControl,
    startTurn(input) {
      if (activeTurn && !activeTurn.settled) {
        throw new Error("Codex app-server transport does not support overlapping turns");
      }
      // A kill escalation left from an earlier turn's interrupt must not reach this one.
      if (!closePromise) clearForcedKillTimer();

      let resolveResult!: (result: CodexCliTurnResult) => void;
      const queue = createAsyncQueue<CodexCliEvent>();
      const turn: AppServerTurnState = {
        originalPrompt: input.prompt,
        clientMessageId: input.clientMessageId,
        queue,
        result: new Promise<CodexCliTurnResult>((resolve) => {
          resolveResult = resolve;
        }),
        resolveResult,
        stderrOffset: getStderrLength(),
        heldBelowAgent: input.heldBelowAgent,
        heldEnv: { ...input.env },
        cwd: input.cwd,
        approveRuntimeRequest: input.approveRuntimeRequest,
        handleRuntimeToolCall: input.handleRuntimeToolCall,
        settled: false,
        interruptRequested: false,
        turnStartedEmitted: false,
        completedNativeTurnIds: new Set(),
      };
      activeTurn = turn;

      void (async () => {
        try {
          await ensureClient(input);
          const replayedTurn = findCodexReplayedTurn(resumedThreadResponse, input);
          resumedThreadResponse = null;

          if (replayedTurn) {
            const replayedThreadId = currentThreadId ?? input.resume;
            turn.queue.push({
              type: "turn.reconciled",
              source: "codex.app-server",
              thread_id: replayedThreadId,
              turn_id: replayedTurn.id,
              status: replayedTurn.status,
              client_message_id: input.clientMessageId,
            });

            if (replayedTurn.status === "inProgress") {
              emitTurnStarted(turn, replayedTurn.raw, replayedThreadId);
              flushBufferedThreadNotifications();
              return;
            }

            if (replayedTurn.status === "completed") {
              emitTurnStarted(turn, replayedTurn.raw, replayedThreadId);
              for (const item of Array.isArray(replayedTurn.raw.items) ? replayedTurn.raw.items : []) {
                routeAppServerMessage({
                  jsonrpc: "2.0",
                  method: "item/completed",
                  params: {
                    threadId: replayedThreadId,
                    turnId: replayedTurn.id,
                    item,
                  },
                });
              }
              routeAppServerMessage({
                jsonrpc: "2.0",
                method: "turn/completed",
                params: {
                  threadId: replayedThreadId,
                  turn: replayedTurn.raw,
                },
              });
              flushBufferedThreadNotifications();
              return;
            }

            if (replayedTurn.status === "interrupted" || replayedTurn.status === "failed") {
              if (!replayedThreadId) {
                throw new Error("Codex replay recovery requires the resumed thread id");
              }
              if (input.terminalReplayAllowed === false) {
                bufferedThreadNotifications.splice(0, bufferedThreadNotifications.length);
                bufferingThreadNotifications = false;
                emitTurnStarted(turn, replayedTurn.raw, replayedThreadId);
                turn.queue.push({
                  type: "turn.interrupted",
                  source: "codex.app-server",
                  thread_id: replayedThreadId,
                  turn_id: replayedTurn.id,
                  turn: normalizeAppServerTurn(replayedTurn.raw),
                  recovery_disposition: "terminal_replay_suppressed",
                  provider_terminal_status: replayedTurn.status,
                });
                settleTurn(turn);
                return;
              }
              bufferedThreadNotifications.splice(0, bufferedThreadNotifications.length);
              bufferingThreadNotifications = true;
              try {
                await bootstrapThread(input, null, replayedThreadId, replayedTurn.id);
              } finally {
                bufferingThreadNotifications = false;
                bufferedThreadNotifications.splice(0, bufferedThreadNotifications.length);
              }
              turn.threadId = currentThreadId;
              turn.turnId = undefined;
              turn.turnStartedEmitted = false;
              turn.queue.push({
                type: "thread.replay_forked",
                source: "codex.app-server",
                source_thread_id: replayedThreadId,
                excluded_turn_id: replayedTurn.id,
                thread_id: currentThreadId,
              });
            }
          }

          // Resume may emit an automatic goal turn before turn/start accepts
          // this input. Bind the response first, then filter buffered events.
          bufferingThreadNotifications = true;

          const requestTurnStart = async () => {
            turn.threadId = currentThreadId ?? input.resume;
            if (!turn.threadId) {
              throw new Error("Codex app-server did not initialize a thread");
            }
            // A turn whose model differs from the thread's (entering or leaving a
            // task with a model override) switches it here, without a relaunch.
            const turnModel = input.model ?? threadBaseModel;
            const switchesModel = turnModel !== appliedTurnModel;
            await sendRequest(
              "turn/start",
              {
                threadId: turn.threadId,
                clientUserMessageId: input.clientMessageId ?? null,
                input: [
                  {
                    type: "text",
                    text: input.prompt,
                    text_elements: [],
                  },
                ],
                cwd: null,
                approvalPolicy: restrictedCodexApprovalPolicy(input.heldBelowAgent, input.env, input.cwd),
                sandboxPolicy: toCodexSandboxPolicy(resolveCodexTurnSandbox(input.security, input.heldBelowAgent)),
                model: switchesModel ? turnModel : null,
                effort: input.effort ?? null,
                summary: null,
                personality: null,
                outputSchema: null,
                collaborationMode: null,
              },
              {
                onResponse: (response) => {
                  const responseTurn = asRecord(response.turn);
                  if (responseTurn) {
                    emitTurnStarted(turn, responseTurn, turn.threadId);
                  }
                },
              },
            );
            appliedTurnModel = turnModel;
            if (switchesModel && turnModel) {
              // Usage and cost are reported against the model the turn ran on.
              resolvedModel = turnModel;
            }
          };

          try {
            await requestTurnStart();
          } catch (error) {
            if (!turn.threadId || turn.turnId || !isCodexSubAgentDirectInputError(error)) {
              throw error;
            }

            const rejectedThreadId = turn.threadId;
            log.warn("codex resumed sub-agent thread rejected direct input; starting a fresh top-level thread", {
              rejectedThreadId,
            });
            await bootstrapThread(input, null);
            if (!currentThreadId || currentThreadId === rejectedThreadId) {
              throw new Error("Codex app-server did not initialize a fresh top-level thread", { cause: error });
            }
            turn.queue.push({
              type: "thread.resume_recovered",
              source: "codex.app-server",
              rejected_thread_id: rejectedThreadId,
              thread_id: currentThreadId,
            });
            await requestTurnStart();
          }
          bufferingThreadNotifications = false;
          flushBufferedThreadNotifications();
        } catch (error) {
          bufferingThreadNotifications = false;
          bufferedThreadNotifications.splice(0);
          if (error instanceof CodexAppServerRequestError) {
            const failedResult = { exitCode: 1, stderr: getStderr().slice(turn.stderrOffset) };
            turn.queue.push({
              type: "turn.failed",
              source: "codex.app-server",
              // Only the thread this turn started on: a failure before it has one names none (never an earlier turn's).
              thread_id: turn.threadId,
              turn_id: turn.turnId,
              ...error.failure,
              ...(error.method === "turn/start" && !turn.turnId && isCodexCapacityError(error.failure)
                ? { preExecutionRejected: true }
                : {}),
            });
            // A live process is not necessarily initialized: an RPC rejection
            // during initialize/thread bootstrap leaves ensureClient incomplete.
            // Do not release the next prompt until that transport is closed.
            const canReuseTransport = error.method === "turn/start" && Boolean(currentThreadId) && !bootstrapPromise;
            if (!canReuseTransport) {
              intentionalChildRestart = true;
              try {
                await close();
              } finally {
                intentionalChildRestart = false;
                settleTurn(turn, failedResult);
              }
            } else {
              settleTurn(turn, failedResult);
            }
            return;
          }
          settleTurn(turn, { exitCode: 1, stderr: getStderr().slice(turn.stderrOffset) }, { failQueue: error });
          if (child && !closed) {
            signalCodexTransportProcess(child, "SIGKILL");
          }
        }
      })();

      return {
        events: queue,
        result: turn.result,
        interrupt: async () => {
          if (turn.settled) {
            return;
          }
          turn.interruptRequested = true;
          if (turn.turnId) {
            await requestTurnInterrupt(turn);
          }
        },
        control: handleRuntimeControl,
      };
    },
    close,
  };
}

/** The turn failure for a session refused because its Bash gate is unverified: not retried. */
/** Typed code of a Codex session refused because Codex loaded an MCP server of its own. */
export const CODEX_MCP_ISOLATION_REFUSED = "RUNTIME_CODEX_MCP_ISOLATION";

function buildCodexMcpIsolationFailure(
  error: CodexMcpIsolationError,
  metadata: ReturnType<typeof buildCodexEventMetadata>,
) {
  return {
    // Reaches the session and the chat: the cause in Portuguese and the code,
    // never a local path (the full English message with paths is logged).
    error: codexMcpIsolationChatMessage(error),
    // Final in every case: the host restarts a turn only for a transport
    // failure, so a refusal never says it will be retried. A status check that
    // timed out says so, and the person sends the message again.
    recoverable: false,
    code: CODEX_MCP_ISOLATION_REFUSED,
    suggestedAction: codexMcpIsolationSuggestedAction(error),
    rawEvent: { type: "codex.mcp_isolation", reason: error.code, servers: error.servers, transient: error.transient },
    metadata,
  };
}

const CHAT_SERVER_NAME_LIMIT = 3;
const CHAT_SERVER_NAME_MAX_CHARS = 60;

/**
 * Server names come from Codex (a third-party plugin's server names): each is
 * cut, stripped of control and mention characters and quoted with
 * `JSON.stringify`, and at most three are named.
 */
export function quotedNames(names: readonly string[]): string {
  const shown = names
    .slice(0, CHAT_SERVER_NAME_LIMIT)
    .map((name) =>
      JSON.stringify(name.replace(/[\u0000-\u001f\u007f<>@!`]/g, "").slice(0, CHAT_SERVER_NAME_MAX_CHARS)),
    );
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} e outros ${rest}` : shown.join(", ");
}

/** The sentence for the session and the chat: no path, no value. */
export function codexMcpIsolationChatMessage(error: CodexMcpIsolationError): string {
  const names = error.servers.length > 0 ? ` ${quotedNames(error.servers)}` : "";
  switch (error.code) {
    case "server_active":
      return `A sessão do Codex foi parada por segurança: o Codex carregou por conta própria o servidor MCP${names}, que não passa pelo Ravi (${CODEX_MCP_ISOLATION_REFUSED}).`;
    case "mcp_tool_call":
      return `A sessão do Codex foi parada por segurança: o Codex chamou uma ferramenta do servidor MCP${names}, que não passa pelo Ravi (${CODEX_MCP_ISOLATION_REFUSED}).`;
    case "key_not_overridable":
      return `A sessão do Codex não foi iniciada: a configuração do Codex tem o servidor MCP ou plugin${names}, que o Ravi não consegue desligar na partida (${CODEX_MCP_ISOLATION_REFUSED}).`;
    case "config_unreadable":
      return `A sessão do Codex não foi iniciada: o Ravi não conseguiu ler um arquivo de configuração ou de plugin do Codex para desligar os servidores MCP dele (${CODEX_MCP_ISOLATION_REFUSED}).`;
    case "status_failed":
      return error.transient
        ? `O Codex não respondeu a tempo quais servidores MCP carregou, então a sessão foi parada por segurança; envie a mensagem de novo para tentar outra vez (${CODEX_MCP_ISOLATION_REFUSED}).`
        : `A sessão do Codex foi parada por segurança: o Codex não informou quais servidores MCP carregou (${CODEX_MCP_ISOLATION_REFUSED}).`;
  }
}

function codexMcpIsolationSuggestedAction(error: CodexMcpIsolationError): string {
  switch (error.code) {
    case "status_failed":
      return error.transient
        ? "Envie a mensagem de novo; se repetir, o operador confere se o Codex está respondendo (ravi daemon logs) e atualiza o Codex (codex --version)."
        : "O operador atualiza o Codex (codex --version) e inicia a sessão de novo.";
    case "config_unreadable":
      return "O operador corrige ou remove o arquivo do Codex citado no log do daemon (ravi daemon logs) e inicia a sessão de novo.";
    default:
      return "O operador desliga esse servidor ou plugin na configuração do Codex (ou desinstala o plugin) e, se o agente precisar dele, registra o servidor com `ravi mcp import`; depois inicia a sessão de novo.";
  }
}

function buildCodexGateRefusalFailure(
  error: CodexBashGateUnverifiedError,
  metadata: ReturnType<typeof buildCodexEventMetadata>,
) {
  return {
    error: CODEX_BASH_GATE_UNVERIFIED_MESSAGE,
    recoverable: false,
    rawEvent: { type: "codex.bash_gate_unverified", reason: error.reason },
    metadata,
  };
}

/**
 * Codex reads AGENTS.md from the working directory on its own. A clean-context
 * session turns that discovery off (`project_doc_max_bytes=0`), so the file the
 * runtime prompt left out does not come back through Codex.
 */
export function buildCodexWorkspaceInstructionArgs(mode: "load" | "skip" | undefined): string[] {
  return mode === "skip" ? ["-c", "project_doc_max_bytes=0"] : [];
}

function buildCodexAppServerBaseArgs(humanBridge = false, mcpIsolationArgs: readonly string[] = []): string[] {
  return [
    // Codex's own MCP servers and apps are off: registered servers reach Codex
    // only through `ravi mcp tools|call` (spec "MCP Isolation").
    ...mcpIsolationArgs,
    "-c",
    // The bridge profile already runs on `features.hooks`; ordinary sessions send it
    // too and keep the legacy `features.codex_hooks` key. Neither is trusted on its
    // own: bootstrap confirms the gate through hooks/list (codex-hook-guard.ts).
    ...(humanBridge ? ["features.hooks=true"] : ["features.hooks=true", "-c", "features.codex_hooks=true"]),
    "-c",
    "shell_environment_policy.inherit=all",
    "-c",
    "shell_environment_policy.ignore_default_excludes=true",
    "-c",
    `shell_environment_policy.include_only=${JSON.stringify(CODEX_SHELL_ENV_INCLUDE_ONLY)}`,
  ];
}

function _createCodexCliTransport(options: { command?: string } = {}): CodexCliTransport {
  const command = options.command ?? "codex";

  return {
    startTurn(input) {
      const args = buildExecArgs(
        input.resume,
        input.model,
        toCodexRuntimeEffort(input.effort),
        input.heldBelowAgent ? RESTRICTED_CODEX_THREAD_SECURITY : input.security,
      );
      const child = spawnProviderProcess("codex", command, args, {
        cwd: input.cwd,
        detached: true,
        env: input.env,
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;

      const queue = createAsyncQueue<CodexCliEvent>();
      let stderr = "";
      let closed = false;
      let forcedKillTimer: ReturnType<typeof setTimeout> | null = null;

      const result = new Promise<CodexCliTurnResult>((resolve, reject) => {
        child.on("error", (error) => {
          queue.fail(error);
          reject(error);
        });

        child.on("close", (exitCode, signal) => {
          closed = true;
          if (forcedKillTimer) {
            clearTimeout(forcedKillTimer);
            forcedKillTimer = null;
          }
          queue.end();
          resolve({
            exitCode,
            signal,
            stderr,
          });
        });
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });

      child.stdout.setEncoding("utf8");
      const stdoutLines = createInterface({ input: child.stdout });
      stdoutLines.on("line", (line) => {
        const value = line.trim();
        if (!value) {
          return;
        }

        try {
          const parsed = JSON.parse(value);
          if (!parsed || typeof parsed !== "object" || typeof parsed.type !== "string") {
            throw new Error(`Invalid Codex JSON event: ${value}`);
          }
          queue.push(parsed as CodexCliEvent);
        } catch (error) {
          queue.fail(error);
        }
      });

      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE") {
          queue.fail(error);
        }
      });
      child.stdin.end(composePrompt(input.prompt, input.systemPromptAppend));

      return {
        events: queue,
        result,
        interrupt: async () => {
          if (closed) {
            return;
          }

          signalCodexTransportProcess(child, "SIGINT");
          forcedKillTimer = setTimeout(() => {
            if (!closed) {
              signalCodexTransportProcess(child, "SIGKILL");
            }
          }, INTERRUPT_GRACE_MS);
          forcedKillTimer.unref?.();
        },
      };
    },
  };
}

/**
 * `codex exec` arguments. A restricted agent (contract §13.10) gets the
 * read-only sandbox and the native tool switches instead of the bypass flag.
 */
export function buildCodexExecArgs(
  resume: string | undefined,
  model?: string,
  effort?: string,
  agentId?: string,
): string[] {
  return buildExecArgs(resume, model, effort, resolveCodexThreadSecurity(agentId));
}

function buildExecArgs(
  resume: string | undefined,
  model?: string,
  effort?: string,
  security: CodexThreadSecurity = UNRESTRICTED_CODEX_THREAD_SECURITY,
): string[] {
  const args = resume ? ["exec", "resume"] : ["exec"];

  args.push("--json", "--skip-git-repo-check");
  if (security.restricted) {
    // `-c` overrides apply to `exec` and `exec resume` alike.
    args.push("-c", `sandbox_mode=${JSON.stringify(security.sandbox)}`);
    for (const [key, value] of Object.entries(security.config)) {
      args.push("-c", `${key}=${JSON.stringify(value)}`);
    }
  } else {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  }

  if (model) {
    args.push("--model", model);
  }
  if (effort) {
    args.push("-c", `model_reasoning_effort=${JSON.stringify(effort)}`);
  }

  if (resume) {
    args.push(resume);
  }

  args.push("-");

  return args;
}

function composePrompt(promptText: string, systemPromptAppend: string): string {
  const systemInstructions = systemPromptAppend.trim();
  if (!systemInstructions) {
    return promptText;
  }

  return [
    "Additional system instructions. Follow them exactly.",
    systemInstructions,
    "",
    "User request:",
    promptText,
  ].join("\n");
}

export async function buildCodexSystemPromptAppend(
  cwd: string,
  runtimeSystemPromptAppend: string,
  syncedSkillNames: string[],
  workspaceInstructionsMode: "load" | "skip" = "load",
): Promise<string> {
  const sections = [buildCodexSkillCatalogInstruction(syncedSkillNames)];
  let runtimeInstructions = runtimeSystemPromptAppend.trim();
  // A clean-context session must not get back here what the runtime prompt left out on purpose.
  const skipWorkspace = workspaceInstructionsMode === "skip";
  const workspaceInstructions =
    skipWorkspace || runtimePromptIncludesWorkspaceInstructions(runtimeInstructions)
      ? null
      : await loadWorkspaceInstructions(cwd);
  const raviRulesSection =
    skipWorkspace || runtimePromptIncludesRaviRules(runtimeInstructions)
      ? null
      : await buildRaviRulesPromptSection(cwd);
  if (workspaceInstructions) {
    sections.push(
      [
        `Workspace instructions loaded from ${workspaceInstructions.path}. Treat them as authoritative for this workspace.`,
        `Resolve relative file references from ${cwd}/.`,
        "",
        workspaceInstructions.content,
      ].join("\n"),
    );
  }

  if (raviRulesSection) {
    const raviRulesInstructions = `## ${raviRulesSection.title}\n\n${raviRulesSection.content}`;
    if (runtimeInstructions) {
      runtimeInstructions = insertRaviRulesIntoRuntimeInstructions(runtimeInstructions, raviRulesInstructions);
    } else {
      sections.push(raviRulesInstructions);
    }
  }

  if (runtimeInstructions) {
    sections.push(runtimeInstructions);
  }

  return sections.join("\n\n");
}

function runtimePromptIncludesWorkspaceInstructions(runtimeSystemPromptAppend: string): boolean {
  return /^## Workspace Instructions$/m.test(runtimeSystemPromptAppend);
}

function runtimePromptIncludesRaviRules(runtimeSystemPromptAppend: string): boolean {
  return /^## Ravi Rules$/m.test(runtimeSystemPromptAppend);
}

function insertRaviRulesIntoRuntimeInstructions(runtimeInstructions: string, raviRulesInstructions: string): string {
  const workspaceSectionEnd = findMarkdownSectionEnd(runtimeInstructions, "Workspace Instructions");
  if (workspaceSectionEnd !== null) {
    return insertMarkdownBlock(runtimeInstructions, workspaceSectionEnd, raviRulesInstructions);
  }

  const agentSectionStart = findMarkdownSectionStart(runtimeInstructions, "Agent Instructions");
  if (agentSectionStart !== null) {
    return insertMarkdownBlock(runtimeInstructions, agentSectionStart, raviRulesInstructions);
  }

  return `${raviRulesInstructions}\n\n${runtimeInstructions}`;
}

function findMarkdownSectionStart(markdown: string, title: string): number | null {
  const pattern = new RegExp(`^## ${escapeRegExp(title)}$`, "m");
  const match = pattern.exec(markdown);
  return match ? match.index : null;
}

function findMarkdownSectionEnd(markdown: string, title: string): number | null {
  const sectionStart = findMarkdownSectionStart(markdown, title);
  if (sectionStart === null) {
    return null;
  }

  const nextSectionPattern = /^## .+$/gm;
  nextSectionPattern.lastIndex = sectionStart + `## ${title}`.length;
  const nextSectionMatch = nextSectionPattern.exec(markdown);
  return nextSectionMatch ? nextSectionMatch.index : markdown.length;
}

function insertMarkdownBlock(markdown: string, index: number, block: string): string {
  return `${markdown.slice(0, index).trimEnd()}\n\n${block}\n\n${markdown.slice(index).trimStart()}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildCodexSkillCatalogInstruction(syncedSkillNames: string[]): string {
  if (syncedSkillNames.length === 0) {
    return CODEX_SKILL_DISCOVERY_NOTE;
  }

  const catalog = syncedSkillNames.map((name) => `- ${name}`).join("\n");
  return [
    CODEX_SKILL_DISCOVERY_NOTE,
    "",
    "Ravi synchronized these Codex skills for this session:",
    catalog,
    "",
    "If the user asks what skills are available, answer from this list. When a task matches one of these skills, inspect the corresponding SKILL.md file and follow it.",
  ].join("\n");
}

async function loadWorkspaceInstructions(cwd: string): Promise<{ path: string; content: string } | null> {
  return loadAgentWorkspaceInstructions(cwd);
}

function createAsyncQueue<T>(): AsyncQueue<T> {
  const values: T[] = [];
  const waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  let ended = false;
  let failure: unknown;

  return {
    push(value) {
      if (ended || failure) {
        return;
      }
      const waiter = waiters.shift();
      if (waiter) {
        waiter.resolve({ value, done: false });
        return;
      }
      values.push(value);
    },
    end() {
      if (ended || failure) {
        return;
      }
      ended = true;
      while (waiters.length > 0) {
        waiters.shift()!.resolve({ value: undefined as T, done: true });
      }
    },
    fail(error) {
      if (ended || failure) {
        return;
      }
      failure = error;
      while (waiters.length > 0) {
        waiters.shift()!.reject(error);
      }
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (values.length > 0) {
            return Promise.resolve({ value: values.shift()!, done: false });
          }
          if (failure) {
            return Promise.reject(failure);
          }
          if (ended) {
            return Promise.resolve({ value: undefined as T, done: true });
          }
          return new Promise<IteratorResult<T>>((resolve, reject) => {
            waiters.push({ resolve, reject });
          });
        },
      };
    },
  };
}

function resolveCodexModelArg(model: string, fallbackModel: string): string | undefined {
  const value = model?.trim();
  if (!value) {
    return normalizeDefaultCodexModel(fallbackModel);
  }

  const lower = value.toLowerCase();
  if (lower.startsWith("claude") || lower === "sonnet" || lower === "haiku" || lower === "opus") {
    return normalizeDefaultCodexModel(fallbackModel);
  }

  if (fallbackModel.trim() && lower === fallbackModel.trim().toLowerCase()) {
    return normalizeDefaultCodexModel(fallbackModel);
  }

  if (lower === "gpt-5") {
    return undefined;
  }

  return value;
}

function resolveCodexExecutionModel(model: string, fallbackModel: string): string | null {
  const resolved = resolveCodexModelArg(model, fallbackModel);
  if (resolved) {
    return resolved;
  }

  const value = fallbackModel.trim();
  if (!value || value.toLowerCase() === DEFAULT_CODEX_MODEL) {
    return null;
  }

  return value;
}

function normalizeDefaultCodexModel(fallbackModel: string): string | undefined {
  const value = fallbackModel.trim();
  if (!value || value.toLowerCase() === DEFAULT_CODEX_MODEL) {
    return undefined;
  }
  return value;
}

function resolveCodexResumeId(
  resumeSession: RuntimeSessionState | undefined,
  legacyResumeId: string | undefined,
  cwd: string,
): string | undefined {
  const params = asRecord(resumeSession?.params);
  const sessionId = firstString(params?.sessionId) ?? legacyResumeId;
  if (!sessionId) {
    return undefined;
  }

  const storedCwd = firstString(params?.cwd);
  if (storedCwd && storedCwd !== cwd) {
    return undefined;
  }

  return sessionId;
}

function buildCodexSessionState(
  sessionId: string | undefined,
  cwd: string,
  skillVisibility: RuntimeSkillVisibilitySnapshot,
  codexHome?: string,
): RuntimeSessionState | undefined {
  if (!sessionId) {
    return undefined;
  }

  return {
    params: {
      sessionId,
      cwd,
      skillVisibility,
      ...(codexHome ? { codexHome } : {}),
    },
    displayId: sessionId,
  };
}

function buildCodexExecutionMetadata(
  input: RuntimeStartRequest,
  defaultModel: string,
  actualModel?: string,
  actualProvider?: string,
): RuntimeExecutionMetadata {
  return {
    provider: actualProvider ?? "openai",
    model: actualModel ?? resolveCodexExecutionModel(input.model, defaultModel),
    billingType: resolveCodexBillingType(input.env ?? process.env),
  };
}

function resolveCodexBillingType(env: NodeJS.ProcessEnv): RuntimeBillingType {
  const apiKey = env.OPENAI_API_KEY;
  return typeof apiKey === "string" && apiKey.trim().length > 0 ? "api" : "subscription";
}

function extractPromptText(message: RuntimePromptMessage): string | null {
  const content = message.message.content;
  const value = content.trim();
  return value.length > 0 ? value : null;
}

function mapCliUsage(usage: unknown): RuntimeUsage {
  const value = (usage ?? {}) as CodexCliUsage;
  const inputTokens = toNumber(value.input_tokens);
  const cacheReadTokens = toNumber(value.cached_input_tokens);
  return {
    // Codex reports cached input as a subset of input_tokens. RuntimeUsage
    // keeps them disjoint (Claude semantics), so only uncached input counts here.
    inputTokens: Math.max(0, inputTokens - cacheReadTokens),
    outputTokens: toNumber(value.output_tokens),
    cacheReadTokens,
    cacheCreationTokens: 0,
  };
}

function mapStatusFromCliEvent(type: string): RuntimeStatus | null {
  if (type === "thread.compaction.started") {
    return "compacting";
  }
  if (type === "turn.started") {
    return "thinking";
  }
  if (
    type === "thread.compacted" ||
    type === "turn.completed" ||
    type === "turn.failed" ||
    type === "turn.interrupted"
  ) {
    return "idle";
  }
  return null;
}

function buildCodexEventMetadata(
  event: Record<string, unknown>,
  fallback: { threadId?: string; turnId?: string } = {},
): RuntimeEventMetadata {
  const thread =
    extractRuntimeThreadMetadata(event) ??
    (fallback.threadId
      ? {
          id: fallback.threadId,
        }
      : undefined);
  const turn =
    extractRuntimeTurnMetadata(event) ??
    (fallback.turnId
      ? {
          id: fallback.turnId,
        }
      : undefined);
  const item = extractRuntimeItemMetadata(event.item) ?? extractRuntimeItemMetadata(event);

  return {
    provider: "codex",
    source: firstString(event.source) ?? "codex",
    nativeEvent: firstString(event.native_event, event.nativeEvent, event.type),
    ...(thread ? { thread } : {}),
    ...(turn ? { turn } : {}),
    ...(item ? { item } : {}),
  };
}

function extractRuntimeThreadMetadata(event: Record<string, unknown> | null): RuntimeThreadMetadata | undefined {
  if (!event) {
    return undefined;
  }

  const thread = asRecord(event.thread);
  const id = firstString(event.thread_id, event.threadId, thread?.id);
  const title = firstString(thread?.title, event.thread_title, event.threadTitle);
  if (!id && !title) {
    return undefined;
  }

  return {
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
  };
}

function extractRuntimeTurnMetadata(event: Record<string, unknown> | null): RuntimeTurnMetadata | undefined {
  if (!event) {
    return undefined;
  }

  const turn = asRecord(event.turn);
  const id = firstString(event.turn_id, event.turnId, turn?.id);
  const status = firstString(event.turn_status, event.turnStatus, turn?.status);
  if (!id && !status) {
    return undefined;
  }

  return {
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
  };
}

function extractRuntimeItemMetadata(item: unknown): RuntimeItemMetadata | undefined {
  const record = asRecord(item);
  if (!record) {
    return undefined;
  }

  const nested = asRecord(record.item);
  const source = nested ?? record;
  const id = firstString(record.item_id, record.itemId, source.id);
  const type = nested || (!record.item_id && !record.itemId) ? firstString(source.type) : undefined;
  const status = firstString(source.status);
  const phase = firstString(source.phase);
  const parentId = firstString(
    source.parent_id,
    source.parentId,
    source.parent_item_id,
    source.parentItemId,
    record.parent_item_id,
    record.parentItemId,
  );

  if (!id && !type && !status && !parentId && !phase) {
    return undefined;
  }

  return {
    ...(id ? { id } : {}),
    ...(type ? { type } : {}),
    ...(status ? { status } : {}),
    ...(parentId ? { parentId } : {}),
    ...(phase ? { phase } : {}),
  };
}

function extractAssistantText(item: unknown): string {
  const record = asRecord(item);
  if (!record || record.type !== "agent_message") {
    return "";
  }

  return typeof record.text === "string" ? record.text : "";
}

function extractCliToolStarted(item: unknown): RuntimeToolUse | null {
  const record = asRecord(item);
  if (!record || typeof record.type !== "string" || isNonToolItemType(record.type)) {
    return null;
  }

  const status = typeof record.status === "string" ? record.status : undefined;
  if (status && status !== "in_progress") {
    return null;
  }

  const toolName =
    record.type === "dynamic_tool_call" ? dynamicToolDisplayName(record) : normalizeCliToolName(record.type);
  const toolUseId = firstString(record.id);
  if (!toolUseId) {
    return null;
  }

  return {
    id: toolUseId,
    name: toolName,
    input: extractCliToolInput(record),
  };
}

function extractCliToolCompleted(item: unknown): ToolCompletedEvent | null {
  const record = asRecord(item);
  if (!record || typeof record.type !== "string" || isNonToolItemType(record.type)) {
    return null;
  }

  const toolUseId = firstString(record.id);
  const toolName =
    record.type === "dynamic_tool_call" ? dynamicToolDisplayName(record) : normalizeCliToolName(record.type);
  const status = typeof record.status === "string" ? record.status : "completed";

  const result: ToolCompletedEvent = {
    toolUseId,
    toolName,
    content: extractCliToolOutput(record),
    isError: status === "failed",
  };

  if (!hasExplicitStart(record)) {
    result.syntheticStart = {
      id: toolUseId ?? `${toolName}-unknown`,
      name: toolName,
      input: extractCliToolInput(record),
    };
  }

  return result;
}

function hasExplicitStart(item: Record<string, unknown>): boolean {
  const type = typeof item.type === "string" ? item.type : "";
  return type === "command_execution";
}

function isNonToolItemType(type: string): boolean {
  return type === "agent_message" || type === "user_message" || type === "reasoning" || type === "context_compaction";
}

function normalizeCliToolName(type: string): string {
  if (type === "command_execution") {
    return "shell";
  }
  return type;
}

function dynamicToolDisplayName(item: Record<string, unknown>): string {
  const wrapperName = firstString(item.tool) ?? "dynamic_tool_call";
  if (wrapperName !== "tools_invoke") {
    return wrapperName;
  }
  const input = asRecord(item.arguments);
  return firstString(input?.name) ?? wrapperName;
}

function extractCliToolInput(item: Record<string, unknown>): unknown {
  if (item.type === "dynamic_tool_call") {
    return item.arguments;
  }
  if (typeof item.command === "string") {
    return { command: item.command };
  }
  if (Array.isArray(item.changes)) {
    return { changes: item.changes };
  }
  return undefined;
}

function extractCliToolOutput(item: Record<string, unknown>): unknown {
  if (item.type === "dynamic_tool_call") {
    return item.content_items;
  }
  if (typeof item.aggregated_output === "string") {
    return item.aggregated_output;
  }
  if (Array.isArray(item.changes)) {
    return item.changes;
  }
  return item;
}

function extractCliFailureMessage(event: Record<string, unknown>): string | undefined {
  const error = asRecord(event.error);
  if (error && typeof error.message === "string" && error.message.trim().length > 0) {
    return error.message;
  }
  return undefined;
}

function extractCliErrorMessage(event: Record<string, unknown>): string | undefined {
  if (typeof event.message === "string" && event.message.trim().length > 0) {
    return event.message;
  }
  return undefined;
}

function normalizeAppServerThread(value: unknown): RuntimeThreadMetadata | undefined {
  const thread = asRecord(value);
  if (!thread) {
    return undefined;
  }

  const id = firstString(thread.id);
  const title = firstString(thread.title);
  if (!id && !title) {
    return undefined;
  }

  return {
    ...(id ? { id } : {}),
    ...(title ? { title } : {}),
  };
}

function normalizeAppServerTurn(value: unknown): RuntimeTurnMetadata | undefined {
  const turn = asRecord(value);
  if (!turn) {
    return undefined;
  }

  const id = firstString(turn.id);
  const status = normalizeAppServerStatus(turn.status);
  if (!id && !status) {
    return undefined;
  }

  return {
    ...(id ? { id } : {}),
    ...(status ? { status } : {}),
  };
}

interface CodexReplayedTurn {
  id: string;
  status: string;
  raw: Record<string, unknown>;
}

function findCodexReplayedTurn(
  threadResponse: Record<string, unknown> | null,
  input: Pick<CodexCliTurnRequest, "clientMessageId" | "prompt" | "replay">,
): CodexReplayedTurn | null {
  if (!input.replay || !threadResponse) {
    return null;
  }

  const thread = asRecord(threadResponse.thread);
  const turns = Array.isArray(thread?.turns)
    ? thread.turns.filter((value): value is Record<string, unknown> => Boolean(asRecord(value)))
    : [];
  const toReplayTurn = (turn: Record<string, unknown> | undefined): CodexReplayedTurn | null => {
    const id = firstString(turn?.id);
    const status = firstString(turn?.status);
    return turn && id && status ? { id, status, raw: turn } : null;
  };

  if (input.clientMessageId) {
    for (let index = turns.length - 1; index >= 0; index -= 1) {
      const turn = turns[index];
      if (turn && readCodexTurnClientMessageId(turn) === input.clientMessageId) {
        return toReplayTurn(turn);
      }
    }
  }

  // Compatibility for a turn accepted before Ravi started sending a client id.
  // Limit this to the newest turn and an exact prompt match so a legitimate
  // repeated user message cannot reconcile against an older completion.
  const latest = turns.at(-1);
  if (latest && !readCodexTurnClientMessageId(latest) && readCodexTurnPrompt(latest) === input.prompt.trim()) {
    return toReplayTurn(latest);
  }

  return null;
}

function readCodexTurnClientMessageId(turn: Record<string, unknown>): string | undefined {
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    const record = asRecord(item);
    if (record?.type === "userMessage" || record?.type === "user_message") {
      return firstString(record.clientId, record.client_id);
    }
  }
  return undefined;
}

function readCodexTurnPrompt(turn: Record<string, unknown>): string | undefined {
  for (const item of Array.isArray(turn.items) ? turn.items : []) {
    const record = asRecord(item);
    if (record?.type !== "userMessage" && record?.type !== "user_message") {
      continue;
    }
    const text = (Array.isArray(record.content) ? record.content : [])
      .map((content) => firstString(asRecord(content)?.text))
      .filter((value): value is string => Boolean(value))
      .join("\n");
    if (text) {
      return text.trim();
    }
  }
  return undefined;
}

function normalizeAppServerItem(value: unknown): Record<string, unknown> | null {
  const item = asRecord(value);
  if (!item || typeof item.type !== "string") {
    return null;
  }

  const base = {
    id: item.id,
    status: normalizeAppServerStatus(item.status),
    parent_id: firstString(item.parentItemId, item.parentId, item.parent_item_id),
    title: item.title,
    phase: item.phase,
  };

  switch (item.type) {
    case "agentMessage":
      return {
        ...base,
        type: "agent_message",
        text: item.text,
      };
    case "commandExecution":
      return {
        ...base,
        type: "command_execution",
        command: item.command,
        aggregated_output: item.aggregatedOutput,
        exit_code: item.exitCode,
        process_id: item.processId,
        cwd: item.cwd,
      };
    case "fileChange":
      return {
        ...base,
        type: "file_change",
        changes: item.changes,
        diff: item.diff,
        path: item.path,
      };
    case "dynamicToolCall":
    case "dynamic_tool_call":
      return {
        ...base,
        type: "dynamic_tool_call",
        tool: item.tool,
        arguments: item.arguments,
        success: item.success,
        content_items: item.contentItems ?? item.content_items,
        duration_ms: item.durationMs ?? item.duration_ms,
      };
    case "reasoning":
      return {
        ...base,
        type: "reasoning",
        text: item.text,
        summary: item.summary,
      };
    case "contextCompaction":
    case "context_compaction":
      return {
        ...base,
        type: "context_compaction",
      };
    case "userMessage":
      return {
        ...base,
        type: "user_message",
        content: item.content,
      };
    default:
      return {
        ...item,
        ...base,
        type: item.type,
        status: normalizeAppServerStatus(item.status),
      };
  }
}

function applyPendingDynamicToolResult(
  item: Record<string, unknown> | null,
  pendingResults: Map<string, PendingDynamicToolResult>,
): Record<string, unknown> | null {
  if (!item || item.type !== "dynamic_tool_call") {
    return item;
  }

  const itemId = firstString(item.id);
  if (!itemId) {
    return item;
  }

  const result = pendingResults.get(itemId);
  if (!result) {
    return item;
  }

  pendingResults.delete(itemId);
  return {
    ...item,
    status: result.success ? (firstString(item.status) ?? "completed") : "failed",
    success: result.success,
    content_items: result.contentItems,
  };
}

function normalizeAppServerStatus(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0) {
    return undefined;
  }

  if (value === "inProgress") {
    return "in_progress";
  }

  return value.replace(/[A-Z]/g, (char) => `_${char.toLowerCase()}`);
}

function isCodexApprovalRequestMethod(method: string): boolean {
  return (
    method === "item/commandExecution/requestApproval" ||
    method === "execCommandApproval" ||
    method === "item/fileChange/requestApproval" ||
    method === "applyPatchApproval" ||
    method === "item/permissions/requestApproval" ||
    method === "item/tool/requestUserInput"
  );
}

/**
 * The Ravi native tools of the turn being started (spec runtime/native-tools).
 * A list that cannot be read advertises no tool: the turn goes on without them.
 */
export function readCodexTurnDynamicTools(
  input: Pick<RuntimeStartRequest, "dynamicTools" | "listDynamicTools">,
): RuntimeDynamicToolSpec[] {
  // Only the native set ever reaches Codex, whatever the caller lists (spec runtime/native-tools).
  if (!input.listDynamicTools) return filterNativeDynamicTools(input.dynamicTools ?? []);
  try {
    return filterNativeDynamicTools(input.listDynamicTools());
  } catch (error) {
    log.warn("codex native tool list failed; the turn advertises none", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return [];
  }
}

/**
 * The result the model gets for a dynamic tool call that threw: the same
 * sentence Claude's `ravi` server answers, never the error's own text.
 */
export function codexDynamicToolErrorResult(toolName: string, error: unknown): RuntimeDynamicToolCallResult {
  log.warn("codex dynamic tool call failed", {
    toolName,
    errorType: error instanceof Error ? error.name : typeof error,
  });
  return { success: false, contentItems: [{ type: "inputText", text: nativeToolErrorText(toolName, error) }] };
}

/**
 * Whether a held turn's command may leave the sandbox at all: only a turn that
 * has the shell (spec `apps/manifest`). A turn without shell, or one whose
 * context cannot be read, is refused before any exception is considered.
 */
export function heldCodexEscalationShellDenial(context: ContextRecord | null | undefined): string | undefined {
  if (!context) return "This held turn's context cannot be read, so nothing may leave its sandbox.";
  return confinedShellDenial({ can: contextCan(context) });
}

/** The tools a Codex thread is opened with, or null when the turn has none. */
export function codexThreadDynamicTools(
  tools: readonly RuntimeDynamicToolSpec[] | undefined,
): RuntimeDynamicToolSpec[] | null {
  if (!tools || tools.length === 0) return null;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.deferLoading ? { deferLoading: true } : {}),
  }));
}

/** The names of a tool list, sorted: the thread is reopened when they change. */
export function codexDynamicToolsSignature(tools: readonly RuntimeDynamicToolSpec[] | undefined): string {
  return JSON.stringify((tools ?? []).map((tool) => tool.name).sort());
}

/**
 * Stands for the tools of a forked thread. `thread/fork` declares no tool list, so the
 * forked thread's tools are not known; no list's signature equals this one, and the
 * next turn reopens the thread with its own declared list.
 */
export const CODEX_FORKED_THREAD_TOOLS_SIGNATURE = "fork:tools-not-declared";

/** The signature recorded when a thread opens: its declared list, or the fork's unknown one. */
export function codexThreadOpenedToolsSignature(
  tools: readonly RuntimeDynamicToolSpec[] | undefined,
  forked: boolean,
): string {
  return forked ? CODEX_FORKED_THREAD_TOOLS_SIGNATURE : codexDynamicToolsSignature(tools);
}

function buildRuntimeDynamicToolCallRequest(
  params: Record<string, unknown>,
  turn: AppServerApprovalTurn | null,
  currentThreadId: string | undefined,
): RuntimeDynamicToolCallRequest {
  const toolName = firstString(params.tool, params.toolName, params.name) ?? "unknown";
  const callId = firstString(params.callId, params.call_id, params.id);
  const threadId = firstString(params.threadId, params.thread_id, turn?.threadId, currentThreadId);
  const turnId = firstString(params.turnId, params.turn_id, turn?.turnId);
  const args = params.arguments ?? params.input ?? params.args ?? {};
  const item = buildDynamicToolCallItem({
    callId,
    toolName,
    args,
    status: "in_progress",
    parentId: turnId,
  });
  const metadata = buildCodexEventMetadata(
    {
      type: "item/tool/call",
      source: "codex.app-server",
      thread_id: threadId,
      turn_id: turnId,
      item,
    },
    { threadId, turnId },
  );

  return {
    toolName,
    ...(callId ? { callId } : {}),
    arguments: args,
    rawRequest: params,
    metadata,
  };
}

function buildDynamicToolTraceEvent(
  type: "item.started" | "item.completed",
  request: RuntimeDynamicToolCallRequest,
  result?: { success: boolean; contentItems: RuntimeDynamicToolCallContentItem[] },
): CodexCliEvent {
  const status = type === "item.started" ? "in_progress" : result?.success ? "completed" : "failed";
  return {
    type,
    source: "codex.app-server",
    ...(request.metadata?.thread?.id ? { thread_id: request.metadata.thread.id } : {}),
    ...(request.metadata?.turn?.id ? { turn_id: request.metadata.turn.id } : {}),
    item: buildDynamicToolCallItem({
      callId: request.callId,
      toolName: request.toolName,
      args: request.arguments,
      status,
      parentId: request.metadata?.turn?.id,
      result,
    }),
  };
}

function buildDynamicToolCallItem(input: {
  callId?: string;
  toolName: string;
  args: unknown;
  status: string;
  parentId?: string;
  result?: { success: boolean; contentItems: RuntimeDynamicToolCallContentItem[] };
}): Record<string, unknown> {
  return {
    id: input.callId ?? `${input.toolName}-unknown`,
    type: "dynamic_tool_call",
    status: input.status,
    parent_id: input.parentId,
    tool: input.toolName,
    arguments: input.args,
    ...(input.result
      ? {
          success: input.result.success,
          content_items: input.result.contentItems,
        }
      : {}),
  };
}

function buildCodexDynamicToolCallResponse(result: RuntimeDynamicToolCallResult): {
  success: boolean;
  contentItems: RuntimeDynamicToolCallContentItem[];
} {
  const contentItems = normalizeDynamicToolCallContentItems(result.contentItems, result.reason);
  // Codex CLI 0.125.0 accepts `success: false` by schema, but the app-server
  // does not reliably resume the turn after a failed dynamic tool response.
  // Keep Ravi's own semantic status on the native item/completed event, and
  // deliver the failure text as a successful protocol response so the model can
  // read it and continue or retry.
  return { success: true, contentItems };
}

function normalizeDynamicToolCallContentItems(
  contentItems: RuntimeDynamicToolCallContentItem[] | undefined,
  fallbackText?: string,
): RuntimeDynamicToolCallContentItem[] {
  const normalized =
    contentItems?.filter((item): item is RuntimeDynamicToolCallContentItem => {
      if (item?.type === "inputText") {
        return typeof item.text === "string";
      }
      if (item?.type === "inputImage") {
        return typeof item.imageUrl === "string";
      }
      return false;
    }) ?? [];

  if (normalized.length > 0) {
    return normalized;
  }

  return [{ type: "inputText", text: fallbackText ?? "(no output)" }];
}

function buildRuntimeApprovalRequest(
  method: string,
  params: Record<string, unknown>,
  turn: AppServerApprovalTurn | null,
  currentThreadId: string | undefined,
): RuntimeApprovalRequest {
  const item = normalizeAppServerItem(params.item) ?? asRecord(params.item) ?? undefined;
  const threadId = firstString(params.threadId, params.thread_id, turn?.threadId, currentThreadId);
  const turnId = firstString(params.turnId, params.turn_id, turn?.turnId);
  const metadataEvent = {
    type: method,
    source: "codex.app-server",
    thread_id: threadId,
    turn_id: turnId,
    ...(item ? { item } : {}),
  };
  const metadata = buildCodexEventMetadata(metadataEvent, {
    threadId,
    turnId,
  });

  if (method === "item/commandExecution/requestApproval" || method === "execCommandApproval") {
    const command = extractApprovalCommand(params);
    return {
      kind: "command_execution",
      method,
      toolName: "Bash",
      input: {
        ...(command ? { command } : {}),
        ...(item ? { item } : {}),
      },
      rawRequest: params,
      metadata,
    };
  }

  if (method === "item/fileChange/requestApproval" || method === "applyPatchApproval") {
    const input = extractFileChangeApprovalInput(params, item);
    return {
      kind: "file_change",
      method,
      toolName: inferFileChangeToolName(input),
      input,
      rawRequest: params,
      metadata,
    };
  }

  if (method === "item/tool/requestUserInput") {
    return {
      kind: "user_input",
      method,
      toolName: "AskUserQuestion",
      input: {
        questions: extractApprovalQuestions(params),
        ...(item ? { item } : {}),
      },
      rawRequest: params,
      metadata,
    };
  }

  return {
    kind: "permission",
    method,
    input: {
      permissions: extractRequestedPermissions(params),
      ...(item ? { item } : {}),
    },
    rawRequest: params,
    metadata,
  };
}

function buildApprovalTraceEvent(
  type: "approval.requested" | "approval.resolved",
  request: RuntimeApprovalRequest,
  result?: RuntimeApprovalResult,
): CodexCliEvent {
  const approval: RuntimeApprovalEvent = {
    kind: request.kind,
    ...(request.method ? { method: request.method } : {}),
    ...(request.toolName ? { toolName: request.toolName } : {}),
    ...(result ? { approved: result.approved } : {}),
    ...(typeof result?.inherited === "boolean" ? { inherited: result.inherited } : {}),
    ...(result?.reason ? { reason: result.reason } : {}),
  };

  return {
    type,
    source: "codex.app-server",
    ...(request.metadata?.thread?.id ? { thread_id: request.metadata.thread.id } : {}),
    ...(request.metadata?.turn?.id ? { turn_id: request.metadata.turn.id } : {}),
    ...(request.input?.item ? { item: request.input.item } : {}),
    approval,
  };
}

function extractRuntimeApprovalEvent(event: Record<string, unknown>): RuntimeApprovalEvent | null {
  const approval = asRecord(event.approval);
  const kind = firstString(approval?.kind);
  if (!approval || !isRuntimeApprovalKind(kind)) {
    return null;
  }

  return {
    kind,
    ...(firstString(approval.method) ? { method: firstString(approval.method) } : {}),
    ...(firstString(approval.toolName) ? { toolName: firstString(approval.toolName) } : {}),
    ...(typeof approval.approved === "boolean" ? { approved: approval.approved } : {}),
    ...(typeof approval.inherited === "boolean" ? { inherited: approval.inherited } : {}),
    ...(firstString(approval.reason) ? { reason: firstString(approval.reason) } : {}),
  };
}

function isRuntimeApprovalKind(value: unknown): value is RuntimeApprovalKind {
  return value === "command_execution" || value === "file_change" || value === "permission" || value === "user_input";
}

function buildCodexApprovalResponse(
  method: string,
  params: Record<string, unknown>,
  result: RuntimeApprovalResult,
  once = false,
): Record<string, unknown> {
  if (method === "item/tool/requestUserInput") {
    return {
      answers: result.answers ?? {},
      ...(result.approved ? {} : { denied: true, reason: result.reason ?? "Denied by Ravi approval policy." }),
    };
  }

  if (method === "item/permissions/requestApproval") {
    if (result.approved) {
      return {
        permissions: result.permissions ?? extractRequestedPermissions(params) ?? {},
      };
    }
    return {
      permissions: {},
      denied: true,
      reason: result.reason ?? "Denied by Ravi approval policy.",
    };
  }

  if (result.approved) {
    return { decision: once ? "accept" : "acceptForSession" };
  }

  return {
    decision: "deny",
    reason: result.reason ?? "Denied by Ravi approval policy.",
  };
}

function extractApprovalCommand(params: Record<string, unknown>): string | undefined {
  const item = asRecord(params.item);
  const commandExecution = asRecord(params.commandExecution) ?? asRecord(params.command_execution);
  const toolInput = asRecord(params.toolInput) ?? asRecord(params.tool_input);
  return firstCommand(
    params.command,
    params.commandLine,
    params.command_line,
    commandExecution?.command,
    toolInput?.command,
    item?.command,
  );
}

function firstCommand(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value;
    }
    if (Array.isArray(value) && value.every((entry) => typeof entry === "string")) {
      const joined = value.join(" ").trim();
      if (joined.length > 0) {
        return joined;
      }
    }
  }
  return undefined;
}

function extractFileChangeApprovalInput(
  params: Record<string, unknown>,
  item: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const fileChange = asRecord(params.fileChange) ?? asRecord(params.file_change);
  const changes = firstArray(params.changes, fileChange?.changes, item?.changes);
  const path = firstString(params.path, fileChange?.path, item?.path);
  const diff = firstString(params.diff, fileChange?.diff, item?.diff);
  return {
    ...(changes ? { changes } : {}),
    ...(path ? { path } : {}),
    ...(diff ? { diff } : {}),
    ...(item ? { item } : {}),
  };
}

function inferFileChangeToolName(input: Record<string, unknown>): string {
  const changes = Array.isArray(input.changes) ? input.changes : [];
  const hasAdditiveChange = changes.some((change) => {
    const record = asRecord(change);
    const kind = firstString(record?.kind, record?.type, record?.operation);
    return kind === "add" || kind === "create" || kind === "write";
  });
  return hasAdditiveChange ? "Write" : "Edit";
}

function extractRequestedPermissions(params: Record<string, unknown>): unknown {
  return params.permissions ?? params.permission ?? params.requestedPermissions ?? params.requested_permissions;
}

function extractApprovalQuestions(params: Record<string, unknown>): RuntimeApprovalQuestion[] {
  const toolInput = asRecord(params.toolInput) ?? asRecord(params.tool_input);
  const questions = firstArray(params.questions, toolInput?.questions);
  if (!questions) {
    return [];
  }

  return questions.flatMap((question) => {
    const record = asRecord(question);
    if (!record) {
      return [];
    }

    const text = firstString(record.question, record.text, record.prompt, record.label, record.header);
    if (!text) {
      return [];
    }

    const options = firstArray(record.options, record.choices, record.values)
      ?.map((option) => {
        if (typeof option === "string") {
          return { label: option };
        }
        const optionRecord = asRecord(option);
        const label = firstString(optionRecord?.label, optionRecord?.value, optionRecord?.text, optionRecord?.name);
        if (!label) {
          return null;
        }
        return {
          label,
          ...(firstString(optionRecord?.description) ? { description: firstString(optionRecord?.description) } : {}),
        };
      })
      .filter((option): option is { label: string; description?: string } => !!option);

    return [
      {
        ...(firstString(record.id, record.name) ? { id: firstString(record.id, record.name) } : {}),
        ...(firstString(record.header) ? { header: firstString(record.header) } : {}),
        question: text,
        ...(options && options.length > 0 ? { options } : {}),
        ...(typeof record.multiSelect === "boolean"
          ? { multiSelect: record.multiSelect }
          : typeof record.selectableCount === "number"
            ? { multiSelect: record.selectableCount > 1 }
            : {}),
      },
    ];
  });
}

function firstArray(...values: unknown[]): unknown[] | undefined {
  for (const value of values) {
    if (Array.isArray(value)) {
      return value;
    }
  }
  return undefined;
}

function extractAppServerUsage(tokenUsage: unknown, key: "last" | "total"): CodexCliUsage | undefined {
  const record = asRecord(tokenUsage);
  const breakdown = asRecord(record?.[key]);
  if (!breakdown) {
    return undefined;
  }

  return {
    input_tokens: breakdown.inputTokens,
    cached_input_tokens: breakdown.cachedInputTokens,
    output_tokens: breakdown.outputTokens,
  };
}

function sameCodexUsage(a: CodexCliUsage, b: CodexCliUsage): boolean {
  return (
    toNumber(a.input_tokens) === toNumber(b.input_tokens) &&
    toNumber(a.cached_input_tokens) === toNumber(b.cached_input_tokens) &&
    toNumber(a.output_tokens) === toNumber(b.output_tokens)
  );
}

// `thread/tokenUsage/updated` reports `last` (the latest model call) and
// `total` (cumulative for the thread). Add each new call's `last` to the turn;
// a notification whose `total` did not move reports no new call.
function accumulateAppServerUsage(
  turn: { turnUsage?: CodexCliUsage; lastUsageTotal?: CodexCliUsage },
  tokenUsage: unknown,
): void {
  const last = extractAppServerUsage(tokenUsage, "last");
  const total = extractAppServerUsage(tokenUsage, "total");
  if (total) {
    const repeated = turn.lastUsageTotal !== undefined && sameCodexUsage(turn.lastUsageTotal, total);
    turn.lastUsageTotal = total;
    if (repeated) {
      return;
    }
  }
  if (!last) {
    return;
  }
  turn.turnUsage = {
    input_tokens: toNumber(turn.turnUsage?.input_tokens) + toNumber(last.input_tokens),
    cached_input_tokens: toNumber(turn.turnUsage?.cached_input_tokens) + toNumber(last.cached_input_tokens),
    output_tokens: toNumber(turn.turnUsage?.output_tokens) + toNumber(last.output_tokens),
  };
}

function extractJsonRpcError(error: unknown): string | undefined {
  const record = asRecord(error);
  if (record && typeof record.message === "string" && record.message.trim().length > 0) {
    return record.message;
  }
  return undefined;
}

function extractAppServerErrorMessage(params: Record<string, unknown>): string | undefined {
  if (typeof params.message === "string" && params.message.trim().length > 0) {
    return params.message;
  }
  return extractJsonRpcError(params.error);
}

function shouldMaterializeCodexHookForCommand(command: string): boolean {
  const commandName = basename(command);
  return commandName === "codex" || commandName === "codex.exe";
}

function buildCodexAppServerEnvSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify(
    Object.entries(env)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .filter(
        ([key]) =>
          CODEX_APP_SERVER_ENV_KEYS.has(key) ||
          CODEX_APP_SERVER_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)),
      )
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

function listCodexAppServerEnvSignatureKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter(
      (key) =>
        CODEX_APP_SERVER_ENV_KEYS.has(key) ||
        CODEX_APP_SERVER_ENV_KEY_PREFIXES.some((prefix) => key.startsWith(prefix)),
    )
    .sort((left, right) => left.localeCompare(right));
}

const CODEX_APP_SERVER_OPTOUT_METHODS = [
  "codex/event/agent_message",
  "codex/event/agent_message_content_delta",
  "codex/event/agent_message_delta",
  "codex/event/agent_reasoning_delta",
  "codex/event/exec_command_begin",
  "codex/event/exec_command_end",
  "codex/event/exec_command_output_delta",
  "codex/event/item_completed",
  "codex/event/item_started",
  "codex/event/mcp_startup_complete",
  "codex/event/mcp_startup_update",
  "codex/event/reasoning_content_delta",
  "codex/event/reasoning_raw_content_delta",
  "codex/event/task_complete",
  "codex/event/task_started",
  "codex/event/token_count",
  "codex/event/user_message",
  "item/plan/delta",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/textDelta",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  return value as Record<string, unknown>;
}

function firstString(...values: Array<unknown>): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.length > 0)
    : [];
}

function toNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "AbortError") {
    return true;
  }
  return /abort|terminated/i.test(error.message);
}

function codexGoalStatus(status: RuntimeGoalStatus): string {
  return status === "budget_limited" ? "budgetLimited" : status === "usage_limited" ? "usageLimited" : status;
}

function normalizeCodexGoal(value: unknown): RuntimeGoal | null {
  const goal = asRecord(value);
  if (!goal) return null;
  const status =
    goal.status === "budgetLimited" ? "budget_limited" : goal.status === "usageLimited" ? "usage_limited" : goal.status;
  if (
    typeof goal.objective !== "string" ||
    !["active", "paused", "blocked", "budget_limited", "usage_limited", "complete"].includes(String(status))
  )
    throw new Error("Invalid Codex goal response");
  return {
    objective: goal.objective,
    status: status as RuntimeGoalStatus,
    tokenBudget: typeof goal.tokenBudget === "number" ? goal.tokenBudget : null,
    tokensUsed: toNumber(goal.tokensUsed),
    timeUsedSeconds: toNumber(goal.timeUsedSeconds),
    createdAt: toNumber(goal.createdAt) * 1000,
    updatedAt: toNumber(goal.updatedAt) * 1000,
  };
}

const CODEX_APPROVAL_SHELLS = ["/bin/bash", "/bin/sh", "/bin/zsh", "/usr/bin/bash", "/usr/bin/zsh"];

/** Accept only the native command string or an exact system-shell -c/-lc argv envelope. */
export function restrictedCodexApprovalCommand(value: unknown): string | null {
  const original = typeof value === "string" ? value : null;
  if (original !== null) {
    value = restrictedLiteralArgv(original);
    if (!value) return null;
    if (Array.isArray(value) && !String(value[0]).startsWith("/")) return original;
    // Direct absolute Ravi invocations also pass through the shared executable check.
    if (Array.isArray(value) && String(value[0]).split("/").pop() === "ravi") return original;
  }
  if (!Array.isArray(value) || value.length !== 3 || !value.every((v) => typeof v === "string")) return null;
  if (!CODEX_APPROVAL_SHELLS.includes(value[0])) return null;
  return ["-c", "-lc"].includes(value[1]) ? value[2] : null;
}

/** The shell an approval envelope names (`/bin/bash -lc '...'`), so a bare `ravi` is resolved where it will run. */
export function restrictedCodexApprovalShell(value: unknown): { path: string; login: boolean } | undefined {
  const argv = typeof value === "string" ? restrictedLiteralArgv(value) : value;
  if (!Array.isArray(argv) || argv.length !== 3 || !argv.every((v) => typeof v === "string")) return undefined;
  if (!CODEX_APPROVAL_SHELLS.includes(argv[0]) || !["-c", "-lc"].includes(argv[1])) return undefined;
  return { path: argv[0], login: argv[1] === "-lc" };
}

/**
 * The approval policy of one turn. A person confined to the session workspace whose turn runs in the agent's own
 * sandbox (the default `contactSandbox`) gets `untrusted`: every `apply_patch` and every command that is not
 * known-safe asks the host first, so the workspace and instruction-file checks of `authorizeCodexFileChange` and the
 * shell refusal see it. The contact sandbox (`held`) keeps its own policy: the sandbox already stops its writes.
 */
export function restrictedCodexApprovalPolicy(
  held: boolean | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
): "never" | "on-request" | "untrusted" {
  if (!held) return env[RAVI_TURN_HELD_BELOW_AGENT_ENV] === "1" ? "untrusted" : "never";
  if (!env.RAVI_CONTEXT_KEY) return "never";
  const context = resolveRuntimeContext(env.RAVI_CONTEXT_KEY, { touch: false });
  return canEscalateRestrictedRaviCli(context, env) || hasCallableRestrictedApp(context, { env, cwd })
    ? "on-request"
    : "never";
}
