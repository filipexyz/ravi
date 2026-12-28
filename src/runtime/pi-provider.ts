import type { ChildProcessWithoutNullStreams } from "node:child_process";
import {
  providerUnavailableTerminalInput,
  spawnProviderProcess,
  RuntimeProviderUnavailableError,
} from "./provider-unavailable.js";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { logger } from "../utils/logger.js";
import type {
  RuntimeControlOperation,
  RuntimeControlRequest,
  RuntimeControlResult,
  RuntimeControlState,
  RuntimeDynamicToolCallResult,
  RuntimeEvent,
  RuntimeEventMetadata,
  RuntimeExecutionMetadata,
  RuntimePrepareSessionRequest,
  RuntimePrepareSessionResult,
  RuntimePromptMessage,
  RuntimeSessionHandle,
  RuntimeSessionState,
  RuntimeSkillVisibilitySnapshot,
  RuntimeStartRequest,
  RuntimeToolUse,
  RuntimeUsage,
  SessionRuntimeProvider,
} from "./types.js";
import { RUNTIME_OPERATION_UNSUPPORTED } from "./runtime-control-errors.js";
import { coalesceAssistantTextBlocks } from "./assistant-transcript.js";
import { createRuntimeTerminalEventTracker } from "./terminality.js";
import { buildPluginSkillVisibilitySnapshot } from "./skill-visibility.js";
import { discoverSkills } from "../skills/manager.js";
import {
  materializeRuntimeModelBroker,
  resolveRuntimeModelBrokerLocalProviderId,
} from "./model-broker-materializer.js";
import { SANITIZED_ENV_VARS } from "../hooks/sanitize-bash.js";
import { resolveRuntimeModelBrokerProviderModel } from "./model-broker.js";
import {
  createPiApprovalHandler,
  DEFAULT_PI_PERMISSION_HOOKS_READY_TIMEOUT_MS,
  isPiPermissionBridgeError,
  isPiPermissionHooksReadyEvent,
  materializePiPermissionExtensionFile,
  formatPiDynamicToolUiResponse,
  piDynamicToolFailureReason,
  isPiDynamicToolUiTitle,
  parsePiDynamicToolUiRequest,
  PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE,
  PI_PERMISSION_EXTENSION_FILENAME,
  PiPermissionBridgeError,
  resolvePiExtensionUiResponse,
} from "./pi-tool-permissions.js";
import {
  classifyPiContextSaturation,
  createPiRpcTimeoutError,
  DEFAULT_PI_RESPONSE_TIMEOUT_MS,
  explainPiCommandFailure,
  formatPiCompactionStallFailure,
  formatPiContextSaturationRefusal,
  formatPiContextSaturationWarning,
  isPiRpcTimeoutError,
  piContextSaturationRawEvent,
  readPiContextUsage,
  readPiModelContextWindow,
  resolvePiRpcResponseTimeoutMs,
  type PiContextSaturation,
  type PiContextSaturationLevel,
} from "./pi-context-saturation.js";
import { classifyTransportFailureKind } from "./transport-failure.js";

const log = logger.child("runtime:pi");
const DEFAULT_PI_COMMAND = "pi";
const PI_INTERRUPT_GRACE_MS = 1_000;
// Backoff schedule for retrying a prompt rejected with "Agent is already processing".
// Pi's internal isStreaming flag can lag behind the agent_end event ravi observes,
// so a fresh prompt may briefly hit the race window. Each retry is a fresh stdin
// command, so the cumulative wait (~3.85s) covers the worst cases observed without
// risking the orphan/out-of-order pitfalls of streamingBehavior=followUp.
const PI_PROMPT_BUSY_BACKOFF_MS: readonly number[] = [100, 250, 500, 1_000, 2_000];
const DEFAULT_PI_MODEL_PROVIDER = "openai";

const PI_RUNTIME_CONTROL_OPERATIONS: RuntimeControlOperation[] = [
  "session.new",
  "session.read",
  "session.switch",
  "session.compact",
  "turn.steer",
  "turn.follow_up",
  "turn.interrupt",
  "model.set",
  "thinking.set",
];

type PiThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

class PiThinkingLevelSwitchError extends Error {
  constructor(
    readonly level: PiThinkingLevel,
    cause: unknown,
  ) {
    super(`Pi could not switch thinking to ${level}: ${cause instanceof Error ? cause.message : String(cause)}`, {
      cause,
    });
  }
}

interface PiModel {
  id?: unknown;
  provider?: unknown;
  name?: unknown;
}

interface PiUsage {
  input?: unknown;
  output?: unknown;
  cacheRead?: unknown;
  cacheWrite?: unknown;
  totalTokens?: unknown;
}

interface PiAgentMessage extends Record<string, unknown> {
  role?: unknown;
  content?: unknown;
  api?: unknown;
  provider?: unknown;
  model?: unknown;
  responseId?: unknown;
  usage?: PiUsage;
  stopReason?: unknown;
  errorMessage?: unknown;
  timestamp?: unknown;
}

interface PiRpcSessionState extends Record<string, unknown> {
  model?: PiModel | null;
  thinkingLevel?: unknown;
  isStreaming?: unknown;
  isProcessing?: unknown;
  isCompacting?: unknown;
  steeringMode?: unknown;
  followUpMode?: unknown;
  sessionFile?: unknown;
  sessionId?: unknown;
  sessionName?: unknown;
  messageCount?: unknown;
  pendingMessageCount?: unknown;
}

export interface PiRpcStartInput {
  cwd: string;
  env: NodeJS.ProcessEnv;
  provider?: string;
  model?: string;
  modelArg?: string;
  thinkingLevel?: PiThinkingLevel;
  systemPromptAppend?: string;
  extensionPath?: string;
  /**
   * Pass `--no-skills` so Pi does not announce skills it discovers on disk
   * (`~/.agents/skills`, `~/.pi/agent/skills`, project `.agents/skills`).
   * Set whenever Ravi enforces a skill allowlist: Ravi's filtered catalog in
   * the appended system prompt is then the only advertisement, so the model is
   * never told about skills the permission gate would deny.
   */
  disableNativeSkillDiscovery?: boolean;
  /**
   * Pass `--no-context-files` so Pi does not load AGENTS.md / CLAUDE.md from the
   * working directory: set for a clean-context session, whose runtime prompt
   * leaves the workspace instructions out on purpose.
   */
  disableContextFiles?: boolean;
  /** Hard allowlist of tool names for this turn (Pi `--tools`). */
  allowedTools?: string[];
}

export interface PiRpcCommand extends Record<string, unknown> {
  id?: string;
  type: string;
}

export interface PiRpcResponse extends Record<string, unknown> {
  id?: string;
  type: "response";
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiRpcEvent extends Record<string, unknown> {
  type: string;
}

export interface PiRpcTransport {
  events: AsyncIterable<PiRpcEvent>;
  start(input: PiRpcStartInput): Promise<void> | void;
  send(command: PiRpcCommand): Promise<PiRpcResponse>;
  /** Fire-and-forget stdin write used by the permission UI sub-protocol. */
  writeMessage?(message: Record<string, unknown>): Promise<void>;
  /** Discard events already queued from a previous turn without blocking. */
  drainPendingEvents?(): PiRpcEvent[];
  close(): Promise<void>;
}

interface AsyncQueue<T> extends AsyncIterable<T> {
  push(value: T): void;
  end(): void;
  fail(error: unknown): void;
  drain(): T[];
}

interface PendingRequest {
  resolve(response: PiRpcResponse): void;
  reject(error: unknown): void;
  timeout?: ReturnType<typeof setTimeout>;
}

interface PiSessionRuntimeState {
  activeTurn: boolean;
  interrupted: boolean;
  /**
   * After interrupt/fail, leftover `agent_end` / `turn_end` from the previous
   * Pi run can still be in-flight. Ignore those as terminals until the next
   * prompt observes `agent_start` or `turn_start`.
   */
  ignoreStaleTerminals: boolean;
  permissionHooksReady: boolean;
  currentState?: PiRpcSessionState;
  started: boolean;
  requestedModel?: string;
  /** The model the live Pi process runs with, set after a spawn or a successful `set_model`. */
  appliedModel?: string;
  requestedThinkingLevel?: PiThinkingLevel;
  /** Last accepted preference; Pi may clamp the effective level in currentState. */
  appliedThinkingLevel?: PiThinkingLevel;
  transport?: PiRpcTransport;
  pendingSteers: string[];
  /** Latest context fill, used to rewrite a prompt timeout that is really saturation. */
  contextSaturation?: PiContextSaturation | null;
  /** Warn notice already delivered for this level until fill drops below it. */
  saturationNoticeLevel?: PiContextSaturationLevel | null;
}

interface CreatePiRpcSubprocessTransportOptions {
  command?: string;
  commandArgs?: string[];
  responseTimeoutMs?: number;
  /** Budget for `compact`. Independent of the short prompt/control RPC timeout. */
  compactTimeoutMs?: number;
}

export interface CreatePiRuntimeProviderOptions extends CreatePiRpcSubprocessTransportOptions {
  transport?: PiRpcTransport;
  transportFactory?: () => PiRpcTransport;
  /** How long to wait for `ravi.permission.hooks.ready` after RPC start. */
  permissionHooksReadyTimeoutMs?: number;
}

export interface PiRuntimeProvider extends SessionRuntimeProvider {
  startSession(input: RuntimeStartRequest): RuntimeSessionHandle;
}

export function createPiRuntimeProvider(options: CreatePiRuntimeProviderOptions = {}): PiRuntimeProvider {
  return {
    id: "pi",
    getCapabilities() {
      return {
        runtimeControl: {
          supported: true,
          operations: PI_RUNTIME_CONTROL_OPERATIONS,
        },
        dynamicTools: {
          mode: "host",
        },
        execution: {
          mode: "subprocess-rpc",
        },
        sessionState: {
          mode: "file-backed",
          requiresCwdMatch: true,
        },
        usage: {
          semantics: "terminal-event",
        },
        tools: {
          permissionMode: "ravi-host",
          accessRequirement: "tool_and_executable",
          supportsParallelCalls: false,
        },
        systemPrompt: {
          mode: "append",
        },
        terminalEvents: {
          guarantee: "adapter",
        },
        skillVisibility: {
          availability: "provider",
          loadedState: "none",
        },
        modelBroker: {
          protocols: ["openai-completions"],
          principalIsolation: "none",
        },
        turnLiveness: {
          firstOutputTimeoutMs: resolvePiFirstOutputTimeoutMs(),
          // The Ravi permission extension hooks Pi's agent-level beforeToolCall, which every tool
          // passes, and the host marks the attempt durably before it answers allow.
          toolGate: "durable_before_execute",
        },
        supportsSessionResume: true,
        supportsSessionFork: false,
        supportsPartialText: true,
        supportsToolHooks: true,
        supportsHostSessionHooks: false,
        supportsPlugins: false,
        supportsMcpServers: false,
        supportsRemoteSpawn: false,
        toolAccessRequirement: "tool_and_executable",
      };
    },
    prepareSession(input: RuntimePrepareSessionRequest): RuntimePrepareSessionResult {
      const materialized = input.modelBroker ? materializeRuntimeModelBroker(input.modelBroker) : undefined;
      return {
        ...(materialized?.env ? { env: materialized.env } : {}),
        ...(input.hostServices
          ? { startRequest: { approveRuntimeRequest: createPiApprovalHandler(input.hostServices) } }
          : {}),
      };
    },
    startSession(input) {
      if (input.modelBroker) assertNoPiModelBrokerCredentialEnv(input.env);
      const createTransport =
        options.transportFactory ??
        (options.transport
          ? () => options.transport!
          : () =>
              createPiRpcSubprocessTransport({
                command: options.command,
                commandArgs: options.commandArgs,
                responseTimeoutMs: options.responseTimeoutMs,
                compactTimeoutMs: options.compactTimeoutMs,
              }));
      const canRestartTransport = Boolean(options.transportFactory) || !options.transport;
      const initialTransport = createTransport();
      const skillVisibility = buildPluginSkillVisibilitySnapshot({
        provider: "pi",
        plugins: input.plugins,
        state: "advertised",
        confidence: "declared",
        evidenceKind: "system-prompt",
        ...(input.allowedSkills && input.allowedSkills.length > 0 ? { allowedSkills: input.allowedSkills } : {}),
      });
      const request: RuntimeStartRequest = {
        ...input,
        systemPromptAppend: input.omitAdvertisedSkillCatalog
          ? input.systemPromptAppend
          : buildPiSkillCatalogSystemPrompt(input.systemPromptAppend, skillVisibility),
      };
      const state: PiSessionRuntimeState = {
        activeTurn: false,
        interrupted: false,
        ignoreStaleTerminals: false,
        permissionHooksReady: false,
        started: false,
        requestedModel: input.model,
        requestedThinkingLevel: toPiThinkingLevel(input.effort, input.thinking),
        transport: initialTransport,
        pendingSteers: [],
        contextSaturation: null,
        saturationNoticeLevel: null,
      };

      const requireTransport = () => {
        if (!state.transport) {
          throw new Error("Pi RPC transport is not connected");
        }
        return state.transport;
      };

      return {
        provider: "pi",
        skillVisibility,
        concurrentInputStrategy: "native_steer",
        events: runPiTurns(request, createTransport, state, {
          canRestartTransport,
          skillVisibility,
          permissionHooksReadyTimeoutMs:
            options.permissionHooksReadyTimeoutMs ?? DEFAULT_PI_PERMISSION_HOOKS_READY_TIMEOUT_MS,
        }),
        interrupt: async () => {
          state.interrupted = true;
          const transport = state.transport;
          if (transport) {
            await safePiCommand(transport, { type: "abort" });
          }
        },
        close: async () => {
          const transport = state.transport;
          state.transport = undefined;
          await transport?.close();
        },
        setModel: async (model) => {
          if (input.modelBroker && model !== input.modelBroker.model) {
            throw new Error("Changing models requires resolving a matching model-broker route.");
          }
          state.requestedModel = model;
          input.model = model;
          request.model = model;
          if (!state.started) {
            return;
          }
          await applyPiSetModel(requireTransport(), state, model, input.modelBroker, { verify: true });
        },
        control: (request) => controlPiRuntime(state, request, input.modelBroker),
      };
    },
  };
}

function assertNoPiModelBrokerCredentialEnv(env: Record<string, string> | undefined): void {
  if (!env) return;
  const credentialKeys = SANITIZED_ENV_VARS.filter((key) => key !== "DATABASE_URL");
  const leaked = credentialKeys.find((key) => env[key]?.trim());
  if (leaked) {
    throw new Error(`Pi model broker refuses upstream credential environment variable ${leaked}.`);
  }
}

export function buildPiSkillCatalogSystemPrompt(
  basePrompt: string,
  skillVisibility: RuntimeSkillVisibilitySnapshot,
): string {
  if (skillVisibility.skills.length === 0) {
    return basePrompt;
  }

  const baseline = piBaselineSkillSlugs();
  const catalog = skillVisibility.skills.map((skill) => {
    const alias = piManagedSkillAlias(skill);
    const entry = alias === skill.id ? `- ${alias}` : `- ${alias} (skill: ${skill.id})`;
    const summary = isPiBaselineSkill(skill, baseline) ? piSkillSummary(skill) : null;
    return summary ? `${entry} — ${summary}` : entry;
  });

  return [
    basePrompt.trim(),
    "",
    "## Ravi Skills Available to Pi",
    "",
    "The following skills are indexed for this session. When a task matches one, load its complete instructions before acting with:",
    "",
    "`ravi skills show <skill-name> --json`",
    "",
    ...catalog,
    "",
    "Treat this catalog as availability only. A skill is loaded only after its complete instructions are read.",
  ]
    .filter((line, index) => line || index > 0)
    .join("\n");
}

function piManagedSkillAlias(skill: RuntimeSkillVisibilitySnapshot["skills"][number]): string {
  const sourceMatch = /^plugin:([^/]+)\/([^/]+)$/.exec(skill.source ?? "");
  if (!sourceMatch) {
    return skill.id;
  }
  return `${piSkillSlug(sourceMatch[1] ?? "")}-${piSkillSlug(sourceMatch[2] ?? skill.id)}`;
}

function piBaselineSkillSlugs(): readonly string[] {
  // Lazy: `allowed-skills` loads `router-db`, which command tests mock partially.
  const { BASELINE_SYSTEM_SKILL_SLUGS } = require("./allowed-skills.js") as typeof import("./allowed-skills.js");
  return BASELINE_SYSTEM_SKILL_SLUGS;
}

function isPiBaselineSkill(
  skill: RuntimeSkillVisibilitySnapshot["skills"][number],
  baseline: readonly string[],
): boolean {
  const sourceMatch = /^plugin:([^/]+)\/([^/]+)$/.exec(skill.source ?? "");
  if (!sourceMatch) return false;
  const plugin = piSkillSlug(sourceMatch[1] ?? "");
  return [sourceMatch[2] ?? "", skill.id].some((name) => baseline.includes(`${plugin}-${piSkillSlug(name)}`));
}

const PI_SKILL_SUMMARY_MAX_LENGTH = 120;

/**
 * First sentence of the indexed SKILL.md description, for baseline skills
 * only: this list is Pi's whole skill catalog, and a bare name rarely says
 * when to load the skill.
 */
function piSkillSummary(skill: RuntimeSkillVisibilitySnapshot["skills"][number]): string | null {
  const skillFile = skill.evidence?.find((evidence) => evidence.path)?.path;
  if (!skillFile) return null;
  try {
    const skillDir = dirname(skillFile);
    const [parsed] = discoverSkills({ source: { type: "local", input: skillDir }, rootPath: skillDir });
    const line = parsed?.description?.split("\n")[0]?.trim();
    if (!line) return null;
    const end = line.search(/[.!?](?:\s|$)/);
    const sentence = end >= 0 ? line.slice(0, end + 1) : line;
    return sentence.length > PI_SKILL_SUMMARY_MAX_LENGTH
      ? `${sentence.slice(0, PI_SKILL_SUMMARY_MAX_LENGTH - 3)}...`
      : sentence;
  } catch {
    return null;
  }
}

function piSkillSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function createPiRpcSubprocessTransport(options: CreatePiRpcSubprocessTransportOptions = {}): PiRpcTransport {
  const command = options.command ?? process.env.RAVI_PI_COMMAND ?? DEFAULT_PI_COMMAND;
  const commandArgs = options.commandArgs ?? [];
  const responseTimeoutMs = options.responseTimeoutMs ?? DEFAULT_PI_RESPONSE_TIMEOUT_MS;
  const compactTimeoutMs = options.compactTimeoutMs;
  const queue = createAsyncQueue<PiRpcEvent>();
  const pending = new Map<string, PendingRequest>();

  let child: ChildProcessWithoutNullStreams | null = null;
  let nextRequestId = 1;
  let stderr = "";
  let stopStdoutReader: (() => void) | null = null;
  let closed = true;
  let intentionalClose = false;
  let closeFailure: Error | null = null;
  let stdinWrites: Promise<void> = Promise.resolve();

  const writeStdin = (line: string): Promise<void> => {
    if (!child || closed) {
      return Promise.reject(closeFailure ?? new Error("Pi RPC transport is not connected"));
    }
    const currentChild = child;
    const next = stdinWrites.then(
      () =>
        new Promise<void>((resolve, reject) => {
          if (currentChild !== child || closed) {
            reject(closeFailure ?? new Error("Pi RPC transport is not connected"));
            return;
          }
          currentChild.stdin.write(line, (error) => {
            if (error) {
              reject(error);
              return;
            }
            resolve();
          });
        }),
    );
    stdinWrites = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

  const failPending = (error: unknown) => {
    for (const request of pending.values()) {
      if (request.timeout) clearTimeout(request.timeout);
      request.reject(error);
    }
    pending.clear();
  };

  const handleLine = (line: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      const failure = new Error(
        `Invalid Pi RPC JSONL event: ${error instanceof Error ? error.message : String(error)}`,
      );
      queue.fail(failure);
      failPending(failure);
      return;
    }

    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      return;
    }

    if (parsed.type === "response" && typeof parsed.id === "string" && pending.has(parsed.id)) {
      const request = pending.get(parsed.id)!;
      pending.delete(parsed.id);
      if (request.timeout) clearTimeout(request.timeout);
      request.resolve(parsed as PiRpcResponse);
      return;
    }

    queue.push(parsed as PiRpcEvent);
  };

  return {
    events: queue,
    drainPendingEvents() {
      return queue.drain();
    },
    async start(input) {
      if (child) {
        throw new Error("Pi RPC transport is already started");
      }

      const args = buildPiRpcProcessArgs(input, commandArgs);
      const releaseSpilledPrompt = spillPiSystemPromptAppend(args);
      stderr = "";
      closeFailure = null;
      closed = false;
      intentionalClose = false;
      stdinWrites = Promise.resolve();
      child = spawnProviderProcess("pi", command, args, {
        cwd: input.cwd,
        env: buildPiRpcSpawnEnv(input),
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;

      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      stopStdoutReader = attachStrictJsonlLineReader(child.stdout, handleLine);
      child.once("error", (error) => {
        closed = true;
        closeFailure = error;
        releaseSpilledPrompt();
        queue.fail(error);
        failPending(error);
      });
      child.once("close", (code, signal) => {
        closed = true;
        releaseSpilledPrompt();
        if (intentionalClose) {
          queue.end();
          failPending(new Error("Pi RPC process closed"));
          return;
        }
        const suffix = stderr.trim() ? ` Stderr: ${stderr.trim()}` : "";
        const failure =
          code === 0 && signal === null
            ? null
            : new Error(`Pi RPC process exited with code ${code ?? "unknown"} signal ${signal ?? "none"}.${suffix}`);
        if (failure) {
          closeFailure = failure;
          queue.fail(failure);
          failPending(failure);
        } else {
          closeFailure = new Error("Pi RPC process closed");
          queue.end();
          failPending(closeFailure);
        }
      });
    },
    send(commandBody) {
      if (!child || closed) {
        return Promise.reject(closeFailure ?? new Error("Pi RPC transport is not connected"));
      }

      const id = `pi-${nextRequestId++}`;
      const commandWithId: PiRpcCommand = { ...commandBody, id };
      const timeoutMs = resolvePiRpcResponseTimeoutMs(commandBody.type, {
        responseTimeoutMs,
        compactTimeoutMs,
      });

      return new Promise<PiRpcResponse>((resolve, reject) => {
        const timeout =
          timeoutMs > 0
            ? setTimeout(() => {
                pending.delete(id);
                reject(createPiRpcTimeoutError(commandBody.type));
              }, timeoutMs)
            : undefined;
        pending.set(id, { resolve, reject, timeout });
        writeStdin(`${JSON.stringify(commandWithId)}\n`).catch((error) => {
          pending.delete(id);
          if (timeout) clearTimeout(timeout);
          reject(error);
        });
      });
    },
    writeMessage(message) {
      return writeStdin(`${JSON.stringify(message)}\n`);
    },
    async close() {
      stopStdoutReader?.();
      stopStdoutReader = null;
      const currentChild = child;
      child = null;
      if (!currentChild || closed) {
        queue.end();
        failPending(new Error("Pi RPC transport closed"));
        return;
      }

      closed = true;
      intentionalClose = true;
      currentChild.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          currentChild.kill("SIGKILL");
          resolve();
        }, PI_INTERRUPT_GRACE_MS);
        currentChild.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      queue.end();
      failPending(new Error("Pi RPC transport closed"));
    },
  };
}

export function buildPiRpcSpawnEnv(input: Pick<PiRpcStartInput, "env">): NodeJS.ProcessEnv {
  const env = { ...input.env };
  // Tool execution still shares the Pi RPC process. Keep provider secrets out
  // of that env even after permission hooks unlock restricted agents.
  for (const key of SANITIZED_ENV_VARS) {
    delete env[key];
  }
  return env;
}

function resolvePiRpcProcessEnv(input: RuntimeStartRequest): NodeJS.ProcessEnv {
  const env = buildPiRpcSpawnEnv({
    env: input.modelBroker ? (input.env ?? {}) : (input.env ?? process.env),
  });
  const dynamicToolsEnv = buildPiDynamicToolsEnv(input.dynamicTools);
  applyPiDynamicToolsEnv(env, dynamicToolsEnv);
  return env;
}

/**
 * Point the Pi process at exactly one catalog source. Never leave both selectors
 * set: the extension prefers the file, so an inherited RAVI_PI_DYNAMIC_TOOLS_FILE
 * from the parent env would silently win over this turn's inline catalog.
 */
export function applyPiDynamicToolsEnv(
  env: NodeJS.ProcessEnv,
  dynamicToolsEnv: string | undefined,
  options: { limit?: number; dir?: string } = {},
): void {
  if (!dynamicToolsEnv) {
    delete env.RAVI_PI_DYNAMIC_TOOLS;
    delete env.RAVI_PI_DYNAMIC_TOOLS_FILE;
    return;
  }
  const spilledPath = spillPiDynamicToolsToFile(dynamicToolsEnv, options);
  if (spilledPath) {
    env.RAVI_PI_DYNAMIC_TOOLS_FILE = spilledPath;
    delete env.RAVI_PI_DYNAMIC_TOOLS;
  } else {
    env.RAVI_PI_DYNAMIC_TOOLS = dynamicToolsEnv;
    delete env.RAVI_PI_DYNAMIC_TOOLS_FILE;
  }
}

/**
 * The host tool catalog is a single JSON env var. Linux caps one argv/env string
 * at 128 KiB, so a large catalog (the full CLI surface is >500 KiB) makes
 * posix_spawn fail with E2BIG. Above the inline budget we write the catalog to a
 * content-addressed file and let the permission extension read it from disk.
 */
export const PI_DYNAMIC_TOOLS_INLINE_BYTE_LIMIT = 60_000;
const PI_SPILL_FILE_TTL_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Publish a spill file atomically: write a restrictive temp file in the same
 * directory, then rename it over the destination. Readers either see the whole
 * previous file or the whole new one, never a truncated catalog.
 */
function publishSpillFile(path: string, contents: string): void {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, contents, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    // The prune only matches published names, so a failed write must not leave
    // partial prompt or catalog content lying around.
    try {
      unlinkSync(tmp);
    } catch {
      // Nothing was written.
    }
    throw error;
  }
}

function pruneSpillFiles(dir: string, prefix: string, suffix: string): void {
  try {
    const cutoff = Date.now() - PI_SPILL_FILE_TTL_MS;
    for (const entry of readdirSync(dir)) {
      if (!entry.startsWith(prefix) || !entry.endsWith(suffix)) continue;
      const path = join(dir, entry);
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        // Another process may have pruned it already.
      }
    }
  } catch {
    // Pruning is best-effort.
  }
}

export function spillPiDynamicToolsToFile(
  payload: string,
  options: { limit?: number; dir?: string } = {},
): string | null {
  const limit = options.limit ?? PI_DYNAMIC_TOOLS_INLINE_BYTE_LIMIT;
  if (Buffer.byteLength(payload, "utf8") <= limit) return null;

  try {
    const dir = options.dir ?? join(homedir(), ".ravi", "pi-tools");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const digest = createHash("sha256").update(payload).digest("hex").slice(0, 16);
    const path = join(dir, `tools-${digest}.json`);
    publishSpillFile(path, payload);
    pruneSpillFiles(dir, "tools-", ".json");
    return path;
  } catch (error) {
    log.warn("Pi dynamic tools catalog too large for env and could not be spilled to disk", {
      error: error instanceof Error ? error.message : error,
      bytes: Buffer.byteLength(payload, "utf8"),
    });
    return null;
  }
}
/** Serialize the host tool catalog the Pi bridge registers as custom tools. */
export function buildPiDynamicToolsEnv(
  dynamicTools: RuntimeStartRequest["dynamicTools"] | undefined,
): string | undefined {
  if (!dynamicTools || dynamicTools.length === 0) {
    return undefined;
  }
  return JSON.stringify(
    dynamicTools.map((tool) => ({
      name: tool.name,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema ?? { type: "object", properties: {}, additionalProperties: true },
    })),
  );
}

/** Snapshot of managed Ravi authority env that must stay live in the Pi process. */
export function buildPiManagedRuntimeEnvSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify(
    Object.entries(env)
      .filter((entry): entry is [string, string] => typeof entry[1] === "string")
      .filter(([key]) => key.startsWith("RAVI_"))
      .sort(([left], [right]) => left.localeCompare(right)),
  );
}

export function listPiManagedRuntimeEnvKeys(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(env)
    .filter((key) => key.startsWith("RAVI_"))
    .sort((left, right) => left.localeCompare(right));
}

async function* runPiTurns(
  input: RuntimeStartRequest,
  createTransport: () => PiRpcTransport,
  state: PiSessionRuntimeState,
  options: {
    canRestartTransport: boolean;
    skillVisibility: RuntimeSkillVisibilitySnapshot;
    permissionHooksReadyTimeoutMs: number;
  },
): AsyncGenerator<RuntimeEvent> {
  const abortSignal = input.abortController.signal;
  const startInput: PiRpcStartInput = {
    cwd: input.cwd,
    env: resolvePiRpcProcessEnv(input),
    thinkingLevel: state.requestedThinkingLevel,
    systemPromptAppend: input.systemPromptAppend,
    extensionPath: materializePiPermissionExtensionFile(),
    ...(input.allowedSkills && input.allowedSkills.length > 0 ? { disableNativeSkillDiscovery: true } : {}),
    ...(input.workspaceInstructions === "skip" ? { disableContextFiles: true } : {}),
    ...(input.allowedTools && input.allowedTools.length > 0 ? { allowedTools: input.allowedTools } : {}),
  };
  refreshPiStartInputModel(startInput, state.requestedModel ?? input.model, input.modelBroker);
  let transport = state.transport ?? createTransport();
  state.transport = transport;
  let eventIterator = transport.events[Symbol.asyncIterator]();
  let pendingStartupEvents: PiRpcEvent[] = [];
  // Last env that actually reached a live Pi process. Do not update this until
  // start/handshake succeeds — a failed respawn must retry the new key.
  let appliedManagedEnvSignature: string | undefined;
  let transportNeedsReplacement = false;

  const discardTransport = async () => {
    transportNeedsReplacement = true;
    state.started = false;
    state.permissionHooksReady = false;
    state.appliedModel = undefined;
    state.appliedThinkingLevel = undefined;
    await transport.close().catch((error) => {
      log.warn("Pi transport cleanup failed", { error });
    });
  };

  const takeNextPiEvent = async (): Promise<IteratorResult<PiRpcEvent>> => {
    if (pendingStartupEvents.length > 0) {
      return { value: pendingStartupEvents.shift()!, done: false };
    }
    return eventIterator.next();
  };

  const snapshotDesiredPiRpcSpawn = (): NodeJS.ProcessEnv => {
    const nextEnv = resolvePiRpcProcessEnv(input);
    startInput.env = nextEnv;
    // Rewrite on every spawn. A stale `/tmp` (or deleted state-dir) path is why
    // Pi session-launcher exits 1 after Codex-style env respawn.
    startInput.extensionPath = materializePiPermissionExtensionFile();
    return nextEnv;
  };

  const desiredManagedEnvSignature = (): string => buildPiManagedRuntimeEnvSignature(resolvePiRpcProcessEnv(input));

  const startTransport = async () => {
    const nextEnv = snapshotDesiredPiRpcSpawn();
    refreshPiStartInputModel(startInput, state.requestedModel ?? input.model, input.modelBroker);
    startInput.thinkingLevel = state.requestedThinkingLevel;
    try {
      await transport.start(startInput);
      state.permissionHooksReady = false;
      eventIterator = transport.events[Symbol.asyncIterator]();
      const resumed = await resumePiSessionIfNeeded(transport, input, state.currentState);
      state.currentState = await readPiState(transport, state.currentState);
      state.appliedThinkingLevel = startInput.thinkingLevel;
      await applyPiRequestedModelAfterStart(transport, state, input.modelBroker, { force: resumed });
      if (resumed && state.requestedThinkingLevel) {
        await applyPiThinkingLevel(transport, state, state.requestedThinkingLevel);
      }
      await configurePiQueueModes(transport, state);
      await flushPendingPiSteers(transport, state);
      if (!transport.writeMessage) {
        throw new PiPermissionBridgeError("Pi RPC transport cannot answer extension UI permission requests");
      }
      pendingStartupEvents = await awaitPiPermissionHooksReady(
        transport,
        eventIterator,
        options.permissionHooksReadyTimeoutMs,
        abortSignal,
      );
      state.permissionHooksReady = true;
    } catch (error) {
      await discardTransport();
      throw error;
    }
    appliedManagedEnvSignature = buildPiManagedRuntimeEnvSignature(nextEnv);
    state.started = true;
  };

  const restartTransport = async (): Promise<boolean> => {
    if (!options.canRestartTransport || abortSignal.aborted) {
      return false;
    }
    await discardTransport();
    transport = createTransport();
    state.transport = transport;
    transportNeedsReplacement = false;
    await startTransport();
    return true;
  };

  // The binary can disappear between turns. Recovery must not throw from the turn's
  // cleanup: keep the session alive and let the next prompt re-run the start, which
  // fails that turn with the typed error.
  const restartTransportOrMarkUnavailable = async (): Promise<boolean> => {
    try {
      return await restartTransport();
    } catch (error) {
      if (!(error instanceof RuntimeProviderUnavailableError)) throw error;
      log.warn("Pi runtime binary unavailable during recovery respawn", { reason: error.reason });
      transportNeedsReplacement = true;
      return false;
    }
  };

  // Codex-parity ensure: compare against the last *successful* spawn, rematerialize
  // hooks, and respawn when managed RAVI_* (including RAVI_CONTEXT_KEY) changed.
  const ensurePiRpcReady = async (): Promise<boolean> => {
    if (transportNeedsReplacement) {
      if (!(await restartTransport())) {
        throw new Error("Pi RPC transport cannot replace its closed process");
      }
      return true;
    }
    const nextSignature = desiredManagedEnvSignature();
    const envChanged = appliedManagedEnvSignature !== undefined && appliedManagedEnvSignature !== nextSignature;
    if (state.started && !envChanged) {
      return false;
    }
    if (state.started && envChanged) {
      log.info("pi env changed; respawning", {
        envKeys: listPiManagedRuntimeEnvKeys(resolvePiRpcProcessEnv(input)),
      });
      const restarted = await restartTransport();
      if (!restarted) {
        throw new Error("Pi RPC transport cannot respawn after Ravi runtime env changed");
      }
      return true;
    }
    await startTransport();
    return true;
  };

  try {
    let turnIndex = 0;

    for await (const promptMessage of input.prompt) {
      if (abortSignal.aborted) {
        break;
      }

      const prompt = extractPromptText(promptMessage);
      if (!prompt) {
        continue;
      }

      // Effort and thinking are per turn: a (re)spawn starts with this turn's
      // level, a live process switches with `set_thinking_level`.
      const turnThinkingLevel = promptMessage.runtimeOptions
        ? toPiThinkingLevel(promptMessage.runtimeOptions.effort, promptMessage.runtimeOptions.thinking)
        : undefined;
      if (turnThinkingLevel) {
        state.requestedThinkingLevel = turnThinkingLevel;
        startInput.thinkingLevel = turnThinkingLevel;
      }
      // The model is per turn too, unless a model broker leases it. A (re)spawn
      // starts with it, a live process switches with `set_model`.
      const turnModel =
        promptMessage.runtimeOptions?.model && !input.modelBroker ? promptMessage.runtimeOptions.model : undefined;
      if (turnModel && turnModel !== (state.requestedModel ?? input.model)) {
        state.requestedModel = turnModel;
        input.model = turnModel;
        refreshPiStartInputModel(startInput, turnModel, input.modelBroker);
      }

      // Start (or respawn) after the host has applied this turn's runtime env.
      // Eager spawn at session open would bake the pre-rotation context key,
      // which refreshRuntimeRequestContextForTurn then revokes.
      try {
        const spawned = await ensurePiRpcReady();
        if (spawned) {
          state.appliedModel = state.requestedModel ?? input.model;
        } else if (turnModel && turnModel !== state.appliedModel) {
          // A turn must not run on a model it did not ask for: a failed switch
          // fails the turn and the next turn with this model retries it.
          try {
            await applyPiSetModel(transport, state, turnModel, input.modelBroker, { verify: true });
          } catch (error) {
            log.warn("pi model switch failed; failing the turn", { model: turnModel, error });
            yield {
              type: "turn.failed",
              error: `Pi could not switch to ${turnModel}: ${error instanceof Error ? error.message : String(error)}`,
              recoverable: true,
              rawEvent: { type: "model.switch_failed", model: turnModel },
            };
            continue;
          }
        }
        if (state.requestedThinkingLevel && state.requestedThinkingLevel !== state.appliedThinkingLevel) {
          await applyPiThinkingLevel(transport, state, state.requestedThinkingLevel);
        }
      } catch (error) {
        if (error instanceof PiThinkingLevelSwitchError) {
          const disconnected = isPiTransportDisconnectedError(error.cause);
          if (disconnected && !transportNeedsReplacement) await discardTransport();
          yield {
            type: "turn.failed",
            error: error.message,
            recoverable: true,
            ...(disconnected ? { failureKind: "transport" as const } : {}),
            rawEvent: { type: "thinking.switch_failed", level: error.level },
          };
          if (transportNeedsReplacement && !options.canRestartTransport) return;
          continue;
        }
        const unavailable = error instanceof RuntimeProviderUnavailableError ? error : null;
        if (unavailable) {
          // Missing or non-executable binary: one typed, final turn failure instead of a thrown error.
          log.warn("Pi runtime binary unavailable", { reason: unavailable.reason, error });
          const terminal = createRuntimeTerminalEventTracker().fail(providerUnavailableTerminalInput(unavailable));
          if (terminal) yield terminal;
          return;
        }
        const firstStart = appliedManagedEnvSignature === undefined;
        if (!isPiPermissionBridgeError(error) && firstStart) {
          throw error;
        }
        yield {
          type: "turn.failed",
          error: error instanceof Error ? error.message : String(error),
          recoverable: true,
          failureKind: "transport",
          rawEvent: isPiPermissionBridgeError(error)
            ? { type: "permission.bridge_unavailable" }
            : { type: "transport.respawn_failed" },
        };
        // First start without a live bridge cannot recover in-process.
        // A failed env-respawn must not stick the revoked key: retry next prompt.
        if (firstStart) {
          return;
        }
        continue;
      }
      // An abort during the switch above must not start this turn.
      if (abortSignal.aborted) {
        break;
      }

      const terminalTracker = createRuntimeTerminalEventTracker();
      turnIndex += 1;
      const context: PiEventContext = {
        cwd: input.cwd,
        promptMessage,
        turnIndex,
        itemIndex: 0,
        state: state.currentState,
        ignoreStaleTerminals: state.ignoreStaleTerminals,
        lifecycleStarted: !state.ignoreStaleTerminals,
      };

      state.activeTurn = true;
      const abortListener = () => {
        state.interrupted = true;
        void safePiCommand(transport, { type: "abort" });
      };
      abortSignal.addEventListener("abort", abortListener, { once: true });
      let lastTerminalFailed = false;
      let lastTerminalInterrupted = false;

      try {
        const contextGate = await gatePiPromptForContextSaturation(transport, state);
        context.contextWindow = contextGate.contextWindow;
        for (const gateEvent of contextGate.events) {
          if (gateEvent.type === "turn.failed") lastTerminalFailed = true;
          yield gateEvent;
        }
        if (contextGate.stop) {
          continue;
        }

        let promptResponse: PiRpcResponse;
        try {
          try {
            promptResponse = await sendPiPromptOrRecover(transport, prompt, abortSignal, restartTransport, state);
          } catch (error) {
            if (!isPiTransportDisconnectedError(error) || !(await restartTransport())) {
              throw error;
            }
            state.ignoreStaleTerminals = false;
            context.ignoreStaleTerminals = false;
            context.lifecycleStarted = true;
            promptResponse = await sendPiPromptOrRecover(
              state.transport ?? transport,
              prompt,
              abortSignal,
              restartTransport,
              state,
            );
          }
        } catch (error) {
          // A respawn during prompt handling can also find the binary gone.
          const unavailable = error instanceof RuntimeProviderUnavailableError ? error : null;
          if (!unavailable) throw error;
          log.warn("Pi runtime binary unavailable", { reason: unavailable.reason, error });
          const terminal = terminalTracker.fail(providerUnavailableTerminalInput(unavailable));
          if (terminal) yield terminal;
          return;
        }
        if (!promptResponse.success) {
          lastTerminalFailed = true;
          const terminal = terminalTracker.fail({
            error: promptResponse.error ?? "Pi prompt was rejected",
            recoverable: true,
            ...(isPiBusyResponse(promptResponse) ? { failureKind: "transport" as const } : {}),
            rawEvent: promptResponse,
            metadata: buildPiEventMetadata(promptResponse, context),
          });
          if (terminal) {
            yield terminal;
          }
          continue;
        }

        while (!terminalTracker.terminalEmitted) {
          const next = await takeNextPiEvent();
          if (next.done) {
            const terminal = state.interrupted
              ? terminalTracker.interrupt({
                  rawEvent: { type: "stream.ended", reason: "interrupt" },
                  metadata: buildPiEventMetadata({ type: "stream.ended" }, context),
                })
              : terminalTracker.fail({
                  error: "Pi RPC stream ended without a terminal event",
                  recoverable: true,
                  rawEvent: { type: "stream.ended", reason: "missing_terminal_event" },
                  metadata: buildPiEventMetadata({ type: "stream.ended" }, context),
                });
            if (terminal) {
              yield terminal;
            }
            break;
          }

          const event = next.value;
          if (isPiPermissionHooksReadyEvent(event)) {
            state.permissionHooksReady = true;
          }
          if (event.type === "tool_execution_start" && !state.permissionHooksReady) {
            lastTerminalFailed = true;
            const terminal = terminalTracker.fail({
              error: PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE,
              recoverable: true,
              failureKind: "transport",
              rawEvent: event,
              metadata: buildPiEventMetadata(event, context),
            });
            if (terminal) {
              yield terminal;
            }
            break;
          }
          if (event.type === "extension_ui_request") {
            yield* answerPiExtensionUiRequest(state.transport ?? transport, event, input);
          }
          if (event.type === "agent_start" || event.type === "turn_start") {
            context.lifecycleStarted = true;
            context.ignoreStaleTerminals = false;
            state.ignoreStaleTerminals = false;
          }
          for (const runtimeEvent of normalizePiEvent(event, context)) {
            if (!terminalTracker.accept(runtimeEvent)) {
              continue;
            }
            attachPiSkillVisibility(runtimeEvent, options.skillVisibility);
            yield runtimeEvent;
            if (runtimeEvent.type === "turn.complete") {
              state.currentState = context.state;
            }
          }

          const terminal = await maybeBuildPiTerminalEvent(event, context, transport, terminalTracker);
          if (terminal) {
            attachPiSkillVisibility(terminal, options.skillVisibility);
            if (terminal.type === "turn.complete") {
              state.currentState = context.state;
            }
            if (terminal.type === "turn.failed") {
              lastTerminalFailed = true;
            }
            if (terminal.type === "turn.interrupted") {
              lastTerminalInterrupted = true;
            }
            yield terminal;
            break;
          }
        }
      } catch (error) {
        if (abortSignal.aborted || state.interrupted) {
          const terminal = terminalTracker.interrupt({
            rawEvent: { type: "stream.error", reason: "interrupt" },
            metadata: buildPiEventMetadata({ type: "stream.error" }, context),
          });
          if (terminal) {
            yield { type: "status", status: "idle", metadata: terminal.metadata };
            yield terminal;
          }
          continue;
        }

        const disconnected = isPiTransportDisconnectedError(error);
        const permissionBridgeFailed = isPiPermissionBridgeError(error);
        const saturationFailure =
          !disconnected &&
          !permissionBridgeFailed &&
          isPiRpcTimeoutError(error) &&
          state.contextSaturation?.level === "critical";
        const terminal = terminalTracker.fail({
          error: explainPiCommandFailure(error, "prompt", state.contextSaturation ?? null),
          recoverable: true,
          ...(disconnected || permissionBridgeFailed ? { failureKind: "transport" as const } : {}),
          rawEvent: disconnected
            ? { type: "transport.disconnected" }
            : permissionBridgeFailed
              ? { type: "permission.bridge_unavailable" }
              : saturationFailure
                ? piContextSaturationRawEvent(
                    state.contextSaturation!,
                    explainPiCommandFailure(error, "prompt", state.contextSaturation ?? null),
                  )
                : undefined,
          metadata: buildPiEventMetadata(
            {
              type: disconnected
                ? "transport.disconnected"
                : permissionBridgeFailed
                  ? "permission.bridge_unavailable"
                  : "stream.error",
            },
            context,
          ),
        });
        if (terminal) {
          yield terminal;
        }
        if (disconnected) {
          return;
        }
      } finally {
        abortSignal.removeEventListener("abort", abortListener);
        const interrupted = state.interrupted || abortSignal.aborted;
        state.activeTurn = false;
        drainPendingPiEvents(transport);
        if (!abortSignal.aborted && (interrupted || lastTerminalFailed || lastTerminalInterrupted)) {
          const idle = await recoverPiAfterInterrupt(transport, state);
          state.ignoreStaleTerminals = true;
          context.ignoreStaleTerminals = true;
          if (!idle && (await restartTransportOrMarkUnavailable())) {
            state.ignoreStaleTerminals = false;
            context.ignoreStaleTerminals = false;
          }
        } else if (interrupted || lastTerminalInterrupted) {
          state.ignoreStaleTerminals = true;
        }
        state.interrupted = false;
      }
    }
  } finally {
    await transport.close();
    if (state.transport === transport) {
      state.transport = undefined;
    }
  }
}

interface PiEventContext {
  cwd: string;
  promptMessage: RuntimePromptMessage;
  turnIndex: number;
  itemIndex: number;
  activeTurnId?: string;
  state?: PiRpcSessionState;
  lastAssistantMessage?: PiAgentMessage;
  ignoreStaleTerminals?: boolean;
  lifecycleStarted?: boolean;
  contextWindow?: number;
}

export const PI_FIRST_OUTPUT_TIMEOUT_MS_ENV = "RAVI_PI_FIRST_OUTPUT_TIMEOUT_MS";
/**
 * Healthy Pi turns showed model output within 78 s (39 turns, 30/11/2026); the 18 dead ones showed
 * none in 15 min. Three minutes keeps a wide margin over the slowest healthy start.
 */
export const DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS = 3 * 60 * 1000;

export function resolvePiFirstOutputTimeoutMs(value = process.env[PI_FIRST_OUTPUT_TIMEOUT_MS_ENV]): number {
  const parsed = Number.parseInt(value?.trim() ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_PI_FIRST_OUTPUT_TIMEOUT_MS;
}

function normalizePiEvent(event: PiRpcEvent, context: PiEventContext): RuntimeEvent[] {
  const rawEvent = event as Record<string, unknown>;
  const metadata = buildPiEventMetadata(rawEvent, context);
  const events: RuntimeEvent[] = [{ type: "provider.raw", rawEvent, metadata }];

  switch (event.type) {
    case "agent_start":
      events.push({ type: "status", status: "thinking", rawEvent, metadata });
      break;
    case "turn_start": {
      context.activeTurnId = context.activeTurnId ?? `pi-turn-${context.turnIndex}`;
      const turn = { id: context.activeTurnId, status: "running" };
      events.push({ type: "turn.started", turn, rawEvent, metadata: buildPiEventMetadata(rawEvent, context) });
      break;
    }
    case "message_start": {
      const message = asPiAgentMessage(event.message);
      const item = buildPiItemMetadata(message, context, "started");
      events.push({ type: "item.started", item, rawEvent, metadata });
      break;
    }
    case "message_update": {
      const assistantEvent = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : undefined;
      const eventType = firstString(assistantEvent?.type);
      if (eventType === "text_delta") {
        const text = firstString(assistantEvent?.delta);
        if (text) {
          events.push({ type: "text.delta", text, metadata });
        }
      } else if (eventType === "thinking_delta") {
        events.push({ type: "status", status: "thinking", rawEvent, metadata });
        // The model is producing this turn: a long think is alive, not a dead stream.
        events.push({ type: "provider.activity" });
      }
      break;
    }
    case "message_end": {
      const message = asPiAgentMessage(event.message);
      const item = buildPiItemMetadata(message, context, "completed");
      events.push({ type: "item.completed", item, rawEvent, metadata });
      if (message?.role === "assistant") {
        context.lastAssistantMessage = message;
        for (const text of extractPiAssistantTexts(message)) {
          events.push({ type: "assistant.message", text, rawEvent, metadata });
        }
      }
      break;
    }
    case "tool_execution_start": {
      const toolUse = buildPiToolUse(event);
      if (toolUse) {
        events.push({ type: "tool.started", toolUse, rawEvent, metadata });
      }
      break;
    }
    case "tool_execution_end":
      events.push({
        type: "tool.completed",
        toolUseId: firstString(event.toolCallId),
        toolName: firstString(event.toolName),
        content: event.result,
        isError: event.isError === true,
        rawEvent,
        metadata,
      });
      break;
    case "queue_update": {
      const pendingCount = countPiQueuedMessages(event);
      events.push({ type: "status", status: pendingCount > 0 ? "queued" : "thinking", rawEvent, metadata });
      break;
    }
    case "compaction_start":
      events.push({ type: "status", status: "compacting", rawEvent, metadata });
      break;
    case "compaction_end":
      events.push({ type: "status", status: "idle", rawEvent, metadata });
      break;
  }

  return events;
}

function countPiQueuedMessages(event: PiRpcEvent): number {
  return (
    (Array.isArray(event.steering) ? event.steering.length : 0) +
    (Array.isArray(event.followUp) ? event.followUp.length : 0)
  );
}

async function maybeBuildPiTerminalEvent(
  event: PiRpcEvent,
  context: PiEventContext,
  transport: PiRpcTransport,
  terminalTracker: ReturnType<typeof createRuntimeTerminalEventTracker>,
): Promise<Extract<RuntimeEvent, { type: "turn.complete" | "turn.failed" | "turn.interrupted" }> | null> {
  const rawEvent = event as Record<string, unknown>;
  if (shouldIgnoreStalePiTerminal(event, context)) {
    return null;
  }

  if (event.type === "turn_end") {
    const message = asPiAgentMessage(event.message);
    if (message?.role === "assistant") {
      context.lastAssistantMessage = message;
    }
    const stopReason = firstString(message?.stopReason);
    if (stopReason === "aborted") {
      return terminalTracker.interrupt({
        rawEvent,
        metadata: buildPiEventMetadata(rawEvent, context),
      });
    }
    if (stopReason === "error") {
      const errorMessage = firstString(message?.errorMessage) ?? "Pi turn failed";
      // OpenAI-compatible clients (pi with DeepSeek/OpenRouter/...) report a
      // transport drop as a plain turn_error with a provider-generated message
      // and zeroed usage. Without the transport kind the host treats it as a
      // fatal visible failure and never runs the silent stash + restart path.
      const failureKind = classifyTransportFailureKind(errorMessage);
      return terminalTracker.fail({
        error: errorMessage,
        recoverable: true,
        ...(failureKind ? { failureKind } : {}),
        rawEvent,
        metadata: buildPiEventMetadata(rawEvent, context),
      });
    }
  }

  if (event.type !== "agent_end") {
    return null;
  }

  const messages = Array.isArray(event.messages) ? event.messages : [];
  const lastAssistant = findLastAssistantMessage(messages) ?? context.lastAssistantMessage;
  context.lastAssistantMessage = lastAssistant;
  context.state = await readPiState(transport, context.state);
  const sessionState = buildPiRuntimeSessionState(context.state, context.cwd, context.contextWindow);
  const providerSessionId = readPiProviderSessionId(context.state);
  const metadata = buildPiEventMetadata(rawEvent, context);

  const terminal: RuntimeEvent = {
    type: "turn.complete",
    ...(providerSessionId ? { providerSessionId } : {}),
    ...(sessionState ? { session: sessionState } : {}),
    execution: buildPiExecutionMetadata(lastAssistant, context.state),
    usage: mapPiUsage(lastAssistant?.usage),
    rawEvent,
    metadata,
  };

  return terminalTracker.accept(terminal) ? terminal : null;
}

async function controlPiRuntime(
  state: PiSessionRuntimeState,
  request: RuntimeControlRequest,
  modelBroker?: RuntimeStartRequest["modelBroker"],
): Promise<RuntimeControlResult> {
  const buildState = (): RuntimeControlState => ({
    provider: "pi",
    threadId: firstString(state.currentState?.sessionId),
    activeTurn: state.activeTurn,
    supportedOperations: PI_RUNTIME_CONTROL_OPERATIONS,
  });
  const transport = state.transport;

  if (!transport) {
    return failControl(request, "Pi RPC transport is not connected", buildState());
  }

  try {
    switch (request.operation) {
      case "turn.interrupt":
        state.interrupted = true;
        return okControl(request, await sendPiCommand(transport, { type: "abort" }), buildState());
      case "turn.steer":
        if (!state.activeTurn && !state.started) {
          state.pendingSteers.push(request.text ?? "");
          return okControl(
            request,
            {
              type: "response",
              command: "steer",
              success: true,
              queued: true,
              data: {
                queued: true,
                reason: "provider_starting",
              },
            },
            buildState(),
          );
        }
        return okControl(
          request,
          await sendPiCommand(transport, { type: "steer", message: request.text ?? "" }),
          buildState(),
        );
      case "turn.follow_up":
        if (!state.activeTurn) {
          return failControl(request, "Pi turn.follow_up requires an active turn", buildState());
        }
        return okControl(
          request,
          await sendPiCommand(transport, { type: "follow_up", message: request.text ?? "" }),
          buildState(),
        );
      case "model.set": {
        const model = firstString(request.params?.model, request.text);
        if (!model) {
          return failControl(request, "Missing model for Pi model.set", buildState());
        }
        if (modelBroker && model !== modelBroker.model) {
          return failControl(
            request,
            "Changing models requires resolving a matching model-broker route.",
            buildState(),
          );
        }
        state.requestedModel = model;
        if (!state.started) {
          return okControl(
            request,
            {
              type: "response",
              command: "set_model",
              success: true,
              queued: true,
              data: {
                queued: true,
                reason: "provider_starting",
              },
            },
            buildState(),
          );
        }
        const response = await sendPiCommand(transport, resolvePiSetModelCommand(model, modelBroker));
        state.appliedModel = model;
        state.appliedThinkingLevel = undefined;
        return okControl(request, response, buildState());
      }
      case "thinking.set": {
        const level = normalizePiThinkingLevel(firstString(request.params?.level, request.text));
        if (!level) {
          return failControl(request, "Missing or invalid thinking level for Pi thinking.set", buildState());
        }
        if (!state.started) {
          state.requestedThinkingLevel = level;
          return okControl(
            request,
            {
              type: "response",
              command: "set_thinking_level",
              success: true,
              queued: true,
              data: { queued: true, reason: "provider_starting" },
            },
            buildState(),
          );
        }
        const response = await applyPiThinkingLevel(transport, state, level);
        state.requestedThinkingLevel = level;
        return okControl(request, response, buildState());
      }
      case "session.new":
        return okControl(request, await sendPiCommand(transport, { type: "new_session" }), buildState());
      case "session.read": {
        const response = await sendPiCommand(transport, { type: "get_state" });
        state.currentState = asPiSessionState(response.data) ?? state.currentState;
        return okControl(request, response, buildState());
      }
      case "session.switch": {
        const sessionPath = firstString(request.path, request.params?.sessionPath, request.text);
        if (!sessionPath) {
          return failControl(request, "Missing session path for Pi session.switch", buildState());
        }
        return okControl(
          request,
          await sendPiCommand(transport, { type: "switch_session", sessionPath }),
          buildState(),
        );
      }
      case "session.compact":
        try {
          return okControl(
            request,
            await sendPiCommand(transport, {
              type: "compact",
              customInstructions: firstString(request.params?.customInstructions, request.text),
            }),
            buildState(),
          );
        } catch (error) {
          return failControl(
            request,
            explainPiCommandFailure(error, "compact", state.contextSaturation ?? null),
            buildState(),
          );
        }
      default:
        return {
          ...failControl(request, `Pi runtime does not support ${request.operation}`, buildState()),
          code: RUNTIME_OPERATION_UNSUPPORTED,
        };
    }
  } catch (error) {
    return failControl(request, error instanceof Error ? error.message : String(error), buildState());
  }
}

function okControl(
  request: RuntimeControlRequest,
  response: PiRpcResponse,
  state: RuntimeControlState,
): RuntimeControlResult {
  return {
    ok: true,
    operation: request.operation,
    data: {
      response,
    },
    state,
  };
}

function failControl(request: RuntimeControlRequest, error: string, state: RuntimeControlState): RuntimeControlResult {
  return {
    ok: false,
    operation: request.operation,
    state,
    error,
  };
}

async function resumePiSessionIfNeeded(
  transport: PiRpcTransport,
  input: RuntimeStartRequest,
  currentState?: PiRpcSessionState,
): Promise<boolean> {
  const sessionFile = firstString(
    currentState?.sessionFile,
    input.resumeSession?.params?.sessionFile,
    input.resumeSession?.params?.filePath,
    input.resumeSession?.params?.path,
    input.resume,
  );
  if (!sessionFile) {
    return false;
  }
  await sendPiCommand(transport, { type: "switch_session", sessionPath: sessionFile });
  return true;
}

async function readPiState(
  transport: PiRpcTransport,
  fallback?: PiRpcSessionState,
): Promise<PiRpcSessionState | undefined> {
  try {
    const response = await sendPiCommand(transport, { type: "get_state" });
    return asPiSessionState(response.data) ?? fallback;
  } catch {
    return fallback;
  }
}

async function applyPiThinkingLevel(
  transport: PiRpcTransport,
  state: PiSessionRuntimeState,
  level: PiThinkingLevel,
): Promise<PiRpcResponse> {
  let response: PiRpcResponse;
  try {
    response = await sendPiCommand(transport, { type: "set_thinking_level", level });
  } catch (error) {
    throw new PiThinkingLevelSwitchError(level, error);
  }
  state.appliedThinkingLevel = level;
  state.currentState = await readPiState(transport, state.currentState);
  return response;
}

async function configurePiQueueModes(transport: PiRpcTransport, state: PiSessionRuntimeState): Promise<void> {
  // Pi defaults steering to one-at-a-time. Ravi channel prompts should not become
  // serial assistant turns; they should be drained together at Pi's next steer poll.
  if (state.currentState?.steeringMode === "all") {
    return;
  }
  await sendPiCommand(transport, { type: "set_steering_mode", mode: "all" });
  state.currentState = {
    ...(state.currentState ?? {}),
    steeringMode: "all",
  };
}

async function flushPendingPiSteers(transport: PiRpcTransport, state: PiSessionRuntimeState): Promise<void> {
  if (state.pendingSteers.length === 0) {
    return;
  }
  const pending = state.pendingSteers.splice(0);
  for (const message of pending) {
    await sendPiCommand(transport, { type: "steer", message });
  }
}

async function sendPiCommand(transport: PiRpcTransport, command: PiRpcCommand): Promise<PiRpcResponse> {
  const response = await transport.send(command);
  if (!response.success) {
    throw new Error(response.error ?? `Pi RPC command ${command.type} failed`);
  }
  return response;
}

interface PiPromptContextGate {
  stop: boolean;
  contextWindow?: number;
  events: RuntimeEvent[];
}

/**
 * Read Pi's context estimate before the prompt RPC.
 * Compaction is a blocking LLM call that Pi runs inside prompt preflight, so a
 * near-full session must compact on the dedicated budget (or refuse) before
 * the short prompt timeout starts.
 */
async function gatePiPromptForContextSaturation(
  transport: PiRpcTransport,
  state: PiSessionRuntimeState,
): Promise<PiPromptContextGate> {
  const saturation = await readPiPromptSaturation(transport, state);
  state.contextSaturation = saturation;
  if (saturation && saturation.level === "ok") {
    state.saturationNoticeLevel = null;
  }
  const contextWindow = saturation?.limitTokens;
  if (!saturation || saturation.level === "ok") {
    return { stop: false, contextWindow, events: [] };
  }

  const events: RuntimeEvent[] = [];
  if (saturation.level === "warn") {
    pushPiSaturationNotice(events, state, saturation);
    return { stop: false, contextWindow, events };
  }

  let compactError: unknown;
  try {
    await sendPiCommand(transport, { type: "compact" });
  } catch (error) {
    compactError = error;
  }
  drainPendingPiEvents(transport);

  if (compactError) {
    const message = explainPiCommandFailure(compactError, "compact", saturation);
    events.push(piContextSaturationFailureEvent(message, saturation));
    return { stop: true, contextWindow, events };
  }

  const after = await readPiPromptSaturation(transport, state);
  state.contextSaturation = after ?? saturation;
  const nextWindow = after?.limitTokens ?? contextWindow;
  if (after?.level === "critical") {
    events.push(piContextSaturationFailureEvent(formatPiContextSaturationRefusal(after), after));
    return { stop: true, contextWindow: nextWindow, events };
  }
  if (after?.level === "warn") {
    pushPiSaturationNotice(events, state, after);
  }
  return { stop: false, contextWindow: nextWindow, events };
}

async function readPiPromptSaturation(
  transport: PiRpcTransport,
  state: PiSessionRuntimeState,
): Promise<PiContextSaturation | null> {
  try {
    const response = await transport.send({ type: "get_session_stats" });
    if (!response.success) return null;
    const reading = readPiContextUsage(response.data) ?? {
      tokens: null,
      contextWindow: readPiModelContextWindow(state.currentState),
      percent: null,
    };
    if (reading.contextWindow === null) {
      reading.contextWindow = readPiModelContextWindow(state.currentState);
    }
    return classifyPiContextSaturation(reading);
  } catch (error) {
    if (isPiRpcTimeoutError(error)) {
      log.warn("Pi context stats timed out before prompt", { error: error instanceof Error ? error.message : error });
    }
    return null;
  }
}

function pushPiSaturationNotice(
  events: RuntimeEvent[],
  state: PiSessionRuntimeState,
  saturation: PiContextSaturation,
): void {
  if (state.saturationNoticeLevel === saturation.level) return;
  state.saturationNoticeLevel = saturation.level;
  const message = formatPiContextSaturationWarning(saturation);
  events.push({
    type: "status",
    status: "thinking",
    rawEvent: piContextSaturationRawEvent(saturation, message),
  });
}

function piContextSaturationFailureEvent(message: string, saturation: PiContextSaturation): RuntimeEvent {
  return {
    type: "turn.failed",
    error: message,
    recoverable: true,
    rawEvent: piContextSaturationRawEvent(
      saturation,
      message.startsWith("Context compaction stalled") ? formatPiCompactionStallFailure(saturation) : message,
    ),
  };
}

function resolvePiSetModelCommand(
  model: string,
  modelBroker?: RuntimeStartRequest["modelBroker"],
): { type: "set_model"; provider: string; modelId: string } {
  const parsed = parsePiModelSelector(model);
  return {
    type: "set_model",
    provider: modelBroker
      ? resolveRuntimeModelBrokerLocalProviderId(modelBroker)
      : (parsed.provider ?? defaultPiModelProvider()),
    modelId: modelBroker ? resolveRuntimeModelBrokerProviderModel(modelBroker) : (parsed.modelId ?? model),
  };
}

function refreshPiStartInputModel(
  startInput: PiRpcStartInput,
  requestedModel: string | undefined,
  modelBroker?: RuntimeStartRequest["modelBroker"],
): void {
  const parsed = parsePiModelSelector(requestedModel);
  startInput.provider = modelBroker ? resolveRuntimeModelBrokerLocalProviderId(modelBroker) : parsed.provider;
  startInput.model = parsed.modelId;
  startInput.modelArg = modelBroker
    ? `${resolveRuntimeModelBrokerLocalProviderId(modelBroker)}/${resolveRuntimeModelBrokerProviderModel(modelBroker)}`
    : parsed.modelArg;
}

function piSessionReportedModel(state?: PiRpcSessionState): { provider?: string; id: string } | null {
  const model = isRecord(state?.model) ? state.model : undefined;
  const id = firstString(model?.id, model?.name);
  if (!id) {
    return null;
  }
  return {
    ...(firstString(model?.provider) ? { provider: firstString(model?.provider) } : {}),
    id,
  };
}

function piSessionMatchesRequestedModel(
  state: PiRpcSessionState | undefined,
  command: { provider: string; modelId: string },
): boolean {
  const reported = piSessionReportedModel(state);
  if (!reported) {
    return false;
  }
  const idMatches =
    reported.id === command.modelId ||
    reported.id === `${command.provider}/${command.modelId}` ||
    reported.id.endsWith(`/${command.modelId}`);
  const providerMatches = !reported.provider || reported.provider === command.provider;
  return idMatches && providerMatches;
}

async function applyPiSetModel(
  transport: PiRpcTransport,
  state: PiSessionRuntimeState,
  model: string,
  modelBroker: RuntimeStartRequest["modelBroker"] | undefined,
  options: { verify: boolean },
): Promise<void> {
  const command = resolvePiSetModelCommand(model, modelBroker);
  await sendPiCommand(transport, command);
  state.currentState = await readPiState(transport, state.currentState);
  if (
    options.verify &&
    piSessionReportedModel(state.currentState) &&
    !piSessionMatchesRequestedModel(state.currentState, command)
  ) {
    throw new Error(`Pi set_model did not apply ${model}`);
  }
  state.appliedModel = model;
  state.appliedThinkingLevel = undefined;
}

async function applyPiRequestedModelAfterStart(
  transport: PiRpcTransport,
  state: PiSessionRuntimeState,
  modelBroker: RuntimeStartRequest["modelBroker"] | undefined,
  options: { force: boolean },
): Promise<void> {
  const requested = state.requestedModel?.trim();
  if (!requested) {
    return;
  }
  const command = resolvePiSetModelCommand(requested, modelBroker);
  const reported = piSessionReportedModel(state.currentState);
  if (!options.force && !reported) {
    return;
  }
  if (reported && piSessionMatchesRequestedModel(state.currentState, command)) {
    return;
  }
  await applyPiSetModel(transport, state, requested, modelBroker, { verify: Boolean(reported) });
}

function sendPiPrompt(transport: PiRpcTransport, prompt: string): Promise<PiRpcResponse> {
  return transport.send({
    type: "prompt",
    message: prompt,
  });
}

export function isPiBusyResponse(response: PiRpcResponse): boolean {
  if (response.success) return false;
  return isPiAlreadyProcessingError(response.error);
}

export function isPiAlreadyProcessingError(error: unknown): boolean {
  const text = typeof error === "string" ? error : "";
  return text.toLowerCase().includes("already processing");
}

function isPiSessionBusy(session?: PiRpcSessionState): boolean {
  return session?.isStreaming === true || session?.isProcessing === true || session?.isCompacting === true;
}

function drainPendingPiEvents(transport: PiRpcTransport): PiRpcEvent[] {
  return transport.drainPendingEvents?.() ?? [];
}

async function recoverPiAfterInterrupt(transport: PiRpcTransport, state: PiSessionRuntimeState): Promise<boolean> {
  await safePiCommand(transport, { type: "abort" });
  drainPendingPiEvents(transport);
  const current = await readPiState(transport, state.currentState);
  state.currentState = current;
  return !isPiSessionBusy(current);
}

function shouldIgnoreStalePiTerminal(event: PiRpcEvent, context: PiEventContext): boolean {
  if (!context.ignoreStaleTerminals || context.lifecycleStarted) {
    return false;
  }
  return event.type === "turn_end" || event.type === "agent_end";
}

async function sendPiPromptOrRecover(
  transport: PiRpcTransport,
  prompt: string,
  signal: AbortSignal,
  restartTransport: () => Promise<boolean>,
  state: PiSessionRuntimeState,
): Promise<PiRpcResponse> {
  const response = await sendPiPromptWithBusyRetry(transport, prompt, signal);
  if (!isPiBusyResponse(response) || signal.aborted) {
    return response;
  }
  if (!(await restartTransport())) {
    return response;
  }
  state.ignoreStaleTerminals = false;
  const nextTransport = state.transport;
  if (!nextTransport) {
    return response;
  }
  return sendPiPromptWithBusyRetry(nextTransport, prompt, signal);
}

function piPromptBackoffMs(attempt: number): number | undefined {
  return PI_PROMPT_BUSY_BACKOFF_MS[attempt];
}

async function waitWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return true;
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(true);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function sendPiPromptWithBusyRetry(
  transport: PiRpcTransport,
  prompt: string,
  signal: AbortSignal,
): Promise<PiRpcResponse> {
  let attempt = 0;
  let response = await sendPiPrompt(transport, prompt);
  while (isPiBusyResponse(response)) {
    const delayMs = piPromptBackoffMs(attempt);
    if (delayMs === undefined) {
      return response;
    }
    if (await waitWithAbort(delayMs, signal)) {
      return response;
    }
    attempt += 1;
    response = await sendPiPrompt(transport, prompt);
  }
  return response;
}

function isPiTransportDisconnectedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("Pi RPC transport is not connected") ||
    message.includes("Pi RPC transport closed") ||
    message.includes("Pi RPC process closed") ||
    message.includes("Pi RPC process exited")
  );
}

async function safePiCommand(transport: PiRpcTransport, command: PiRpcCommand): Promise<void> {
  try {
    await sendPiCommand(transport, command);
  } catch {
    // Interrupt paths must be best-effort. The stream terminality layer handles
    // subprocess exit or missing terminal events.
  }
}

/**
 * Linux caps a single argv/env string at 128 KiB (MAX_ARG_STRLEN) and the whole
 * argv+env block at 128 KiB (MAX_ARG_PAGES). A large system-prompt append — the
 * tool catalog advertised on CLI turns can push it past half a megabyte — makes
 * posix_spawn fail with E2BIG before Pi ever starts. Pi accepts a path for
 * --append-system-prompt and reads the file contents, so above this budget we
 * spill the append to disk and keep only the path in argv.
 */
export const PI_INLINE_PROMPT_BYTE_LIMIT = 60_000;

export function spillPiSystemPromptAppend(args: string[], options: { limit?: number; dir?: string } = {}): () => void {
  const noop = () => undefined;
  const limit = options.limit ?? PI_INLINE_PROMPT_BYTE_LIMIT;
  const index = args.indexOf("--append-system-prompt");
  if (index < 0 || index + 1 >= args.length) return noop;
  const prompt = args[index + 1] ?? "";
  if (Buffer.byteLength(prompt, "utf8") <= limit) return noop;

  try {
    const dir = options.dir ?? join(homedir(), ".ravi", "pi-prompts");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const digest = createHash("sha256").update(prompt).digest("hex").slice(0, 16);
    const path = join(dir, `prompt-${digest}.md`);
    publishSpillFile(path, prompt);
    pruneSpillFiles(dir, "prompt-", ".md");
    args[index + 1] = path;
    // Content-addressed: another transport may be spawning with the same path,
    // so the file is kept until the age-based prune reclaims it.
    return noop;
  } catch (error) {
    log.warn("Pi system prompt append too large for argv and could not be spilled to disk", {
      error: error instanceof Error ? error.message : error,
      bytes: Buffer.byteLength(prompt, "utf8"),
    });
    return noop;
  }
}

export function buildPiRpcProcessArgs(input: PiRpcStartInput, commandArgs: string[] = []): string[] {
  const args = [...commandArgs, "--mode", "rpc"];
  const modelArg = input.modelArg ?? input.model;

  if (input.provider) {
    args.push("--provider", input.provider);
  }
  if (modelArg) {
    args.push("--model", modelArg);
  }
  if (input.thinkingLevel) {
    args.push("--thinking", input.thinkingLevel);
  }
  const systemPromptAppend = input.systemPromptAppend?.trim();
  if (systemPromptAppend) {
    args.push("--append-system-prompt", systemPromptAppend);
  }
  if (input.extensionPath) {
    args.push("--extension", input.extensionPath);
  }
  if (input.disableNativeSkillDiscovery) {
    args.push("--no-skills");
  }
  if (input.disableContextFiles) {
    args.push("--no-context-files");
  }
  if (input.allowedTools && input.allowedTools.length > 0) {
    args.push("--tools", input.allowedTools.join(","));
  }

  return args;
}

async function awaitPiPermissionHooksReady(
  transport: PiRpcTransport,
  eventIterator: AsyncIterator<PiRpcEvent>,
  timeoutMs: number,
  abortSignal: AbortSignal,
): Promise<PiRpcEvent[]> {
  const buffered: PiRpcEvent[] = [];
  const consume = (event: PiRpcEvent): boolean => {
    if (isPiPermissionHooksReadyEvent(event)) {
      return true;
    }
    if (event.type === "extension_error") {
      const extensionPath = firstString(event.extensionPath) ?? "";
      if (!extensionPath || extensionPath.includes(PI_PERMISSION_EXTENSION_FILENAME)) {
        throw new PiPermissionBridgeError(
          `Pi permission extension failed: ${firstString(event.error) ?? "unknown error"}`,
        );
      }
    }
    if (event.type === "tool_execution_start") {
      throw new PiPermissionBridgeError(
        "Pi tool started before permission hooks were confirmed live. Refusing ungoverned ravi-host execution.",
      );
    }
    buffered.push(event);
    return false;
  };

  for (const event of transport.drainPendingEvents?.() ?? []) {
    if (consume(event)) {
      return buffered;
    }
  }

  const deadline = Date.now() + timeoutMs;
  while (!abortSignal.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    const next = await Promise.race([
      eventIterator.next().then((result) => ({ kind: "event" as const, result })),
      waitWithAbort(remaining, abortSignal).then((aborted) => ({
        kind: aborted ? ("abort" as const) : ("timeout" as const),
      })),
    ]);
    if (next.kind !== "event") {
      if (next.kind === "abort") {
        throw new PiPermissionBridgeError("Pi permission handshake aborted before hooks were confirmed live.");
      }
      break;
    }
    if (next.result.done) {
      break;
    }
    if (consume(next.result.value)) {
      return buffered;
    }
  }

  throw new PiPermissionBridgeError(PI_PERMISSION_BRIDGE_UNAVAILABLE_MESSAGE);
}

async function* answerPiExtensionUiRequest(
  transport: PiRpcTransport,
  event: PiRpcEvent,
  input: RuntimeStartRequest,
): AsyncGenerator<RuntimeEvent> {
  const dynamicRequest = parsePiDynamicToolUiRequest(event);
  if (dynamicRequest) {
    if (!transport.writeMessage) {
      throw new Error("Pi RPC transport cannot answer extension UI dynamic tool requests");
    }
    let result: RuntimeDynamicToolCallResult;
    try {
      result = input.handleRuntimeToolCall
        ? await input.handleRuntimeToolCall({
            toolName: dynamicRequest.toolName,
            callId: dynamicRequest.toolCallId,
            arguments: dynamicRequest.arguments,
          })
        : {
            success: false,
            contentItems: [],
            reason: "Ravi host tool execution is unavailable for this turn.",
          };
    } catch (error) {
      result = {
        success: false,
        contentItems: [],
        reason: error instanceof Error ? error.message : "Ravi host tool execution failed.",
      };
    }
    if (result.success) {
      log.info("Answered Pi dynamic tool request", {
        toolName: dynamicRequest.toolName,
        success: true,
      });
    } else {
      // A failed host tool used to log only success=false: the cause reached nobody.
      log.warn("Pi dynamic tool request failed", {
        toolName: dynamicRequest.toolName,
        success: false,
        reason: piDynamicToolFailureReason(result) ?? "no reason or text in the failed result",
      });
    }
    await transport.writeMessage(formatPiDynamicToolUiResponse(dynamicRequest, result));
    return;
  }
  if (isPiDynamicToolUiTitle(event) && typeof event.id === "string" && event.id) {
    // A host-tool request we cannot read must still get an answer the bridge
    // understands; cancelling it reads as "bridge did not answer" in the turn.
    if (!transport.writeMessage) {
      throw new Error("Pi RPC transport cannot answer extension UI dynamic tool requests");
    }
    log.warn("Unreadable Pi dynamic tool request", {
      method: typeof event.method === "string" ? event.method : undefined,
      fields: Object.keys(event).filter((key) => key !== "type" && key !== "id"),
    });
    await transport.writeMessage(
      formatPiDynamicToolUiResponse(
        { id: event.id, toolName: "unknown", arguments: {} },
        {
          success: false,
          contentItems: [],
          reason: "Ravi could not read this dynamic tool request (no toolName in the bridge payload).",
        },
      ),
    );
    return;
  }
  let rewrite: Extract<RuntimeEvent, { type: "tool.command_rewritten" }> | undefined;
  const response = await resolvePiExtensionUiResponse(event, {
    onCommandRewrite(toolUseId, originalCommand, command) {
      rewrite = { type: "tool.command_rewritten", toolUseId, originalCommand, command };
    },
    canUseTool: input.canUseTool,
    approveRuntimeRequest: input.approveRuntimeRequest,
    allowedSkills: input.allowedSkills,
    agentId: input.agentId,
    dynamicToolNames: new Set((input.dynamicTools ?? []).map((tool) => tool.name)),
  });
  if (!response) {
    return;
  }
  if (!transport.writeMessage) {
    throw new Error("Pi RPC transport cannot answer extension UI permission requests");
  }
  // Pin the approved observation before releasing the shell. Only the input()
  // bridge can apply an edit. Legacy boolean dialogs cannot.
  if (rewrite && event.method === "input") yield rewrite;
  await transport.writeMessage(response);
}

function attachStrictJsonlLineReader(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const emitLine = (line: string) => {
    onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };

  const onData = (chunk: string | Buffer) => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk);
    while (true) {
      const newlineIndex = buffer.indexOf("\n");
      if (newlineIndex === -1) {
        return;
      }
      emitLine(buffer.slice(0, newlineIndex));
      buffer = buffer.slice(newlineIndex + 1);
    }
  };

  const onEnd = () => {
    buffer += decoder.end();
    if (buffer.length > 0) {
      emitLine(buffer);
      buffer = "";
    }
  };

  stream.on("data", onData);
  stream.on("end", onEnd);

  return () => {
    stream.off("data", onData);
    stream.off("end", onEnd);
  };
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
    drain() {
      return values.splice(0, values.length);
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

function parsePiModelSelector(model: string | undefined): { provider?: string; modelId?: string; modelArg?: string } {
  const value = model?.trim();
  if (!value) {
    return {};
  }

  const slashIndex = value.indexOf("/");
  if (slashIndex > 0 && slashIndex < value.length - 1) {
    return {
      provider: value.slice(0, slashIndex),
      modelId: value.slice(slashIndex + 1),
      modelArg: value,
    };
  }

  return {
    modelId: value,
    modelArg: value,
  };
}

function defaultPiModelProvider(): string {
  return process.env.RAVI_PI_PROVIDER?.trim() || process.env.PI_PROVIDER?.trim() || DEFAULT_PI_MODEL_PROVIDER;
}

function toPiThinkingLevel(
  effort: RuntimeStartRequest["effort"],
  thinking: RuntimeStartRequest["thinking"],
): PiThinkingLevel | undefined {
  if (thinking === "off") {
    return "off";
  }
  if (thinking === "verbose" && !effort) {
    return "high";
  }
  return normalizePiThinkingLevel(effort) ?? (thinking === "normal" ? "medium" : undefined);
}

function normalizePiThinkingLevel(value?: string): PiThinkingLevel | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "none") return "off";
  if (normalized === "max" || normalized === "ultra") return "xhigh";
  if (
    normalized === "off" ||
    normalized === "minimal" ||
    normalized === "low" ||
    normalized === "medium" ||
    normalized === "high" ||
    normalized === "xhigh"
  ) {
    return normalized;
  }
  return undefined;
}

function extractPromptText(message: RuntimePromptMessage): string {
  return message.message.content.trim();
}

function buildPiEventMetadata(rawEvent: Record<string, unknown>, context: PiEventContext): RuntimeEventMetadata {
  const sessionId = firstString(context.state?.sessionId);
  const sessionName = firstString(context.state?.sessionName);
  const item = buildPiItemMetadata(asPiAgentMessage(rawEvent.message), context, undefined);
  return {
    provider: "pi",
    nativeEvent: firstString(rawEvent.type),
    ...(sessionId || sessionName
      ? {
          thread: {
            ...(sessionId ? { id: sessionId } : {}),
            ...(sessionName ? { title: sessionName } : {}),
          },
        }
      : {}),
    ...(context.activeTurnId
      ? {
          turn: {
            id: context.activeTurnId,
          },
        }
      : {}),
    ...(item.id || item.type ? { item } : {}),
  };
}

function buildPiItemMetadata(message: PiAgentMessage | undefined, context: PiEventContext, status: string | undefined) {
  const id =
    firstString(message?.responseId) ??
    (typeof message?.timestamp === "number" ? `${firstString(message.role) ?? "message"}-${message.timestamp}` : "");
  return {
    ...(id ? { id } : {}),
    ...(firstString(message?.role) ? { type: firstString(message?.role) } : {}),
    ...(status ? { status } : {}),
    ...(context.activeTurnId ? { parentId: context.activeTurnId } : {}),
  };
}

function buildPiToolUse(event: PiRpcEvent): RuntimeToolUse | null {
  const id = firstString(event.toolCallId);
  const name = firstString(event.toolName);
  if (!id || !name) {
    return null;
  }
  return {
    id,
    name,
    input: event.args,
  };
}

function buildPiRuntimeSessionState(
  state: PiRpcSessionState | undefined,
  cwd: string,
  contextWindow?: number,
): RuntimeSessionState | undefined {
  if (!state && !contextWindow) {
    return undefined;
  }

  const sessionFile = firstString(state?.sessionFile);
  const sessionId = firstString(state?.sessionId);
  const sessionName = firstString(state?.sessionName);
  const model = isRecord(state?.model) ? state.model : undefined;
  const modelProvider = firstString(model?.provider);
  const modelId = firstString(model?.id);
  const displayId = sessionName ?? sessionId ?? (sessionFile ? basename(sessionFile) : undefined);

  return {
    params: {
      integration: "rpc",
      cwd,
      ...(sessionFile ? { sessionFile } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionName ? { sessionName } : {}),
      ...(modelProvider ? { modelProvider } : {}),
      ...(modelId ? { modelId } : {}),
      ...(firstString(state?.thinkingLevel) ? { thinkingLevel: firstString(state?.thinkingLevel) } : {}),
      ...(contextWindow ? { contextWindow } : {}),
    },
    displayId: displayId ?? null,
  };
}

function attachPiSkillVisibility(event: RuntimeEvent, skillVisibility: RuntimeSkillVisibilitySnapshot): void {
  if (event.type !== "turn.complete" || !event.session?.params) {
    return;
  }
  event.session.params.skillVisibility = skillVisibility;
}

function readPiProviderSessionId(state: PiRpcSessionState | undefined): string | undefined {
  return firstString(state?.sessionFile, state?.sessionId);
}

function buildPiExecutionMetadata(
  assistant: PiAgentMessage | undefined,
  state: PiRpcSessionState | undefined,
): RuntimeExecutionMetadata {
  const model = isRecord(state?.model) ? state?.model : undefined;
  return {
    provider: firstString(assistant?.provider, model?.provider) ?? null,
    model: firstString(assistant?.model, model?.id, model?.name) ?? null,
    billingType: "unknown",
  };
}

function mapPiUsage(usage: PiUsage | undefined): RuntimeUsage {
  return {
    inputTokens: numberOrZero(usage?.input),
    outputTokens: numberOrZero(usage?.output),
    cacheReadTokens: numberOrZero(usage?.cacheRead),
    cacheCreationTokens: numberOrZero(usage?.cacheWrite),
  };
}

function extractPiAssistantTexts(message: PiAgentMessage): string[] {
  const content = message.content;
  if (typeof content === "string") {
    return content.trim() ? [content.trim()] : [];
  }
  if (!Array.isArray(content)) {
    return [];
  }
  const blocks: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
      blocks.push(block.text);
    }
  }
  return coalesceAssistantTextBlocks(blocks);
}

function findLastAssistantMessage(messages: unknown[]): PiAgentMessage | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = asPiAgentMessage(messages[index]);
    if (message?.role === "assistant") {
      return message;
    }
  }
  return undefined;
}

function asPiAgentMessage(value: unknown): PiAgentMessage | undefined {
  return isRecord(value) ? (value as PiAgentMessage) : undefined;
}

function asPiSessionState(value: unknown): PiRpcSessionState | undefined {
  return isRecord(value) ? (value as PiRpcSessionState) : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
