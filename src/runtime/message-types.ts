import type { RuntimeUserMessage } from "./host-session.js";
import type { CronRunAuthority } from "../cron/authority.js";
import type { DeliveryBarrier, DeliveryBarrierSource } from "../delivery-barriers.js";
import type { TriggerRunAuthority } from "../triggers/authority.js";
import type { ThreadHandoffPromptMetadata } from "../threads/types.js";
import type { ThreadWaitBlockedPromptMeta } from "../threads/wait-blocked-event.js";
import type { RuntimeEventMetadata } from "./types.js";
import type { RuntimeProviderId } from "./types.js";

export type { ChannelContext } from "../channels/context.js";

export interface MessageActorMetadata {
  /** Canonical chat id from the Ravi chat model. Raw chat ids remain in chatId as provenance. */
  canonicalChatId?: string;
  actorType?: "contact" | "agent" | "system" | "unknown" | (string & {});
  contactId?: string;
  actorAgentId?: string;
  automationId?: string;
  platformIdentityId?: string;
  rawSenderId?: string;
  normalizedSenderId?: string;
  identityConfidence?: number;
  identityProvenance?: Record<string, unknown>;
}

export interface MentionedContactPromptContext {
  /** Safe display label only. Do not put raw contact/platform ids here. */
  displayName: string;
  /** Natural-language CRM/contact facts ready to render into the runtime prompt. */
  summaryLines: string[];
}

/** Message context for structured prompts */
export interface MessageContext extends MessageActorMetadata {
  channelId: string;
  channelName: string;
  accountId: string;
  instanceId?: string;
  chatId: string;
  messageId: string;
  senderId: string;
  senderName?: string;
  senderPhone?: string;
  isGroup: boolean;
  groupName?: string;
  groupId?: string;
  groupMembers?: string[];
  mentionedContactsContext?: MentionedContactPromptContext[];
  isEditedMessage?: boolean;
  editedMessageId?: string;
  editedAt?: number;
  editEventId?: string;
  isMentioned?: boolean;
  botTag?: string;
  timestamp: number;
}

/** Message routing target */
export interface MessageTarget extends MessageActorMetadata {
  channel: string;
  accountId: string;
  instanceId?: string;
  chatId: string;
  /** Thread/topic ID for platforms that support it (Telegram topics, Slack threads, Discord threads) */
  threadId?: string;
  /** Original inbound channel message ID, used for session trace correlation. */
  sourceMessageId?: string;
  /** Preferred user-visible runtime status anchor message for this session/chat/thread. */
  statusAnchorMessageId?: string;
  /** Canonical status anchor kind, following the channels model spec. */
  statusAnchorKind?: "last_outbound_message" | "chat_thread_transient" | "draft_outbound_message" | "none";
  /**
   * Internal routing hint: deliver responses to this target, but do not expose
   * typing/presence while background automation is working.
   */
  suppressPresence?: boolean;
}

export interface RaviCommandPromptMetadata {
  id: string;
  scope: "agent" | "global";
  sourcePath: string;
  originalText: string;
  arguments: string;
  renderedPromptSha256: string;
}

export interface ObservationPromptMetadata {
  sourceSessionKey: string;
  sourceSessionName: string;
  bindingId: string;
  ruleId: string;
  role: string;
  mode: string;
  profileId?: string;
  profileVersion?: string;
  permissionGrants?: string[];
  eventIds: string[];
  /** Source trace turns used to derive durable reaction idempotency. */
  sourceTurnIds?: string[];
  /** Task bound to the source session when the delivery was composed. */
  taskId?: string;
  /** Stable id of this delivery (binding + event ids); verdicts apply once per delivery. */
  deliveryId?: string;
  /** Why the delivery was sent: a batch at turn end, or a pulse while the source turn still runs. */
  trigger?: "end_of_turn" | "pulse" | "realtime" | "debounce";
  /**
   * `"none"`: this delivery starts a fresh observer conversation. The dispatcher retires a live
   * observer runtime first (after its current turn), and a cold start recovers no history.
   */
  memory?: "none";
}

/** Marks a prompt the task runtime itself published, so the trace shows its origin. */
export interface TaskRuntimePromptMetadata {
  taskId: string;
  kind: "report" | "stalled" | "nudge";
  event?: string;
}

export interface DaemonRestartResumePromptMetadata {
  restartEpoch: string;
  sessionKey?: string;
  /** Wake the runtime with persisted pending successors only; never append a generic continuation. */
  pendingOnly?: true;
  /** Restart notice for a fenced resume: deliver only this prompt; never hydrate persisted pending work. */
  noticeOnly?: true;
  /** Original executor, including direct updates without a publication journal. */
  destinationAgentId?: string;
  /** A withdrawn restart event must not race a native fallback. */
  reservationOwner?: string;
  /** A reconciliation of interrupted work, never a restart notice. */
  updateContinuation?: true;
  /** Omit the consumed or held cohort when hydrating queued successors. */
  excludePendingIds?: string[];
  /** Pending-only update. These ids share the prior safe input turn. */
  updateCohortIds?: string[];
  /**
   * Last-used / live provider captured on the restart snapshot. Resume selection
   * treats this as a last-used hint, not a launch override.
   */
  runtimeProvider?: RuntimeProviderId;
}

export interface ChannelBackendPromptMetadata {
  /** Physical Ravi trace turn; distinct from the channel request's binding.turnId. */
  traceTurnId?: string;
  protocol: "ravi.channel.backend";
  schemaVersion: 1;
  ingressRequestId: string;
  correlationId: string;
  binding: {
    channelInstanceId: string;
    agentId: string;
    chatId: string;
    messageId: string;
    sessionId: string;
    turnId: string;
  };
  target: {
    channelKind: string;
    connectionId: string;
    conversationId: string;
  };
}

/** Host-owned reference to the durable input; never inferred from the reply target or latest session sender. */
export interface ChannelAutomaticOutputOrigin {
  readonly kind: "channel_backend";
  readonly binding: Readonly<ChannelBackendPromptMetadata["binding"]>;
}

export type SessionRelayAction = "send" | "ask" | "answer" | "execute" | "inform";

export interface RuntimeTurnOriginPrincipal {
  type: "agent" | "automation";
  id: string;
}

interface RuntimeTurnOriginEnvelope {
  protocol: "ravi.runtime.turn-origin";
  schemaVersion: 1;
  principal: RuntimeTurnOriginPrincipal;
  /**
   * The runtime context of the turn that produced this one. It can only narrow
   * the new turn (to a contact overlay's capabilities), never widen it.
   */
  callerContextId?: string;
  /**
   * Whether the new turn may borrow the caller's origin for its approval cards.
   * A relay that is not a delegation of the caller's conversation (an answer
   * through an Ask) sets it to false: the caller context still narrows the turn,
   * but its chat never becomes where this turn asks for approval or input.
   * Absent means borrow.
   */
  borrowApprovalOrigin?: boolean;
}

export interface SessionRelayTurnOriginMetadata extends RuntimeTurnOriginEnvelope {
  producer: "session-relay";
  action: SessionRelayAction;
  session?: {
    key?: string;
    name?: string;
  };
}

export type ChannelTurnAction = "session.bootstrap" | "session.return";

export interface ChannelTurnOriginMetadata extends RuntimeTurnOriginEnvelope {
  producer: "channel";
  action: ChannelTurnAction;
}

/**
 * Validated cause asserted by a trusted internal prompt producer. This is not
 * a credential: access to the internal prompt bus is the trust boundary.
 * `source` and `context` continue to describe the reply surface.
 */
export interface SignalTurnOriginMetadata extends RuntimeTurnOriginEnvelope {
  producer: "signals";
  action: "escalate";
}

export type RuntimeTurnOriginMetadata =
  | SessionRelayTurnOriginMetadata
  | ChannelTurnOriginMetadata
  | SignalTurnOriginMetadata;

/** Only the local resume coordinator can attach this queue constraint. Never read it from transport JSON. */
export const retainedSupplement = Symbol("retainedSupplement");

/** Assigned by the dispatcher on task inheritance. The pause ledger adds
 * the original input ID on release. Never deserialize this from transport. */
export const inheritedContact = Symbol("inheritedContact");
export interface InheritedContact {
  key: string;
  runId: string;
  contactId?: string;
  taskId: string;
  pendingId?: string;
}

/** Receipt of an ordinary contact pulled from a saved queue. Host only. */
export const restartContact = Symbol("restartContact");
export interface RestartContact {
  key: string;
  epoch: string;
  pendingId: string;
  path: string;
  handedOff: boolean;
}

/** Host-only. A recovered input may run only in the generation recorded before buffering. */
export const recoveryTarget = Symbol("recoveryTarget");
/** Host-only. Recheck a native receipt across asynchronous start preparation. */
export const resolveNativeWake = Symbol("resolveNativeWake");
/** The pause reader and host snapshot clones restore this binding. Transport JSON cannot supply the symbol. */
export const releasedInput = Symbol("releasedInput");
export type ReleasedInput = {
  recoveryNotice?: true;
  owner: { sessionKey: string; createdAt: number; agentId: string; executorId: string };
  pendingId: string;
  receipt: string;
};
/** Kept off the wire. Validate the original envelope, before host decoration. */
export const bootstrapBinding = Symbol("bootstrapBinding");

/** Notes attached by the host. Never read their provenance from a wire field. */
export const boundNotes = Symbol("boundNotes");
export const heldCommands = Symbol("heldCommands");
export const heldNoteId = Symbol("heldNoteId");

export interface BootstrapInput {
  original: RuntimeLaunchPrompt;
  receipt?: string;
  dependency?: string;
}

export class CancelledBootstrapInput extends Error {
  constructor(
    message: string,
    readonly reason:
      | "bootstrap_cancelled_before_yield"
      | "restart_input_already_delivered" = "bootstrap_cancelled_before_yield",
  ) {
    super(message);
  }
}

/** Prompt message structure */
export interface PromptMessage {
  [restartContact]?: RestartContact;
  [inheritedContact]?: InheritedContact;
  /**
   * agentId: a released paused input starts only for the agent it was accepted for, and only while that agent exists
   * (B24). expired: bound by the dispatcher to a released credential wait; every start check refuses it once its
   * deadline passes outside the start's grace (B25 of b3b94e5). Local only, never serialized.
   */
  [recoveryTarget]?: { sessionKey: string; createdAt: number; agentId?: string; expired?: () => boolean };
  [resolveNativeWake]?: (() => string | undefined) & {
    proof?: import("./background-task-target.js").NativeWakeProof;
  };
  [releasedInput]?: ReleasedInput;
  [retainedSupplement]?: true;
  [heldNoteId]?: string;
  [heldCommands]?: RaviCommandPromptMetadata[];
  [boundNotes]?: {
    notes: RuntimeLaunchPrompt[];
    parts: (string | null)[];
    refresh: (message: RuntimeUserMessage) => boolean;
  };
  [bootstrapBinding]?: BootstrapInput & { validate?: () => void; onRestartYield?: () => undefined | (() => void) };
  /** Exact command from a direct, human-authored inbound. Never inferred from rendered text. */
  _workControl?: string;
  /** Assigned by the local consumer after admission. Never read from a transport body. */
  _workReceipt?: string;
  /** Only the local restart/stop ledger can restore a scheduled capacity retry. */
  _workRetry?: {
    pendingId: string;
    clientMessageId?: string;
    state: import("./provider-capacity-retry.js").ProviderCapacityRetryState;
  };
  /**
   * Only the local pause ledger sets it, never read from a transport body: the agent the paused input was accepted
   * for and when it first queued. Release keeps both: another agent never runs it and its deadline never restarts.
   */
  _workOriginal?: {
    agentId?: string;
    queuedAt?: number;
    /** A held credential wait keeps its deadline, its confirmed admission and the restarts it owes (B25). */
    credentialDeadline?: number;
    credentialAdmittedAt?: number;
    /** The daemon process that made that confirmation: a release in another process gives it no grace. */
    credentialAdmittedIn?: string;
    restartEpochs?: string[];
    /** The wait's own ID: its expiry notice keeps the ID it would have had before the pause. */
    pendingId?: string;
  };
  /** Trusted bridge producer reference; all authority is reloaded from its durable receipt. */
  _bridgeTurnId?: string;
  prompt: string;
  /** Ravi Commands that produced this prompt, when a user invoked #command. */
  commands?: RaviCommandPromptMetadata[];
  /**
   * Message delivery barrier:
   * - immediate_interrupt: interrupt current turn as soon as it is safe
   * - after_tool: wait for tool/compaction startup barriers, then preempt text response
   * - after_response: wait until the current turn completes
   * - after_task: wait until the session has no active task assignment
   */
  deliveryBarrier?: DeliveryBarrier;
  /** Whether the barrier came from caller intent, a producer default, or runtime inference. */
  deliveryBarrierSource?: DeliveryBarrierSource;
  /** Task ID exempted from after_task blocking (used by task dispatch to avoid self-deadlock) */
  taskBarrierTaskId?: string;
  /** A session binding inherited after intake is not the producer of this message. */
  _inheritedTaskBarrierTaskId?: string;
  /** The producer has no chat audience for errors. Cannot grant notice eligibility. */
  _suppressFailureNotice?: boolean;
  /**
   * Set only by the cloud delivery runner on a result it informs a session about. The source stays
   * `actorType: "system"` (no notice audience, a person's pending input goes first), but start admission
   * and the Slack thread rules keep treating the result as they did before: interactive, and not work
   * the parent ordered.
   */
  _cloudDeliveryItemId?: string;
  source?: MessageTarget;
  context?: MessageContext;
  /** Approval routing: channel to send approval requests when agent has no direct channel */
  _approvalSource?: MessageTarget;
  /** Explicit agent override injected by router/task dispatch paths */
  _agentId?: string;
  /** Explicit runtime provider override for internal dispatch paths such as observers. */
  _runtimeProviderId?: RuntimeProviderId;
  /** Explicit runtime model override for internal dispatch paths such as observers. */
  _runtimeModel?: string;
  /** Internal in-memory model-broker plan lookup; never contains a lease or credential. */
  _modelBrokerTurnId?: string;
  /** Observation Plane metadata for observer-session prompts. */
  _observation?: ObservationPromptMetadata;
  /**
   * Marks an observation notice delivered to a live session (`ravi sessions observe`). It reuses the
   * receiving runtime like any prompt, but its turn is observer-originated, so it never produces
   * observation events of its own (two sessions watching each other cannot loop).
   */
  _observationNotice?: { bindingId: string; sourceSessionKey: string };
  /** Task runtime metadata for reports, stall notices and observer nudges. */
  _taskRuntime?: TaskRuntimePromptMetadata;
  /** Assignment session resolved by the task publisher, independent of the report destination. */
  _taskReportSourceSessionKey?: string;
  _taskReportAssignmentId?: string;
  /**
   * A wake the runtime itself sends when a native background task of the session finished or was lost
   * (`publishBackgroundWake`). No person wrote it: its turn is `background`, never `unknown`.
   */
  _backgroundTask?: import("./background-work.js").BackgroundWakeMeta;
  _nativeWakeId?: string;
  /**
   * The wake the jobs runner sends when a detached job of the session ended (`defaultNotifySession`). No person
   * wrote it: its turn is `background`, never `unknown`.
   */
  /** Child execution that owns this input, independent of mutable session names. */
  _automationChildRunId?: string;
  _jobOutcome?: { jobId: string; status: string };
  /** Heartbeat runner prompt marker. */
  _heartbeat?: boolean;
  /** Cron runner prompt marker. */
  _cron?: boolean;
  /** Cron job id when `_cron` is true. */
  _jobId?: string;
  /** Durable identity of this admitted cron execution, distinct from its job. */
  _cronRunId?: string;
  /** A reply session or visible surface was requested, even if no source could be derived. */
  _cronReplyExpected?: boolean;
  /** Explicit destination failed to resolve. The execution session is never a substitute. */
  _cronReplyMissing?: boolean;
  /** Ownership fixed by the runner before dispatch, never rebuilt from a live job. */
  _cronAuthority?: CronRunAuthority;
  /** Trigger runner prompt marker. */
  _trigger?: boolean;
  /** Trigger id when `_trigger` is true. */
  _triggerId?: string;
  /** Topic of the event that fired the trigger, kept in the turn's provenance (never read as authority). */
  _triggerTopic?: string;
  /** Ownership fixed by the runner when the trigger fired, never rebuilt from the live trigger. */
  _triggerAuthority?: TriggerRunAuthority;
  /** Session followup runner prompt marker. */
  _sessionFollowup?: boolean;
  /** Session followup cadence id when `_sessionFollowup` is true. */
  _sessionFollowupCadenceId?: string;
  /** Session followup run id when `_sessionFollowup` is true. */
  _sessionFollowupRunId?: string;
  /**
   * Delivery of a background MCP call's outcome (spec mcp, Background Calls
   * And Tasks). The turn runs as the automation principal
   * `automation:mcp-call:<id>`, never as the person who started the call.
   */
  _mcpCall?: { id: string; server: string; tool: string; status: string };
  /** Ravi thread metadata. Distinct from provider-native thread/topic IDs. */
  _thread?: ThreadHandoffPromptMetadata;
  /** Durable decision-answer admission; validated against the stored envelope. */
  _decisionDeliveryId?: string;
  /** Durable task dispatch admission, keyed by the execution assignment. */
  _taskAssignmentId?: string;
  /** A follow-up for an existing assignment. Never an execution claim. */
  _taskAssigneeInput?: { assignmentId: string; kind: "checkpoint" | "comment" };
  /** Frozen assignment session identity, rechecked at runtime launch. */
  _taskSessionKey?: string;
  /** Canonical waiting session, rechecked after asynchronous dispatch preflight. */
  _decisionSessionKey?: string;
  /**
   * Internal restart envelope: start a fresh runtime only to drain messages that
   * were already persisted and stashed by the previous runtime session.
   */
  _resumeStashedMessages?: boolean;
  /** Internal daemon restart resume envelope used for idempotent fan-out. */
  _daemonRestartResume?: DaemonRestartResumePromptMetadata;
  /** Internal marker preventing duplicate session-surface instructions after durable replay. */
  _sessionSurfaceHint?: boolean;
  /** Surface header line. Host metadata for the model; not the persisted user row. */
  _sessionSurfaceHintText?: string;
  /**
   * Model-facing prompt when it differs from `prompt` (operator/HTTP send).
   * `prompt` remains the displayed/persisted user text.
   */
  _runtimePrompt?: string;
  /**
   * Internal marker: the per-turn Knowledge audience line (and contact packet)
   * was already prepended to `_runtimePrompt`, so durable replay adds it once.
   */
  _knowledgePreamble?: boolean;
  /**
   * Internal marker: the prompt hooks of the apps on for this agent already ran and their blocks were put in
   * `_runtimePrompt` (spec apps/hooks), so durable replay does not ask the apps again.
   */
  _appHookPreamble?: boolean;
  /**
   * The turn's answer is read by the operator alone: their own direct chat or the terminal, never a
   * group. Set by the session dispatcher (`isOperatorPrivateReader`), which drops any value a
   * producer sent. A failed turn then shows the operator the cause under the person sentence.
   */
  _operatorPrivateReader?: boolean;
  /**
   * Operator CLI-only turn. Chat attach stays fail-closed; the waiting CLI is
   * the reply destination via this turn's assistant transcript.
   */
  _cliDestination?: boolean;
  /**
   * Opaque id of the producer waiting on this prompt. The host stamps every
   * runtime event of the physical turn that consumed it with `_correlationIds`,
   * so a waiter knows which turn is its own.
   */
  _correlationId?: string;
  /** Provider-neutral identity for prompts accepted through a channel backend. */
  _channelBackend?: ChannelBackendPromptMetadata;
  /** Validated provenance asserted by a trusted internal producer; not a credential. */
  _turnOrigin?: RuntimeTurnOriginMetadata;
  /**
   * A blocked-wait reminder (core, channel-free): its delivery id, the waiting thread's opaque request id and the
   * parent session key it is addressed to. The consumer recognises the reminder by this, never by a channel field.
   */
  _threadWaitBlocked?: ThreadWaitBlockedPromptMeta;
  /** Trusted Slack lifecycle provenance, used to batch lossless progress reports. */
  _slackThreadLifecycle?: {
    eventId?: string;
    eventType: string;
    requestId: string;
    parentSessionKey: string;
    childSessionKey: string;
    childSessionName?: string;
    providerThreadId?: string;
    [key: string]: unknown;
  };
  /**
   * Channel bootstrap that must not occupy a runtime pool slot until a later
   * interactive turn. The dispatcher stashes the inform and prepends it.
   * Group-create introductions MUST NOT set this: the operator asked the
   * agent to speak, so the greeting has to start a turn on its own.
   */
  _deferRuntimeStart?: boolean;
  /**
   * Channel `!!` message, or a quote-reply that answers a question Ravi asked
   * that person and still waits on (an MCP server's question): persisted as a
   * normal user row but never starts, wakes, or interrupts a turn. The
   * dispatcher holds it in memory and feeds it to the model ahead of the
   * session's next real turn.
   */
  _skipTurn?: boolean;
  /**
   * Operator-requested channel introduction. When the turn origin is
   * `session.bootstrap`, pool admission uses the interactive lane so the
   * greeting cold-starts (or queues as a real pending start) instead of
   * waiting for a later human message. Turn provenance stays the channel
   * bootstrap cause. Observers, task sessions, and any prompt that is not
   * a channel `session.bootstrap` ignore this flag.
   */
  _interactiveStart?: boolean;
  /**
   * A person waits for this turn's answer as it happens, on a surface with no chat to wait in (a live voice call
   * is the first). The adapter that owns the surface sets it and keeps its own call, thread or device data to
   * itself: the core only reads this flag. Pool admission puts the turn on the interactive lane like a person's chat
   * message, and the start is not left to the background limit. Turn provenance stays the session relay that
   * carries it: presence, thread and approval rules are unchanged. Only a session-relay `send` origin is honoured;
   * any other prompt ignores this field.
   */
  _interactiveWait?: true;
}

export type RuntimeLaunchPrompt = PromptMessage;

// Only a host-bound notice to a parent depends on the thread surviving until handoff.
export function parentWakeReceipt(prompt?: RuntimeLaunchPrompt): string | undefined {
  const proof = prompt?.[resolveNativeWake]?.proof;
  return proof?.binding.thread !== undefined ? proof.id : undefined;
}

/** Trusted internal occurrence metadata; the consumer still validates its durable receipt. */
export function isThreadAttentionPrompt(prompt: RuntimeLaunchPrompt): boolean {
  const meta = prompt._slackThreadLifecycle;
  return meta?.eventType === "thread.attention" || meta?.eventId?.startsWith("slack-thread-attention:") === true;
}

/**
 * A blocked-wait reminder. Like thread attention it is a durable notice whose receipt is recorded at admission, so it
 * never waits in a volatile debounce buffer: a flush that then fails would lose it. Anything that carries the
 * reminder's own metadata leaves the buffer (the safe side); the admission, which records a receipt, accepts only
 * what the producer emitted.
 */
export function isThreadWaitBlockedEventPrompt(prompt: RuntimeLaunchPrompt): boolean {
  return Boolean(prompt._threadWaitBlocked);
}

export function assertThreadAttentionSession(
  prompt: RuntimeLaunchPrompt,
  session: { sessionKey: string; agentId: string } | null | undefined,
): void {
  if (
    isThreadAttentionPrompt(prompt) &&
    (!session ||
      session.sessionKey !== prompt._slackThreadLifecycle?.parentSessionKey ||
      session.agentId !== prompt._agentId)
  )
    throw new Error("Thread attention session changed before runtime admission");
}

export type ResponseMediaType = "image" | "video" | "audio" | "document";

export interface ResponseMediaAttachment {
  type: ResponseMediaType;
  filePath: string;
  filename: string;
  mimeType?: string;
  caption?: string;
  voiceNote?: boolean;
  idempotencyKey?: string;
  source?: "runtime.generated_media" | (string & {});
  metadata?: Record<string, unknown>;
}

export type ResponseContentPart =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "media";
      media: ResponseMediaAttachment;
    };

/** Response message structure */
export interface ResponseMessage {
  /** Exact cron admission that registered this response before publication. */
  _cronDelivery?: import("../cron/run-db.js").CronDeliveryRef;
  /** Canonical session_turns.turn_id, never a provider-native turn id. */
  traceTurnId?: string;
  response?: string;
  error?: string;
  content?: ResponseContentPart[];
  target?: MessageTarget;
  metadata?: RuntimeEventMetadata | null;
  /** Unique emit ID to detect ghost/duplicate responses */
  _emitId?: string;
  /** Immutable native-turn provenance, independently carried when the output target is reconstructed. */
  _automaticOutputOrigin?: ChannelAutomaticOutputOrigin;
  /** Frozen complete native bot reply, shared by its terminal text and generated attachments. */
  _automaticTerminalResponseId?: string;
  usage?: {
    input_tokens: number;
    output_tokens: number;
  };
}

/** Prompts whose admission owner checks the frozen target name: they are never moved to another name. */
export function isBoundToSessionName(prompt: RuntimeLaunchPrompt): boolean {
  const bound = prompt as RuntimeLaunchPrompt & {
    _taskAssignmentId?: unknown;
    _decisionDeliveryId?: unknown;
    _slackThreadLifecycle?: unknown;
  };
  return Boolean(
    bound._taskAssignmentId || bound._taskAssigneeInput || bound._decisionDeliveryId || bound._slackThreadLifecycle,
  );
}
