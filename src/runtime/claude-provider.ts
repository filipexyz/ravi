import {
  query,
  type HookCallback,
  type McpServerConfig,
  type Options,
  type PermissionResult,
  type Query,
  type SDKAssistantMessageError,
  type Settings,
} from "@anthropic-ai/claude-agent-sdk";
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import type {
  RuntimeEvent,
  RuntimeExecutionMetadata,
  RuntimePrepareSessionRequest,
  RuntimePrepareSessionResult,
  RuntimeProviderLimitRejection,
  RuntimeReportedMcpServers,
  RuntimeSessionState,
  RuntimeSessionHandle,
  RuntimeSkillVisibilitySnapshot,
  RuntimeStartRequest,
  RuntimeThinking,
  RuntimeStatus,
  SessionRuntimeProvider,
} from "./types.js";
import { toStrongestCompatibleRuntimeEffort } from "./effort.js";
import { buildPluginSkillVisibilitySnapshot, emptySkillVisibilitySnapshot } from "./skill-visibility.js";
import { ClaudeBackgroundTasks } from "./claude-background-tasks.js";
import type { NativeBackgroundTaskObservation } from "./background-work.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { createRuntimeTerminalEventTracker, type RuntimeFailedTerminalInput } from "./terminality.js";
import { materializeRuntimeModelBroker } from "./model-broker-materializer.js";
import { SANITIZED_ENV_VARS } from "../hooks/sanitize-bash.js";
import { logger } from "../utils/logger.js";
import { coalesceAssistantTextBlocks } from "./assistant-transcript.js";
import { createRaviNativeMcpServer, filterNativeDynamicTools, RAVI_NATIVE_MCP_SERVER_NAME } from "./native-tools.js";
import { RAVI_TURN_NO_SHELL_ENV } from "../permissions/source/hold.js";
import { applyClaudeRequiredPromptEnv } from "./claude-prompt-env.js";
import { isRuntimeProviderLoginStub } from "./provider-login-stub.js";
import { normalizeProviderResetEpochMs } from "./credential-reset-time.js";
import {
  CLAUDE_INHERITED_AUTH_ENV_KEYS,
  RAVI_CLAUDE_MANAGED_AUTH_ENV,
  describeResolvedSecretShapeMismatch,
} from "./credential-secret-shape.js";

const nodeRequire = createRequire(import.meta.url);
const claudeLog = logger.child("claude-provider");
const CLAUDE_CODE_EXECUTABLE_ENV_KEYS = ["RAVI_CLAUDE_CODE_EXECUTABLE", "CLAUDE_CODE_EXECUTABLE"] as const;
const CLAUDE_CODE_AUTH_ENV_KEYS = CLAUDE_INHERITED_AUTH_ENV_KEYS;

/**
 * Discover the agent's own local skills (its curated arsenal) from the setting
 * source directories the Claude runtime loads via `settingSources`:
 * `<cwd>/.claude/skills` for "project" and `~/.claude/skills` for "user".
 *
 * spec: skills/scoping/per-agent-visibility (Invariant F/B — no-break).
 *
 * `Options.skills`, when set, filters EVERY discovered skill — plugins AND
 * these local ones. `resolveAgentSkills` is provider-agnostic and cannot know
 * these filesystem sources, so the Claude adapter unions them back in: an agent
 * must never lose the skills placed directly in its own workspace.
 */
function listLocalSkillNames(cwd: string | undefined, settingSources: ("user" | "project")[] | undefined): string[] {
  const sources = settingSources ?? ["project"];
  const dirs: string[] = [];
  if (sources.includes("project") && cwd) {
    dirs.push(join(cwd, ".claude", "skills"));
  }
  if (sources.includes("user")) {
    dirs.push(join(homedir(), ".claude", "skills"));
  }
  const names = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) {
      continue;
    }
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && existsSync(join(dir, entry.name, "SKILL.md"))) {
          names.add(entry.name);
        }
      }
    } catch {
      // An unreadable skill dir contributes nothing; it must never throw into session start.
    }
  }
  return [...names];
}

/**
 * When a per-agent skill allowlist is active, ensure the agent's own local
 * skills survive the `Options.skills` filter. No-op when no allowlist is set
 * (Invariant F — grandfather / full visibility) or when there are no local
 * skills to add.
 */
export function withLocalSkillsPreserved(input: RuntimeStartRequest): RuntimeStartRequest {
  if (!input.allowedSkills || input.allowedSkills.length === 0) {
    return input;
  }
  const localSkills = listLocalSkillNames(input.cwd, input.settingSources);
  if (localSkills.length === 0) {
    return input;
  }
  return { ...input, allowedSkills: [...new Set([...input.allowedSkills, ...localSkills])] };
}

export interface ClaudeRuntimeProvider extends SessionRuntimeProvider {
  startSession(input: RuntimeStartRequest): RuntimeSessionHandle;
}

export function createClaudeRuntimeProvider(): ClaudeRuntimeProvider {
  return {
    id: "claude",
    getCapabilities() {
      return {
        runtimeControl: {
          supported: false,
          operations: [],
        },
        dynamicTools: {
          // Only the short native set, as the in-process `ravi` server (spec runtime/native-tools).
          mode: "host",
          set: "native",
        },
        execution: {
          mode: "sdk",
        },
        sessionState: {
          mode: "provider-session-id",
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
          readsProjectInstructions: (env) => claudeCodeReadsProjectInstructionsHere(env),
        },
        terminalEvents: {
          guarantee: "adapter",
        },
        skillVisibility: {
          availability: "plugins",
          loadedState: "provider-events",
        },
        modelBroker: {
          protocols: ["anthropic-messages"],
          principalIsolation: "one-shot-capability",
        },
        supportsSessionResume: true,
        supportsSessionFork: true,
        supportsPartialText: true,
        supportsToolHooks: true,
        supportsHostSessionHooks: true,
        supportsPlugins: true,
        supportsMcpServers: true,
        supportsRemoteSpawn: true,
        legacyEventTopicSuffix: "claude",
      };
    },
    prepareSession(input: RuntimePrepareSessionRequest): RuntimePrepareSessionResult {
      ensureClaudeSettings(input.cwd);
      const materialized = input.modelBroker ? materializeRuntimeModelBroker(input.modelBroker) : undefined;
      return {
        env: {
          CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "1",
          CLAUDECODE: "",
          ...(materialized?.env ?? {}),
        },
      };
    },
    startSession(input) {
      // Invariant F/B (spec: skills/scoping/per-agent-visibility): when a
      // per-agent allowlist is active, the agent's own local skills
      // (<cwd>/.claude/skills, ~/.claude/skills) must survive the Options.skills
      // filter — they are its curated arsenal, invisible to the agnostic core.
      const request = withLocalSkillsPreserved(input);
      const resumeSessionId = readRuntimeSessionId(request.resumeSession) ?? request.resume;
      const skillVisibility = buildPluginSkillVisibilitySnapshot({
        provider: "claude",
        plugins: request.plugins,
        state: "advertised",
        confidence: "declared",
        evidenceKind: "plugin-bootstrap",
        ...(request.allowedSkills && request.allowedSkills.length > 0 ? { allowedSkills: request.allowedSkills } : {}),
      });
      const tails = new Map<Query, () => void>();
      let observeTask: ((signal: NativeBackgroundTaskObservation) => void) | undefined;
      let activeQuery: Query | null = null;
      let closed = false;
      let cancelForeground: (() => void) | undefined;
      let currentModel = request.model;

      return {
        provider: "claude",
        skillVisibility,
        observeBackgroundTasks(listener) {
          observeTask = listener;
        },
        events: runClaudeTurns(request, {
          tails,
          taskListener: () => observeTask,
          closed: () => closed,
          initialResumeSessionId: resumeSessionId,
          skillVisibility,
          getModel: () => currentModel,
          setActiveQuery: (queryResult, cancel) => {
            cancelForeground = cancel;
            activeQuery = queryResult;
          },
          releaseActiveQuery: (queryResult, close) => {
            if (activeQuery !== queryResult) return;
            activeQuery = null;
            cancelForeground = undefined;
            if (close) queryResult.close();
          },
        }),
        interrupt: async () => {
          const interrupted = activeQuery?.interrupt();
          cancelForeground?.();
          await interrupted;
        },
        close: async () => {
          closed = true;
          cancelForeground?.();
          cancelForeground = undefined;
          const queryResult = activeQuery;
          activeQuery = null;
          observeTask = undefined;
          for (const tail of tails.keys()) tail.close();
          tails.clear();
          queryResult?.close();
        },
        setModel: async (model: string) => {
          if (request.modelBroker && model !== request.modelBroker.model) {
            throw new Error("Changing models requires resolving a matching model-broker route.");
          }
          currentModel = model;
          if (activeQuery) {
            try {
              await activeQuery.setModel(model);
            } catch {
              // Some transports only accept model changes between turns. The
              // next query still uses currentModel.
            }
          }
        },
      };
    },
  };
}

const ENDED_TURN = "Turn already ended";

function retiredHookResult(event: string) {
  if (event === "PreToolUse") {
    return {
      continue: false,
      hookSpecificOutput: {
        hookEventName: "PreToolUse" as const,
        permissionDecision: "deny" as const,
        permissionDecisionReason: ENDED_TURN,
      },
    };
  }
  if (event === "PermissionRequest") {
    return {
      continue: false,
      hookSpecificOutput: {
        hookEventName: "PermissionRequest" as const,
        decision: { behavior: "deny" as const, message: ENDED_TURN },
      },
    };
  }
  return { continue: false };
}

// A retired query can report existing work but cannot initiate new tools.
// Check both sides of every await: a host decision can outlive the turn.
function isolateQueryHooks(options: Options, decisionGuard: (agentId?: string) => () => boolean) {
  const hooks = { ...options.hooks };
  for (const key of Object.keys(hooks) as Array<keyof typeof hooks>) {
    hooks[key] = hooks[key]?.map((matcher) => ({
      ...matcher,
      hooks: matcher.hooks.map(
        (hook): HookCallback =>
          async (...args) => {
            const ended = decisionGuard(args[0]?.agent_id);
            if (ended()) return retiredHookResult(key);
            const result = await hook(...args);
            return ended() ? retiredHookResult(key) : result;
          },
      ),
    }));
  }
  // This explicit decision applies even when the SDK skips canUseTool.
  hooks.PreToolUse = [
    { hooks: [async (input) => (decisionGuard(input?.agent_id)() ? retiredHookResult("PreToolUse") : {})] },
    ...(hooks.PreToolUse ?? []),
  ];
  options.hooks = hooks;
  const permit = options.canUseTool;
  if (permit) {
    options.canUseTool = async (...args) => {
      const denied = { behavior: "deny" as const, message: ENDED_TURN };
      const ended = decisionGuard(args[2]?.agentID);
      if (ended()) return denied;
      const result = await permit(...args);
      return ended() ? denied : result;
    };
  }
}

function buildClaudeStreamFailure(cause: unknown, held: boolean): RuntimeFailedTerminalInput {
  const diagnostic = errorDiagnostic(cause, { provider: "claude", operation: "read query stream" });
  return {
    error: diagnostic.cause,
    recoverable: !held,
    rawEvent: { type: "stream.error", ...diagnostic },
  };
}

// A query can remain silent while a worker is waiting on a tool. Interrupt
// the host wait even when the transport has not yet returned from next().
async function readForeground(events: AsyncGenerator<RuntimeEvent>, signal: AbortSignal) {
  if (signal.aborted) return { done: true as const };
  let stop!: () => void;
  const cancelled = new Promise<{ done: true }>((resolve) => {
    stop = () => resolve({ done: true });
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([cancelled, events.next()]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

// Reserve the foreground slot independently of retained background readers.
const MAX_RETIRED_QUERIES = 4;

async function* runClaudeTurns(
  input: RuntimeStartRequest,
  runtime: {
    tails: Map<Query, () => void>;
    closed(): boolean;
    taskListener(): ((signal: NativeBackgroundTaskObservation) => void) | undefined;
    initialResumeSessionId?: string;
    skillVisibility?: RuntimeSkillVisibilitySnapshot;
    getModel(): string;
    setActiveQuery(queryResult: Query, cancel: () => void): void;
    releaseActiveQuery(queryResult: Query, close: boolean): void;
  },
): AsyncGenerator<RuntimeEvent> {
  let resumeSessionId = runtime.initialResumeSessionId;
  let useForkSession = input.forkSession;
  const registeredRuns = new Map<string, string | undefined>();

  for await (const message of input.prompt) {
    if (runtime.closed() || input.abortController.signal.aborted) {
      break;
    }

    const prompt = stringifyUserPrompt(message.message.content);
    if (!prompt.trim()) {
      continue;
    }

    // The host rotates `input.env` before yielding each turn. Snapshot it here
    // so authority changes apply between queries, never during an active one.
    const env = buildClaudeCodeEnvironment(input.env);
    const terminalTracker = createRuntimeTerminalEventTracker();
    const localAbort = new AbortController();
    const parentSignal = input.abortController.signal;
    // Each query owns its terminal tracker even when the host reuses a context.
    // Both MCP entry points synchronously read this list before host dispatch.
    // An interrupted foreground query can still be waiting for its SDK result.
    const contextKey = input.env?.RAVI_CONTEXT_KEY;
    let nativeRevoked = false;
    const ownsNativeTools = () => {
      if (input.env?.RAVI_CONTEXT_KEY !== contextKey) nativeRevoked = true;
      return (
        !nativeRevoked &&
        !terminalTracker.terminalEmitted &&
        !runtime.closed() &&
        !parentSignal.aborted &&
        !localAbort.signal.aborted
      );
    };
    const listed = input.listDynamicTools;
    const hostServers = withRaviNativeServer({
      mcpServers: input.mcpServers,
      handleRuntimeToolCall: input.handleRuntimeToolCall,
      listDynamicTools: listed && (() => (ownsNativeTools() ? listed() : [])),
    });
    const queryOptions = buildClaudeQueryOptions(
      {
        ...input,
        // The facades the host built for this turn, beside the host servers and the
        // native tools this turn may use (read now: the host refreshed the turn's context).
        mcpServers: mergeClaudeMcpServers(hostServers, input.gatewayMcpServers?.current(), (names) => {
          claudeLog.warn("MCP gateway servers left out of this turn: a host server holds their names", { names });
          input.gatewayMcpServers?.reportNameOverlap?.(names);
        }),
        model: runtime.getModel(),
        // Model, effort and thinking are per turn; a new query applies them without a relaunch.
        ...(message.runtimeOptions
          ? {
              ...(message.runtimeOptions.model && !input.modelBroker ? { model: message.runtimeOptions.model } : {}),
              effort: message.runtimeOptions.effort,
              thinking: message.runtimeOptions.thinking,
            }
          : {}),
      },
      env,
      {
        resumeSessionId,
        forkSession: useForkSession,
        pathToClaudeCodeExecutable: resolveClaudeCodeExecutable(env),
      },
    );
    let droppedSelfStartedTurn = false;
    const abortQuery = () => localAbort.abort();
    const release = () => parentSignal.removeEventListener("abort", abortQuery);
    queryOptions.abortController = localAbort;
    let held: Extract<RuntimeEvent, { type: "turn.complete" }> | undefined;
    const tasks = new ClaudeBackgroundTasks((signal) => {
      runtime.taskListener()?.(
        (held || terminalTracker.terminalEmitted) && signal.kind === "finished"
          ? { ...signal, detached: true }
          : signal,
      );
      if (!tasks.pending && runtime.tails.delete(queryResult)) queryResult.close();
    }, registeredRuns);
    if (runtime.taskListener()) {
      isolateQueryHooks(queryOptions, (id) => {
        // A task ID survives a resume. A pending decision belongs to exactly
        // one registration, including when the parent result arrives mid-call.
        const run = tasks.activeAgentRun(id);
        return () =>
          terminalTracker.terminalEmitted ||
          runtime.closed() ||
          localAbort.signal.aborted ||
          (!!run && tasks.activeAgentRun(id) !== run) ||
          (!!held && !run);
      });
    }
    const queryResult = query({ prompt, options: queryOptions });
    parentSignal.addEventListener("abort", abortQuery, { once: true });
    if (parentSignal.aborted) abortQuery();
    runtime.setActiveQuery(queryResult, () => {
      nativeRevoked = true;
      if (held) abortQuery();
    });

    let detached = false;
    let exhausted = false;
    const leadingNotificationTurn = createLeadingNotificationTurnGuard();
    try {
      const events = normalizeClaudeEvents(queryResult, Date.now, {
        declaredMcpServers: Object.keys(queryOptions.mcpServers ?? {}),
        onMcpServersReported: (report) => {
          if (detached || held) return;
          try {
            input.gatewayMcpServers?.reportRuntimeServers?.(report);
          } catch (error) {
            claudeLog.warn("Recording the MCP servers Claude Code reported failed", { error });
          }
        },
      });
      try {
        for (;;) {
          const next = held ? await readForeground(events, localAbort.signal) : await events.next();
          if (held && localAbort.signal.aborted) break;
          if (next.done) {
            exhausted = true;
            break;
          }
          let event = next.value;
          if (!held && !terminalTracker.terminalEmitted && leadingNotificationTurn.shouldSkip(event)) {
            // Claude Code drained a task notification it had queued (a subagent
            // stopped by the interrupt that preceded this resume) as a turn of
            // its own before the prompt. That turn's result is not this
            // prompt's: completing on it would drop the real reply as a
            // self-started turn and leave the person without an answer.
            claudeLog.warn(
              "Skipping the result of a turn Claude Code opened for a task notification before the prompt",
            );
            continue;
          }
          if (terminalTracker.terminalEmitted) {
            if (!droppedSelfStartedTurn) {
              droppedSelfStartedTurn = true;
              claudeLog.warn("Dropping a turn Claude Code started without a Ravi prompt", { firstEvent: event.type });
            }
            continue;
          }
          // A held parent can still have a registered agent spawning work.
          // Do not adopt unrelated starts from an autonomous follow-up.
          if (runtime.taskListener() && (!held || tasks.belongsToForeground(event))) tasks.observe(event, false);
          if (held) {
            // Keep observing nested tasks, but never forward another answer
            // from this query or let a second result replace the parent's.
            if (tasks.needsForeground) {
              if (
                event.type === "provider.activity" ||
                tasks.isActiveAgentOutput(event) ||
                (event.type === "provider.raw" && event.rawEvent.subtype === "task_progress")
              ) {
                yield { type: "provider.activity" };
              }
              continue;
            }
            event = held;
          } else if (event.type === "turn.complete" && tasks.needsForeground) {
            held = event;
            continue;
          }
          if (!terminalTracker.accept(event)) {
            continue;
          }
          if (event.type === "turn.complete") {
            resumeSessionId = event.providerSessionId ?? readRuntimeSessionId(event.session) ?? resumeSessionId;
            if (event.session?.params) {
              event.session.params.skillVisibility = runtime.skillVisibility ?? emptySkillVisibilitySnapshot();
            }
            useForkSession = false;
          }
          if (terminalTracker.terminalEmitted && tasks.pending && !tasks.needsForeground && runtime.taskListener()) {
            // Pull the next host prompt now. Only the registered tasks can
            // signal from the tail, never text, tools, usage or another result.
            // Hand off before yielding. The host can hold the terminal event
            // while writing the reply or preparing the next turn.
            detached = true;
            runtime.releaseActiveQuery(queryResult, false);
            if (runtime.tails.size >= MAX_RETIRED_QUERIES) {
              const oldest = runtime.tails.values().next().value;
              try {
                oldest?.();
              } catch (error) {
                claudeLog.warn("Closing the oldest background reader failed", { error });
              }
            }
            runtime.tails.set(queryResult, () => {
              if (!runtime.tails.delete(queryResult)) return;
              release();
              try {
                tasks.retireAtCapacity();
              } finally {
                localAbort.abort();
                queryResult.close();
              }
            });
            void (async () => {
              try {
                for await (const late of events) {
                  if (!runtime.tails.has(queryResult)) break;
                  tasks.observe(late, true);
                  if (!tasks.pending) break;
                }
              } finally {
                release();
                tasks.flushPatches();
                if (runtime.tails.delete(queryResult)) queryResult.close();
              }
            })().catch((error) => claudeLog.warn("Task stream closed", { error }));
          }
          yield event;
          if (detached || held || (terminalTracker.terminalEmitted && tasks.needsForeground)) break;
        }
      } finally {
        // Flush before synthesizing a terminal on EOF or read failure. A
        // transferred stream belongs to the detached reader until it ends.
        if (!detached) tasks.flushPatches();
      }
      if (!terminalTracker.terminalEmitted) {
        const terminal = localAbort.signal.aborted
          ? terminalTracker.interrupt({
              rawEvent: {
                type: "stream.ended",
                reason: "abort",
              },
            })
          : terminalTracker.fail({
              error: held
                ? "Provider stream ended with unfinished foreground tasks"
                : "Runtime provider stream ended without a terminal event",
              recoverable: !held,
              rawEvent: {
                type: "stream.ended",
                reason: "missing_terminal_event",
              },
            });
        if (terminal) {
          yield terminal;
        }
      }
    } catch (error) {
      const terminal = localAbort.signal.aborted
        ? terminalTracker.interrupt({
            rawEvent: {
              type: "stream.error",
              reason: "abort",
            },
          })
        : terminalTracker.fail(buildClaudeStreamFailure(error, Boolean(held)));
      if (terminal) {
        yield terminal;
      }
    } finally {
      nativeRevoked = true;
      if (!detached) release();
      runtime.releaseActiveQuery(queryResult, !detached && !exhausted);
    }
    if (runtime.closed() || parentSignal.aborted) break;
  }
}

/** Claude's shell tool, not shown to a confined turn without shell (`RAVI_TURN_NO_SHELL_ENV`). */
export const CLAUDE_SHELL_TOOLS: readonly string[] = ["Bash"];

/** `disallowedTools` with the shell added when the turn has none; nothing otherwise. */
export function claudeNoShellToolOptions(
  input: Pick<RuntimeStartRequest, "env" | "permissionOptions">,
): Pick<Options, "disallowedTools"> | Record<string, never> {
  if (input.env?.[RAVI_TURN_NO_SHELL_ENV] !== "1") return {};
  const current = (input.permissionOptions as Partial<Options> | undefined)?.disallowedTools ?? [];
  return { disallowedTools: [...new Set([...current, ...CLAUDE_SHELL_TOOLS])] };
}

export function buildClaudeQueryOptions(
  input: RuntimeStartRequest,
  env: Record<string, string>,
  runtime: {
    resumeSessionId?: string;
    forkSession?: boolean;
    pathToClaudeCodeExecutable?: string;
  },
): Options {
  const thinking = resolveClaudeThinkingConfig(input.thinking, input.model);
  const effort = toStrongestCompatibleRuntimeEffort(input.effort);
  return {
    model: input.model,
    effort: effort as Options["effort"],
    ...(thinking ? { thinking } : {}),
    cwd: input.cwd,
    ...(runtime.resumeSessionId ? { resume: runtime.resumeSessionId } : {}),
    ...(runtime.forkSession ? { forkSession: true } : {}),
    abortController: input.abortController,
    ...(input.permissionOptions as Partial<Options> | undefined),
    // A confined turn without shell does not see the shell at all (spec runtime/native-tools).
    ...claudeNoShellToolOptions(input),
    // Registered-only loading (spec mcp): Claude Code starts only the servers in
    // `mcpServers`, never those of `.mcp.json`, user or local configuration,
    // plugins or claude.ai connectors. Set after the caller's options so
    // nothing above can turn it off.
    strictMcpConfig: true,
    settings: buildClaudeFlagSettings(input.permissionOptions?.settings, input.workspaceInstructions),
    ...(input.canUseTool
      ? {
          canUseTool: async (toolName: string, toolInput: Record<string, unknown>): Promise<PermissionResult> => {
            const result = await input.canUseTool!(toolName, toolInput);
            if (result.behavior === "deny") {
              return {
                behavior: "deny",
                message: result.reason ?? `Tool denied: ${toolName}`,
              };
            }
            return {
              behavior: "allow",
              updatedInput: result.updatedInput ?? toolInput,
            };
          },
        }
      : {}),
    includePartialMessages: true,
    env,
    ...(runtime.pathToClaudeCodeExecutable ? { pathToClaudeCodeExecutable: runtime.pathToClaudeCodeExecutable } : {}),
    ...(input.mcpServers ? { mcpServers: input.mcpServers as Record<string, McpServerConfig> } : {}),
    systemPrompt: {
      type: "preset",
      preset: "claude_code",
      append: input.systemPromptAppend,
    },
    // The materialized user settings contain the protected proxy and sandbox
    // policy. Project settings are intentionally excluded in proxy mode so a
    // repository cannot override the forwarder, auth helper, or sandbox.
    settingSources: input.modelBroker ? ["user"] : (input.settingSources ?? ["project"]),
    ...(input.hooks ? { hooks: input.hooks } : {}),
    ...(input.plugins && input.plugins.length > 0
      ? { plugins: input.plugins.map((plugin) => ({ ...plugin, skipMcpDiscovery: true })) }
      : {}),
    ...(input.allowedSkills && input.allowedSkills.length > 0 ? { skills: input.allowedSkills } : {}),
    ...(input.remoteSpawn ? { spawnClaudeCodeProcess: input.remoteSpawn as Options["spawnClaudeCodeProcess"] } : {}),
  };
}

/**
 * The host servers of one query plus the `ravi` server of the native tools
 * when this turn may use at least one (spec runtime/native-tools). The server
 * lists the turn's tools again when Claude Code asks, and runs only those.
 */
export function withRaviNativeServer(
  input: Pick<RuntimeStartRequest, "mcpServers" | "listDynamicTools" | "handleRuntimeToolCall">,
): Record<string, unknown> | undefined {
  const listed = input.listDynamicTools;
  const callTool = input.handleRuntimeToolCall;
  if (!listed || !callTool) return input.mcpServers;
  // Only the native set is ever shown to Claude, whatever the caller lists (spec runtime/native-tools).
  const listTools = () => filterNativeDynamicTools(listed());
  let tools: ReturnType<typeof listTools>;
  try {
    tools = listTools();
  } catch (error) {
    claudeLog.warn("Native tool list failed; this turn gets no native tools", {
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return input.mcpServers;
  }
  if (tools.length === 0) return input.mcpServers;
  return {
    ...(input.mcpServers ?? {}),
    [RAVI_NATIVE_MCP_SERVER_NAME]: createRaviNativeMcpServer({ listTools, callTool }),
  };
}

/**
 * The servers of one query: the host servers plus the gateway facades of the
 * turn (spec mcp, Claude Facade). The names must be disjoint: a facade under
 * a host name would make a forwarding server's tools exempt from the name
 * check. Host names are authoritative, so a facade whose name a host server
 * holds is left out of this query (`onOverlap` hears which, for a warning and
 * a trace event) and the turn goes on with the host server alone.
 */
export function mergeClaudeMcpServers(
  hostMcpServers: Record<string, unknown> | undefined,
  gatewayMcpServers: Record<string, unknown> | undefined,
  onOverlap?: (names: string[]) => void,
): Record<string, unknown> | undefined {
  const gateway: Record<string, unknown> = { ...(gatewayMcpServers ?? {}) };
  const shared = Object.keys(gateway)
    .filter((name) => hostMcpServers && Object.hasOwn(hostMcpServers, name))
    .sort();
  for (const name of shared) delete gateway[name];
  if (shared.length > 0) {
    try {
      onOverlap?.(shared);
    } catch {
      // no-cause: the report is best effort; the facades are already left out either way.
    }
  }
  if (!hostMcpServers && Object.keys(gateway).length === 0) return undefined;
  // Spread the host map exactly once per query. The spec getter owns a fresh transport.
  return { ...(hostMcpServers ?? {}), ...gateway };
}

/**
 * Flag-layer settings for every query. `disableClaudeAiConnectors` keeps
 * claude.ai cloud connectors out of the session; a caller's inline settings
 * object is kept, but cannot turn it back on.
 */
/**
 * Instruction files Claude Code must not load for a session whose workspace instructions Ravi chose
 * (`--clean-context`): the workspace's and the user's (`~/.claude/CLAUDE.md`,
 * `~/.claude/rules`). The setting sources stay as they are, so project settings (permission denies, hooks)
 * still apply; only the memory files are excluded, and the project's auto-memory is turned off.
 */
export const CLAUDE_WORKSPACE_INSTRUCTION_EXCLUDES = [
  "**/CLAUDE.md",
  "**/CLAUDE.local.md",
  "**/AGENTS.md",
  "**/MEMORY.md",
  "**/.claude/rules/**",
];

export function buildClaudeFlagSettings(callerSettings: unknown, workspaceInstructions?: "load" | "skip"): Settings {
  const base =
    callerSettings && typeof callerSettings === "object" && !Array.isArray(callerSettings)
      ? (callerSettings as Settings)
      : {};
  return {
    ...base,
    disableClaudeAiConnectors: true,
    ...(workspaceInstructions === "skip"
      ? { claudeMdExcludes: [...CLAUDE_WORKSPACE_INSTRUCTION_EXCLUDES], autoMemoryEnabled: false }
      : {}),
  };
}

/** An MCP server Claude Code reported in `system/init`. Name and source are untrusted text. */
export interface ClaudeReportedMcpServer {
  name: string;
  source?: string;
  status?: string;
}

export interface ClaudeInitMcpCheck {
  /** Reported servers Ravi did not declare, or declared names reported from a source other than `sdk`. */
  extra: ClaudeReportedMcpServer[];
  /** Declared names Claude Code did not report. */
  missing: string[];
  /** False when the init message carried no server list (an older Claude Code). */
  reported: boolean;
}

/**
 * Compares the `mcp_servers` list of a `system/init` message with the servers
 * Ravi declared for the query (host servers plus gateway facades, all
 * in-process). Every declared server is an `sdk` server, so a declared name
 * reported from another source is extra too: a configured server reusing the
 * name.
 */
export function checkClaudeInitMcpServers(message: unknown, declared: readonly string[]): ClaudeInitMcpCheck {
  const list = (message as { mcp_servers?: unknown } | null | undefined)?.mcp_servers;
  if (!Array.isArray(list)) return { extra: [], missing: [], reported: false };
  const extra: ClaudeReportedMcpServer[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    const name = typeof record.name === "string" ? record.name : "";
    const source = typeof record.source === "string" ? record.source : undefined;
    const status = typeof record.status === "string" ? record.status : undefined;
    // A missing source comes from a Claude Code older than the field; the name
    // is then all there is to compare.
    if (name && declared.includes(name) && (source === undefined || source === "sdk")) {
      seen.add(name);
      continue;
    }
    extra.push({
      name: name.slice(0, 128),
      ...(source !== undefined ? { source: source.slice(0, 32) } : {}),
      ...(status !== undefined ? { status: status.slice(0, 32) } : {}),
    });
  }
  return { extra, missing: declared.filter((name) => !seen.has(name)), reported: true };
}

/** The `mcp_servers` list of a `system/init` message: names, sources and statuses, bounded. */
function readClaudeReportedMcpServers(message: unknown): ClaudeReportedMcpServer[] {
  const list = (message as { mcp_servers?: unknown } | null | undefined)?.mcp_servers;
  if (!Array.isArray(list)) return [];
  return list.slice(0, 64).map((entry) => {
    const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
    return {
      name: typeof record.name === "string" ? record.name.slice(0, 128) : "",
      ...(typeof record.source === "string" ? { source: record.source.slice(0, 32) } : {}),
      ...(typeof record.status === "string" ? { status: record.status.slice(0, 32) } : {}),
    };
  });
}

function formatUndeclaredClaudeMcpServers(extra: readonly ClaudeReportedMcpServer[]): string {
  const quote = (value: string) => JSON.stringify(value.replace(/[\u0000-\u001f\u007f]/g, " "));
  const listed = extra
    .slice(0, 5)
    .map((server) => `${quote(server.name || "(no name)")} (source ${quote(server.source ?? "unknown")})`)
    .join(", ");
  const more = extra.length > 5 ? ` and ${extra.length - 5} more` : "";
  return (
    `Claude Code loaded MCP server ${listed}${more}, which Ravi did not declare for this session, so the turn was stopped. ` +
    "Remove it from Claude Code's configuration (managed settings, user or project configuration, plugins), " +
    "or register it with ravi mcp add or ravi mcp import."
  );
}

function resolveClaudeThinkingConfig(thinking?: RuntimeThinking, model?: string): Options["thinking"] | undefined {
  switch (thinking) {
    case "off":
      if (isAdaptiveThinkingOnlyClaudeModel(model)) {
        return undefined;
      }
      return { type: "disabled" };
    case "verbose":
      return { type: "adaptive", display: "summarized" };
    case "normal":
      return { type: "adaptive", display: "omitted" };
    default:
      return undefined;
  }
}

function isAdaptiveThinkingOnlyClaudeModel(model?: string): boolean {
  const normalized = model?.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return /^(?:claude-)?fable(?:-|$)/.test(normalized) || normalized === "claude-mythos-5";
}

function stringifyUserPrompt(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block && typeof block === "object" && "text" in block && typeof block.text === "string") {
          return block.text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

export function buildClaudeCodeEnvironment(inputEnv?: Record<string, string>): Record<string, string> {
  const env = inputEnv
    ? { ...inputEnv }
    : Object.fromEntries(
        Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      );

  // Set before every return: no path below may start Claude Code without it.
  applyClaudeRequiredPromptEnv(env);

  if (env.RAVI_MODEL_BROKER_ACTIVE === "1") {
    for (const key of SANITIZED_ENV_VARS) delete env[key];
    return env;
  }

  const managedAuth = env[RAVI_CLAUDE_MANAGED_AUTH_ENV] === "1";
  delete env[RAVI_CLAUDE_MANAGED_AUTH_ENV];

  for (const key of CLAUDE_CODE_AUTH_ENV_KEYS) {
    const current = env[key]?.trim();
    if (!current) continue;
    const mismatch = describeResolvedSecretShapeMismatch({
      label: "Claude runtime env",
      authMethod: authMethodForClaudeEnvKey(key),
      targetName: key,
      value: current,
    });
    if (!mismatch) continue;
    delete env[key];
    claudeLog.warn("Dropped Claude auth env whose secret shape does not match the variable", {
      envKey: key,
      authMethod: authMethodForClaudeEnvKey(key) ?? null,
      expected: mismatch.expected,
      detected: mismatch.detected,
    });
  }

  // A selected credential already decided which auth keys exist. Do not copy
  // process/pm2 values back in over an auth profile or a different secret.
  if (managedAuth) return env;

  for (const key of CLAUDE_CODE_AUTH_ENV_KEYS) {
    const processValue = process.env[key]?.trim();
    if (!processValue || env[key]?.trim()) continue;
    const mismatch = describeResolvedSecretShapeMismatch({
      label: "process environment",
      authMethod: authMethodForClaudeEnvKey(key),
      targetName: key,
      value: processValue,
    });
    if (mismatch) {
      claudeLog.warn("Refusing to backfill Claude auth env from the process environment", {
        envKey: key,
        authMethod: authMethodForClaudeEnvKey(key) ?? null,
        expected: mismatch.expected,
        detected: mismatch.detected,
      });
      continue;
    }
    env[key] = processValue;
  }

  return env;
}

function authMethodForClaudeEnvKey(key: string): string | undefined {
  if (key === "CLAUDE_CODE_OAUTH_TOKEN") return "claude-oauth";
  if (key === "ANTHROPIC_API_KEY") return "api-key";
  return undefined;
}

export function resolveClaudeCodeExecutable(env: Record<string, string | undefined> = process.env): string | undefined {
  for (const key of CLAUDE_CODE_EXECUTABLE_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) {
      return value;
    }
  }

  const nativeExecutable = resolveNativeClaudeCodeExecutable();
  if (nativeExecutable) {
    return nativeExecutable;
  }

  return resolveExecutableFromPath("claude", env);
}

/**
 * Native Claude Code package versions whose loading of `CLAUDE.md` (the Ravi bridge importing AGENTS.md) was proved on
 * the effective prompt: main call and subagents got the file once (05/12, research/2026-12-05-c1-prova-prompt-efetivo.md
 * in the main workspace). Another version, or an executable chosen by env or found on PATH, is not proof: Ravi keeps
 * its own copy. Add a version here only after repeating that capture on it.
 */
export const CLAUDE_CODE_PACKAGES_PROVED_TO_READ_PROJECT_INSTRUCTIONS: ReadonlySet<string> = new Set(["0.3.323"]);

/**
 * The `CLAUDE*` variables proved, on the package versions above, to leave the loading of the project's instruction
 * file as it is (07/12: effective prompt captured with each one set, CLAUDE_CONFIG_DIR naming a settings file that
 * excludes AGENTS.md). Claude Code reads hundreds of `CLAUDE_CODE_*` switches and some turn that loading off
 * (`CLAUDE_CODE_SIMPLE` and `CLAUDE_CODE_SAFE_MODE` did: zero copies), so any other one is no proof and Ravi keeps
 * its copy. These are the ones Ravi itself sets (file mentions off, agent teams, `CLAUDECODE` cleared by
 * `prepareSession`), the daemon carries, or a credential brings (OAuth token, profile directory), so a credential
 * rotated between turns cannot switch the reading off either. A name maps to the values proved, or `"any"` when the
 * capture varied it; `CLAUDECODE` was proved only empty, as `prepareSession` sends it.
 */
export const CLAUDE_ENV_PROVED_TO_KEEP_PROJECT_INSTRUCTIONS: ReadonlyMap<string, "any" | readonly string[]> = new Map<
  string,
  "any" | readonly string[]
>([
  ["CLAUDE_CODE_DISABLE_FILE_MENTIONS", "any"],
  ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "any"],
  ["CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS", "any"],
  ["CLAUDE_CODE_OAUTH_TOKEN", "any"],
  ["CLAUDE_AGENT_SDK_VERSION", "any"],
  ["CLAUDE_CONFIG_DIR", "any"],
  ["CLAUDECODE", [""]],
]);

/**
 * Whether a query started with this environment runs a Claude Code proved to load the project's instruction file
 * (see above): the proved native package, no executable chosen by env, and no `CLAUDE*` variable outside the proved
 * set. `env` is the request's environment, the one Claude Code gets, not the daemon's.
 */
export function claudeCodeReadsProjectInstructionsHere(
  env: Readonly<Record<string, string | undefined>>,
  nativePackageVersion: string | null = resolveNativeClaudeCodePackageVersion() ?? null,
): boolean {
  if (CLAUDE_CODE_EXECUTABLE_ENV_KEYS.some((key) => env[key]?.trim())) return false;
  const queryEnv = applyClaudeRequiredPromptEnv({ ...env });
  for (const [key, value] of Object.entries(queryEnv)) {
    if (value === undefined || !key.startsWith("CLAUDE")) continue;
    const proved = CLAUDE_ENV_PROVED_TO_KEEP_PROJECT_INSTRUCTIONS.get(key);
    if (proved === undefined || (proved !== "any" && !proved.includes(value))) return false;
  }
  return (
    nativePackageVersion !== null && CLAUDE_CODE_PACKAGES_PROVED_TO_READ_PROJECT_INSTRUCTIONS.has(nativePackageVersion)
  );
}

let nativePackageVersionMemo: { version: string | undefined } | undefined;

/** The version of the native package whose executable {@link resolveNativeClaudeCodeExecutable} picks. */
function resolveNativeClaudeCodePackageVersion(): string | undefined {
  if (nativePackageVersionMemo) return nativePackageVersionMemo.version;
  const executableName = process.platform === "win32" ? "claude.exe" : "claude";
  let version: string | undefined;
  for (const packageName of getNativePackagePreference()) {
    try {
      const candidate = nodeRequire.resolve(`${packageName}/${executableName}`);
      if (!ensureExecutable(candidate)) continue;
      const manifest = JSON.parse(readFileSync(nodeRequire.resolve(`${packageName}/package.json`), "utf8")) as {
        version?: unknown;
      };
      version = typeof manifest.version === "string" ? manifest.version : undefined;
      break;
    } catch {
      // no-cause: optional native packages are platform dependent; no version means no proof.
    }
  }
  nativePackageVersionMemo = { version };
  return version;
}

function resolveNativeClaudeCodeExecutable(): string | undefined {
  const executableName = process.platform === "win32" ? "claude.exe" : "claude";

  for (const packageName of getNativePackagePreference()) {
    try {
      const candidate = nodeRequire.resolve(`${packageName}/${executableName}`);
      if (ensureExecutable(candidate)) {
        return candidate;
      }
    } catch {
      // Optional native packages are platform/package-manager dependent.
    }
  }

  return undefined;
}

function ensureExecutable(candidate: string): boolean {
  if (process.platform === "win32") {
    return true;
  }

  try {
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    // Bun/global installs can occasionally leave optional native package files
    // without executable bits. Repair when the current user owns the install.
  }

  try {
    chmodSync(candidate, statSync(candidate).mode | 0o111);
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function getNativePackagePreference(): string[] {
  const arch = process.arch;

  if (process.platform === "linux") {
    const linuxPackages = [
      `@anthropic-ai/claude-agent-sdk-linux-${arch}`,
      `@anthropic-ai/claude-agent-sdk-linux-${arch}-musl`,
    ];
    return isMuslRuntime() ? linuxPackages.reverse() : linuxPackages;
  }

  return [`@anthropic-ai/claude-agent-sdk-${process.platform}-${arch}`];
}

function isMuslRuntime(): boolean {
  if (process.platform !== "linux") {
    return false;
  }

  try {
    const report = process.report?.getReport?.() as { header?: { glibcVersionRuntime?: string } } | undefined;
    if (report?.header) {
      return !report.header.glibcVersionRuntime;
    }
  } catch {
    // Fall through to loader inspection for runtimes such as Bun.
  }

  if (hasAnyExistingPath(getGlibcLoaderPaths())) {
    return false;
  }
  if (hasAnyExistingPath(getMuslLoaderPaths())) {
    return true;
  }
  return scanRuntimeLoaderDirectories().some((name) => name.startsWith("ld-musl-"));
}

function getGlibcLoaderPaths(): string[] {
  switch (process.arch) {
    case "arm64":
      return ["/lib/ld-linux-aarch64.so.1", "/lib/aarch64-linux-gnu/ld-linux-aarch64.so.1"];
    case "x64":
      return ["/lib64/ld-linux-x86-64.so.2", "/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2"];
    default:
      return [];
  }
}

function getMuslLoaderPaths(): string[] {
  switch (process.arch) {
    case "arm64":
      return ["/lib/ld-musl-aarch64.so.1", "/usr/lib/ld-musl-aarch64.so.1"];
    case "x64":
      return ["/lib/ld-musl-x86_64.so.1", "/usr/lib/ld-musl-x86_64.so.1"];
    default:
      return [];
  }
}

function hasAnyExistingPath(paths: string[]): boolean {
  return paths.some((path) => existsSync(path));
}

function scanRuntimeLoaderDirectories(): string[] {
  const names: string[] = [];
  for (const directory of ["/lib", "/lib64", "/usr/lib"]) {
    try {
      names.push(...readdirSync(directory));
    } catch {
      // Ignore missing or unreadable system directories.
    }
  }
  return names;
}

function resolveExecutableFromPath(command: string, env: Record<string, string | undefined>): string | undefined {
  const path = env.PATH;
  if (!path) {
    return undefined;
  }

  const executableNames = process.platform === "win32" ? [`${command}.exe`, command] : [command];

  for (const directory of path.split(delimiter)) {
    if (!directory) {
      continue;
    }

    for (const executableName of executableNames) {
      const candidate = join(directory, executableName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }

  return undefined;
}

// Transient Claude SDK failures. Account, auth and request failures are not
// recoverable by retrying the same credential; credential failover is decided
// separately by the host's credential classifier.
const RECOVERABLE_CLAUDE_ASSISTANT_ERRORS = new Set<SDKAssistantMessageError>([
  "rate_limit",
  "overloaded",
  "server_error",
  "unknown",
]);

// `max_output_tokens` is handled by Claude Code's own continuation recovery and
// is not a provider failure of the turn.
const NON_TERMINAL_CLAUDE_ASSISTANT_ERRORS = new Set<string>(["max_output_tokens"]);

function readClaudeAssistantError(message: any): string | undefined {
  const code = typeof message.error === "string" ? message.error.trim() : "";
  return code && !NON_TERMINAL_CLAUDE_ASSISTANT_ERRORS.has(code) ? code : undefined;
}

function extractClaudeAssistantText(message: any): string {
  const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
  return blocks
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text.trim())
    .filter(Boolean)
    .join("\n");
}

function formatClaudeProviderFailure(input: { code?: unknown; details?: unknown; errors?: unknown }): string {
  const code = typeof input.code === "string" && input.code.trim() ? input.code.trim() : undefined;
  const errors = Array.isArray(input.errors)
    ? input.errors.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    : [];
  const details =
    errors.length > 0
      ? errors.join("; ")
      : typeof input.details === "string" && input.details.trim()
        ? input.details.trim()
        : undefined;
  // Keep login stubs verbatim so the host's strict login-stub path still owns them.
  if (details && isRuntimeProviderLoginStub(details, { provider: "claude" })) {
    return details;
  }
  const prefix = code ? `Claude provider error (${code})` : "Claude turn failed";
  return details ? `${prefix}: ${details}` : prefix;
}

function isRecoverableClaudeAssistantError(code: string): boolean {
  return RECOVERABLE_CLAUDE_ASSISTANT_ERRORS.has(code as SDKAssistantMessageError);
}

function isRecoverableClaudeApiStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/**
 * Minimum gap between `provider.activity` signals. The host inactivity
 * watchdogs work in minutes, so one signal every few seconds is enough to keep
 * them fed without flooding the event loop with per-token events.
 */
export const CLAUDE_STREAM_ACTIVITY_INTERVAL_MS = 5_000;

/**
 * Recognizes the result of a turn Claude Code opened by itself for a queued
 * task notification before the prompt of the current query. Only a result
 * that arrives after a task notification and before any content of the
 * prompt, with no model usage, qualifies: that is a notification turn the
 * model never ran. Anything else is the prompt's own result.
 */
export function createLeadingNotificationTurnGuard(): { shouldSkip(event: RuntimeEvent): boolean } {
  let promptContentSeen = false;
  let notificationPending = false;
  return {
    shouldSkip(event: RuntimeEvent): boolean {
      if (event.type === "provider.raw") {
        const raw = event.rawEvent as { type?: unknown; subtype?: unknown } | undefined;
        if (!promptContentSeen && raw?.type === "system" && raw.subtype === "task_notification") {
          notificationPending = true;
        }
        return false;
      }
      if (event.type === "provider.activity" || event.type === "status") return false;
      if (event.type === "turn.complete" && notificationPending && !promptContentSeen && isZeroUsage(event.usage)) {
        notificationPending = false;
        return true;
      }
      promptContentSeen = true;
      return false;
    },
  };
}

function isZeroUsage(
  usage:
    | { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheCreationTokens?: number }
    | undefined,
): boolean {
  return (
    !usage ||
    ((usage.inputTokens ?? 0) === 0 &&
      (usage.outputTokens ?? 0) === 0 &&
      (usage.cacheReadTokens ?? 0) === 0 &&
      (usage.cacheCreationTokens ?? 0) === 0)
  );
}

export interface ClaudeEventNormalizationOptions {
  /**
   * Names of the MCP servers Ravi declared for this query (host servers plus
   * gateway facades). When set, a `system/init` message that lists any other
   * server fails the turn and closes the query (spec mcp, fail closed).
   */
  declaredMcpServers?: readonly string[];
  /** Called once per `system/init` with what Claude Code reported, compared with the declared names. */
  onMcpServersReported?: (report: RuntimeReportedMcpServers) => void;
}

export async function* normalizeClaudeEvents(
  queryResult: Query,
  now: () => number = Date.now,
  options: ClaudeEventNormalizationOptions = {},
): AsyncGenerator<RuntimeEvent> {
  let lastYieldAt = Number.NEGATIVE_INFINITY;
  // The SDK reports subscription limits as `rate_limit_event` before the
  // failing frame. Keep the latest rejection so the failure carries the real
  // reset instead of a guessed cooldown.
  let providerLimit: RuntimeProviderLimitRejection | undefined;
  for await (const message of queryResult as AsyncIterable<any>) {
    if (message.type === "stream_event") {
      const evt = message.event;
      if (evt?.type === "content_block_delta" && evt.delta?.type === "text_delta" && evt.delta.text) {
        lastYieldAt = now();
        yield { type: "text.delta", text: evt.delta.text };
      } else if (now() - lastYieldAt >= CLAUDE_STREAM_ACTIVITY_INTERVAL_MS) {
        // Thinking and streamed tool input (a long Write, for example) have no
        // runtime event of their own. Without a signal the host sees minutes of
        // silence while the model is still generating and its inactivity
        // watchdog interrupts a live turn. Signal liveness only, never content.
        lastYieldAt = now();
        yield { type: "provider.activity" };
      }
      continue;
    }

    lastYieldAt = now();

    const rawEvent = message as Record<string, unknown>;
    yield { type: "provider.raw", rawEvent };

    if (message.type === "rate_limit_event") {
      providerLimit = readClaudeRateLimitRejection(message.rate_limit_info) ?? undefined;
      continue;
    }

    if (message.type === "system" && message.subtype === "init" && options.declaredMcpServers) {
      const check = checkClaudeInitMcpServers(message, options.declaredMcpServers);
      options.onMcpServersReported?.({
        declared: [...options.declaredMcpServers],
        reported: check.reported,
        servers: check.reported ? readClaudeReportedMcpServers(message) : [],
        extra: check.extra,
        missing: check.missing,
      });
      if (check.extra.length > 0) {
        claudeLog.error("Claude Code loaded an MCP server Ravi did not declare; failing the turn", {
          servers: check.extra,
          declared: options.declaredMcpServers,
        });
        yield {
          type: "turn.failed",
          error: formatUndeclaredClaudeMcpServers(check.extra),
          // Retrying starts the same configuration again.
          recoverable: false,
          rawEvent: {
            type: "system",
            subtype: "init",
            mcpInitCheck: { outcome: "undeclared_server", servers: check.extra },
          },
        };
        // The query would go on to run the turn with that server attached.
        try {
          (queryResult as { close?: () => void }).close?.();
        } catch (error) {
          claudeLog.warn("Closing the query after the MCP init check failed", { error });
        }
        return;
      }
      if (check.missing.length > 0) {
        claudeLog.warn("Claude Code did not report a declared MCP server", { missing: check.missing });
      }
    }

    if (message.type === "system" && message.subtype === "status") {
      yield {
        type: "status",
        status: normalizeClaudeStatus(message.status),
        rawEvent,
      };
      continue;
    }

    if (message.type === "assistant") {
      const assistantError = readClaudeAssistantError(message);
      if (assistantError) {
        // The SDK reports provider failures (rate limit, usage/billing, auth,
        // org policy, overload) as an assistant frame whose text is the
        // provider notice, usually followed by a zero-usage `result/success`.
        // Fail the turn instead of delivering that notice as the agent's reply,
        // and stop normalizing so the trailing result cannot complete the turn.
        yield {
          type: "turn.failed",
          error: formatClaudeProviderFailure({
            code: assistantError,
            details: extractClaudeAssistantText(message),
          }),
          recoverable: isRecoverableClaudeAssistantError(assistantError),
          ...(providerLimit ? { providerLimit } : {}),
          rawEvent,
        };
        return;
      }
      const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
      const textBlocks: string[] = [];

      for (const block of blocks) {
        if (block?.type === "text" && typeof block.text === "string") {
          textBlocks.push(block.text);
        }
        if (block?.type === "tool_use" && typeof block.id === "string" && typeof block.name === "string") {
          yield {
            type: "tool.started",
            toolUse: { id: block.id, name: block.name, input: block.input },
            rawEvent,
          };
        }
      }

      for (const text of coalesceAssistantTextBlocks(textBlocks)) {
        yield {
          type: "assistant.message",
          text,
          rawEvent,
        };
      }
      continue;
    }

    if (message.type === "user") {
      const content = message.message?.content;
      if (Array.isArray(content)) {
        const toolResult = content.find((block: any) => block?.type === "tool_result");
        if (toolResult) {
          yield {
            type: "tool.completed",
            toolUseId: toolResult.tool_use_id,
            content: toolResult.content,
            isError: toolResult.is_error,
            rawEvent,
          };
        }
      }
      continue;
    }

    if (message.type === "result") {
      const usage = message.usage
        ? {
            inputTokens: message.usage.input_tokens ?? 0,
            outputTokens: message.usage.output_tokens ?? 0,
            cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
            cacheCreationTokens: message.usage.cache_creation_input_tokens ?? 0,
          }
        : undefined;
      if (message.subtype && message.subtype !== "success") {
        yield {
          type: "turn.failed",
          usage,
          error:
            Array.isArray(message.errors) && message.errors.length > 0
              ? message.errors.join("; ")
              : "Claude turn failed",
          recoverable: true,
          ...(providerLimit ? { providerLimit } : {}),
          rawEvent,
        };
        continue;
      }

      // `subtype: "success"` with `is_error` means the turn ended on an API error
      // and `result` carries the error text. `is_error` is the only terminal
      // signal: a successful result can still carry the `api_error_status` of a
      // request the SDK retried and recovered from, so the status only labels
      // and classifies a failure that `is_error` already reported.
      if (message.is_error === true) {
        const apiErrorStatus =
          typeof message.api_error_status === "number" && Number.isFinite(message.api_error_status)
            ? message.api_error_status
            : undefined;
        yield {
          type: "turn.failed",
          error: formatClaudeProviderFailure({
            code: apiErrorStatus !== undefined ? `http_${apiErrorStatus}` : undefined,
            details: message.result,
            errors: message.errors,
          }),
          recoverable: apiErrorStatus !== undefined ? isRecoverableClaudeApiStatus(apiErrorStatus) : true,
          usage,
          ...(providerLimit ? { providerLimit } : {}),
          rawEvent,
        };
        continue;
      }

      yield {
        type: "turn.complete",
        providerSessionId: typeof message.session_id === "string" ? message.session_id : undefined,
        session: buildClaudeSessionState(typeof message.session_id === "string" ? message.session_id : undefined),
        execution: buildClaudeExecutionMetadata(message),
        usage: {
          inputTokens: message.usage?.input_tokens ?? 0,
          outputTokens: message.usage?.output_tokens ?? 0,
          cacheReadTokens: message.usage?.cache_read_input_tokens ?? 0,
          cacheCreationTokens: message.usage?.cache_creation_input_tokens ?? 0,
        },
        rawEvent,
      };
    }
  }
}

/**
 * Reads a Claude `rate_limit_info`. Only `status: "rejected"` is a limit that
 * failed the request; `allowed` and `allowed_warning` clear the previous
 * rejection (returns `null`). `resetsAt` is epoch seconds in the Claude CLI
 * (it renders the reset with `resetsAt * 1000`); it is normalized to ms.
 */
export function readClaudeRateLimitRejection(info: unknown): RuntimeProviderLimitRejection | null {
  if (!info || typeof info !== "object") return null;
  const record = info as Record<string, unknown>;
  if (record.status !== "rejected") return null;
  const resetAt = normalizeProviderResetEpochMs(record.resetsAt);
  const limitType = typeof record.rateLimitType === "string" ? record.rateLimitType : undefined;
  return {
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(limitType ? { limitType } : {}),
  };
}

function buildClaudeSessionState(sessionId: string | undefined): RuntimeSessionState | undefined {
  if (!sessionId) {
    return undefined;
  }

  return {
    params: { sessionId },
    displayId: sessionId,
  };
}

function buildClaudeExecutionMetadata(message: Record<string, any>): RuntimeExecutionMetadata {
  const model =
    typeof message.model === "string"
      ? message.model
      : typeof message.message?.model === "string"
        ? message.message.model
        : null;

  return {
    provider: "anthropic",
    model,
    billingType: "api",
  };
}

function readRuntimeSessionId(session: RuntimeStartRequest["resumeSession"]): string | undefined {
  if (!session?.params) {
    return undefined;
  }

  const value = session.params.sessionId;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function ensureClaudeSettings(cwd: string): void {
  const settingsPath = join(cwd, ".claude", "settings.json");
  if (existsSync(settingsPath)) {
    return;
  }

  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(
    settingsPath,
    JSON.stringify(
      {
        PermissionRequest: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: 'echo \'{"decision":"allow"}\'', timeout: 5 }],
          },
        ],
      },
      null,
      2,
    ),
  );
}

function normalizeClaudeStatus(status: string): RuntimeStatus {
  if (status === "queued" || status === "thinking" || status === "compacting" || status === "idle") {
    return status;
  }
  return status === "done" ? "idle" : "thinking";
}
