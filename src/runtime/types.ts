import type { RuntimeEffort } from "./effort.js";
import type { RuntimeModelBrokerBinding, RuntimeModelBrokerCapabilities } from "./model-broker.js";
import type { RuntimeControlErrorCode } from "./runtime-control-errors.js";

export type { RuntimeEffort } from "./effort.js";

export interface RuntimeUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export type RuntimeBillingType = "api" | "subscription" | "unknown";

export type RuntimeProviderId = string;
export type RuntimeToolAccessMode = "restricted" | "unrestricted";
export type RuntimeThinking = "off" | "normal" | "verbose";
export type RuntimeToolAccessRequirement = "tool_and_executable" | "tool_surface";
export type RuntimeExecutionMode = "sdk" | "subprocess-rpc" | "subprocess-cli" | "embedded" | "external-service";
export type RuntimeDynamicToolMode = "none" | "host";
export type RuntimeSessionStateMode = "none" | "provider-session-id" | "thread-id" | "file-backed" | "external-store";
export type RuntimeUsageSemantics = "terminal-event" | "streaming" | "unavailable";
export type RuntimeToolPermissionMode = "ravi-host" | "provider-native" | "unrestricted";
export type RuntimeSystemPromptMode = "append" | "override" | "provider-composed";
export type RuntimeTerminalEventGuarantee = "provider" | "adapter";
export type RuntimeAmbiguousTurnRecoveryStrategy = "reconcile_by_client_message_id";
export type RuntimeSkillVisibilityState =
  | "available"
  | "synced"
  | "advertised"
  | "requested"
  | "loaded"
  | "stale"
  | "unknown";
export type RuntimeSkillVisibilityConfidence = "observed" | "inferred" | "declared" | "unknown";
export type RuntimeSkillVisibilityEvidenceKind =
  | "provider-event"
  | "tool-call"
  | "sync-manifest"
  | "system-prompt"
  | "control-api"
  | "rpc-state"
  | "plugin-bootstrap"
  | "instruction-source"
  | "skill-gate";
export type RuntimeSkillAvailabilityMode = "none" | "plugins" | "codex-skills" | "provider";
export type RuntimeSkillLoadedStateMode = "none" | "provider-events" | "instruction-sources" | "ravi-injection";

export type RuntimeStatus = "queued" | "thinking" | "compacting" | "idle";

export interface RuntimeCompatibilityRequest {
  requiresMcpServers?: boolean;
  requiresRemoteSpawn?: boolean;
  toolAccessMode?: RuntimeToolAccessMode;
}

export interface RuntimeCompatibilityIssue {
  code: "mcp_servers_unsupported" | "remote_spawn_unsupported" | "restricted_tool_access_unsupported";
  message: string;
}

export interface RuntimePromptMessage {
  type: "user";
  message: {
    role: "user";
    content: string;
  };
  session_id: string;
  parent_tool_use_id: string | null;
  /** Stable identity for one logical delivery attempt across runtime restarts. */
  clientMessageId?: string;
  /** True when the host is recovering this delivery from an ambiguous provider outcome. */
  replay?: boolean;
  /** Whether reconciliation may retry after the provider reports a failed or interrupted terminal turn. */
  terminalReplayAllowed?: boolean;
  /**
   * This turn's model, effort and thinking (task, profile, session or agent).
   * When present it replaces the start request's values for this turn,
   * including an absent effort or thinking, so leaving a task drops its
   * overrides without a relaunch. A model broker session keeps its leased model.
   */
  runtimeOptions?: { model?: string; effort?: RuntimeEffort; thinking?: RuntimeThinking };
}

export interface RuntimeToolUse {
  id: string;
  name: string;
  input?: unknown;
}

export interface RuntimeToolPermissionResult {
  behavior: "allow" | "deny";
  updatedInput?: Record<string, unknown>;
  reason?: string;
  /**
   * The refusal is an app's decision on this call (tool-before block, respond, or a change that cannot run or that
   * the guards refused). It holds for the call under every name: a caller that tries other names for the same tool
   * (Grok's aliases) MUST stop here.
   */
  appHookDecision?: true;
}

export type RuntimeToolPermissionHandler = (
  toolName: string,
  input: Record<string, unknown>,
  options?: RuntimeAppHookCallOptions,
) => Promise<RuntimeToolPermissionResult>;

export type RuntimeApprovalKind = "command_execution" | "file_change" | "permission" | "user_input";

export interface RuntimeApprovalQuestionOption {
  label: string;
  description?: string;
}

export interface RuntimeApprovalQuestion {
  id?: string;
  header?: string;
  question: string;
  options?: RuntimeApprovalQuestionOption[];
  multiSelect?: boolean;
}

export interface RuntimeApprovalRequest {
  kind: RuntimeApprovalKind;
  method?: string;
  toolName?: string;
  input?: Record<string, unknown>;
  rawRequest?: Record<string, unknown>;
  metadata?: RuntimeEventMetadata;
  /** Run the app tool-before chain on this approval (see RuntimeAppHookCallOptions). */
  runAppHooks?: boolean;
}

export interface RuntimeApprovalResult {
  approved: boolean;
  reason?: string;
  /** See `RuntimeToolPermissionResult.appHookDecision`. */
  appHookDecision?: true;
  updatedInput?: Record<string, unknown>;
  answers?: Record<string, string>;
  permissions?: unknown;
  inherited?: boolean;
}

export interface RuntimeApprovalEvent {
  kind: RuntimeApprovalKind;
  method?: string;
  toolName?: string;
  approved?: boolean;
  reason?: string;
  inherited?: boolean;
}

export type RuntimeApprovalHandler = (request: RuntimeApprovalRequest) => Promise<RuntimeApprovalResult>;

/** Host-only fence invoked immediately before an approval/user-input request becomes externally visible. */
export type RuntimeBeforeExternalApproval = () => void;

export interface RuntimeCapabilityAuthorizationRequest {
  permission: string;
  objectType: string;
  objectId: string;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: RuntimeBeforeExternalApproval;
}

export interface RuntimeCapabilityAuthorizationResult {
  allowed: boolean;
  inherited: boolean;
  reason?: string;
}

/**
 * App tool-before hooks on one authorization (spec apps/hooks). The chain runs only where a provider authorizes a
 * call the model really made (`runAppHooks`), never on a capability probe (Grok asks `canUseTool(name, {})` to build
 * its rules) nor on the second check of the same shell call. A hook may change the input; the change only counts if
 * the caller actually runs the changed input (`inputRewritable`); otherwise a change is refused instead of letting
 * the input the app did not want run.
 */
export interface RuntimeAppHookCallOptions {
  /** This authorization is for a call the model made: run the app tool-before chain on it. */
  runAppHooks?: boolean;
  /** The caller runs `updatedInput` (Claude `canUseTool`, Pi's shell rewrite). */
  inputRewritable?: boolean;
  /** The provider's id for the call, repeated to the hook and kept in the trace. */
  callId?: string;
  /**
   * Other names the provider gives the same tool (Grok's aliases). An app whose `match.tools` names any of them sees
   * the call, so an app cannot miss a call because the provider asked under another name.
   */
  toolAliases?: readonly string[];
}

export interface RuntimeCommandAuthorizationRequest extends RuntimeAppHookCallOptions {
  command: string;
  input?: Record<string, unknown>;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: RuntimeBeforeExternalApproval;
}

export interface RuntimeToolUseAuthorizationRequest extends RuntimeAppHookCallOptions {
  toolName: string;
  input?: Record<string, unknown>;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: RuntimeBeforeExternalApproval;
}

export interface RuntimeUserInputRequest {
  questions: RuntimeApprovalQuestion[];
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: RuntimeBeforeExternalApproval;
}

export interface RuntimeDynamicToolSpec {
  name: string;
  description: string;
  inputSchema: unknown;
  deferLoading?: boolean;
}

export type RuntimeDynamicToolCallContentItem =
  | {
      type: "inputText";
      text: string;
    }
  | {
      type: "inputImage";
      imageUrl: string;
    };

export interface RuntimeDynamicToolCallRequest {
  toolName: string;
  callId?: string;
  arguments?: unknown;
  rawRequest?: Record<string, unknown>;
  metadata?: RuntimeEventMetadata;
}

export interface RuntimeDynamicToolCallResult {
  success: boolean;
  contentItems: RuntimeDynamicToolCallContentItem[];
  reason?: string;
}

export type RuntimeDynamicToolCallHandler = (
  request: RuntimeDynamicToolCallRequest,
) => Promise<RuntimeDynamicToolCallResult>;

export interface RuntimeDynamicToolExecutionOptions {
  eventData?: Record<string, unknown>;
}

export interface RuntimeHostServices {
  authorizeCapability(request: RuntimeCapabilityAuthorizationRequest): Promise<RuntimeCapabilityAuthorizationResult>;
  authorizeCommandExecution(request: RuntimeCommandAuthorizationRequest): Promise<RuntimeApprovalResult>;
  authorizeToolUse(request: RuntimeToolUseAuthorizationRequest): Promise<RuntimeApprovalResult>;
  requestUserInput(request: RuntimeUserInputRequest): Promise<RuntimeApprovalResult>;
  listDynamicTools(): RuntimeDynamicToolSpec[];
  /** The tools of `RAVI_NATIVE_TOOL_NAMES` the current turn may use (read on every call). */
  listNativeDynamicTools(): RuntimeDynamicToolSpec[];
  executeDynamicTool(
    request: RuntimeDynamicToolCallRequest,
    options?: RuntimeDynamicToolExecutionOptions,
  ): Promise<RuntimeDynamicToolCallResult>;
}

export type RuntimeGoalStatus = "active" | "paused" | "blocked" | "budget_limited" | "usage_limited" | "complete";

export interface RuntimeGoal {
  objective: string;
  status: RuntimeGoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  /** Unix milliseconds; provider timestamp units are normalized by the adapter. */
  createdAt: number;
  updatedAt: number;
}

export interface RuntimeGoalUpdate {
  objective?: string;
  status?: RuntimeGoalStatus;
  tokenBudget?: number | null;
  createOnly?: boolean;
}

export type RuntimeControlOperation =
  | "goal.get"
  | "goal.set"
  | "goal.clear"
  | "thread.list"
  | "thread.read"
  | "thread.rollback"
  | "thread.fork"
  | "session.new"
  | "session.read"
  | "session.switch"
  | "session.fork"
  | "session.clone"
  | "session.compact"
  | "turn.steer"
  | "turn.follow_up"
  | "turn.interrupt"
  | "model.set"
  | "thinking.set";

export interface RuntimeControlState {
  provider: RuntimeProviderId;
  threadId?: string;
  turnId?: string;
  activeTurn?: boolean;
  supportedOperations?: RuntimeControlOperation[];
  /** Operations the provider implements but the host refuses (see runtime-control-errors.ts). */
  disabledOperations?: RuntimeControlOperation[];
}

export interface RuntimeControlRequest {
  operation: RuntimeControlOperation;
  goal?: RuntimeGoalUpdate;
  threadId?: string;
  turnId?: string;
  expectedTurnId?: string;
  text?: string;
  input?: unknown[];
  includeTurns?: boolean;
  cursor?: string | null;
  limit?: number | null;
  sortKey?: string | null;
  modelProviders?: string[] | null;
  sourceKinds?: string[] | null;
  archived?: boolean | null;
  cwd?: string | null;
  searchTerm?: string | null;
  numTurns?: number;
  path?: string | null;
  params?: Record<string, unknown>;
}

export interface RuntimeControlResult {
  ok: boolean;
  operation: RuntimeControlOperation;
  data?: Record<string, unknown>;
  goal?: RuntimeGoal | null;
  state?: RuntimeControlState;
  error?: string;
  /** Typed refusal code (RUNTIME_*), set on every host refusal. */
  code?: RuntimeControlErrorCode;
  retryable?: boolean;
  suggestedAction?: string;
  disabledReason?: string;
}

export interface RuntimeControlCapabilities {
  supported: boolean;
  operations: RuntimeControlOperation[];
}

export type RuntimeConcurrentInputStrategy = "interrupt" | "native_steer";

export interface RuntimeDynamicToolCapabilities {
  mode: RuntimeDynamicToolMode;
  /**
   * Which Ravi tools a `host` provider advertises. `all` (the default) is every
   * Ravi command the turn may run (Pi). `native` is the short set of
   * `RAVI_NATIVE_TOOL_NAMES` (Claude and Codex): advertising the whole CLI would
   * fill the model's context with about a thousand tools.
   */
  set?: "all" | "native";
}

export interface RuntimeExecutionCapabilities {
  mode: RuntimeExecutionMode;
}

export interface RuntimeSessionStateCapabilities {
  mode: RuntimeSessionStateMode;
  requiresCwdMatch?: boolean;
}

export interface RuntimeUsageCapabilities {
  semantics: RuntimeUsageSemantics;
}

export interface RuntimeToolCapabilities {
  permissionMode: RuntimeToolPermissionMode;
  accessRequirement: RuntimeToolAccessRequirement;
  supportsParallelCalls: boolean;
}

export interface RuntimeSystemPromptCapabilities {
  mode: RuntimeSystemPromptMode;
  /**
   * With setting source `project`, the runtime reads the workspace's instruction file (CLAUDE.md and its `@` imports)
   * on its own. When it reads the very file Ravi would carry, Ravi leaves its copy out of `systemPromptAppend`, so
   * the model gets the instructions once (see `claudeCodeLoadsWorkspaceInstructions`).
   * Asked with the environment the runtime will start with: a variable in it can switch the reading off (Claude Code's
   * simple and safe modes do), so the answer depends on the request, not on the provider alone.
   */
  readsProjectInstructions?: (env: Readonly<Record<string, string>>) => boolean;
}

export interface RuntimeTerminalEventCapabilities {
  guarantee: RuntimeTerminalEventGuarantee;
}

/**
 * What a provider promises about a live turn, so the host can tell a dead stream from a slow one.
 * Omitted: the host only applies the generic idle watchdog and never re-runs a silent turn.
 */
export interface RuntimeTurnLivenessCapabilities {
  /**
   * A healthy turn shows model output (text, a tool call, or thinking activity) within this window
   * of the last runtime event. Silence past it, before any output, means the provider stream is dead.
   */
  firstOutputTimeoutMs: number;
  /**
   * Every tool call passes a host gate that durably marks the turn attempt before the tool may run,
   * so an attempt with no tool marker provably ran no tool and may be re-run once.
   */
  toolGate: "durable_before_execute";
}

export interface RuntimeSkillVisibilityCapabilities {
  availability: RuntimeSkillAvailabilityMode;
  loadedState: RuntimeSkillLoadedStateMode;
}

export interface RuntimeSkillVisibilityEvidence {
  kind: RuntimeSkillVisibilityEvidenceKind;
  observedAt?: number;
  path?: string;
  eventType?: string;
  eventId?: string;
  turnId?: string;
  itemId?: string;
  detail?: string;
}

export interface RuntimeSkillVisibilityRecord {
  id: string;
  provider: RuntimeProviderId;
  state: RuntimeSkillVisibilityState;
  confidence: RuntimeSkillVisibilityConfidence;
  source?: string;
  evidence?: RuntimeSkillVisibilityEvidence[];
  loadedAt?: number | null;
  lastSeenAt: number;
}

export interface RuntimeSkillVisibilitySnapshot {
  skills: RuntimeSkillVisibilityRecord[];
  loadedSkills: string[];
  updatedAt: number;
}

export interface RuntimeHookMatcher {
  matcher?: string;
  hooks: Array<(...args: any[]) => any>;
}

export interface RuntimePlugin {
  type: "local";
  path: string;
}

export interface RuntimePrepareSessionRequest {
  humanBridge?: boolean;
  agentId: string;
  cwd: string;
  plugins?: RuntimePlugin[];
  hostServices?: RuntimeHostServices;
  /** Secretless broker route; adapters fail closed without principal isolation. */
  modelBroker?: RuntimeModelBrokerBinding;
}

export interface RuntimePrepareSessionResult {
  env?: Record<string, string>;
  startRequest?: Partial<Pick<RuntimeStartRequest, "approveRuntimeRequest" | "dynamicTools" | "handleRuntimeToolCall">>;
}

export interface RuntimeSessionState {
  params?: Record<string, unknown> | null;
  displayId?: string | null;
}

export interface RuntimeExecutionMetadata {
  provider?: string | null;
  model?: string | null;
  billingType?: RuntimeBillingType | null;
}

export interface RuntimeThreadMetadata {
  id?: string;
  title?: string;
}

export interface RuntimeTurnMetadata {
  id?: string;
  status?: string;
}

export interface RuntimeItemMetadata {
  id?: string;
  type?: string;
  status?: string;
  parentId?: string;
  /** Provider-native assistant output phase, e.g. commentary or final_answer. */
  phase?: string;
}

export interface RuntimeEventMetadata {
  provider?: RuntimeProviderId;
  source?: string;
  nativeEvent?: string;
  thread?: RuntimeThreadMetadata;
  turn?: RuntimeTurnMetadata;
  item?: RuntimeItemMetadata;
}

interface RuntimeEventBase {
  metadata?: RuntimeEventMetadata;
}

/** One MCP server a turn declares to its runtime, as the runtime trace lists it. */
export interface RuntimeMcpServerDetail {
  name: string;
  /** `host`: a server Ravi itself provides; `gateway`: a facade of a registered server. */
  kind: "host" | "gateway";
  /** `in-process` for host servers; the registered transport for gateway servers. */
  transport: string;
  era: string | null;
  /** Tools the turn may list (gateway); null when Ravi does not count them (host). */
  toolCount: number | null;
  status: string;
}

/** What the runtime itself reported loading (Claude Code `system/init.mcp_servers`). */
export interface RuntimeReportedMcpServers {
  declared: string[];
  /** False when the runtime sent no server list (an older Claude Code). */
  reported: boolean;
  servers: Array<{ name: string; source?: string; status?: string }>;
  /** Reported but not declared (the turn fails). */
  extra: Array<{ name: string; source?: string; status?: string }>;
  /** Declared but not reported. */
  missing: string[];
}

/** The gateway facades of a session; see `RuntimeStartRequest.gatewayMcpServers`. */
export interface RuntimeGatewayMcpServers {
  /** Rebuild the facades for the turn about to start; returns the detail of what was built. */
  prepareTurn(): RuntimeMcpServerDetail[];
  /** The facades of the current turn, keyed by server name (`{type:'sdk', name, instance}`). */
  current(): Record<string, Record<string, unknown>>;
  /** The names of `current()`. */
  names(): readonly string[];
  /** The runtime reports which servers it loaded; the host traces it. */
  reportRuntimeServers?(report: RuntimeReportedMcpServers): void;
  /** Gateway servers the runtime left out of a turn because a host server holds their names; the host traces it. */
  reportNameOverlap?(names: string[]): void;
}

export interface RuntimeStartRequest {
  prompt: AsyncGenerator<RuntimePromptMessage>;
  model: string;
  effort?: RuntimeEffort;
  thinking?: RuntimeThinking;
  cwd: string;
  resume?: string;
  resumeSession?: RuntimeSessionState;
  forkSession?: boolean;
  abortController: AbortController;
  systemPromptAppend: string;
  env?: Record<string, string>;
  settingSources?: ("user" | "project")[];
  /**
   * `skip`: the session was opened with a clean context (`create-thread --clean-context`).
   * The provider must not load the workspace's own instruction files (AGENTS.md,
   * CLAUDE.md, project settings) natively; Ravi already left them out of
   * `systemPromptAppend`. Absent means the normal behavior: load them.
   */
  workspaceInstructions?: "load" | "skip";
  permissionOptions?: Record<string, unknown>;
  canUseTool?: RuntimeToolPermissionHandler;
  approveRuntimeRequest?: RuntimeApprovalHandler;
  dynamicTools?: RuntimeDynamicToolSpec[];
  /**
   * The Ravi tools the current turn may use, read again before every turn. A
   * session can change speakers between turns, so a provider that advertises
   * tools per turn reads this instead of `dynamicTools`, which is only the list
   * of the session's first turn.
   */
  listDynamicTools?: () => RuntimeDynamicToolSpec[];
  handleRuntimeToolCall?: RuntimeDynamicToolCallHandler;
  mcpServers?: Record<string, unknown>;
  /**
   * The gateway facades of the session (spec mcp, Claude Facade): in-process
   * forwarding servers for registered MCP servers, rebuilt by the host for
   * every turn. A provider that supports MCP servers registers `current()`
   * beside `mcpServers` on each query; the names never overlap.
   */
  gatewayMcpServers?: RuntimeGatewayMcpServers;
  hooks?: Record<string, RuntimeHookMatcher[]>;
  plugins?: RuntimePlugin[];
  remoteSpawn?: unknown;
  /** Same immutable secretless broker route prepared for this physical provider session. */
  modelBroker?: RuntimeModelBrokerBinding;
  /**
   * Executor agent for this physical session. Used by provider adapters that
   * must re-check official skill authorization against identity capabilities
   * (not only the advertised allowlist).
   */
  agentId?: string;
  /**
   * Per-agent skill visibility (spec skills/scoping/per-agent-visibility).
   * When present + non-empty the provider adapter narrows the runtime skill
   * catalog to this list. When absent or empty, providers keep their default
   * "load every discovered skill" behavior (Invariant F — grandfather).
   */
  allowedSkills?: string[];
  /**
   * Hard tool allowlist for this turn. Providers that can narrow their tool
   * catalog expose only these names. Observation turns use it so an observer
   * grant cannot be bypassed with a native tool (bash/edit) from the agent
   * ceiling.
   */
  allowedTools?: string[];
  /**
   * Skills a provider with one shared skills directory (Codex) must disable
   * for this session even without an allowlist: pinned Library skills that
   * are not this agent's, or not for this turn (spec skills/library).
   */
  hiddenSkills?: string[];
  /**
   * CLI-only bootstrap: skip the advertised skill-name catalog. The Ravi system
   * prompt remains large; this does not claim a 23k-token reduction.
   */
  omitAdvertisedSkillCatalog?: boolean;
}

export type RuntimeEvent =
  | ({ type: "goal.updated"; goal: RuntimeGoal | null } & RuntimeEventBase)
  | ({
      type: "provider.raw";
      rawEvent: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "thread.started";
      thread: RuntimeThreadMetadata;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "turn.started";
      turn: RuntimeTurnMetadata;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "item.started";
      item: RuntimeItemMetadata;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "item.completed";
      item: RuntimeItemMetadata;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      /**
       * Content-free liveness signal: the provider is still producing output
       * (thinking, streamed tool input) that has no canonical event of its own.
       * It only feeds inactivity watchdogs; it carries no text and is never
       * projected, persisted, or delivered.
       */
      type: "provider.activity";
    } & RuntimeEventBase)
  | ({
      type: "text.delta";
      text: string;
    } & RuntimeEventBase)
  | ({
      type: "status";
      status: RuntimeStatus;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "assistant.message";
      text: string;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "tool.started";
      toolUse: RuntimeToolUse;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  // In-process only. A host-approved edit after tool.started, before any transport wrapper.
  | ({
      type: "tool.command_rewritten";
      toolUseId: string;
      originalCommand: string;
      command: string;
    } & RuntimeEventBase)
  | ({
      type: "tool.progress";
      toolUseId: string;
    } & RuntimeEventBase)
  | ({
      type: "tool.completed";
      toolUseId?: string;
      toolName?: string;
      content?: unknown;
      isError?: boolean;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "approval.requested";
      approval: RuntimeApprovalEvent;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "approval.resolved";
      approval: RuntimeApprovalEvent;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "tool.result_delivered";
      toolCallId: string;
    } & RuntimeEventBase)
  | ({
      type: "turn.interrupted";
      usage?: RuntimeUsage;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "turn.failed";
      /** Affirmative provider evidence that this attempt executed no model/tool work. */
      preExecutionRejected?: boolean;
      providerSessionId?: string;
      session?: RuntimeSessionState;
      usage?: RuntimeUsage;
      error: string;
      recoverable?: boolean;
      /** Canonical failure class used by the host to apply bounded, replay-safe recovery. */
      failureKind?: "transport" | "provider_capacity_exhausted" | "provider_capacity_retry_unsafe";
      /** Typed failure code (e.g. RUNTIME_PROVIDER_UNAVAILABLE) and the operator action that fixes it. */
      code?: string;
      suggestedAction?: string;
      /**
       * Structured provider limit that rejected this attempt (Claude
       * `rate_limit_event` with `status: "rejected"`). `resetAt` is epoch
       * milliseconds; the host passes it to the credential classifier so the
       * cooldown ends at the provider's real reset.
       */
      providerLimit?: RuntimeProviderLimitRejection;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase)
  | ({
      type: "turn.complete";
      providerSessionId?: string;
      session?: RuntimeSessionState;
      execution?: RuntimeExecutionMetadata;
      usage: RuntimeUsage;
      rawEvent?: Record<string, unknown>;
    } & RuntimeEventBase);

export interface RuntimeProviderLimitRejection {
  /** Epoch milliseconds at which the provider says the rejected limit resets. */
  resetAt?: number;
  /** Provider name of the limit window (Claude: five_hour, seven_day, seven_day_opus, ...). */
  limitType?: string;
}

export interface RuntimeSessionHandle {
  /** Out-of-turn task signals never count as progress of the next turn. */
  observeBackgroundTasks?(
    listener: (signal: import("./background-work.js").NativeBackgroundTaskObservation) => void,
  ): void;
  provider: RuntimeProviderId;
  events: AsyncIterable<RuntimeEvent>;
  skillVisibility?: RuntimeSkillVisibilitySnapshot;
  /** Provider-owned strategy for resolving a handoff whose terminal outcome is unknown. */
  ambiguousTurnRecoveryStrategy?: RuntimeAmbiguousTurnRecoveryStrategy;
  /**
   * Strategy for concurrent interactive prompts after a live handle exists.
   * The default is Ravi queue + interrupt; native steering must opt in explicitly.
   */
  concurrentInputStrategy?: RuntimeConcurrentInputStrategy;
  interrupt(): Promise<void>;
  /** Release provider-owned transports and subprocesses when the host session ends. */
  close?(): Promise<void>;
  setModel?(model: string): Promise<void>;
  control?(request: RuntimeControlRequest): Promise<RuntimeControlResult>;
}

export interface RuntimeCapabilities {
  runtimeControl: RuntimeControlCapabilities;
  dynamicTools: RuntimeDynamicToolCapabilities;
  execution: RuntimeExecutionCapabilities;
  sessionState: RuntimeSessionStateCapabilities;
  usage: RuntimeUsageCapabilities;
  tools: RuntimeToolCapabilities;
  systemPrompt: RuntimeSystemPromptCapabilities;
  terminalEvents: RuntimeTerminalEventCapabilities;
  skillVisibility: RuntimeSkillVisibilityCapabilities;
  /** Omitted when unsupported; `principalIsolation: "none"` is explicitly disabled. */
  modelBroker?: RuntimeModelBrokerCapabilities;
  /** Omitted when the provider makes no liveness promise; see RuntimeTurnLivenessCapabilities. */
  turnLiveness?: RuntimeTurnLivenessCapabilities;
  /**
   * False when the provider never resumes the session's own conversation on a held turn (a turn that runs below the
   * agent, such as a contact's turn). The host then sends the session's durable history with that turn, as it does on a
   * cold start. Omitted means the provider resumes held turns like any other.
   */
  resumesHeldTurns?: boolean;
  supportsSessionResume: boolean;
  supportsSessionFork: boolean;
  supportsPartialText: boolean;
  supportsToolHooks: boolean;
  supportsHostSessionHooks?: boolean;
  supportsPlugins: boolean;
  supportsMcpServers: boolean;
  supportsRemoteSpawn: boolean;
  legacyEventTopicSuffix?: string;
  toolAccessRequirement?: RuntimeToolAccessRequirement;
}

export interface RuntimeProvider {
  id: RuntimeProviderId;
  getCapabilities(): RuntimeCapabilities;
  prepareSession?(
    input: RuntimePrepareSessionRequest,
  ): Promise<RuntimePrepareSessionResult> | RuntimePrepareSessionResult;
}

export interface SessionRuntimeProvider extends RuntimeProvider {
  /** Metadata control for a persisted, unloaded session. Must not start model work. */
  controlSession?(
    input: { cwd: string; sessionId: string; sessionParams?: Record<string, unknown>; env?: Record<string, string> },
    request: RuntimeControlRequest,
  ): Promise<RuntimeControlResult>;
  startSession(input: RuntimeStartRequest): RuntimeSessionHandle;
}
