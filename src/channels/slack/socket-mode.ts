import {
  consumeOwnerClaimAtIngress,
  type OwnerClaimIngressInput,
  type OwnerClaimIngressResult,
} from "../../permissions/owner-claim/ingress.js";
import { TrackedWorkDrain, type WorkDrainProof, type WorkDrainStatus } from "../../runtime/work-drain.js";
import { guardedSessionForChat } from "../../knowledge/egress/guard.js";
import { createHash, randomUUID } from "node:crypto";
import { WebSocket as NodeWebSocket } from "ws";
import { configStore } from "../../config-store.js";
import {
  ensureContactFromInbound,
  getContactById,
  isSlackHumanUserId,
  listOwnedPlatformIdentities,
  resolvePlatformIdentity,
  saveAccountPending,
  type PlatformIdentity,
} from "../../contacts.js";
import { publish } from "../../nats.js";
import { workControl } from "../../runtime/work-pause.js";
import { publishSessionPrompt } from "../../omni/session-stream.js";
import {
  attachChatToSession,
  commitMatchedRoute,
  detachChatFromSession,
  findSessionByAttachedChat,
  getSession,
  listSessionSubscriptions,
  matchRoute,
  isChatCompatibleWithSession,
  previewCommittedSessionKey,
  RouteAgentExpectationError,
  RouteSessionAgentConflictError,
} from "../../router/index.js";
import {
  emitInboundRaviCommandFailure,
  type InboundRaviCommandExpansion,
  hasInboundCommandTrace,
  prepareInboundRaviCommand,
  traceInboundRaviCommandOnce,
} from "../../commands/inbound.js";
import { isExplicitSessionAttach } from "../../router/route-sticky-attach.js";
import { chosenThreadChildAgentId } from "../../threads/child-agent.js";
import { evaluateOwnerDmGuard } from "../owner-dm-guard.js";
import { pendingReviewEvents } from "../pending-review-event.js";
import { resolveSubscriptionPrecedence } from "../subscription-precedence.js";
import {
  dbFindChat,
  dbGetChannelBackendIngressReceipt,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertChatParticipant,
  type ChannelConfig,
} from "../../router/router-db.js";
import type { AgentConfig, ResolvedRoute, RouterConfig } from "../../router/types.js";
import type { MessageActorMetadata, MessageContext, MessageTarget } from "../../runtime/message-types.js";
import { readLibraryAgentState } from "../../library/agents-db.js";
import { transcribeAudio } from "../../transcribe/openai.js";
import { logger } from "../../utils/logger.js";
import { MAX_AUDIO_BYTES, MAX_MEDIA_BYTES, saveToAgentAttachments } from "../../utils/media.js";
import type {
  NativeChatActionDelivery,
  NativeChatActionDeliveryRequest,
  NativeChatActionDeliveryResult,
  NativePresenceDelivery,
  NativePresenceDeliveryRequest,
  NativePresenceDeliveryResult,
  NativeTextDelivery,
  NativeTextDeliveryRequest,
  NativeTextDeliveryResult,
} from "../native/types.js";
import {
  CHANNEL_BACKEND_PROTOCOL,
  CHANNEL_BACKEND_SCHEMA_VERSION,
  acceptResolvedChannelIngress,
  type ChannelContent,
} from "../backend.js";
import {
  channelMessagePrefixDelivery,
  parseChannelMessagePrefix,
  type ChannelMessagePrefix,
} from "../message-prefix.js";
import {
  normalizeSlackReactionName,
  resolveSlackApiChannelId,
  resolveSlackApiTimestamp,
} from "./chat-action-target.js";
import { buildSlackDefaultHomeView, slackAppHomeOpenedFromEnvelope, type SlackAppHomeOpened } from "./app-home.js";
import {
  buildSlackOpsHomeView,
  addOpsHomeRecipient,
  opsHomeThreadsFromSummaries,
  SLACK_OPS_HOME_THREAD_READ_LIMIT,
  readOpsHomeRecipients,
  removeOpsHomeRecipient,
  slackOpsHomeRefreshFromEnvelope,
  slackOpsHomeTabFromEnvelope,
  isSlackOpsHomeDecisionEnvelope,
  type SlackOpsHomeThread,
} from "./ops-home.js";
import {
  ownerHomeDecisions,
  ownerHomeThreadTitle,
  readOwnerHomeTab,
  writeOwnerHomeTab,
  OWNER_HOME_ELSEWHERE,
  DEFAULT_OWNER_HOME_LAYOUT,
  type OwnerHomeDecisions,
} from "../../ops/owner-home.js";
import { deferDecisionEdit, releaseDecisionEdit } from "./decision-edit-retry.js";
import {
  decisionRefreshEvidence,
  guardDecisionHome,
  isPrivateDecisionAction,
  observeDecisionRefresh,
  reconcilePrivateDecisions,
} from "./decision-presentations.js";
import { listSlackOwnerHomeDecisions } from "./owner-home-decisions.js";
import { readOpsHealthSnapshot, type OpsHealthSnapshot } from "../../ops/health-snapshot.js";
import { installationOwnerContactIds, isInstallationOwnerContact } from "../../permissions/source/owner-contacts.js";
import { SlackApiError, SlackWebApiClient } from "./client.js";
import { resolveSlackCredentialConfigFromEnv, type SlackCredentialResolver } from "./credentials.js";
import { slackClientMessageId } from "./client-message-id.js";
import { postSlackMarkdown, postSlackMrkdwn, updateSlackMarkdown } from "./markdown-delivery.js";
import { SlackGatewayModeService } from "./gateway-mode.js";
import {
  buildSlackInstanceProvenance,
  resolveScopedSlackIdentity,
  resolveSlackInstanceAliases,
  SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON,
  SLACK_IDENTITY_NOT_FOUND_REASON,
  type SlackInstanceAliasResolution,
  type SlackScopedIdentityResolution,
} from "./instance-alias.js";
import {
  describeSlackResponseUrlFailure,
  respondToSlackInteraction,
  storeSlackInteractionResponseUrl,
} from "./interactions.js";
import {
  buildSlackCommandEvent,
  parseSlackAgentCommandInvocation,
  readSlackCommandPayload,
  slackAgentCommandArgsTooLong,
  slackAgentCommandText,
  SLACK_COMMAND_RAW_TOO_LONG_TEXT,
  slackAgentCommandTooLongMessage,
  slackCommandAckPayload,
  slackCommandFailureForPeople,
  slackCommandMessage,
  SLACK_COMMAND_ENVELOPE_TYPE,
  SLACK_COMMAND_TOPIC,
  verifySlackCommandOrigin,
} from "./slash-commands.js";
import {
  handleCredentialIntakeEnvelope,
  isCredentialIntakeEnvelope,
  type CredentialIntakeDependencies,
} from "./credential-intake.js";
import {
  handleSlackDecisionOptionClick,
  isSlackDecisionAnswerOpenEnvelope,
  isSlackDecisionOptionEnvelope,
  isSlackDecisionAnswerSubmitEnvelope,
  openSlackDecisionAnswerForm,
  openSlackDecisionAnswerFormFromHome,
  canAnswerSlackDecisionFromHome,
  SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID,
  slackDecisionAnswerFormErrors,
} from "./decision-answer.js";
import {
  handleMcpElicitationEnvelope,
  isMcpElicitationEnvelope,
  type SlackMcpElicitationHandlerDependencies,
} from "./mcp-elicitation.js";
import { extractSlackMessageText } from "./message-content.js";
import { slackInboundReactionFromEnvelope } from "./reactions.js";
import {
  acceptSlackInboundEnvelope,
  claimSlackInboundEnvelope,
  listPendingSlackInboundEnvelopes,
  markSlackInboundEnvelopeProcessed,
  pruneProcessedSlackInboundEnvelopes,
  releaseSlackInboundEnvelopeClaim,
  SLACK_INBOUND_ENVELOPE_RETENTION_MS,
  type SlackInboundEnvelopeRecord,
} from "./inbound-inbox.js";
import {
  registerSlackThreadInboundLifecycle,
  slackThreadParentSessionKey,
  summarizeSlackThread,
  slackThreadLink,
} from "./thread-lifecycle.js";
import { getSlackThreadLifecycle, listSlackThreadLifecyclesByParent } from "./thread-lifecycle-store.js";
import { SLACK_LINK_OPEN_ACTION_ID } from "./link-open.js";
import { OpsHomeRefresher } from "./ops-home-refresher.js";
import { deferCardEdit, deliverCardEdit, readSlackRateLimit, recordSlackRateLimit } from "./thread-card-store.js";
import { buildSlackThreadCard, isSlackInvalidBlocksError, type SlackThreadCardMessage } from "./thread-card.js";
import { interceptCloudChatMessage } from "../../cloud-agents/chat-routing.js";
import {
  cleanSlackId,
  envelopeEvent,
  SLACK_USER_MENTION_RE,
  isSlackMessageEventStructurallyEligible,
  normalizeSlackRoutingPolicy,
  resolveSlackThreadContext,
  shouldIgnoreSlackMessageEvent,
  SLACK_CHANNEL_TYPE_UNKNOWN,
  slackChannelTypeIsRecognized,
  slackPeerKindForChannelType,
  slackRoutingPolicyFromChannelDefaults,
  slackRoutingPolicyFromEnv,
  slackSenderIdForEvent,
  slackTextMentionsUser,
  slackTsToMs,
} from "./routing.js";
import type {
  SlackEventPayload,
  SlackNormalizedFile,
  SlackNormalizedMessage,
  SlackRoutingPolicy,
  SlackSocketEnvelope,
} from "./types.js";

const log = logger.child("channels:slack");
const SLACK_THREAD_CREATED_TOPIC = "ravi.inbound.thread.created";
const SLACK_SESSION_CREATED_TOPIC = "ravi.inbound.session.created";
const DEFAULT_SLACK_AUTH_TEST_FAILURE_RETRY_MS = 5_000;
const DEFAULT_SLACK_AUTH_TEST_TIMEOUT_MS = 5_000;
interface SlackConversationKindAnswer {
  readonly kind: "dm" | "group" | "unknown";
  /** Why the type is unknown: one of `SLACK_LOOKUP_ERROR_LABELS` or `unknown`. Never provider text. */
  readonly errorCode?: string;
}
interface SlackHeldMessage {
  readonly accountId: string;
  readonly channelId: string;
  readonly ts: string;
  readonly userId: string;
  readonly errorCode: string;
}
class SlackConversationLookupTimeout extends Error {}
/** The only labels a failed lookup puts in the log: a fixed set, so provider text never reaches it. */
const SLACK_LOOKUP_ERROR_LABELS: ReadonlySet<string> = new Set([
  "ratelimited",
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "missing_scope",
  "channel_not_found",
  "internal_error",
  "fatal_error",
  "service_unavailable",
  "request_timeout",
]);
function slackLookupErrorLabel(error: unknown): string {
  if (error instanceof SlackConversationLookupTimeout) return "timeout";
  if (error instanceof SlackApiError && SLACK_LOOKUP_ERROR_LABELS.has(error.slackError)) return error.slackError;
  return "unknown";
}
const DEFAULT_SLACK_USER_LOOKUP_TIMEOUT_MS = 5_000;
/** How long a positive answer about a conversation's type is reused (the type of a conversation id never changes). */
const SLACK_CONVERSATION_KIND_TTL_MS = 5 * 60_000;
/** Log and event code of a message held because Slack did not say what kind of conversation it came from. */
export const SLACK_CONVERSATION_TYPE_UNKNOWN_CODE = "slack_conversation_type_unknown";
/** How long a command envelope id is remembered: longer than Slack retries it and than the daemon runs it. */
const SLACK_COMMAND_DEDUPE_MS = 10 * 60_000;

/**
 * A command of the agent typed as a slash command: where it came from and how to answer the person
 * who typed it. It rides through the intake of a normal message and changes only what is said when the
 * message does not become a turn: that goes to this person on the response URL, never to the chat.
 */
interface SlackSlashInvocation {
  /** The slash command as typed, with its slash. */
  readonly command: string;
  readonly name: string;
  /** What names this invocation among repeats of itself: the envelope (or, lacking one, the trigger). */
  readonly envelopeKey: string;
  readonly responseUrlId?: string;
}

/** What a candidate for a command of the agent is handed with, once the response handle is verified and stored. */
interface SlashAgentCommandInput {
  command: NonNullable<ReturnType<typeof readSlackCommandPayload>>;
  agentCommand: NonNullable<ReturnType<typeof parseSlackAgentCommandInvocation>>;
  envelope: SlackSocketEnvelope;
  envelopeId: string | undefined;
  responseUrlId: string | undefined;
  receivedAt: number;
}

/** The same for a held review, a closed policy and no route: nothing about the chat's setup is told to the person. */
const SLASH_NOT_ADMITTED_TEXT =
  "O Ravi não responde a você neste chat, então o comando não foi enviado a nenhum agente.";
/** Said when the state of a command could not be read: it may or may not have been taken, so no "send again". */
const SLASH_STATE_UNCONFIRMED_TEXT =
  "Não consegui confirmar o estado deste comando agora. Não envie de novo agora: se nada acontecer, tente mais tarde.";
const SLACK_COMMAND_DEDUPE_MAX = 5_000;
/** How long a confirmed "the app is in this conversation" answers a person's next slash command. */
const SLACK_SLASH_MEMBERSHIP_TTL_MS = 60_000;
/**
 * One App Home publish. With auth.test's 5 s before it, an envelope stuck on
 * both still settles inside the 10 s work-drain deadline.
 */
const DEFAULT_SLACK_APP_HOME_PUBLISH_TIMEOUT_MS = 4_000;
const DEFAULT_SLACK_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_SLACK_PONG_TIMEOUT_MS = 5_000;
const DEFAULT_SLACK_HELLO_TIMEOUT_MS = 10_000;
const DEFAULT_SLACK_INBOUND_RECONCILE_INTERVAL_MS = 5_000;
/** The owner's operations Home is measured and published again at most this often. */
export const DEFAULT_SLACK_OPS_HOME_REFRESH_INTERVAL_MS = 60_000;
/** The error a Hub gateway answers (HTTP 404) for a Slack Web API method it does not forward. */
const SLACK_GATEWAY_UNSUPPORTED_METHOD = "Unsupported Slack method";
export const SLACK_HOME_PUBLISH_UNSUPPORTED_MESSAGE =
  "este gateway não aceita views.publish; a Home do dono não será atualizada automaticamente; use o Socket Mode ou um gateway que aceite o método";
const MIN_SLACK_OPS_HOME_REFRESH_INTERVAL_MS = 10_000;
/** A health reading is reused this long, so a burst of opens and taps reads it once. */
const OPS_HOME_SNAPSHOT_REUSE_MS = 5_000;
const DEFAULT_SLACK_INBOUND_PRUNE_INTERVAL_MS = 6 * 60 * 60_000;
const SLACK_FILE_INFO_RETRY_DELAYS_MS = [0, 250, 750, 1_500] as const;
const SLACK_MAX_RESOLVED_MENTIONS = 20;
const SLACK_LOOKUP_FAILURE_BACKOFF_MS = 10 * 60_000;

/**
 * Ingress rejections that repeat identically on every retry. INTERNAL stays
 * retryable: it also covers a receipt write that failed on a locked database.
 */
const TERMINAL_INGRESS_CODES = new Set(["INVALID_REQUEST", "IDEMPOTENCY_CONFLICT", "NOT_FOUND"]);

/** An inbound that can never be delivered as is: settled, not retried. */
export class SlackInboundTerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SlackInboundTerminalError";
  }
}

type PublishPrompt = typeof publishSessionPrompt;
type PublishInteraction = (topic: string, payload: Record<string, unknown>) => Promise<void>;
type WebSocketFactory = (url: string) => NodeWebSocket;
type SocketTimer = ReturnType<typeof setTimeout>;

interface SlackUserProfile {
  readonly displayName: string | null;
  readonly avatarUrl: string | null;
}

export type SlackSocketModeState = "stopped" | "connecting" | "connected" | "reconnecting";

export type SlackSocketModeReason =
  | "stopped"
  | "opening_socket"
  | "awaiting_hello"
  | "open_failed"
  | "hello_timeout"
  | "heartbeat_timeout"
  | "socket_error"
  | "socket_closed"
  | "slack_disconnect"
  | "polling_gateway"
  | "gateway_unavailable";

export interface SlackSocketModeStatus {
  readonly state: SlackSocketModeState;
  readonly connectedAt?: number;
  readonly lastPongAt?: number;
  readonly reconnectCount: number;
  readonly reason?: SlackSocketModeReason;
}

interface ProcessedSlackFile extends SlackNormalizedFile {
  readonly localPath?: string;
  readonly transcript?: string;
  readonly transcriptionProvider?: string;
  readonly transcriptionModel?: string;
  readonly downloadError?: string;
  readonly transcriptionError?: string;
}

interface SlackActorIdentity extends MessageActorMetadata {
  readonly actorType: "contact" | "agent" | "unknown";
}

interface SlackLocalBotIdentity {
  readonly botId: string;
  readonly userId: string;
  readonly teamId: string;
}

interface SlackBotIdentityResolutionOutcome {
  readonly platformUserId: string;
  readonly resolution: SlackScopedIdentityResolution<PlatformIdentity>;
}

export interface SlackSocketModeServiceOptions {
  readonly appToken: string;
  readonly botToken: string;
  readonly accountId: string;
  readonly routeAccountId?: string;
  readonly instanceId?: string;
  readonly routingPolicy?: Partial<SlackRoutingPolicy>;
  readonly webClient?: SlackWebApiClient;
  readonly getRouterConfig?: () => RouterConfig;
  readonly publishPrompt?: PublishPrompt;
  readonly publishInteraction?: PublishInteraction;
  /** Secret-bearing modals are supported only over direct Socket Mode. */
  readonly credentialIntakeEnabled?: boolean;
  readonly credentialIntakeDependencies?: Partial<CredentialIntakeDependencies>;
  /** The MCP elicitation modal's store, claim and publish (tests). */
  readonly mcpElicitationDependencies?: Partial<SlackMcpElicitationHandlerDependencies>;
  /** Reads an owner claim code at the first point of the inbound path (tests; default: the neutral ingress). */
  readonly consumeOwnerClaim?: (input: OwnerClaimIngressInput) => OwnerClaimIngressResult;
  readonly openWebSocket?: WebSocketFactory;
  readonly reconnectDelayMs?: number;
  /** Interval between successful heartbeat round-trips. */
  readonly heartbeatIntervalMs?: number;
  /** Maximum time to wait for a pong after each ping. */
  readonly pongTimeoutMs?: number;
  /** Maximum time an open transport may wait for Slack's hello envelope. */
  readonly helloTimeoutMs?: number;
  /** Timer injection for deterministic Socket Mode lifecycle tests. */
  readonly setTimeout?: typeof setTimeout;
  readonly clearTimeout?: typeof clearTimeout;
  /** Negative-cache backoff for failed auth.test calls. Successful identities remain cached. */
  readonly authTestFailureRetryMs?: number;
  /** Maximum time bot intake waits for Slack auth.test before failing closed. */
  readonly authTestTimeoutMs?: number;
  /** Maximum time an inbound turn waits for one users.info lookup before using the raw id. */
  readonly userLookupTimeoutMs?: number;
  /** Maximum time one App Home `views.publish` may take before it is abandoned. */
  readonly appHomePublishTimeoutMs?: number;
  /** How often the owner's operations Home is measured and published again (default 60 s; 0 turns it off). */
  readonly opsHomeRefreshIntervalMs?: number;
  /** Clock injection for bounded auth.test retry tests. */
  readonly now?: () => number;
  readonly transcribeAudio?: typeof transcribeAudio;
}

export interface SlackNativeRuntime {
  /** Same configured identity as Socket Mode ingress, independent of the connection name. */
  readonly canonicalInstanceId: string;
  readonly id: string;
  readonly accountId: string;
  readonly instanceId: string;
  readonly connection: string;
  readonly delivery: NativeTextDelivery;
  readonly actions: NativeChatActionDelivery;
  readonly presence: NativePresenceDelivery;
  readonly socketMode: SlackSocketModeService | SlackGatewayModeService;
}

export interface SlackTargetScope {
  readonly accountId: string;
  readonly routeAccountId?: string;
  readonly instanceId?: string;
  readonly connection?: string;
  readonly instanceAliases?: readonly string[];
}

class RecentIdCache {
  private readonly ids = new Set<string>();
  private readonly order: string[] = [];

  constructor(private readonly maxSize = 1_000) {}

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): void {
    if (this.ids.has(id)) return;
    this.ids.add(id);
    this.order.push(id);
    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift();
      if (oldest) this.ids.delete(oldest);
    }
  }
}

function supportsSlackTarget(target: MessageTarget, scope?: SlackTargetScope): boolean {
  if (target.channel.toLowerCase() !== "slack") return false;
  if (!scope) return true;

  const targetIds = normalizeSlackTargetIds([target.accountId, target.instanceId]);
  const scopeIds = normalizeSlackTargetIds([
    scope.accountId,
    scope.routeAccountId,
    scope.instanceId,
    scope.connection,
    ...(scope.instanceAliases ?? []),
  ]);
  if (targetIds.length === 0 || scopeIds.length === 0) return false;
  return targetIds.every((id) => scopeIds.includes(id));
}

function normalizeSlackTargetIds(values: Array<string | undefined>): string[] {
  return Array.from(
    new Set(values.map((value) => value?.trim().toLowerCase()).filter((value): value is string => Boolean(value))),
  );
}

export interface SlackTextDeliveryOptions {
  /** Whether a chat is a guarded Knowledge packet conversation; defaults to the read-only knowledge.db lookup. */
  isKnowledgeGuardedChat?: (target: MessageTarget) => boolean;
}

function defaultIsKnowledgeGuardedChat(target: MessageTarget): boolean {
  return guardedSessionForChat(target.channel, target.chatId) !== null;
}

export class SlackTextDelivery implements NativeTextDelivery {
  readonly channelId = "slack";
  private readonly isKnowledgeGuardedChat: (target: MessageTarget) => boolean;

  constructor(
    private readonly webClient: SlackWebApiClient,
    private readonly routingPolicy: SlackRoutingPolicy,
    private readonly scope?: SlackTargetScope,
    options: SlackTextDeliveryOptions = {},
  ) {
    this.isKnowledgeGuardedChat = options.isKnowledgeGuardedChat ?? defaultIsKnowledgeGuardedChat;
  }

  supports(target: MessageTarget): boolean {
    return supportsSlackTarget(target, this.scope);
  }

  /**
   * Posts to a target already selected by the caller. The internal
   * _trustedFrozenTarget flag preserves its thread instead of reapplying the
   * channel-root policy; callers must validate that frozen destination first.
   * A positive Knowledge guard disables unfurls and document artifacts; lookup
   * errors fall back to ordinary rendering. Returns the first post's identity
   * with additional timestamps and document outcomes in raw metadata.
   * Rendering/provider errors propagate and can follow partial remote output;
   * this method does not persist delivery receipts or roll back earlier posts.
   */
  async deliverText(request: NativeTextDeliveryRequest): Promise<NativeTextDeliveryResult> {
    const threadTs =
      !request._trustedFrozenTarget && this.routingPolicy.threadReplyMode === "channel_root"
        ? undefined
        : request.target.threadId;
    // Packet conversations post with unfurls off, so no link preview leaks page content.
    let guarded = false;
    try {
      guarded = this.isKnowledgeGuardedChat(request.target);
    } catch {
      guarded = false;
    }
    const destination = {
      channel: request.target.chatId,
      idempotencyKey: request.idempotencyKey,
      ...(threadTs ? { threadTs } : {}),
      ...(guarded ? { unfurlLinks: false } : {}),
    };
    // Guarded chats keep everything in the conversation: no canvas or file to outlive it.
    const posted =
      request.format === "markdown"
        ? await postSlackMarkdown(this.webClient, {
            ...destination,
            markdown: request.text,
            allowDocuments: !guarded,
          })
        : await postSlackMrkdwn(this.webClient, { ...destination, text: request.text });
    const result = posted.first;
    const parts = posted.messages.slice(1).map((message) => message.ts);
    return {
      provider: "slack",
      messageId: result.messageId,
      platformMessageId: result.ts,
      providerTimestamp: slackTsToMs(result.ts),
      raw: {
        ...result.raw,
        ...(parts.length > 0 ? { ravi_additional_ts: parts } : {}),
        ...(posted.documents.length > 0 ? { ravi_documents: posted.documents } : {}),
      },
    };
  }
}

export class SlackChatActionDelivery implements NativeChatActionDelivery {
  private cardRetryAfter = 0;

  /** Retry-After is per account and method, and survives a runner restart (thread-card-store.ts). */
  private cardRateScope(): string {
    return `slack:${this.scope?.accountId ?? "default"}:chat.update`;
  }

  private async updateCard<T>(send: () => Promise<T>, revision: { requestId: string; id: string }): Promise<T> {
    const scope = this.cardRateScope();
    const until = Math.max(this.cardRetryAfter, readSlackRateLimit(scope));
    const remaining = until - Date.now();
    if (remaining > 0) {
      deferCardEdit(revision, until);
      throw new SlackApiError("chat.update", "ratelimited", "HTTP 429", remaining);
    }
    try {
      return await send();
    } catch (error) {
      if (error instanceof SlackApiError && error.slackError === "ratelimited") {
        const next = Date.now() + Math.max(1000, error.retryAfterMs ?? 60_000);
        this.cardRetryAfter = Math.max(this.cardRetryAfter, next);
        recordSlackRateLimit(scope, next);
        deferCardEdit(revision, next);
      }
      throw error;
    }
  }

  readonly channelId = "slack";

  constructor(
    private readonly webClient: SlackWebApiClient,
    private readonly scope?: SlackTargetScope,
  ) {}

  supports(target: MessageTarget): boolean {
    return supportsSlackTarget(target, this.scope);
  }

  async executeChatAction(request: NativeChatActionDeliveryRequest): Promise<NativeChatActionDeliveryResult> {
    const { action, target } = request;
    const channel = resolveSlackApiChannelId(target);
    if (action.actionId === "thread.create") {
      const card = buildSlackThreadCard(action.text, {
        status: "open",
        activity: { kind: "starting" },
        ...(action.requestedBy ? { requestedBy: action.requestedBy } : {}),
        ...(action.runtime ? { runtime: action.runtime } : {}),
      });
      const result = await withThreadCardFallback(card, (blocks) =>
        this.webClient.postMessage({
          channel,
          text: card.text,
          blocks,
          clientMsgId: slackClientMessageId(request.idempotencyKey),
        }),
      );
      if (card.fullBrief) {
        // The card shows a summary; the whole brief opens the thread. The root is
        // already posted, so a failure here is logged and the thread still opens.
        await postSlackMarkdown(this.webClient, {
          channel,
          markdown: card.fullBrief,
          threadTs: result.ts,
          idempotencyKey: `${request.idempotencyKey}:brief`,
          allowDocuments: false,
        }).catch((error) => {
          log.warn("Failed to post the full thread brief", {
            channel,
            threadTs: result.ts,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
      return {
        provider: "slack",
        messageId: result.messageId,
        platformMessageId: result.ts,
        providerTimestamp: slackTsToMs(result.ts),
        raw: result.raw,
      };
    }

    if (action.actionId === "message.edit") {
      const ts = resolveSlackApiTimestamp(action.providerMessageId);
      const card = action.threadCard ? buildSlackThreadCard(action.text, action.threadCard) : undefined;
      const send = () =>
        card
          ? withThreadCardFallback(card, (blocks) =>
              this.webClient.updateMessage({ channel, ts, text: card.text, blocks }),
            )
          : updateSlackMarkdown(this.webClient, { channel, ts, markdown: action.text });
      const revision = action.threadCardRevision;
      const result = revision ? await deliverCardEdit(revision, () => this.updateCard(send, revision)) : await send();
      if (!result) return { provider: "slack", platformMessageId: ts, raw: { superseded: true } };
      return {
        provider: "slack",
        messageId: result.messageId,
        platformMessageId: result.ts,
        providerTimestamp: slackTsToMs(result.ts),
        raw: result.raw,
      };
    }

    if (action.actionId === "message.delete") {
      const ts = resolveSlackApiTimestamp(action.providerMessageId);
      const raw = await this.webClient.deleteMessage({
        channel,
        ts,
      });
      return {
        provider: "slack",
        messageId: ts,
        platformMessageId: ts,
        providerTimestamp: slackTsToMs(ts),
        raw,
      };
    }

    const name = normalizeSlackReactionName(action.emoji);
    const timestamp = resolveSlackApiTimestamp(action.providerMessageId);
    const raw =
      action.operation === "remove"
        ? await this.webClient.removeReaction({
            channel,
            timestamp,
            name,
          })
        : await this.webClient.addReaction({
            channel,
            timestamp,
            name,
          });
    assertSlackReactionAccepted(raw, action.operation);
    return {
      provider: "slack",
      messageId: timestamp,
      platformMessageId: timestamp,
      providerTimestamp: slackTsToMs(timestamp),
      raw,
    };
  }
}

/** Send a thread root card, or its classic-block version when Slack rejects the `card` block. */
async function withThreadCardFallback<T>(
  card: SlackThreadCardMessage,
  send: (blocks: SlackThreadCardMessage["blocks"]) => Promise<T>,
): Promise<T> {
  try {
    return await send(card.blocks);
  } catch (error) {
    if (!isSlackInvalidBlocksError(error)) throw error;
    log.warn("Slack rejected the thread card block; sending classic blocks", {
      error: error instanceof Error ? error.message : String(error),
    });
    return send(card.fallbackBlocks);
  }
}

function assertSlackReactionAccepted(raw: Record<string, unknown>, operation: "add" | "remove" | undefined): void {
  if (raw.ok !== false) return;
  const error = typeof raw.error === "string" ? raw.error : undefined;
  const allowed = operation === "remove" ? "no_reaction" : "already_reacted";
  if (error === allowed) return;
  throw new Error(`Slack reaction was not accepted: ${error ?? "unknown"}`);
}

export { slackClientMessageId } from "./client-message-id.js";

export class SlackAssistantThreadPresence implements NativePresenceDelivery {
  readonly channelId = "slack";

  constructor(
    private readonly webClient: Pick<SlackWebApiClient, "setAssistantThreadStatus">,
    private readonly options: { statusText?: string; loadingMessages?: readonly string[] } = {},
    private readonly scope?: SlackTargetScope,
  ) {}

  supports(target: MessageTarget): boolean {
    return supportsSlackTarget(target, this.scope);
  }

  canShow(target: MessageTarget): boolean {
    return Boolean(target.threadId ?? target.statusAnchorMessageId ?? target.sourceMessageId);
  }

  async sendPresence(request: NativePresenceDeliveryRequest): Promise<NativePresenceDeliveryResult> {
    const threadTs = request.target.threadId ?? request.target.statusAnchorMessageId ?? request.target.sourceMessageId;
    if (!threadTs) {
      return {
        provider: "slack",
        status: "skipped",
        reason: "missing_thread_ts",
      };
    }

    const status = request.active ? (this.options.statusText ?? "is working...") : "";
    const raw = await this.webClient.setAssistantThreadStatus({
      channelId: request.target.chatId,
      threadTs,
      status,
      ...(request.active && this.options.loadingMessages?.length
        ? { loadingMessages: this.options.loadingMessages }
        : {}),
    });
    return {
      provider: "slack",
      status: request.active ? "active" : "inactive",
      raw: {
        method: "assistant.threads.setStatus",
        channelId: request.target.chatId,
        threadTs,
        statusSet: status.length > 0,
        response: raw,
      },
    };
  }
}

export class SlackReactionPresence implements NativePresenceDelivery {
  readonly channelId = "slack";
  private readonly activeReactions = new Set<string>();

  constructor(
    private readonly webClient: SlackWebApiClient,
    private readonly options: { reactionName?: string } = {},
    private readonly scope?: SlackTargetScope,
  ) {}

  supports(target: MessageTarget): boolean {
    return supportsSlackTarget(target, this.scope);
  }

  canShow(target: MessageTarget): boolean {
    return Boolean(target.statusAnchorMessageId ?? target.sourceMessageId);
  }

  async sendPresence(request: NativePresenceDeliveryRequest): Promise<NativePresenceDeliveryResult> {
    const timestamp = request.target.statusAnchorMessageId ?? request.target.sourceMessageId;
    if (!timestamp) {
      return {
        provider: "slack",
        status: "skipped",
        reason: "missing_source_message",
      };
    }

    const reactionName = this.options.reactionName ?? "hourglass_flowing_sand";
    const key = `${request.target.chatId}:${timestamp}:${reactionName}`;
    if (request.active) {
      if (this.activeReactions.has(key)) {
        return {
          provider: "slack",
          status: "active",
          reason: "already_active",
        };
      }
      const raw = await this.webClient.addReaction({
        channel: request.target.chatId,
        timestamp,
        name: reactionName,
      });
      this.activeReactions.add(key);
      return {
        provider: "slack",
        status: "active",
        raw,
      };
    }

    const hadLocalState = this.activeReactions.has(key);
    const raw = await this.webClient.removeReaction({
      channel: request.target.chatId,
      timestamp,
      name: reactionName,
    });
    this.activeReactions.delete(key);
    return {
      provider: "slack",
      status: "inactive",
      reason: hadLocalState ? undefined : "cleared_without_local_state",
      raw,
    };
  }
}

type SlackReactionPresenceMode = "always" | "off";

export class SlackPresenceStack implements NativePresenceDelivery {
  readonly channelId = "slack";

  constructor(
    private readonly primary: NativePresenceDelivery,
    private readonly reaction: NativePresenceDelivery | null,
    private readonly options: { reactionMode?: SlackReactionPresenceMode } = {},
  ) {}

  supports(target: MessageTarget): boolean {
    return this.primary.supports(target) || this.reaction?.supports(target) === true;
  }

  canShow(target: MessageTarget): boolean {
    if (presenceCanShow(this.primary, target)) return true;
    const reaction = this.reaction;
    return reaction !== null && (this.options.reactionMode ?? "off") === "always" && presenceCanShow(reaction, target);
  }

  async sendPresence(request: NativePresenceDeliveryRequest): Promise<NativePresenceDeliveryResult> {
    const reactionMode = this.options.reactionMode ?? "off";
    let primaryResult: NativePresenceDeliveryResult | null = null;
    let primaryError: unknown;
    try {
      primaryResult = await this.primary.sendPresence(request);
    } catch (error) {
      primaryError = error;
      if (!this.reaction || reactionMode === "off") throw error;
    }

    const shouldUseReaction = Boolean(this.reaction) && reactionMode === "always";

    let reactionResult: NativePresenceDeliveryResult | null = null;
    let reactionError: unknown;
    if (shouldUseReaction && this.reaction) {
      try {
        reactionResult = await this.reaction.sendPresence(request);
      } catch (error) {
        reactionError = error;
        if (!primaryResult) throw error;
      }
    }

    if (primaryResult && reactionResult) {
      const fallbackTookOver = primaryResult.status === "skipped";
      return {
        provider: "slack",
        status: fallbackTookOver ? reactionResult.status : primaryResult.status,
        reason: fallbackTookOver ? "fallback_after_primary_skipped" : primaryResult.reason,
        raw: {
          primary: publicPresenceResult(primaryResult),
          reaction: publicPresenceResult(reactionResult),
        },
      };
    }

    if (primaryResult) {
      if (reactionError) {
        return {
          provider: "slack",
          status: primaryResult.status,
          reason: primaryResult.reason,
          raw: {
            primary: publicPresenceResult(primaryResult),
            reactionError: publicError(reactionError),
          },
        };
      }
      return primaryResult;
    }

    if (reactionResult) {
      return {
        provider: "slack",
        status: reactionResult.status,
        reason: primaryError ? "fallback_after_primary_error" : reactionResult.reason,
        raw: {
          primaryError: primaryError ? publicError(primaryError) : undefined,
          reaction: publicPresenceResult(reactionResult),
        },
      };
    }

    return {
      provider: "slack",
      status: "skipped",
      reason: "no_presence_delivery",
    };
  }
}

// File processing may fail or skip a file. Its caption still isn't a standalone command.
export function slackWorkControl(
  message: Pick<SlackNormalizedMessage, "text" | "senderKind" | "files">,
  isGroup: boolean,
  invocation: boolean,
) {
  return !invocation && !isGroup && message.senderKind === "user" && !message.files.length
    ? workControl(message.text)
    : {};
}

export class SlackSocketModeService {
  private readonly webClient: SlackWebApiClient;
  private readonly getRouterConfig: () => RouterConfig;
  private readonly publishPrompt: PublishPrompt;
  private readonly publishInteraction: PublishInteraction;
  private readonly openWebSocket: WebSocketFactory;
  private readonly routingPolicy: SlackRoutingPolicy;
  private readonly reconnectDelayMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly pongTimeoutMs: number;
  private readonly helloTimeoutMs: number;
  private readonly scheduleTimeout: typeof setTimeout;
  private readonly cancelTimeout: typeof clearTimeout;
  private readonly authTestFailureRetryMs: number;
  private readonly authTestTimeoutMs: number;
  private readonly userLookupTimeoutMs: number;
  private readonly appHomePublishTimeoutMs: number;
  private readonly now: () => number;
  private readonly seenEnvelopeIds = new RecentIdCache();
  /** The app id the first slash command of this connection named; later commands must agree. */
  private commandAppId: string | undefined;
  /**
   * Command envelope ids, kept for the retry window and apart from `seenEnvelopeIds`: a repeated
   * command can close another batch of threads, so unrelated traffic must not evict its id.
   */
  private readonly seenCommandEnvelopeIds = new Map<string, number>();
  private readonly userProfiles = new Map<string, SlackUserProfile | null>();
  private readonly channelNames = new Map<string, string>();
  private readonly conversationKinds = new Map<string, { kind: "dm" | "group"; at: number }>();
  private readonly conversationKindLookups = new Map<string, Promise<SlackConversationKindAnswer>>();
  /** Conversations the app was seen in for a person's slash command, for a short while: channel and person, and when. */
  private readonly slashMembership = new Map<string, number>();
  private readonly lookupFailures = new Map<string, number>();
  private localBotIdentity: SlackLocalBotIdentity | null = null;
  private localBotIdentityInFlight: Promise<SlackLocalBotIdentity | null> | null = null;
  private nextLocalBotIdentityAttemptAt = 0;
  private running = false;
  private socket: NodeWebSocket | null = null;
  private loopPromise: Promise<void> | null = null;
  private socketGeneration = 0;
  private settleCurrentSocket: (() => void) | null = null;
  private interruptConnectionOpen: (() => void) | null = null;
  private interruptReconnectDelay: (() => void) | null = null;
  private lifecycleState: SlackSocketModeState = "stopped";
  private lifecycleReason: SlackSocketModeReason | undefined = "stopped";
  private connectedAt: number | undefined;
  private lastPongAt: number | undefined;
  private reconnectCount = 0;
  private inboundReconcileTimer: ReturnType<typeof setInterval> | null = null;
  private readonly opsHomeRefresher: OpsHomeRefresher;
  /** One publish chain per Slack user: bursts collapse to the one in flight plus one pending. */
  private readonly homePublishInFlight = new Map<string, Promise<void>>();
  private readonly homePublishPending = new Map<string, Promise<void>>();
  /**
   * Whether this run already warned that the gateway refuses `views.publish`. It only dedups the log line (reset on
   * every start); it never changes what is published: the Home keeps being tried on every tick, open and tap.
   */
  private homePublishUnsupportedWarned = false;
  private opsSnapshotCache: { at: number; snapshot: OpsHealthSnapshot } | null = null;
  private reconcilingInbound = false;
  private reconcilingDecisions = false;
  private decisionTimer: ReturnType<typeof setInterval> | null = null;
  private workDrain = new TrackedWorkDrain("slack.socket-mode");
  private lastInboundPruneAt = 0;

  constructor(private readonly options: SlackSocketModeServiceOptions) {
    this.routingPolicy = normalizeSlackRoutingPolicy({
      ...slackRoutingPolicyFromEnv(),
      ...(options.routingPolicy ?? {}),
    });
    this.webClient =
      options.webClient ??
      new SlackWebApiClient({
        appToken: options.appToken,
        botToken: options.botToken,
      });
    this.getRouterConfig = options.getRouterConfig ?? (() => configStore.getConfig());
    this.publishPrompt = options.publishPrompt ?? publishSessionPrompt;
    this.publishInteraction = options.publishInteraction ?? publish;
    this.openWebSocket = options.openWebSocket ?? ((url) => new NodeWebSocket(url));
    this.reconnectDelayMs = options.reconnectDelayMs ?? 5_000;
    this.heartbeatIntervalMs = positiveDuration(options.heartbeatIntervalMs, DEFAULT_SLACK_HEARTBEAT_INTERVAL_MS);
    this.pongTimeoutMs = positiveDuration(options.pongTimeoutMs, DEFAULT_SLACK_PONG_TIMEOUT_MS);
    this.helloTimeoutMs = positiveDuration(options.helloTimeoutMs, DEFAULT_SLACK_HELLO_TIMEOUT_MS);
    this.scheduleTimeout = options.setTimeout ?? setTimeout;
    this.cancelTimeout = options.clearTimeout ?? clearTimeout;
    this.authTestFailureRetryMs = Math.max(
      0,
      Number.isFinite(options.authTestFailureRetryMs)
        ? (options.authTestFailureRetryMs ?? DEFAULT_SLACK_AUTH_TEST_FAILURE_RETRY_MS)
        : DEFAULT_SLACK_AUTH_TEST_FAILURE_RETRY_MS,
    );
    this.authTestTimeoutMs = Math.max(
      1,
      Number.isFinite(options.authTestTimeoutMs)
        ? (options.authTestTimeoutMs ?? DEFAULT_SLACK_AUTH_TEST_TIMEOUT_MS)
        : DEFAULT_SLACK_AUTH_TEST_TIMEOUT_MS,
    );
    this.userLookupTimeoutMs = Math.max(
      1,
      Number.isFinite(options.userLookupTimeoutMs)
        ? (options.userLookupTimeoutMs ?? DEFAULT_SLACK_USER_LOOKUP_TIMEOUT_MS)
        : DEFAULT_SLACK_USER_LOOKUP_TIMEOUT_MS,
    );
    this.appHomePublishTimeoutMs = positiveDuration(
      options.appHomePublishTimeoutMs,
      DEFAULT_SLACK_APP_HOME_PUBLISH_TIMEOUT_MS,
    );
    this.opsHomeRefresher = new OpsHomeRefresher({
      intervalMs: options.opsHomeRefreshIntervalMs ?? DEFAULT_SLACK_OPS_HOME_REFRESH_INTERVAL_MS,
      minIntervalMs: MIN_SLACK_OPS_HOME_REFRESH_INTERVAL_MS,
      run: () => this.refreshOwnerOpsHomes(),
      onError: (error) =>
        log.warn("Slack owner Home refresh failed", {
          accountId: this.options.accountId,
          error: error instanceof Error ? error.message : String(error),
        }),
    });
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.workDrain.status().phase !== "accepting") throw new Error("WORK_DRAIN_ADMISSION_CLOSED");
    if (this.running) return;
    this.running = true;
    this.connectedAt = undefined;
    this.reconnectCount = 0;
    this.setLifecycle("connecting", "opening_socket");
    this.warmLocalBotIdentity();
    this.startInboundReconciler();
    this.startDecisionReconciler();
    this.homePublishUnsupportedWarned = false;
    if (this.running) this.opsHomeRefresher.start();
    this.loopPromise = this.runLoop();
  }

  /** Only the Gateway reuses its processor across completed stop/start cycles. */
  beginGatewayRun(): void {
    const { phase } = this.workDrain.status();
    if (phase === "accepting") return;
    if (phase !== "drained") throw new Error("WORK_DRAIN_ADMISSION_CLOSED");
    this.workDrain = new TrackedWorkDrain("slack.socket-mode");
  }

  drainStatus(): WorkDrainStatus {
    return this.workDrain.status();
  }

  async requestDrain(timeoutMs?: number): Promise<WorkDrainProof> {
    this.workDrain.beginDrain();
    if (this.decisionTimer) clearInterval(this.decisionTimer);
    this.decisionTimer = null;
    this.running = false;
    if (this.inboundReconcileTimer) {
      clearInterval(this.inboundReconcileTimer);
      this.inboundReconcileTimer = null;
    }
    this.opsHomeRefresher.stop();
    this.interruptConnectionOpen?.();
    this.interruptReconnectDelay?.();
    // Keep the socket usable until already admitted envelopes finish their ACK.
    return this.workDrain.waitForDrain(timeoutMs);
  }

  async stop(): Promise<void> {
    await this.requestDrain();
    this.running = false;
    if (this.inboundReconcileTimer) {
      clearInterval(this.inboundReconcileTimer);
      this.inboundReconcileTimer = null;
    }
    this.opsHomeRefresher.stop();
    this.interruptConnectionOpen?.();
    this.interruptConnectionOpen = null;
    this.interruptReconnectDelay?.();
    this.interruptReconnectDelay = null;
    this.settleCurrentSocket?.();
    this.settleCurrentSocket = null;
    this.terminateSocket(this.socket);
    this.socket = null;
    await this.loopPromise?.catch(() => {});
    this.loopPromise = null;
    this.connectedAt = undefined;
    this.setLifecycle("stopped", "stopped");
  }

  status(): SlackSocketModeStatus {
    return {
      state: this.lifecycleState,
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
      ...(this.lastPongAt !== undefined ? { lastPongAt: this.lastPongAt } : {}),
      reconnectCount: this.reconnectCount,
      ...(this.lifecycleReason ? { reason: this.lifecycleReason } : {}),
    };
  }

  handleEnvelope(
    envelope: SlackSocketEnvelope,
    ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void = async () => {},
  ): Promise<"duplicate" | "ignored" | "processed"> {
    return this.workDrain.run("envelope", () => this.processEnvelope(envelope, ack));
  }

  private async processEnvelope(
    envelope: SlackSocketEnvelope,
    ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void,
  ): Promise<"duplicate" | "ignored" | "processed"> {
    if (isCredentialIntakeEnvelope(envelope)) {
      await handleCredentialIntakeEnvelope({
        envelope,
        accountId: this.options.accountId,
        instanceId: this.options.instanceId ?? this.options.accountId,
        directSocketMode: this.options.credentialIntakeEnabled !== false,
        client: this.webClient,
        ack,
        dependencies: this.options.credentialIntakeDependencies,
      });
      return "processed";
    }
    if (isMcpElicitationEnvelope(envelope)) {
      await handleMcpElicitationEnvelope({
        envelope,
        accountId: this.options.accountId,
        instanceId: this.options.instanceId ?? this.options.accountId,
        client: this.webClient,
        ack,
        ...(this.options.mcpElicitationDependencies ? { dependencies: this.options.mcpElicitationDependencies } : {}),
      });
      return "processed";
    }
    if (envelope.type === SLACK_COMMAND_ENVELOPE_TYPE) {
      return this.processSlashCommandEnvelope(envelope, ack);
    }
    // An option button on a decision card: checked and recorded here (the platform's envelope is here), answered by
    // the daemon; a risky option opens the form instead, within the trigger's three seconds.
    if (isSlackDecisionOptionEnvelope(envelope)) {
      await handleSlackDecisionOptionClick({
        envelope,
        client: this.webClient,
        ack,
        publish: (event) => this.publishInteraction("ravi.inbound.interaction", event),
        accountId: this.options.accountId,
        instanceId: this.options.instanceId ?? this.options.accountId,
      });
      return "processed";
    }
    // Responder on a card waiting for a decision: Slack's trigger lasts three seconds, so the form opens here.
    if (isSlackDecisionAnswerOpenEnvelope(envelope)) {
      await openSlackDecisionAnswerForm({
        envelope,
        client: this.webClient,
        ack,
        accountId: this.options.accountId,
        instanceId: this.options.instanceId ?? this.options.accountId,
      });
      return "processed";
    }
    // A decision button on the owner's Home: the same form as the decision's thread card, opened within the three
    // seconds of the click's trigger; who may answer is checked exactly as on the card.
    if (isSlackOpsHomeDecisionEnvelope(envelope) || isPrivateDecisionAction(envelope)) {
      const instanceId = this.options.instanceId ?? this.options.accountId;
      let instanceAliases: readonly string[] = [instanceId];
      try {
        instanceAliases = resolveSlackInstanceAliases(this.getRouterConfig(), instanceId).scopedAliases;
      } catch (error) {
        log.warn("Slack owner Home could not read the instance aliases; using this instance's own id", {
          accountId: this.options.accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      await openSlackDecisionAnswerFormFromHome({
        envelope,
        client: this.webClient,
        ack,
        accountId: this.options.accountId,
        instanceId,
        instanceAliases,
      });
      return "processed";
    }
    // A decision form whose answer the core would refuse for its shape stays open with the draft.
    if (isSlackDecisionAnswerSubmitEnvelope(envelope)) {
      const errors = slackDecisionAnswerFormErrors(envelope);
      const formEnvelopeId = cleanSlackId(envelope.envelope_id);
      if (errors && formEnvelopeId) {
        await ack(formEnvelopeId, { response_action: "errors", errors });
        return "processed";
      }
    }
    // The "open the approval link" button only opens a URL in the person's browser: Slack still reports the click,
    // which is acknowledged and dropped here so it never reaches an agent nor relays the message that holds the link.
    if (isSlackLinkOpenClickEnvelope(envelope)) {
      const clickEnvelopeId = cleanSlackId(envelope.envelope_id);
      if (clickEnvelopeId) await ack(clickEnvelopeId);
      return "ignored";
    }
    const envelopeId = cleanSlackId(envelope.envelope_id);
    const messageEvent = envelopeEvent(envelope);
    // Only marked edits need an account lookup. Retain failed observations before normal ACK.
    const accountId = this.options.accountId;
    const instanceId = this.options.instanceId ?? accountId;
    const reservation =
      envelopeId &&
      envelope.type === "events_api" &&
      messageEvent &&
      decisionRefreshEvidence(messageEvent, accountId, instanceId, this.localBotIdentity);
    if (reservation) {
      let stage = "config";
      try {
        const instanceAliases = resolveSlackInstanceAliases(this.getRouterConfig(), instanceId).scopedAliases;
        stage = "write";
        observeDecisionRefresh(reservation.evidence, { accountId, instanceAliases });
        releaseDecisionEdit(reservation);
      } catch (error) {
        deferDecisionEdit(reservation);
        log.warn("Deferred a private decision edit", {
          stage,
          cause: error instanceof Error ? error.name : "unknown",
        });
      }
    }
    if (envelopeId && messageEvent && isSlackMessageEventStructurallyEligible(messageEvent)) {
      const accepted = acceptSlackInboundEnvelope({
        scopeId: this.inboundScopeId(),
        envelopeId,
        envelope: durableSlackEnvelope(envelope),
        acceptedAt: this.now(),
      });
      await ack(envelopeId);
      if (accepted.status === "conflict") {
        log.warn("Conflicting Slack Socket Mode envelope ignored", {
          envelopeId,
          accountId: this.options.accountId,
        });
        return "duplicate";
      }
      return this.processDurableInboundEnvelope(accepted.record);
    }

    if (envelopeId) {
      await ack(envelopeId);
      if (this.seenEnvelopeIds.has(envelopeId)) {
        log.debug("Duplicate Slack Socket Mode envelope ignored", { envelopeId });
        return "duplicate";
      }
      this.seenEnvelopeIds.add(envelopeId);
    }

    const homeOpened = slackAppHomeOpenedFromEnvelope(envelope);
    if (homeOpened) {
      if (homeOpened.tab !== "home") return "ignored";
      await this.queueAppHomePublish(homeOpened);
      return "processed";
    }

    // The owner's "Atualizar" on the operations Home: measured and published again, never forwarded to an agent.
    const homeRefresh = slackOpsHomeRefreshFromEnvelope(envelope);
    if (homeRefresh) {
      await this.queueAppHomePublish({
        userId: homeRefresh.userId,
        tab: "home",
        ...(homeRefresh.teamId ? { teamId: homeRefresh.teamId } : {}),
      });
      return "processed";
    }

    // A tab of the owner's Home: saved for that person only when they are the owner (anyone else's click saves
    // nothing and gets the default Home again), then the Home is published on the chosen tab. Never an agent turn.
    // A tab button the layout does not know (an old Home) is consumed the same way and saves nothing.
    const homeTab = slackOpsHomeTabFromEnvelope(envelope);
    if (homeTab) {
      if (homeTab.tab && (await this.slackHomeViewerIsOwner(homeTab.userId, homeTab.teamId))) {
        try {
          writeOwnerHomeTab(this.options.accountId, homeTab.userId, homeTab.tab);
        } catch (error) {
          log.warn("Slack owner Home tab could not be saved", {
            accountId: this.options.accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await this.queueAppHomePublish({
        userId: homeTab.userId,
        tab: "home",
        ...(homeTab.teamId ? { teamId: homeTab.teamId } : {}),
      });
      return "processed";
    }

    const interaction = this.normalizeInteractionEnvelope(envelope);
    if (interaction) {
      await this.publishInteraction("ravi.inbound.interaction", interaction);
      return "processed";
    }

    const workObjectEvent = this.normalizeWorkObjectEventEnvelope(envelope);
    if (workObjectEvent) {
      await this.publishInteraction("ravi.inbound.interaction", workObjectEvent);
      return "processed";
    }

    const inboundReaction = slackInboundReactionFromEnvelope(envelope);
    if (inboundReaction) {
      log.info("Slack inbound reaction", inboundReaction);
      const inboundReactionPayload: Record<string, unknown> = {
        targetMessageId: inboundReaction.targetMessageId,
        emoji: inboundReaction.emoji,
        senderId: inboundReaction.senderId,
      };
      await this.publishInteraction("ravi.inbound.reaction", inboundReactionPayload);
      return "processed";
    }

    const normalized = await this.normalizeEnvelope(envelope);
    if (!normalized) return "ignored";

    const held = (await this.routeMessage(normalized))?.held;
    if (held) {
      this.logHeld(held);
      return "ignored";
    }
    return "processed";
  }

  /**
   * A slash command (`/ravi`, spec channels/slack/commands). Slack gets its
   * ack first: a static answer (help, usage) rides in the ack and
   * every other command gets an empty one. Then the origin is verified, and the
   * command is one of two things. A control is published for the daemon, which
   * answers through `response_url`; it never becomes an agent prompt. A command
   * of the agent (`/ravi <name> [text]`) is handed to the intake of a message
   * (`processSlashAgentCommand`) and can open a turn. Neither enters the durable
   * inbox, so a restart cannot replay one; the daemon refuses a control that
   * went stale anyway, and a command of the agent is recognised by its receipt.
   */
  private async processSlashCommandEnvelope(
    envelope: SlackSocketEnvelope,
    ack: (envelopeId: string, payload?: Record<string, unknown>) => Promise<void> | void,
  ): Promise<"duplicate" | "ignored" | "processed"> {
    // When the command arrived, before any await: a pause after the ack must not make an old command look new.
    const receivedAt = this.now();
    const envelopeId = cleanSlackId(envelope.envelope_id);
    const command = readSlackCommandPayload(envelope.payload);
    const staticAnswer = command ? slackCommandAckPayload(command) : undefined;
    const answerInAck = staticAnswer !== undefined && envelope.accepts_response_payload !== false;
    if (envelopeId)
      await ack(envelopeId, answerInAck ? (staticAnswer as unknown as Record<string, unknown>) : undefined);
    if (!command) {
      log.warn("Slack slash command ignored: the payload is not one Ravi can read", {
        accountId: this.options.accountId,
      });
      return "ignored";
    }
    if (envelopeId && !this.rememberCommandEnvelope(envelopeId, receivedAt)) return "duplicate";

    const identity = await this.resolveLocalBotIdentity();
    const verdict = verifySlackCommandOrigin(command, {
      localTeamId: identity?.teamId,
      pinnedAppId: this.commandAppId,
    });
    if (!verdict.ok) {
      log.warn("Slack slash command refused: its origin is not this instance's", {
        accountId: this.options.accountId,
        reason: verdict.reason,
      });
      return "ignored";
    }
    if (command.apiAppId && !this.commandAppId) this.commandAppId = command.apiAppId;

    let responseUrlId: string | undefined;
    if (command.responseUrl) {
      try {
        responseUrlId = storeSlackInteractionResponseUrl({
          accountId: this.options.accountId,
          envelopeId,
          teamId: command.teamId,
          channelId: command.channelId,
          userId: command.userId,
          responseUrl: command.responseUrl,
        });
      } catch (error) {
        // The error text names no URL; the URL itself carries the secret that lets anyone post as the app.
        log.warn("Slack slash command response URL was refused", {
          accountId: this.options.accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (!responseUrlId && !answerInAck) {
      // Nobody could be told what happened, so nothing runs.
      log.warn("Slack slash command dropped: it has no usable response URL", { accountId: this.options.accountId });
      return "ignored";
    }

    const agentCommand = parseSlackAgentCommandInvocation(command.text);
    if (agentCommand) {
      // A command of the agent that answers in this chat, not a control: it is a message of this person,
      // through the same intake as the one they would have typed. Nothing is published for the daemon.
      return this.processSlashAgentCommand({ command, agentCommand, envelope, envelopeId, responseUrlId, receivedAt });
    }

    try {
      await this.publishInteraction(
        SLACK_COMMAND_TOPIC,
        buildSlackCommandEvent({
          payload: command,
          accountId: this.options.accountId,
          routeAccountId: this.options.routeAccountId ?? this.options.accountId,
          instanceId: this.options.instanceId ?? this.options.accountId,
          envelopeId,
          responseUrlId,
          ackedWithHelp: answerInAck,
          receivedAt,
        }) as unknown as Record<string, unknown>,
      );
    } catch (error) {
      // The command was acked, and an empty ack shows nothing: say that it did not go through. It is
      // never published again, so it cannot run later.
      log.warn("Slack slash command could not be handed to Ravi", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      if (responseUrlId) {
        await respondToSlackInteraction({
          responseUrlId,
          payload: slackCommandMessage(
            "I could not hand that command to Ravi, so nothing ran. Try again in a moment.",
          ) as unknown as Record<string, unknown>,
        }).catch((respondError) =>
          log.warn("Slack slash command failure answer was not delivered", {
            accountId: this.options.accountId,
            error: respondError instanceof Error ? respondError.message : String(respondError),
          }),
        );
      }
      return "ignored";
    }
    return "processed";
  }

  /**
   * A candidate for a command of the agent, after the ack and the origin check. The order is the contract:
   * the argument limit first (nothing is read for a text that will not run), then whether this very command
   * already has a receipt (a command taken before is recognised before any answer of business), then whether
   * Ravi knows the chat at all, whether the app is in it, and only then the intake, which reads the agent's
   * registry after it has admitted the person.
   */
  private async processSlashAgentCommand(
    input: SlashAgentCommandInput,
  ): Promise<"duplicate" | "ignored" | "processed"> {
    try {
      return await this.processSlashAgentCommandSteps(input);
    } catch (error) {
      // Anything that throws before the intake has taken the command (the configuration, the receipt or chat lookup,
      // the membership check): the handle is verified and the ack was empty, so the person is told. What state the
      // command is in could not be read, and nothing says it is safe to send again right now.
      log.warn("Slack slash command could not be prepared", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.answerSlashInvocation(
        {
          command: input.command.command,
          name: input.agentCommand.name,
          envelopeKey: input.envelopeId ?? input.command.triggerId ?? "",
          ...(input.responseUrlId ? { responseUrlId: input.responseUrlId } : {}),
        },
        SLASH_STATE_UNCONFIRMED_TEXT,
      );
      return "ignored";
    }
  }

  private async processSlashAgentCommandSteps(
    input: SlashAgentCommandInput,
  ): Promise<"duplicate" | "ignored" | "processed"> {
    const { command, agentCommand, envelope, envelopeId, responseUrlId, receivedAt } = input;
    const envelopeKey = envelopeId ?? command.triggerId ?? "";
    const invocation: SlackSlashInvocation = {
      command: command.command,
      name: agentCommand.name,
      envelopeKey,
      ...(responseUrlId ? { responseUrlId } : {}),
    };
    if (command.textTooLong) {
      await this.answerSlashInvocation(invocation, SLACK_COMMAND_RAW_TOO_LONG_TEXT);
      return "processed";
    }
    if (slackAgentCommandArgsTooLong(agentCommand)) {
      await this.answerSlashInvocation(invocation, slackAgentCommandTooLongMessage(command.command).text);
      return "processed";
    }
    if (!envelopeKey) {
      // Without an id the same command could not be told from a repeat of itself: it could open two turns.
      await this.answerSlashInvocation(
        invocation,
        "Não consegui identificar esse comando e ele não foi enviado. Tente de novo.",
      );
      return "ignored";
    }

    const instanceId = resolveSlackInstanceAliases(
      this.getRouterConfig(),
      this.options.instanceId ?? this.options.accountId,
    ).canonical;
    const receiptKey = slackIngressIdempotencyKey(instanceId, command.channelId, slashMessageTs(envelopeKey));
    // Receipt first: a command taken before (this runner forgot it, or another one has it) is recognised here, before
    // ANY answer of business, the refusals of the conversation included, and is not looked up or answered again.
    if (dbGetChannelBackendIngressReceipt(instanceId, receiptKey)) return "duplicate";

    // Only a conversation Ravi already knows: one the bot is in, because a message there reached it. A slash command
    // is typed in any conversation its person can see, which includes a private channel the bot was never added to
    // and a DM between two other people. The kind of conversation is the stored one, not a guess from its id.
    const knownChat = dbFindChat({ channel: "slack", instanceId, platformChatId: command.channelId });
    if (!knownChat) {
      log.info("Slack slash command refused: Ravi does not know this conversation", {
        accountId: this.options.accountId,
        channelId: command.channelId,
      });
      await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return "ignored";
    }

    // And one the app is in right now: a record can outlive a bot that was removed, and a DM id is no proof that it
    // is the bot's own. Asked after the ack, closed on any doubt (no answer, no such method, an error, a timeout).
    const membership = await this.slackAppMembership(command.channelId, command.userId);
    if (membership === "unknown") {
      // Slack could not say (no answer, an error, a timeout, an answer that is not one): the app may well be in the
      // conversation, so the refusal is not the neutral "Ravi does not answer you here", which would be a claim.
      await this.answerSlashInvocation(invocation, SLASH_STATE_UNCONFIRMED_TEXT);
      return "ignored";
    }
    if (membership === "absent") {
      log.info("Slack slash command refused: the app is not in this conversation", {
        accountId: this.options.accountId,
        channelId: command.channelId,
      });
      await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return "ignored";
    }

    const message = this.normalizeSlashCommandAsMessage(command, agentCommand, envelope, envelopeKey, receivedAt, {
      isDirectMessage: knownChat.chatType === "dm",
    });
    try {
      await this.routeMessage(message, invocation);
    } catch (error) {
      // The command was acked and an empty ack shows nothing: say what became of it. What was durably accepted
      // is going to run, and telling the person to send it again would make it run twice.
      const accepted = Boolean(dbGetChannelBackendIngressReceipt(instanceId, receiptKey));
      log.warn("Slack slash command could not be delivered to the agent", {
        accountId: this.options.accountId,
        accepted,
        error: error instanceof Error ? error.message : String(error),
      });
      await this.answerSlashInvocation(
        invocation,
        accepted
          ? "Recebi o comando e ele já está na fila do agente, mas a entrega atrasou. Ele roda assim que der: não envie de novo."
          : SLASH_STATE_UNCONFIRMED_TEXT,
      );
      return accepted ? "processed" : "ignored";
    }
    return "processed";
  }

  /**
   * The message a typed `/<command> <name> [args]` stands for: the person's own message, `#name args`,
   * in the chat they typed it in. Everything the intake decides from the sender (route, owner guard,
   * contact, permissions) reads the person Slack says typed it. Nothing is derived from the text.
   */
  private normalizeSlashCommandAsMessage(
    command: NonNullable<ReturnType<typeof readSlackCommandPayload>>,
    invocation: NonNullable<ReturnType<typeof parseSlackAgentCommandInvocation>>,
    envelope: SlackSocketEnvelope,
    envelopeKey: string,
    receivedAt: number,
    chat: { isDirectMessage: boolean },
  ): SlackNormalizedMessage {
    const selfUserId = this.cachedLocalBotUserId();
    return {
      teamId: command.teamId,
      originTeamId: command.teamId,
      authorizedTeamIds: [command.teamId],
      localTeamId: command.teamId,
      ...(selfUserId ? { selfUserId } : {}),
      channelId: command.channelId,
      channelType: chat.isDirectMessage ? "im" : "channel",
      userId: command.userId,
      slackUserId: command.userId,
      senderKind: "user",
      text: slackAgentCommandText(invocation),
      files: [],
      // Not a Slack message: no `ts` names it. The same command typed again has the same envelope, and so the same id.
      ts: slashMessageTs(envelopeKey),
      thread: {},
      ...(envelope.envelope_id ? { envelopeId: envelope.envelope_id } : {}),
      eventTimeMs: receivedAt,
      rawEnvelope: envelope,
    };
  }

  /**
   * Whether the app is in the conversation now, in three states: `member` (Slack said so, or said it a minute ago),
   * `absent` (Slack answered, and the app is not in it, or Slack says it cannot see the conversation) and `unknown`
   * (no method, an error, a timeout, an answer that is not one). Only `absent` is a claim about the conversation.
   */
  private async slackAppMembership(channelId: string, userId: string): Promise<"member" | "absent" | "unknown"> {
    const key = `${channelId}:${userId}`;
    const seenAt = this.slashMembership.get(key);
    if (seenAt !== undefined && this.now() - seenAt < SLACK_SLASH_MEMBERSHIP_TTL_MS) return "member";
    const conversationsInfo = (this.webClient as Partial<SlackWebApiClient>).conversationsInfo;
    if (typeof conversationsInfo !== "function") return "unknown";
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        conversationsInfo.call(this.webClient, { channel: channelId }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new SlackConversationLookupTimeout()), DEFAULT_SLACK_USER_LOOKUP_TIMEOUT_MS);
        }),
      ]);
      const channel = recordField(response, "channel");
      if (!channel) return "unknown";
      let inside: boolean;
      if (channel.is_im === true) {
        const peer = stringField(channel, "user");
        if (!peer) return "unknown";
        inside = peer === userId;
      } else {
        // An answer that does not say whether the app is a member is not an answer.
        if (typeof channel.is_member !== "boolean") return "unknown";
        inside = channel.is_member;
      }
      if (!inside) return "absent";
      if (this.slashMembership.size >= 1_000) this.slashMembership.clear();
      this.slashMembership.set(key, this.now());
      return "member";
    } catch (error) {
      if (error instanceof SlackApiError && error.slackError === "channel_not_found") return "absent";
      log.warn("Slack slash command: could not confirm whether the app is in the conversation", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      return "unknown";
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Said only to the person who typed the command, on its response URL. Never in the chat. */
  private async answerSlashInvocation(invocation: SlackSlashInvocation, text: string): Promise<void> {
    if (!invocation.responseUrlId) {
      log.warn("Slack slash command has no response handle; the answer is dropped", {
        accountId: this.options.accountId,
      });
      return;
    }
    await respondToSlackInteraction({
      responseUrlId: invocation.responseUrlId,
      payload: { ...slackCommandMessage(text), replace_original: false } as unknown as Record<string, unknown>,
    }).catch((error) =>
      log.warn("Slack slash command answer was not delivered", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  /** True when the envelope id is new; remembers it for the retry window, capped. */
  private rememberCommandEnvelope(envelopeId: string, now: number): boolean {
    for (const [id, seenAt] of this.seenCommandEnvelopeIds) {
      // Insertion order is age order: stop at the first one still inside the window.
      if (now - seenAt <= SLACK_COMMAND_DEDUPE_MS) break;
      this.seenCommandEnvelopeIds.delete(id);
    }
    if (this.seenCommandEnvelopeIds.has(envelopeId)) return false;
    this.seenCommandEnvelopeIds.set(envelopeId, now);
    while (this.seenCommandEnvelopeIds.size > SLACK_COMMAND_DEDUPE_MAX) {
      const oldest = this.seenCommandEnvelopeIds.keys().next().value;
      if (oldest === undefined) break;
      this.seenCommandEnvelopeIds.delete(oldest);
    }
    return true;
  }

  resumePendingInboundEnvelopes(): Promise<{ scanned: number; processed: number; busy: number; failed: number }> {
    return this.workDrain.run("inbound-reconciliation", () => this.processPendingInboundEnvelopes());
  }

  private async processPendingInboundEnvelopes(): Promise<{
    scanned: number;
    processed: number;
    busy: number;
    failed: number;
  }> {
    const pending = listPendingSlackInboundEnvelopes({
      scopeId: this.inboundScopeId(),
      now: this.now(),
    });
    const result = {
      scanned: pending.length,
      processed: 0,
      busy: 0,
      failed: 0,
    };
    for (const record of pending) {
      try {
        const disposition = await this.processDurableInboundEnvelope(record);
        if (disposition === "duplicate") {
          result.busy += 1;
        } else {
          result.processed += 1;
        }
      } catch (error) {
        result.failed += 1;
        this.workDrain.recordFailure("inbound-reconciliation-record");
        log.warn("Pending Slack inbound envelope retry failed", {
          envelopeId: record.envelopeId,
          accountId: this.options.accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }

  private async processDurableInboundEnvelope(
    record: SlackInboundEnvelopeRecord,
  ): Promise<"duplicate" | "ignored" | "processed"> {
    const claimId = randomUUID();
    const claim = claimSlackInboundEnvelope({
      scopeId: record.scopeId,
      envelopeId: record.envelopeId,
      claimId,
      claimedAt: this.now(),
    });
    if (claim.status !== "acquired") return "duplicate";
    try {
      const normalized = await this.normalizeEnvelope(claim.record.envelope);
      if (!normalized) {
        markSlackInboundEnvelopeProcessed({
          scopeId: record.scopeId,
          envelopeId: record.envelopeId,
          claimId,
          processedAt: this.now(),
        });
        return "ignored";
      }
      const routed = await this.routeMessage(normalized);
      if (routed?.held) {
        // Held for an unknown conversation type: nothing was delivered. The terminal receipt is written under the claim
        // BEFORE any log makes the decision observable, so no reconcile loop can deliver it. The sender sends it again.
        markSlackInboundEnvelopeProcessed({
          scopeId: record.scopeId,
          envelopeId: record.envelopeId,
          claimId,
          processedAt: this.now(),
        });
        this.logHeld(routed.held);
        log.error("Slack inbound envelope settled without delivery", {
          envelopeId: record.envelopeId,
          accountId: this.options.accountId,
          code: SLACK_CONVERSATION_TYPE_UNKNOWN_CODE,
        });
        return "ignored";
      }
      markSlackInboundEnvelopeProcessed({
        scopeId: record.scopeId,
        envelopeId: record.envelopeId,
        claimId,
        processedAt: this.now(),
      });
      return "processed";
    } catch (error) {
      if (error instanceof SlackInboundTerminalError) {
        // Retrying cannot succeed until the route or binding changes; settle
        // the envelope instead of replaying it every reconcile tick.
        log.error("Slack inbound envelope settled without delivery", {
          envelopeId: record.envelopeId,
          accountId: this.options.accountId,
          code: error.code,
        });
        markSlackInboundEnvelopeProcessed({
          scopeId: record.scopeId,
          envelopeId: record.envelopeId,
          claimId,
          processedAt: this.now(),
        });
        return "ignored";
      }
      try {
        releaseSlackInboundEnvelopeClaim({
          scopeId: record.scopeId,
          envelopeId: record.envelopeId,
          claimId,
          releasedAt: this.now(),
        });
      } catch (releaseError) {
        log.error("Slack inbound envelope claim release failed", {
          envelopeId: record.envelopeId,
          accountId: this.options.accountId,
          error: releaseError instanceof Error ? releaseError.message : String(releaseError),
        });
      }
      throw error;
    }
  }

  private inboundScopeId(): string {
    return this.options.instanceId ?? this.options.accountId;
  }

  /** Whether the owner Home refresh timer is armed (tests and diagnostics). */
  get opsHomeRefreshActive(): boolean {
    return this.opsHomeRefresher.active;
  }

  /**
   * Arms the owner Home refresh for a transport that drives this processor without calling `start()` (the Hub
   * gateway). Both transports own the same timer: Socket Mode arms it in `start()`, the gateway through this hook.
   * Refused once a drain began, like `start()`.
   */
  startOpsHomeRefresh(): boolean {
    if (this.workDrain.status().phase !== "accepting") return false;
    this.homePublishUnsupportedWarned = false;
    return this.opsHomeRefresher.start();
  }

  /** Disarms the owner Home refresh; idempotent. The gateway calls it when it stops. */
  stopOpsHomeRefresh(): void {
    this.opsHomeRefresher.stop();
  }

  /**
   * One tick of the owner Home refresh (spec "App Home do Dono"): republishes the operations Home of every Slack user
   * of this instance that is the installation owner now, and reconciles revocation: a user who got the panel before
   * and is no longer the owner gets the public default Home. The owner set is read once per tick. `views.publish`
   * does not need `app_home_opened`, so the owner's tab is current and never blank even without the event.
   */
  async refreshOwnerOpsHomes(): Promise<number> {
    const aliases = resolveSlackInstanceAliases(
      this.getRouterConfig(),
      this.options.instanceId ?? this.options.accountId,
    );
    const owners = installationOwnerContactIds();
    const ownerUserIds = [
      ...new Set(
        listOwnedPlatformIdentities({ channel: "slack", instanceIds: aliases.scopedAliases })
          .filter((identity) => identity.ownerType === "contact" && identity.ownerId && owners.has(identity.ownerId))
          .map((identity) => identity.platformUserId),
      ),
    ];
    const revoked = readOpsHomeRecipients(this.options.accountId).filter((userId) => !ownerUserIds.includes(userId));
    for (const userId of [...ownerUserIds, ...revoked]) {
      await this.queueAppHomePublish({ userId, tab: "home", source: "timer" });
    }
    return ownerUserIds.length;
  }

  /**
   * Serialises the Home publishes of one user and coalesces bursts: while a publish is in flight, every new request
   * for the same user shares a single pending publish that runs after it. A stale publish can never land after a
   * newer one, and twenty taps cost at most two `views.publish`.
   */
  private queueAppHomePublish(opened: SlackAppHomeOpened): Promise<void> {
    const pending = this.homePublishPending.get(opened.userId);
    if (pending) return pending;
    // The in-flight marker never rejects: a failed publish reaches its own caller through `next`,
    // and the marker only orders the next publish for the same user after it.
    const previous = this.homePublishInFlight.get(opened.userId) ?? Promise.resolve();
    const next = previous.then(() => {
      this.homePublishPending.delete(opened.userId);
      return this.publishDefaultAppHome(opened);
    });
    this.homePublishPending.set(opened.userId, next);
    const tracked: Promise<void> = next.then(
      () => {
        if (this.homePublishInFlight.get(opened.userId) === tracked) this.homePublishInFlight.delete(opened.userId);
      },
      (error: unknown) => {
        if (this.homePublishInFlight.get(opened.userId) === tracked) this.homePublishInFlight.delete(opened.userId);
        log.debug("Slack App Home publish failed; the error went to its caller", {
          accountId: this.options.accountId,
          userId: opened.userId,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
    this.homePublishInFlight.set(opened.userId, tracked);
    return next;
  }

  /** Both transports own exactly one independent timer for this account. No inbound traffic required. */
  startDecisionReconciler(): void {
    if (this.decisionTimer || this.workDrain.status().phase !== "accepting") return;
    // A failed operation invalidates proof, but admission stays open until requestDrain clears the timer.
    const accepting = () => this.decisionTimer !== null;
    const tick = () => {
      if (!accepting() || this.reconcilingDecisions) return;
      this.reconcilingDecisions = true;
      void this.workDrain.run("decision-reconciliation", async () => {
        try {
          await reconcilePrivateDecisions(
            {
              accountId: this.options.accountId,
              connectionInstanceId: this.options.instanceId ?? this.options.accountId,
              instanceAliases: resolveSlackInstanceAliases(
                this.getRouterConfig(),
                this.options.instanceId ?? this.options.accountId,
              ).scopedAliases,
            },
            this.webClient,
            accepting,
            (label) => this.workDrain.recordFailure(label),
          );
        } catch (error) {
          this.workDrain.recordFailure("decision-reconciliation");
          log.warn("Slack decision reconciliation failed", {
            accountId: this.options.accountId,
            cause: error instanceof Error ? error.name : "unknown",
          });
        } finally {
          this.reconcilingDecisions = false;
        }
      });
    };
    this.decisionTimer = setInterval(tick, DEFAULT_SLACK_INBOUND_RECONCILE_INTERVAL_MS);
    this.decisionTimer.unref?.();
    tick();
  }

  private startInboundReconciler(): void {
    if (this.inboundReconcileTimer) return;
    const reconcile = () => {
      if (!this.running || this.reconcilingInbound) return;
      this.reconcilingInbound = true;
      const now = this.now();
      if (now - this.lastInboundPruneAt >= DEFAULT_SLACK_INBOUND_PRUNE_INTERVAL_MS) {
        try {
          pruneProcessedSlackInboundEnvelopes({
            scopeId: this.inboundScopeId(),
            olderThan: Math.max(0, now - SLACK_INBOUND_ENVELOPE_RETENTION_MS),
          });
          this.lastInboundPruneAt = now;
        } catch (error) {
          log.warn("Slack inbound envelope retention cleanup failed", {
            accountId: this.options.accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      void this.resumePendingInboundEnvelopes()
        .catch((error) => {
          log.warn("Slack inbound envelope reconciliation failed", {
            accountId: this.options.accountId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.reconcilingInbound = false;
        });
    };
    reconcile();
    this.inboundReconcileTimer = setInterval(reconcile, DEFAULT_SLACK_INBOUND_RECONCILE_INTERVAL_MS);
    this.inboundReconcileTimer.unref?.();
  }

  private async runLoop(): Promise<void> {
    let attemptedConnection = false;
    while (this.running) {
      if (attemptedConnection) {
        this.reconnectCount += 1;
        this.setLifecycle("reconnecting", "opening_socket");
      }
      try {
        const url = await this.openSocketConnectionUntilStopped();
        if (!url || !this.running) return;
        const ended = await this.runSocket(url);
        attemptedConnection = true;
        if (!this.running) return;
        if (ended !== "slack_disconnect") {
          await this.waitForReconnectDelay();
        }
      } catch (error) {
        if (!this.running) return;
        attemptedConnection = true;
        this.connectedAt = undefined;
        this.setLifecycle("reconnecting", "open_failed");
        log.warn("Slack Socket Mode loop failed; reconnecting", { error });
        await this.waitForReconnectDelay();
      }
    }
  }

  private runSocket(
    url: string,
  ): Promise<Exclude<SlackSocketModeReason, "stopped" | "opening_socket" | "open_failed">> {
    return new Promise((resolve) => {
      const socket = this.openWebSocket(url);
      const generation = ++this.socketGeneration;
      this.socket = socket;
      let settled = false;
      let helloTimer: SocketTimer | null = null;
      let heartbeatTimer: SocketTimer | null = null;
      let pongTimer: SocketTimer | null = null;

      const isCurrent = () => this.running && this.socket === socket && this.socketGeneration === generation;
      const clearTimer = (timer: SocketTimer | null) => {
        if (timer) this.cancelTimeout(timer);
      };
      const clearSocketTimers = () => {
        clearTimer(helloTimer);
        clearTimer(heartbeatTimer);
        clearTimer(pongTimer);
        helloTimer = null;
        heartbeatTimer = null;
        pongTimer = null;
      };
      const finish = (
        reason: Exclude<SlackSocketModeReason, "stopped" | "opening_socket" | "open_failed">,
        force: boolean,
      ) => {
        if (settled) return;
        settled = true;
        clearSocketTimers();
        if (this.settleCurrentSocket === settleForStop) this.settleCurrentSocket = null;
        if (this.socket === socket) this.socket = null;
        if (this.running) {
          this.connectedAt = undefined;
          this.setLifecycle("reconnecting", reason);
        }
        if (force) this.terminateSocket(socket);
        log.info("Slack Socket Mode disconnected", { accountId: this.options.accountId, reason });
        resolve(reason);
      };
      const settleForStop = () => {
        if (settled) return;
        settled = true;
        clearSocketTimers();
        if (this.socket === socket) this.socket = null;
        this.terminateSocket(socket);
        resolve("socket_closed");
      };
      const armPongDeadline = () => {
        clearTimer(pongTimer);
        pongTimer = this.timeout(() => {
          if (!isCurrent()) return;
          log.warn("Slack Socket Mode heartbeat timed out", { accountId: this.options.accountId });
          finish("heartbeat_timeout", true);
        }, this.pongTimeoutMs);
      };
      const sendPing = () => {
        if (!isCurrent() || socket.readyState !== NodeWebSocket.OPEN) return;
        try {
          socket.ping();
          armPongDeadline();
        } catch (error) {
          log.warn("Slack Socket Mode heartbeat failed", { accountId: this.options.accountId, error });
          finish("socket_error", true);
        }
      };

      this.settleCurrentSocket = settleForStop;

      socket.on("open", () => {
        if (!isCurrent()) return;
        this.setLifecycle(this.reconnectCount > 0 ? "reconnecting" : "connecting", "awaiting_hello");
        helloTimer = this.timeout(() => {
          if (!isCurrent()) return;
          log.warn("Slack Socket Mode hello timed out", { accountId: this.options.accountId });
          finish("hello_timeout", true);
        }, this.helloTimeoutMs);
        sendPing();
      });
      socket.on("pong", () => {
        if (!isCurrent()) return;
        this.lastPongAt = this.now();
        clearTimer(pongTimer);
        pongTimer = null;
        clearTimer(heartbeatTimer);
        heartbeatTimer = this.timeout(sendPing, this.heartbeatIntervalMs);
      });
      socket.on("message", (data) => {
        if (!isCurrent()) return;
        this.handleSocketMessage(data, socket)
          .then((control) => {
            if (!isCurrent()) return;
            if (control === "hello") {
              clearTimer(helloTimer);
              helloTimer = null;
              this.connectedAt = this.now();
              this.setLifecycle("connected");
              log.info("Slack Socket Mode connected", { accountId: this.options.accountId });
            } else if (control === "disconnect") {
              finish("slack_disconnect", true);
            }
          })
          .catch((error) => {
            log.error("Failed to handle Slack Socket Mode message", { error });
          });
      });
      socket.on("error", (event) => {
        if (!isCurrent()) return;
        log.warn("Slack Socket Mode socket error", { event });
        finish("socket_error", true);
      });
      socket.on("close", () => finish("socket_closed", false));
    });
  }

  private async handleSocketMessage(raw: unknown, socket: NodeWebSocket): Promise<"hello" | "disconnect" | null> {
    const text = typeof raw === "string" ? raw : raw instanceof Buffer ? raw.toString("utf-8") : String(raw);
    const envelope = JSON.parse(text) as SlackSocketEnvelope;
    if (envelope.type === "hello") return "hello";
    if (envelope.type === "disconnect") return "disconnect";
    await this.handleEnvelope(envelope, async (envelopeId, payload) => {
      socket.send(JSON.stringify({ envelope_id: envelopeId, ...(payload ? { payload } : {}) }));
    });
    return null;
  }

  private setLifecycle(state: SlackSocketModeState, reason?: SlackSocketModeReason): void {
    this.lifecycleState = state;
    this.lifecycleReason = reason;
  }

  private async openSocketConnectionUntilStopped(): Promise<string | null> {
    let resolveStop: ((value: null) => void) | undefined;
    const stopped = new Promise<null>((resolve) => {
      resolveStop = resolve;
    });
    const interrupt = () => resolveStop?.(null);
    this.interruptConnectionOpen = interrupt;
    try {
      return await Promise.race([this.webClient.openSocketConnection(), stopped]);
    } finally {
      if (this.interruptConnectionOpen === interrupt) this.interruptConnectionOpen = null;
    }
  }

  private timeout(callback: () => void, ms: number): SocketTimer {
    const timer = this.scheduleTimeout(callback, ms);
    timer.unref?.();
    return timer;
  }

  private waitForReconnectDelay(): Promise<void> {
    if (!this.running || this.reconnectDelayMs <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const complete = () => {
        if (settled) return;
        settled = true;
        this.cancelTimeout(timer);
        if (this.interruptReconnectDelay === complete) this.interruptReconnectDelay = null;
        resolve();
      };
      const timer = this.timeout(complete, this.reconnectDelayMs);
      this.interruptReconnectDelay = complete;
    });
  }

  private terminateSocket(socket: NodeWebSocket | null): void {
    if (!socket) return;
    try {
      socket.terminate();
    } catch (error) {
      log.debug("Slack Socket Mode terminate failed", { accountId: this.options.accountId, error });
    }
  }

  /**
   * Normalizes eligible message events, retaining team/sender provenance and
   * configured thread projection without granting actor or route authority.
   * Bot candidates need an origin team and a resolved local identity. Present
   * authorizations must be an array whose extracted team ids include the local
   * team; without that field, exactly one legacy installation team must match.
   * This extraction does not validate every authorization entry. Self echoes,
   * missing identities and unsupported events return null, as do messages with
   * neither nonblank extracted text nor normalized files. Human messages use
   * cached bot identity or start background discovery without waiting for auth.test.
   */
  private async normalizeEnvelope(envelope: SlackSocketEnvelope): Promise<SlackNormalizedMessage | null> {
    const event = envelopeEvent(envelope);
    if (!event || !isSlackMessageEventStructurallyEligible(event)) return null;

    const payload = envelope.payload as
      | {
          team_id?: string;
          event_id?: string;
          event_time?: number;
          authorizations?: unknown;
        }
      | undefined;
    const isBotMessage = isSlackBotMessageCandidate(event);
    const sourceTeamId = cleanSlackId(event.source_team);
    const userTeamId = cleanSlackId(event.user_team);
    const eventTeamId = cleanSlackId(event.team);
    const payloadTeamId = cleanSlackId(payload?.team_id);
    const authorizationsPresent = Boolean(payload && Object.prototype.hasOwnProperty.call(payload, "authorizations"));
    const authorizationsValid = Array.isArray(payload?.authorizations);
    const authorizedTeamIds = slackAuthorizationTeamIds(payload?.authorizations);
    let teamId = eventTeamId ?? payloadTeamId ?? this.options.accountId;
    let originTeamId: string | undefined;
    let localBotIdentity: SlackLocalBotIdentity | null = null;
    let selfUserId: string | undefined;
    if (isBotMessage) {
      const legacyInstallationTeamIds = uniqueCleanSlackIds([payloadTeamId, eventTeamId]);
      originTeamId =
        sourceTeamId ?? (legacyInstallationTeamIds.length === 1 ? legacyInstallationTeamIds[0] : undefined);
      if (!originTeamId) return null;
      if (authorizationsPresent) {
        if (!authorizationsValid || authorizedTeamIds.length === 0) return null;
      } else if (legacyInstallationTeamIds.length !== 1) {
        return null;
      }
      localBotIdentity = await this.resolveLocalBotIdentity();
      if (
        !localBotIdentity ||
        !hasSlackBotInstallationProof({
          localTeamId: localBotIdentity.teamId,
          authorizationsPresent,
          authorizedTeamIds,
          legacyInstallationTeamIds,
        })
      ) {
        return null;
      }
      teamId = eventTeamId ?? payloadTeamId ?? originTeamId;
      selfUserId = localBotIdentity.userId;
    } else {
      selfUserId = this.cachedLocalBotUserId();
      const originCandidates = uniqueCleanSlackIds([payloadTeamId, eventTeamId]);
      originTeamId = sourceTeamId ?? (originCandidates.length === 1 ? originCandidates[0] : undefined);
    }
    if (
      shouldIgnoreSlackMessageEvent(event, {
        selfBotId: localBotIdentity?.botId,
        selfUserId: localBotIdentity?.userId,
      })
    ) {
      return null;
    }

    const channelId = cleanSlackId(event.channel);
    const slackUserId = cleanSlackId(event.user);
    const userId = slackSenderIdForEvent(event);
    const ts = cleanSlackId(event.ts);
    if (!channelId || !userId || !ts) return null;

    const thread = resolveSlackThreadContext(event, this.routingPolicy);
    const eventTimeMs = payload?.event_time ? payload.event_time * 1000 : slackTsToMs(ts);
    const text = extractSlackMessageText(event);
    const files = normalizeSlackFiles(event.files);
    if (!text.trim() && files.length === 0) return null;

    return {
      teamId,
      originTeamId,
      sourceTeamId,
      userTeamId,
      eventTeamId,
      payloadTeamId,
      authorizedTeamIds,
      localTeamId: localBotIdentity?.teamId,
      ...(selfUserId ? { selfUserId } : {}),
      channelId,
      // The raw value: only the four exact literals are recognized, so a padded ` im ` is asked about, not trimmed.
      channelType: typeof event.channel_type === "string" ? event.channel_type : SLACK_CHANNEL_TYPE_UNKNOWN,
      userId,
      slackUserId,
      botId: cleanSlackId(event.bot_id),
      senderKind: isBotMessage ? "bot" : "user",
      text,
      files,
      ts,
      thread,
      eventId: cleanSlackId(payload?.event_id),
      envelopeId: cleanSlackId(envelope.envelope_id),
      eventTimeMs,
      rawEnvelope: envelope,
    };
  }

  /**
   * Start resolving the local bot identity in the background so the first
   * human message that mentions the bot can already be marked.
   */
  warmLocalBotIdentity(): void {
    void this.resolveLocalBotIdentity();
  }

  /**
   * Human intake never waits for `auth.test`: return the cached bot user id,
   * or start a background resolution (honoring its backoff) and return none.
   */
  private cachedLocalBotUserId(): string | undefined {
    if (this.localBotIdentity) return this.localBotIdentity.userId;
    this.warmLocalBotIdentity();
    return undefined;
  }

  /**
   * Answers `app_home_opened` with the default Home (spec channels/slack/block-kit,
   * "App Home padrão"). A view identical to the one the user already has is not
   * published again. A failure is logged with Slack's error and never reaches
   * the envelope: Slack sends a new event the next time the tab opens.
   */
  private async publishDefaultAppHome(opened: SlackAppHomeOpened): Promise<void> {
    const agent = this.resolveAppHomeAgent(opened.userId);
    // The description is what the org directory shows, and the directory shows
    // only listed agents: an unlisted agent's Home shows its name alone.
    const library = agent ? readLibraryAgentState(agent.id) : null;
    const identity = await this.resolveLocalBotIdentity();
    // The installation owner gets the operations panel; anyone else, the public default Home. Any doubt about who
    // opened the tab is "not the owner": the bot's own workspace unknown (auth.test failed), an event from another
    // workspace, no identity on this instance (a legacy identity with no instance does not count), an ambiguous
    // alias or a lookup error.
    const ownerContactId =
      identity !== null && (!opened.teamId || opened.teamId === identity.teamId)
        ? this.slackUserOwnerContactId(opened.userId)
        : null;
    const owner = ownerContactId !== null;
    const view = ownerContactId
      ? this.buildOwnerOpsHome(opened.userId, ownerContactId, agent)
      : buildSlackDefaultHomeView({
          ...(agent ? { agentId: agent.id, agentName: agent.name ?? agent.id } : {}),
          description: library?.listed === true ? library.description : null,
          ...(identity ? { botUserId: identity.userId } : {}),
        });
    if (!owner && opened.currentPrivateMetadata === view.private_metadata) {
      log.debug("Slack App Home already current", { accountId: this.options.accountId, userId: opened.userId });
      return;
    }
    try {
      await withAbortableTimeout(
        (signal) => this.webClient.viewsPublish({ userId: opened.userId, view, signal }),
        this.appHomePublishTimeoutMs,
        "Slack views.publish timed out",
      );
      // Who holds the panel is kept so a later tick can take it back (revocation); a failure here only delays that.
      try {
        if (owner) addOpsHomeRecipient(this.options.accountId, opened.userId);
        else removeOpsHomeRecipient(this.options.accountId, opened.userId);
      } catch (error) {
        log.warn("Slack owner Home recipients could not be saved", {
          accountId: this.options.accountId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      // The minute refresh logs at debug: an info line per owner per minute would drown the log.
      (opened.source === "timer" ? log.debug : log.info).call(log, "Slack App Home published", {
        accountId: this.options.accountId,
        userId: opened.userId,
        agentId: agent?.id ?? null,
        view: owner ? "owner_ops" : "default",
      });
    } catch (error) {
      const slackError = error instanceof SlackApiError ? error.slackError : undefined;
      if (slackError === SLACK_GATEWAY_UNSUPPORTED_METHOD) {
        // A gateway without `views.publish` (spec "App Home do Dono", not part of the contract): nothing changes in
        // what is published; the warning is said at most once per run so the log is not flooded every minute.
        if (!this.homePublishUnsupportedWarned) {
          this.homePublishUnsupportedWarned = true;
          log.warn(SLACK_HOME_PUBLISH_UNSUPPORTED_MESSAGE, { accountId: this.options.accountId });
        } else {
          log.debug("Slack App Home not published: this gateway does not accept views.publish", {
            accountId: this.options.accountId,
            userId: opened.userId,
          });
        }
        return;
      }
      log.warn(
        slackError === "not_enabled"
          ? "Slack App Home not published: the Home Tab is off in the app's App Home settings"
          : "Slack App Home publish failed",
        {
          accountId: this.options.accountId,
          userId: opened.userId,
          agentId: agent?.id ?? null,
          slackError: slackError ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      );
    }
  }

  /** Whether the person who clicked on a Home is the owner, with the same checks as publishing the Home. */
  private async slackHomeViewerIsOwner(userId: string, teamId: string | undefined): Promise<boolean> {
    const identity = await this.resolveLocalBotIdentity();
    return (
      identity !== null && (!teamId || teamId === identity.teamId) && this.slackUserOwnerContactId(userId) !== null
    );
  }

  /**
   * The installation owner's contact id when this Slack user is that owner: the platform identity of this instance
   * resolves to the contact that is the installation owner (`isInstallationOwnerContact`). Fails closed: no identity,
   * an ambiguous alias or any error is null.
   */
  private slackUserOwnerContactId(userId: string): string | null {
    try {
      const routerConfig = this.getRouterConfig();
      const aliases = resolveSlackInstanceAliases(routerConfig, this.options.instanceId ?? this.options.accountId);
      const scoped = resolveScopedSlackIdentity(
        aliases,
        (instanceId) => resolvePlatformIdentity({ channel: "slack", instanceId, platformUserId: userId }),
        (identity) => (identity.ownerType && identity.ownerId ? `${identity.ownerType}:${identity.ownerId}` : null),
      );
      if (scoped.reason === SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON) return null;
      // Only an identity bound to this instance: the legacy fallback (no instance) is not scoped to a workspace.
      if (!scoped.matchedInstance) return null;
      const identity = scoped.identity;
      return identity?.ownerType === "contact" && identity.ownerId && isInstallationOwnerContact(identity.ownerId)
        ? identity.ownerId
        : null;
    } catch (error) {
      log.warn("Slack App Home could not tell whether the user is the owner; publishing the default Home", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * The owner's operations Home: a health reading (reused for a few seconds, so a burst does not read it again) plus
   * the open threads of the owner's DM session on this account and instance. A failure shows a fixed reason; the raw
   * error goes only to the log.
   */
  private buildOwnerOpsHome(userId: string, ownerContactId: string, agent: AgentConfig | undefined) {
    const now = this.now();
    if (!this.opsSnapshotCache || now - this.opsSnapshotCache.at >= OPS_HOME_SNAPSHOT_REUSE_MS) {
      this.opsSnapshotCache = { at: now, snapshot: readOpsHealthSnapshot() };
    }
    const snapshot = this.opsSnapshotCache.snapshot;
    let threads: SlackOpsHomeThread[] | null = null;
    let threadsError: string | null = null;
    let threadsTruncated = false;
    try {
      const routerConfig = this.getRouterConfig();
      const routeAccountId = this.options.routeAccountId ?? this.options.accountId;
      const aliases = resolveSlackInstanceAliases(routerConfig, this.options.instanceId ?? this.options.accountId);
      const sessionKey = matchRoute(routerConfig, {
        phone: userId,
        channel: "slack",
        accountId: routeAccountId,
        isGroup: false,
        peerKind: "dm",
      })?.sessionKey;
      const session = sessionKey ? getSession(sessionKey) : null;
      if (!session) {
        threadsError = "a sessão da sua DM ainda não existe (ela nasce na primeira mensagem)";
      } else {
        // The parent session may hold threads of other accounts or instances: only this app's own are read, and
        // the scope is applied before the page limit, so a page full of other threads never reads as "none".
        const records = listSlackThreadLifecyclesByParent(slackThreadParentSessionKey(session.sessionKey), {
          limit: SLACK_OPS_HOME_THREAD_READ_LIMIT,
          scope: { accountId: this.options.accountId, instanceIds: aliases.scopedAliases },
        });
        threadsTruncated = records.length >= SLACK_OPS_HOME_THREAD_READ_LIMIT;
        // The title comes from the request itself (its first line), not from the summary's 80-character cut.
        threads = opsHomeThreadsFromSummaries(
          records.map((record) => ({ ...summarizeSlackThread(record), title: record.initialPrompt ?? null })),
        );
      }
    } catch (error) {
      threadsError = "a leitura das threads falhou (detalhe no log do runner)";
      log.warn("Slack owner Home could not read the threads", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    const layout = DEFAULT_OWNER_HOME_LAYOUT;
    let tab = layout.tabs[0]!.id;
    try {
      tab = readOwnerHomeTab(this.options.accountId, userId, layout);
    } catch (error) {
      log.warn("Slack owner Home tab could not be read; showing the first tab", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    let decisions: OwnerHomeDecisions | null = null;
    let decisionsError: string | null = null;
    try {
      const aliases = resolveSlackInstanceAliases(
        this.getRouterConfig(),
        this.options.instanceId ?? this.options.accountId,
      ).scopedAliases;
      // Narrowed to this app's account and instance in the query, before any limit (`listSlackOwnerHomeDecisions`).
      const rows = listSlackOwnerHomeDecisions(
        ownerContactId,
        { accountId: this.options.accountId, instanceIds: aliases },
        { answered: layout.answeredDecisions, closed: layout.closedDecisions },
      );
      const origins = new Map<string, { decision: (typeof rows.open)[number]; channel: string } | "task">();
      const home = ownerHomeDecisions(
        rows,
        (decision) => {
          if (decision.origin.type === "task") {
            origins.set(decision.id, "task");
            return null;
          }
          const record = getSlackThreadLifecycle(decision.origin.id);
          if (!record?.platformChatId) throw new Error("Missing decision conversation for Slack Home");
          // A thread of another Slack account or instance (another workspace) is never shown here: only counted.
          if (record.accountId !== this.options.accountId || !aliases.includes(record.instanceId))
            return OWNER_HOME_ELSEWHERE;
          origins.set(decision.id, { decision, channel: record.platformChatId });
          return {
            title: ownerHomeThreadTitle(record.initialPrompt, record.childSessionName ?? record.requestId),
            link: slackThreadLink(record) ?? null,
            answerHere: canAnswerSlackDecisionFromHome(decision, record, this.options.accountId),
          };
        },
        layout,
      );
      decisions = guardDecisionHome(home, origins);
    } catch (error) {
      decisionsError = "a leitura das decisões falhou (detalhe no log do runner)";
      log.warn("Slack owner Home could not read the decisions", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return buildSlackOpsHomeView({
      snapshot,
      threads,
      threadsError,
      threadsTruncated,
      tab,
      decisions,
      decisionsError,
      layout,
      ...(agent ? { agentName: agent.name ?? agent.id } : {}),
    });
  }

  /** The agent that would answer this user's DM, or the app's own agent when no route says. */
  private resolveAppHomeAgent(userId: string): AgentConfig | undefined {
    const routeAccountId = this.options.routeAccountId ?? this.options.accountId;
    try {
      const routerConfig = this.getRouterConfig();
      const agentId =
        matchRoute(routerConfig, {
          phone: userId,
          channel: "slack",
          accountId: routeAccountId,
          isGroup: false,
          peerKind: "dm",
        })?.agentId ?? routerConfig.accountAgents?.[routeAccountId];
      return agentId ? routerConfig.agents[agentId] : undefined;
    } catch (error) {
      log.warn("Slack App Home could not resolve its agent; publishing the unbound Home", {
        accountId: this.options.accountId,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  private async resolveLocalBotIdentity(): Promise<SlackLocalBotIdentity | null> {
    if (this.localBotIdentity) return this.localBotIdentity;
    if (this.localBotIdentityInFlight) return this.localBotIdentityInFlight;

    const attemptedAt = this.now();
    if (attemptedAt < this.nextLocalBotIdentityAttemptAt) return null;

    const authTest = (this.webClient as Partial<Pick<SlackWebApiClient, "authTest">>).authTest;
    if (typeof authTest !== "function") {
      this.nextLocalBotIdentityAttemptAt = attemptedAt + this.authTestFailureRetryMs;
      return null;
    }

    const request = withAbortableTimeout(
      (signal) => authTest.call(this.webClient, { signal }),
      this.authTestTimeoutMs,
      "Slack auth.test timed out",
    )
      .then((response) => {
        if (response.ok !== true) {
          throw new Error("Slack auth.test did not return ok=true");
        }
        const botId = cleanSlackId(response.bot_id);
        const userId = cleanSlackId(response.user_id);
        const teamId = cleanSlackId(response.team_id);
        if (!botId || !userId || !teamId) {
          throw new Error("Slack auth.test returned an incomplete bot_id/user_id/team_id identity");
        }
        const identity: SlackLocalBotIdentity = { botId, userId, teamId };
        this.localBotIdentity = identity;
        this.nextLocalBotIdentityAttemptAt = 0;
        return identity;
      })
      .catch((error) => {
        this.nextLocalBotIdentityAttemptAt = this.now() + this.authTestFailureRetryMs;
        log.warn(
          "Slack local bot identity could not be resolved; bot messages are ignored and bot mentions stay unmarked until it resolves",
          {
            accountId: this.options.accountId,
            retryAt: this.nextLocalBotIdentityAttemptAt,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        return null;
      });

    this.localBotIdentityInFlight = request;
    try {
      return await request;
    } finally {
      if (this.localBotIdentityInFlight === request) this.localBotIdentityInFlight = null;
    }
  }

  private normalizeInteractionEnvelope(envelope: SlackSocketEnvelope): Record<string, unknown> | null {
    const payload = envelope.payload;
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const record = payload as Record<string, unknown>;
    const interactionType = stringField(record, "type");
    if (!isSlackBlockKitInteractionType(interactionType)) return null;

    const team = recordField(record, "team");
    const user = recordField(record, "user");
    const channel = recordField(record, "channel");
    const container = recordField(record, "container");
    const message = recordField(record, "message");
    const view = recordField(record, "view");
    const firstAction = firstRecord(record.actions);
    const actions = Array.isArray(record.actions) ? record.actions.map(summarizeSlackInteractionAction) : [];
    const teamId = stringField(team, "id") ?? stringField(record, "team_id");
    const channelId = stringField(channel, "id") ?? stringField(container, "channel_id");
    const userId = stringField(user, "id");
    const messageTs = stringField(message, "ts") ?? stringField(container, "message_ts");
    const responseUrl = slackInteractionResponseUrl(record);
    let responseUrlId: string | undefined;
    if (responseUrl) {
      try {
        responseUrlId = storeSlackInteractionResponseUrl({
          accountId: this.options.accountId,
          envelopeId: cleanSlackId(envelope.envelope_id),
          teamId,
          channelId,
          userId,
          messageTs,
          responseUrl,
        });
      } catch (error) {
        // A shortcut does not need its response handle: it answers with a private card, and the handle is
        // only a fallback. A handle of a shape Ravi does not recognise must not take the shortcut away, so
        // it goes without one. Every other interaction still refuses: a click that cannot be answered is not run.
        if (interactionType !== "message_action" && interactionType !== "shortcut") throw error;
        const reason = describeSlackResponseUrlFailure(responseUrl);
        log.warn(
          reason === "untrusted_shape"
            ? "Slack shortcut carries a response handle Ravi does not trust; publishing it without one"
            : "Slack shortcut's response handle could not be stored; publishing it without one",
          {
            interactionType,
            reason,
            shape: slackResponseUrlShape(responseUrl),
            error: error instanceof Error ? error.message : String(error),
          },
        );
      }
    }

    return compactInteractionPayload({
      provider: "slack",
      source: "slack.socket_mode",
      accountId: this.options.accountId,
      instanceId: this.options.instanceId ?? this.options.accountId,
      // The scope routes are matched in, as the slash command event carries it: a click on a thread
      // card resolves its chat to a session the same way.
      routeAccountId: this.options.routeAccountId ?? this.options.accountId,
      envelopeId: cleanSlackId(envelope.envelope_id),
      interactionType,
      // A shortcut (`shortcut`, `message_action`) says which one it is by this id, set in the app.
      callbackId: stringField(record, "callback_id"),
      teamId,
      userId,
      channelId,
      messageTs,
      threadTs: stringField(message, "thread_ts") ?? stringField(container, "thread_ts"),
      triggerId: stringField(record, "trigger_id"),
      containerType: stringField(container, "type"),
      viewId: stringField(view, "id"),
      viewCallbackId: stringField(view, "callback_id"),
      // The pointer a decision answer form keeps; the consumer rechecks everything it names. No other form's
      // metadata leaves the runner.
      ...(stringField(view, "callback_id") === SLACK_DECISION_ANSWER_SUBMIT_CALLBACK_ID
        ? { viewPrivateMetadata: stringField(view, "private_metadata") }
        : {}),
      actionId: stringField(firstAction, "action_id"),
      blockId: stringField(firstAction, "block_id"),
      actionType: stringField(firstAction, "type"),
      value: stringField(firstAction, "value"),
      selectedOption: selectedOptionValue(firstAction),
      actions,
      stateValues: view ? recordField(recordField(view, "state"), "values") : undefined,
      responseUrlId,
      responseUrlPresent:
        typeof record.response_url === "string" ||
        (Array.isArray(record.response_urls) && record.response_urls.length > 0),
      receivedAt: Date.now(),
    });
  }

  private normalizeWorkObjectEventEnvelope(envelope: SlackSocketEnvelope): Record<string, unknown> | null {
    const event = envelopeEvent(envelope) ?? directSlackWorkObjectEvent(envelope.payload);
    const eventType = stringField(event, "type");
    if (eventType !== "link_shared" && eventType !== "entity_details_requested") return null;

    const payload = envelope.payload as { team_id?: string; event_id?: string; event_time?: number } | undefined;
    const team = recordField(event, "team");
    const teamId =
      cleanSlackId(event?.team) ?? stringField(team, "id") ?? cleanSlackId(payload?.team_id) ?? this.options.accountId;
    const common = {
      provider: "slack",
      source: "slack.socket_mode",
      accountId: this.options.accountId,
      instanceId: this.options.instanceId ?? this.options.accountId,
      envelopeId: cleanSlackId(envelope.envelope_id),
      eventId: cleanSlackId(payload?.event_id),
      interactionType: eventType,
      teamId,
      userId: stringField(event, "user"),
      channelId: stringField(event, "channel"),
      messageTs: stringField(event, "message_ts"),
      threadTs: stringField(event, "thread_ts"),
      triggerId: stringField(event, "trigger_id"),
      eventTs: stringField(event, "event_ts"),
      receivedAt: Date.now(),
    };

    if (eventType === "link_shared") {
      const links = Array.isArray(event?.links) ? event.links.map(summarizeSlackLinkSharedLink) : [];
      return compactInteractionPayload({
        ...common,
        links,
        linkCount: links.length,
      });
    }

    const externalRef = recordField(event, "external_ref");
    const link = recordField(event, "link");
    return compactInteractionPayload({
      ...common,
      userLocale: stringField(event, "user_locale"),
      entityUrl: stringField(event, "entity_url"),
      appUnfurlUrl: stringField(event, "app_unfurl_url"),
      externalRef,
      link,
    });
  }

  private async slackUserProfile(userId: string): Promise<SlackUserProfile | null> {
    const cached = this.userProfiles.get(userId);
    if (cached !== undefined) return cached;
    const usersInfo = (this.webClient as Partial<SlackWebApiClient>).usersInfo;
    if (typeof usersInfo !== "function") return null;
    if (this.slackLookupRecentlyFailed(`user:${userId}`)) return null;
    try {
      const response = await withAbortableTimeout(
        (signal) => usersInfo.call(this.webClient, userId, { signal }),
        this.userLookupTimeoutMs,
        "Slack users.info timed out",
      );
      const user = recordField(response, "user");
      const profile = recordField(user, "profile");
      const resolved = {
        displayName:
          stringField(profile, "display_name_normalized") ??
          stringField(profile, "display_name") ??
          stringField(profile, "real_name_normalized") ??
          stringField(profile, "real_name") ??
          stringField(user, "real_name") ??
          stringField(user, "name") ??
          null,
        avatarUrl:
          stringField(profile, "image_192") ??
          stringField(profile, "image_72") ??
          stringField(profile, "image_48") ??
          null,
      } satisfies SlackUserProfile;
      if (this.userProfiles.size >= 1_000) {
        const oldest = this.userProfiles.keys().next().value;
        if (oldest) this.userProfiles.delete(oldest);
      }
      this.userProfiles.set(userId, resolved);
      return resolved;
    } catch (error) {
      this.lookupFailures.set(`user:${userId}`, this.now());
      log.warn("Slack user profile could not be resolved", {
        accountId: this.options.accountId,
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * Slack delivers user mentions inside message text as `<@U…>` (or the legacy
   * `<@U…|name>`). Rewrite each one as `@Name (<@U…>)` for the agent prompt so
   * the agent knows who was mentioned and can still mention them back by id.
   * A mention whose profile cannot be resolved stays as Slack sent it.
   */
  private async resolveSlackUserMentions(text: string): Promise<string> {
    const userIds = [...new Set(Array.from(text.matchAll(SLACK_USER_MENTION_RE), (match) => match[1] ?? ""))].slice(
      0,
      SLACK_MAX_RESOLVED_MENTIONS,
    );
    if (userIds.length === 0) return text;
    const names = new Map<string, string>();
    await Promise.all(
      userIds.map(async (userId) => {
        const displayName = (await this.slackUserProfile(userId))?.displayName;
        if (displayName) names.set(userId, displayName);
      }),
    );
    return text.replace(SLACK_USER_MENTION_RE, (match, userId: string, label: string | undefined) => {
      const name = names.get(userId) ?? label?.trim();
      return name ? `@${name} (<@${userId}>)` : match;
    });
  }

  private async slackChannelName(channelId: string): Promise<string | null> {
    const cached = this.channelNames.get(channelId);
    if (cached !== undefined) return cached;
    const conversationsInfo = (this.webClient as Partial<SlackWebApiClient>).conversationsInfo;
    if (typeof conversationsInfo !== "function") return null;
    if (this.slackLookupRecentlyFailed(`channel:${channelId}`)) return null;
    try {
      const response = await conversationsInfo.call(this.webClient, { channel: channelId });
      const name = stringField(recordField(response, "channel"), "name");
      if (!name) {
        // A response without a name is retried after the backoff, not cached for the process lifetime.
        this.lookupFailures.set(`channel:${channelId}`, this.now());
        return null;
      }
      if (this.channelNames.size >= 1_000) {
        const oldest = this.channelNames.keys().next().value;
        if (oldest) this.channelNames.delete(oldest);
      }
      this.channelNames.set(channelId, name);
      return name;
    } catch (error) {
      this.lookupFailures.set(`channel:${channelId}`, this.now());
      log.warn("Slack channel name could not be resolved", {
        accountId: this.options.accountId,
        channelId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  // A failed users.info / conversations.info (missing scope, rate limit) is not
  // retried on every inbound message; the next lookup waits out the backoff.
  private slackLookupRecentlyFailed(key: string): boolean {
    const failedAt = this.lookupFailures.get(key);
    if (failedAt === undefined) return false;
    if (this.now() - failedAt < SLACK_LOOKUP_FAILURE_BACKOFF_MS) return true;
    this.lookupFailures.delete(key);
    return false;
  }

  private async intakeSlackHumanSender(input: {
    message: SlackNormalizedMessage;
    instanceId: string;
    instanceAliases: SlackInstanceAliasResolution;
    intakeMode: "off" | "discovered" | "pending";
    defaultTags?: string[] | null;
    chatType: string;
  }): Promise<void> {
    if (input.intakeMode === "off") return;
    if (input.message.senderKind === "bot") return;
    const userId = input.message.slackUserId ?? input.message.userId;
    if (!isSlackHumanUserId(userId)) return;

    const existing = resolveScopedSlackIdentity(
      input.instanceAliases,
      (instanceId) => resolvePlatformIdentity({ channel: "slack", instanceId, platformUserId: userId }),
      (identity) => (identity.ownerType && identity.ownerId ? `${identity.ownerType}:${identity.ownerId}` : null),
    );
    if (existing.reason === SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON) return;
    if (existing.identity?.ownerType === "contact" || existing.identity?.ownerType === "agent") {
      return;
    }

    const profile = await this.slackUserProfile(userId);
    ensureContactFromInbound({
      channel: "slack",
      instanceId: input.instanceId,
      platformSenderId: userId,
      contactIdentity: userId,
      displayName: profile?.displayName ?? null,
      avatarUrl: profile?.avatarUrl ?? null,
      profileData: {
        source: "slack.event",
        accountId: this.options.accountId,
        teamId: input.message.teamId,
        channelId: input.message.channelId,
      },
      chatId: input.message.channelId,
      chatType: input.chatType,
      sourceEventId: input.message.eventId ?? input.message.envelopeId ?? null,
      providerMessageId: input.message.ts,
      intakeMode: input.intakeMode,
      defaultTags: input.defaultTags,
      source: "slack.event",
    });
  }

  private async holdSlackSenderForReview(input: {
    message: SlackNormalizedMessage;
    accountId: string;
    instanceId: string;
    instanceAliases: SlackInstanceAliasResolution;
    intakeMode: "off" | "discovered" | "pending";
    defaultTags?: string[] | null;
    isGroup: boolean;
  }): Promise<void> {
    await this.intakeSlackHumanSender({
      message: input.message,
      instanceId: input.instanceId,
      instanceAliases: input.instanceAliases,
      intakeMode: input.intakeMode,
      defaultTags: input.defaultTags,
      chatType: input.isGroup ? "group" : "dm",
    });
    const profileUserId = input.message.slackUserId ?? input.message.userId;
    const profile = input.isGroup ? null : await this.slackUserProfile(profileUserId);
    const isNew = saveAccountPending(input.accountId, input.isGroup ? input.message.channelId : input.message.userId, {
      name: profile?.displayName ?? null,
      chatId: input.message.channelId,
      isGroup: input.isGroup,
    });
    if (!isNew) return;
    // Same events the omni path emits for a new pending sender or chat.
    for (const event of pendingReviewEvents({
      channel: "slack",
      accountId: input.accountId,
      senderId: input.message.userId,
      chatId: input.message.channelId,
      isGroup: input.isGroup,
    })) {
      try {
        await this.publishInteraction(event.topic, event.payload);
      } catch (error) {
        log.warn("Failed to emit Slack pending review event", {
          topic: event.topic,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * Asks Slack what kind of conversation `channelId` is. `dm` and `group` are Slack's own answer for THAT conversation
   * (the answer names the id that was asked); anything else (no method, an error, a timeout, an answer that does not
   * say, a bare `is_im: false`, flags that contradict each other) is `unknown`, and the caller holds the message.
   * Only a positive answer is remembered, for a short time; concurrent asks for one conversation share one call.
   */
  private slackConversationKind(channelId: string): Promise<SlackConversationKindAnswer> {
    const cached = this.conversationKinds.get(channelId);
    if (cached && this.now() - cached.at < SLACK_CONVERSATION_KIND_TTL_MS)
      return Promise.resolve({ kind: cached.kind });
    const inFlight = this.conversationKindLookups.get(channelId);
    if (inFlight) return inFlight;
    const lookup = this.lookupSlackConversationKind(channelId).finally(() => {
      this.conversationKindLookups.delete(channelId);
    });
    this.conversationKindLookups.set(channelId, lookup);
    return lookup;
  }

  private async lookupSlackConversationKind(channelId: string): Promise<SlackConversationKindAnswer> {
    const conversationsInfo = (this.webClient as Partial<SlackWebApiClient>).conversationsInfo;
    if (typeof conversationsInfo !== "function") return { kind: "unknown", errorCode: "unknown" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        conversationsInfo.call(this.webClient, { channel: channelId }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("conversations.info timed out")),
            DEFAULT_SLACK_USER_LOOKUP_TIMEOUT_MS,
          );
        }),
      ]);
      const channel = recordField(response, "channel");
      if (!channel || stringField(channel, "id") !== channelId) return { kind: "unknown", errorCode: "unknown" };
      const isIm = channel.is_im === true;
      const isGroupKind = channel.is_channel === true || channel.is_group === true || channel.is_mpim === true;
      // A DM that also says it is a channel is an answer that contradicts itself, not an answer.
      let kind: "dm" | "group" | "unknown" = "unknown";
      if (isIm && !isGroupKind) kind = "dm";
      else if (isGroupKind && !isIm) kind = "group";
      if (kind !== "unknown") {
        if (this.conversationKinds.size >= 1_000) this.conversationKinds.clear();
        this.conversationKinds.set(channelId, { kind, at: this.now() });
      }
      return kind === "unknown" ? { kind, errorCode: "unknown" } : { kind };
    } catch (error) {
      // No log here: nothing is observable before the receipt is settled. The hold log carries this code, which is
      // one of a fixed set and never provider text or an error name.
      return { kind: "unknown", errorCode: slackLookupErrorLabel(error) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** The warning of a held message: written only after the receipt is settled (see the durable path). */
  private logHeld(held: SlackHeldMessage): void {
    log.warn("Slack inbound held: the conversation type could not be confirmed", {
      code: SLACK_CONVERSATION_TYPE_UNKNOWN_CODE,
      accountId: held.accountId,
      channelId: held.channelId,
      ts: held.ts,
      userId: held.userId,
      lookupError: held.errorCode,
      delivered: false,
    });
  }

  private async routeMessage(
    incoming: SlackNormalizedMessage,
    invocation?: SlackSlashInvocation,
  ): Promise<{ held: SlackHeldMessage } | undefined> {
    // An event without `channel_type` is not a group by default: Slack says what it is, or the message is held.
    let message = incoming;
    let conversationTypeUnknown = false;
    let lookupErrorCode = "unknown";
    if (!slackChannelTypeIsRecognized(incoming.channelType)) {
      const answer = await this.slackConversationKind(incoming.channelId);
      if (answer.kind === "unknown") {
        conversationTypeUnknown = true;
        lookupErrorCode = answer.errorCode ?? "unknown";
      } else message = { ...incoming, channelType: answer.kind === "dm" ? "im" : "channel" };
    }
    const routerConfig = this.getRouterConfig();
    const peerKind = conversationTypeUnknown ? "dm" : slackPeerKindForChannelType(message.channelType);
    const isGroup = peerKind !== "dm";
    const routeThreadId = message.thread.routeThreadTs;
    const routeAccountId = this.options.routeAccountId ?? this.options.accountId;
    const receivedInstanceId = this.options.instanceId ?? this.options.accountId;
    const instanceAliases = resolveSlackInstanceAliases(routerConfig, receivedInstanceId);
    const instanceId = instanceAliases.canonical;
    const instanceConfig =
      instanceAliases.scopedAliases.map((alias) => routerConfig.instances?.[alias]).find(Boolean) ??
      routerConfig.instances?.[routeAccountId];
    if (conversationTypeUnknown) {
      // Neither the event nor Slack named the conversation: the message is held, never delivered by itself. It is not
      // routed, not stored as a chat, not a contact review (the sender did nothing to be reviewed) and no agent
      // answers it. Recovery: the sender sends the message again, and the new message is classified anew.
      if (invocation) await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return {
        held: {
          accountId: routeAccountId,
          channelId: message.channelId,
          ts: message.ts,
          userId: message.userId,
          errorCode: lookupErrorCode,
        },
      };
    }
    const routePeerId = isGroup ? message.channelId : (message.slackUserId ?? message.userId);
    const canonicalChat = dbUpsertChat({
      channel: "slack",
      instanceId,
      platformChatId: routeThreadId ? `${message.channelId}#${routeThreadId}` : message.channelId,
      chatType: routeThreadId ? "thread" : peerKind,
      title: message.channelId,
      // A thread chat records what its parent is: a DM thread can be stored before (or without) its root DM chat.
      ...(routeThreadId ? { metadata: { parentChatType: peerKind } } : {}),
      rawProvenance: {
        source: "slack.socket_mode",
        ...slackTeamProvenance(message),
        channelId: message.channelId,
        threadTs: routeThreadId ?? null,
        envelopeId: message.envelopeId ?? null,
        eventId: message.eventId ?? null,
        senderKind: message.senderKind,
        userId: message.slackUserId ?? null,
        botId: message.botId ?? null,
      },
      seenAt: message.eventTimeMs,
    });
    // A cloud run's person in a thread bound to the run, or answering an
    // approval (`aprovar <código>`): the run gets it, not the agent, before any
    // route, policy or owner guard, as on the omni path
    // (src/cloud-agents/chat-routing.ts). A held sender's reply must still
    // reach the run that asked.
    const leadingPrefix = parseSlackMessagePrefix(message.text);
    const promptText = await this.resolveSlackUserMentions(leadingPrefix ? leadingPrefix.body : message.text);
    const cloudChatActor = resolveSlackActorIdentity({
      chatId: canonicalChat.id,
      instanceAliases,
      platformUserId: message.slackUserId ?? message.userId,
      alternatePlatformUserIds: message.botId ? [message.botId] : [],
      senderKind: message.senderKind,
    });
    // The owner claim, before any route, policy or owner guard: a DM that a closed or pairing policy, a missing route or
    // the guard would hold for review still reaches the code (spec permissions/owner-claim). A DM thread is the same DM.
    // Only a person: another app's bot, or an identity that is an agent's, never becomes the owner.
    const slackSenderId = message.slackUserId ?? message.userId;
    const ownerClaim = (this.options.consumeOwnerClaim ?? consumeOwnerClaimAtIngress)({
      text: promptText,
      isDirectMessage: peerKind === "dm",
      verifiedHumanSender: !invocation && message.senderKind === "user" && cloudChatActor.actorType !== "agent",
      sender: {
        channel: "slack",
        senderId: slackSenderId,
        senderAliases: message.userId && message.userId !== slackSenderId ? [message.userId] : [],
        accountId: this.options.accountId,
        instanceId,
      },
    });
    if (ownerClaim.handled) {
      try {
        await this.webClient.postMessage({
          channel: message.channelId,
          ...(message.thread.outboundThreadTs ? { threadTs: message.thread.outboundThreadTs } : {}),
          text: ownerClaim.reply,
        });
      } catch (error) {
        // The claim is already decided; a reply that did not go out never holds the message.
        log.warn("Owner claim reply did not go out", {
          channelId: message.channelId,
          error: error instanceof Error ? error.name : "unknown",
        });
      }
      return;
    }

    // A run's person writing in a thread bound to the run: this adapter reads no thread from a slash command (it
    // builds the message without one), so no run is bound to it and nothing here can fire for one. Were the adapter
    // to read a thread for a slash command, this is the place to look.
    if (
      cloudChatActor.actorType === "contact" &&
      cloudChatActor.contactId &&
      (await interceptCloudChatMessage(
        {
          channel: "slack",
          accountId: this.options.accountId,
          instanceId,
          chatId: message.channelId,
          threadTs: message.thread.inboundThreadTs ?? null,
          isGroup,
          contactId: cloudChatActor.contactId,
          text: promptText,
        },
        (text) =>
          this.webClient.postMessage({
            channel: message.channelId,
            ...(message.thread.outboundThreadTs ? { threadTs: message.thread.outboundThreadTs } : {}),
            text,
          }),
      ))
    ) {
      return;
    }

    let matched = matchRoute(routerConfig, {
      phone: routePeerId,
      channel: "slack",
      accountId: routeAccountId,
      isGroup,
      groupId: isGroup ? message.channelId : undefined,
      peerKind,
      threadId: routeThreadId,
    });
    const existingSubscription = findSessionByAttachedChat(canonicalChat.id);
    let trustedSubscription = false;
    let staleSubscription: typeof existingSubscription = null;
    if (existingSubscription) {
      const ownerSession = getSession(existingSubscription.sessionKey);
      const ownerAgent = ownerSession ? routerConfig.agents[ownerSession.agentId] : undefined;
      const compatibleSession = isChatCompatibleWithSession(canonicalChat.id, existingSubscription.sessionKey);
      if (!compatibleSession) {
        log.warn("Slack subscription override would jump instances - ignoring subscription, using route resolution", {
          chatId: canonicalChat.id,
          subscriptionSessionKey: existingSubscription.sessionKey,
          routeSessionKey: matched?.sessionKey,
        });
      } else if (ownerSession && ownerAgent) {
        // The decision is shared with the Omni consumer (the route's forced
        // session against an automatic or an explicit subscription).
        const precedence = resolveSubscriptionPrecedence({
          matched,
          subscription: existingSubscription,
          ownerAgentId: ownerSession.agentId,
          ownerAgent,
          chatId: canonicalChat.id,
          threadId: routeThreadId,
          defaultDmScope: routerConfig.defaultDmScope,
        });
        if (precedence.kind === "route-wins") {
          // An explicit route with a fixed session beats automatic inbound
          // bookkeeping: the chat is rebound to the route's session after commit.
          log.info("Slack route session replaces automatic chat subscription", {
            chatId: canonicalChat.id,
            subscriptionSessionKey: existingSubscription.sessionKey,
            subscriptionAgentId: ownerSession.agentId,
            routeSession: precedence.routeSession,
            routeAgentId: matched?.agentId,
          });
          staleSubscription = existingSubscription;
        } else {
          if (precedence.rerouted) {
            log.info("Slack inbound rerouted by session subscription", {
              chatId: canonicalChat.id,
              fromSessionKey: matched?.sessionKey,
              toSessionKey: existingSubscription.sessionKey,
            });
          }
          matched = precedence.matched;
          trustedSubscription = true;
        }
      } else {
        log.warn("Slack subscription points to a missing session or agent - falling back to route resolution", {
          chatId: canonicalChat.id,
          subscriptionSessionKey: existingSubscription.sessionKey,
          hasSession: !!ownerSession,
          hasAgent: !!ownerAgent,
        });
      }
    }

    // Only an explicit attach (a person or an agent) admits a chat past a
    // closed, pairing or allowlist policy. Routing's own bookkeeping
    // subscription still picks the session, but never outlives a tightened policy.
    const explicitAttach = Boolean(
      trustedSubscription && existingSubscription && isExplicitSessionAttach(existingSubscription.attachedByType),
    );
    const explicitRoute = explicitAttach || Boolean(matched?.route && matched.route.pattern !== "*");
    const routePolicy = matched?.route?.policy;
    const inboundPolicy = isGroup
      ? (routePolicy ?? instanceConfig?.groupPolicy ?? "open")
      : (routePolicy ?? instanceConfig?.dmPolicy ?? "open");
    let approvedDmContact = false;
    if (!isGroup && !explicitRoute && inboundPolicy === "pairing" && matched && message.senderKind !== "bot") {
      const actor = resolveSlackActorIdentity({
        chatId: canonicalChat.id,
        instanceAliases,
        platformUserId: message.slackUserId ?? message.userId,
        senderKind: message.senderKind,
      });
      const contact = actor.contactId ? getContactById(actor.contactId) : null;
      approvedDmContact = Boolean(
        contact?.status === "allowed" &&
          !contact.opt_out &&
          (!contact.allowedAgents?.length || contact.allowedAgents.includes(matched.agentId)),
      );
    }
    // A DM from anyone but the owner never lands in an agent's shared DM
    // session, whatever the instance policy, routes or attached chats say
    // (spec channels/owner-dm-guard). Another app's bot is not the owner
    // either: its DM would receive the session's answers. It reads the
    // session the commit will land in: a route that forces a session
    // redirects there, away from `matched.sessionKey`.
    let ownerSessionBlocked = false;
    if (!isGroup && matched) {
      const landingSessionKey = previewCommittedSessionKey(matched, { threadId: routeThreadId });
      const ownerGuard = evaluateOwnerDmGuard({
        peerKind,
        sessionKey: landingSessionKey,
        senderContactId: resolveSlackActorIdentity({
          chatId: canonicalChat.id,
          instanceAliases,
          platformUserId: message.slackUserId ?? message.userId,
          senderKind: message.senderKind,
        }).contactId,
      });
      if (ownerGuard.blocked) {
        ownerSessionBlocked = true;
        log.warn("Slack DM from a non-owner held: it would land in the owner's shared session", {
          accountId: routeAccountId,
          channelId: message.channelId,
          userId: message.userId,
          sessionKey: landingSessionKey,
          reason: ownerGuard.reason,
          ...("code" in ownerGuard ? { code: ownerGuard.code } : {}),
        });
      }
    }
    const needsReview =
      !matched ||
      ownerSessionBlocked ||
      (!explicitRoute &&
        ((isGroup && inboundPolicy === "allowlist") ||
          (!isGroup && inboundPolicy === "pairing" && !approvedDmContact)));
    if (needsReview) {
      await this.holdSlackSenderForReview({
        message,
        accountId: routeAccountId,
        instanceId,
        instanceAliases,
        intakeMode: instanceConfig?.contactIntakeMode ?? "off",
        defaultTags: instanceConfig?.defaultContactTags ?? null,
        isGroup,
      });
      log.info("Slack inbound held for owner review", {
        accountId: routeAccountId,
        channelId: message.channelId,
        userId: message.userId,
        reviewKind: isGroup ? "chat" : "contact",
      });
      if (invocation) await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return;
    }
    if (!explicitRoute && inboundPolicy === "closed") {
      log.info("Slack inbound rejected by closed instance policy", {
        accountId: routeAccountId,
        channelId: message.channelId,
        userId: message.userId,
      });
      if (invocation) await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return;
    }

    if (!matched) {
      log.info("Slack inbound skipped: no route matched", {
        accountId: routeAccountId,
        channelId: message.channelId,
        threadId: routeThreadId,
      });
      if (invocation) await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
      return;
    }

    // The command, prepared ONCE, after the person is admitted and before anything is stored: no message, session,
    // subscription or event exists yet for a refusal to leave behind. What it renders is what the turn will carry.
    // It reads what the person wrote (not the text with mentions rewritten for reading), and never a bot's or an
    // agent's words. In Slack a `#word` that cannot be a command name is just text.
    const commandRawText = leadingPrefix ? leadingPrefix.body : message.text;
    // The agent that will answer, as committing the route would choose it: a thread opened with `create-thread
    // --agent` runs as that agent, not as the route's. Read without committing anything.
    const chosenChildAgentId = routeThreadId
      ? chosenThreadChildAgentId(previewCommittedSessionKey(matched, { threadId: routeThreadId }))
      : null;
    const commandAgentId = chosenChildAgentId ?? matched.agentId;
    const commandAgent = routerConfig.agents[commandAgentId];
    // A message whose turn was ALREADY accepted (its receipt exists: a redelivery, or a second runner) is not prepared
    // again. The registry may have changed since, and a command accepted a moment ago must never be answered as a
    // refusal now: its turn carries what it was accepted with, and the intake below recognises it as the same one.
    const priorReceipt = dbGetChannelBackendIngressReceipt(
      instanceId,
      slackIngressIdempotencyKey(instanceId, message.channelId, message.ts),
    );
    const alreadyAccepted = Boolean(priorReceipt);
    // A slash command whose turn was accepted is answered by its own first answer, never twice.
    if (invocation && alreadyAccepted) return;
    // A typed command that was accepted is finished by its receipt (the publication that is still pending is the
    // reconciler's): the redelivery commits no route again and materializes nothing, whatever the registry became
    // since. This branch is reached only after current admission succeeds; an existing command receipt also concludes
    // an admitted replay whose route changed.
    const priorCommands = priorReceipt?.prompt?.commands;
    if (!invocation && Array.isArray(priorCommands) && priorCommands.length > 0) {
      log.info("Slack typed command already accepted; redelivery concluded without routing again", {
        accountId: this.options.accountId,
        channelId: message.channelId,
        messageTs: message.ts,
      });
      return;
    }
    // A typed command that was refused and said so is finished too: the decision taken about this message stands, so
    // a definition enabled since does not run it from a redelivery. A NEW message (another id) reads the registry.
    if (
      !invocation &&
      !alreadyAccepted &&
      commandRawText.trimStart().startsWith("#") &&
      hasInboundCommandTrace({
        sessionKey: previewCommittedSessionKey(matched, { threadId: routeThreadId }),
        eventType: "command.failed",
        messageId: message.ts,
        chatId: message.channelId,
        accountId: this.options.accountId,
      })
    ) {
      log.info("Slack typed command already refused; redelivery concluded without deciding again", {
        accountId: this.options.accountId,
        channelId: message.channelId,
        messageTs: message.ts,
      });
      return;
    }
    const commandExpansion: InboundRaviCommandExpansion =
      !alreadyAccepted && commandAgent && message.senderKind === "user" && cloudChatActor.actorType !== "agent"
        ? prepareInboundRaviCommand({ rawText: commandRawText, agent: commandAgent, invalidName: "text" })
        : { status: "ready" };
    if (invocation) {
      // The route admitted this person here, so they may be told what the agent that answers has.
      if (commandExpansion.status === "failed") {
        await this.answerSlashInvocation(invocation, slackCommandFailureForPeople(commandExpansion.failure).message);
        return;
      }
      if (commandExpansion.content === undefined) {
        await this.answerSlashInvocation(
          invocation,
          `O agente que responde aqui não tem o comando \`${invocation.name.slice(0, 64)}\`. Nenhum turno foi aberto.`,
        );
        return;
      }
    }

    let resolved: ResolvedRoute;
    try {
      resolved = commitMatchedRoute(
        matched,
        {
          phone: routePeerId,
          isGroup,
          groupId: isGroup ? message.channelId : undefined,
          peerKind,
          threadId: routeThreadId,
        },
        // A command prepared from one agent is never sent to another: the commit itself, which is what picks the agent
        // and the first thing that writes, refuses when it would pick any other, before it creates anything.
        commandExpansion.status === "ready" && commandExpansion.content !== undefined
          ? { expectedAgentId: commandAgentId }
          : {},
      );
    } catch (error) {
      if (error instanceof RouteAgentExpectationError) {
        log.warn("Slack command not sent: the agent that answers is not the one it was prepared from", {
          channelId: message.channelId,
          preparedAgentId: error.details.expectedAgentId,
          agentId: error.details.agentId,
        });
        if (invocation) {
          await this.answerSlashInvocation(invocation, SLASH_NOT_ADMITTED_TEXT);
        } else {
          // Nothing was stored: tell the chat it was not sent, so that the person can send it again.
          await this.webClient
            .postMessage({
              channel: message.channelId,
              ...(message.thread.outboundThreadTs ? { threadTs: message.thread.outboundThreadTs } : {}),
              text: "Não consegui preparar esse comando porque o agente que responde aqui mudou. Nada foi enviado: tente de novo.",
            })
            .catch((postError) =>
              log.warn("Slack command refusal was not delivered", {
                error: postError instanceof Error ? postError.message : String(postError),
              }),
            );
        }
        return;
      }
      if (error instanceof RouteSessionAgentConflictError) {
        log.error("Slack inbound dropped: route session belongs to another agent", {
          accountId: routeAccountId,
          channelId: message.channelId,
          chatId: canonicalChat.id,
          messageTs: message.ts,
          ...error.details,
        });
        throw new SlackInboundTerminalError(error.code, error.message);
      }
      throw error;
    }
    const sessionName = resolved.sessionName ?? resolved.sessionKey;

    if (staleSubscription && staleSubscription.sessionKey !== resolved.sessionKey) {
      // The decision only lets the route win when the chat can be attached to
      // the session the commit lands in (the forced session, or the route's own
      // key while the forced name does not exist yet), so the rebind below is
      // not refused after this release.
      detachChatFromSession(staleSubscription.sessionKey, canonicalChat.id);
    }
    // The subscription is where the answer of the turn goes (the output target of the chat). A command intake must
    // synchronize it successfully before proceeding: a failed write here is a failure BEFORE the acceptance, so the
    // command is not accepted. An operator can detach the chat between this synchronization and the acceptance of the
    // receipt; the intake does not check the subscription again. An ordinary message keeps the best-effort bookkeeping.
    syncSlackSessionSubscription(resolved.sessionKey, canonicalChat.id, {
      strict: commandExpansion.status === "ready" && commandExpansion.content !== undefined,
    });
    let createdEventOwnedByProgrammaticLifecycle = false;
    if (routeThreadId) {
      const childSession = getSession(resolved.sessionKey);
      if (childSession) {
        try {
          const lifecycle = registerSlackThreadInboundLifecycle({
            childSession,
            accountId: this.options.accountId,
            instanceId,
            platformChatId: message.channelId,
            threadCanonicalChatId: canonicalChat.id,
            providerThreadId: routeThreadId,
            seenAt: message.eventTimeMs,
          });
          createdEventOwnedByProgrammaticLifecycle =
            lifecycle.source === "action" && (lifecycle.status === "root_delivered" || lifecycle.status === "starting");
        } catch (error) {
          log.warn("Failed to register Slack thread lifecycle", {
            channelId: message.channelId,
            threadTs: routeThreadId,
            sessionKey: resolved.sessionKey,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    await this.intakeSlackHumanSender({
      message,
      instanceId,
      instanceAliases,
      intakeMode: instanceConfig?.contactIntakeMode ?? "off",
      defaultTags: instanceConfig?.defaultContactTags ?? null,
      chatType: routeThreadId ? "thread" : peerKind,
    });
    const actorIdentity = resolveSlackActorIdentity({
      chatId: canonicalChat.id,
      instanceAliases,
      platformUserId: message.slackUserId ?? message.userId,
      alternatePlatformUserIds: message.botId ? [message.botId] : [],
      senderKind: message.senderKind,
    });
    const processedFiles = await this.processFiles(message, resolved.agent.cwd);
    const canonicalMessage = dbUpsertChatMessage({
      chatId: canonicalChat.id,
      channel: "slack",
      instanceId,
      providerMessageId: message.ts,
      rawChatId: message.channelId,
      rawSenderId: actorIdentity.rawSenderId ?? message.userId,
      normalizedSenderId: actorIdentity.normalizedSenderId ?? message.userId,
      actorType: actorIdentity.actorType,
      contactId: actorIdentity.contactId,
      agentId: actorIdentity.actorAgentId,
      platformIdentityId: actorIdentity.platformIdentityId,
      messageType: inferSlackMessageType(message),
      content: buildSlackMessageContent(message, processedFiles),
      rawProvenance: {
        source: "slack.socket_mode",
        ...slackTeamProvenance(message),
        eventId: message.eventId ?? null,
        envelopeId: message.envelopeId ?? null,
        senderKind: message.senderKind,
        userId: message.slackUserId ?? null,
        botId: message.botId ?? null,
        fileIds: message.files.map((file) => file.id),
      },
      providerTimestamp: message.eventTimeMs,
      ingestedAt: Date.now(),
    });
    dbUpsertChatParticipant({
      chatId: canonicalChat.id,
      platformIdentityId: actorIdentity.platformIdentityId,
      contactId: actorIdentity.contactId,
      agentId: actorIdentity.actorAgentId,
      rawPlatformUserId: actorIdentity.rawSenderId ?? message.userId,
      normalizedPlatformUserId: actorIdentity.normalizedSenderId ?? message.userId,
      role: "member",
      status: "active",
      source: actorIdentity.actorType === "unknown" ? "inbound_message" : "slack_socket_mode:identity_resolved",
      metadata: {
        slackTeamId: message.teamId,
        slackOriginTeamId: message.originTeamId ?? null,
        slackSourceTeamId: message.sourceTeamId ?? null,
        slackUserTeamId: message.userTeamId ?? null,
        slackEventTeamId: message.eventTeamId ?? null,
        slackPayloadTeamId: message.payloadTeamId ?? null,
        slackAuthorizedTeamIds: message.authorizedTeamIds,
        slackLocalTeamId: message.localTeamId ?? null,
        slackChannelType: message.channelType,
        slackSenderKind: message.senderKind,
        slackUserId: message.slackUserId ?? null,
        slackBotId: message.botId ?? null,
        actorType: actorIdentity.actorType,
        identityProvenance: actorIdentity.identityProvenance ?? null,
      },
      seenAt: message.eventTimeMs,
    });
    if (routeThreadId && resolved.createdSession && !createdEventOwnedByProgrammaticLifecycle) {
      await this.publishSlackThreadCreatedEvent({
        message,
        resolved,
        canonicalChatId: canonicalChat.id,
        instanceId,
        peerKind,
        threadTs: routeThreadId,
      }).catch((error) => {
        log.warn("Failed to publish Slack thread created event", {
          channelId: message.channelId,
          threadTs: routeThreadId,
          sessionKey: resolved.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (resolved.createdSession && !createdEventOwnedByProgrammaticLifecycle) {
      await this.publishSlackSessionCreatedEvent({
        message,
        resolved,
        canonicalChatId: canonicalChat.id,
        instanceId,
        peerKind,
        threadTs: routeThreadId,
      }).catch((error) => {
        log.warn("Failed to publish Slack session created event", {
          channelId: message.channelId,
          threadTs: routeThreadId,
          sessionKey: resolved.sessionKey,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    if (this.routingPolicy.subscriptionScope === "chat_and_thread" && routeThreadId) {
      const rootChat = dbUpsertChat({
        channel: "slack",
        instanceId,
        platformChatId: message.channelId,
        chatType: peerKind,
        title: message.channelId,
        rawProvenance: {
          source: "slack.socket_mode",
          ...slackTeamProvenance(message),
          channelId: message.channelId,
        },
        seenAt: message.eventTimeMs,
      });
      syncSlackSessionSubscription(resolved.sessionKey, rootChat.id, { forceInput: true });
    }

    const source: MessageTarget = {
      channel: "slack",
      accountId: this.options.accountId,
      instanceId,
      chatId: message.channelId,
      canonicalChatId: canonicalChat.id,
      ...(message.thread.outboundThreadTs ? { threadId: message.thread.outboundThreadTs } : {}),
      // A slash command is no message in the chat: nothing to react to or to anchor a status on.
      ...(invocation ? {} : { sourceMessageId: message.ts }),
      rawSenderId: message.userId,
      normalizedSenderId: message.userId,
      ...actorIdentity,
    };
    const senderProfileUserId = message.slackUserId ?? message.userId;
    const senderDisplayName =
      message.senderKind !== "bot" && isSlackHumanUserId(senderProfileUserId)
        ? ((await this.slackUserProfile(senderProfileUserId))?.displayName ?? null)
        : null;
    const channelName = peerKind !== "dm" ? await this.slackChannelName(message.channelId) : null;
    const context: MessageContext = {
      channelId: "slack",
      channelName: "Slack",
      accountId: this.options.accountId,
      instanceId,
      chatId: message.channelId,
      messageId: message.ts,
      senderId: message.userId,
      senderName: senderDisplayName ?? `<@${message.userId}>`,
      isGroup: peerKind !== "dm",
      groupId: peerKind !== "dm" ? message.channelId : undefined,
      groupName: peerKind !== "dm" ? (channelName ?? message.channelId) : undefined,
      ...(peerKind !== "dm" && message.selfUserId ? { botTag: `<@${message.selfUserId}>` } : {}),
      timestamp: message.eventTimeMs,
      canonicalChatId: canonicalChat.id,
      rawSenderId: message.userId,
      normalizedSenderId: message.userId,
      ...actorIdentity,
    };

    const commandInput = {
      rawText: commandRawText,
      sessionName,
      sessionKey: resolved.sessionKey,
      agent: resolved.agent,
      source,
      context,
    };
    if (commandExpansion.status === "failed") {
      // A typed command that cannot render: said in the chat it was typed in, as on WhatsApp, and no turn. Said by the
      // one that wrote the trace of it: a repeat of the event (the same runner, another one, a redelivery) finds the
      // trace there and says nothing. If this runner dies between the trace and the warning, the warning is lost
      // (never repeated): that is the stated contract of the typed failure.
      if (traceInboundRaviCommandOnce(commandInput, commandExpansion)) {
        await emitInboundRaviCommandFailure(commandInput, slackCommandFailureForPeople(commandExpansion.failure));
      }
      return;
    }

    const backendIdentity = slackBackendIngressIdentity({
      instanceId,
      agentId: resolved.agent.id,
      message,
      actorIdentity,
    });
    const ingress = await acceptResolvedChannelIngress(
      {
        request: {
          protocol: CHANNEL_BACKEND_PROTOCOL,
          schemaVersion: CHANNEL_BACKEND_SCHEMA_VERSION,
          requestId: backendIdentity.requestId,
          idempotencyKey: backendIdentity.idempotencyKey,
          localActorId: backendIdentity.localActorId,
          channelInstanceId: instanceId,
          agentId: resolved.agent.id,
          external: {
            channelKind: "slack",
            connectionId: this.options.accountId,
            conversationId: slackBackendConversationId(message),
            senderId: message.userId,
            messageId: message.ts,
          },
          content: slackBackendContent(message, processedFiles),
          receivedAt: new Date(message.eventTimeMs).toISOString(),
        },
        canonical: {
          chatId: canonicalChat.id,
          messageId: canonicalMessage.canonicalMessageId,
        },
        session: {
          key: resolved.sessionKey,
          name: sessionName,
        },
        prompt: {
          ...slackWorkControl(message, isGroup, Boolean(invocation)),
          prompt: formatSlackPrompt(
            { ...message, text: commandExpansion.content ?? promptText },
            processedFiles,
            senderDisplayName,
          ),
          ...(commandExpansion.commands ? { commands: commandExpansion.commands } : {}),
          source: { ...source },
          context: { ...context },
          deliveryBarrier: "after_tool",
          deliveryBarrierSource: "default",
          ...channelMessagePrefixDelivery(leadingPrefix),
        },
      },
      {
        publishPrompt: this.publishPrompt,
      },
    );
    // The trace of a command is written by the core from the receipt of its turn (traceAcceptedRaviCommand, on
    // publication and on the reconciler's retry): it needs no step here, and survives a runner that dies right here.
    if (ingress.disposition === "rejected") {
      const code = `slack_channel_backend_${ingress.error?.code.toLowerCase() ?? "rejected"}`;
      if (ingress.error && TERMINAL_INGRESS_CODES.has(ingress.error.code)) {
        log.error("Slack inbound rejected by channel ingress", {
          accountId: this.options.accountId,
          channelId: message.channelId,
          chatId: canonicalChat.id,
          messageTs: message.ts,
          agentId: resolved.agent.id,
          sessionKey: resolved.sessionKey,
          sessionName,
          errorCode: ingress.error.code,
        });
        throw new SlackInboundTerminalError(code, code);
      }
      throw new Error(code);
    }
  }

  private async publishSlackSessionCreatedEvent(input: {
    message: SlackNormalizedMessage;
    resolved: ResolvedRoute;
    canonicalChatId: string;
    instanceId: string;
    peerKind: "dm" | "group";
    threadTs?: string;
  }): Promise<void> {
    await this.publishInteraction(
      SLACK_SESSION_CREATED_TOPIC,
      compactInteractionPayload({
        provider: "slack",
        source: "slack.socket_mode",
        eventType: "session.created",
        accountId: this.options.accountId,
        routeAccountId: this.options.routeAccountId ?? this.options.accountId,
        instanceId: input.instanceId,
        teamId: input.message.teamId,
        originTeamId: input.message.originTeamId,
        sourceTeamId: input.message.sourceTeamId,
        userTeamId: input.message.userTeamId,
        eventTeamId: input.message.eventTeamId,
        payloadTeamId: input.message.payloadTeamId,
        authorizedTeamIds: input.message.authorizedTeamIds,
        localTeamId: input.message.localTeamId,
        channelId: input.message.channelId,
        channelType: input.message.channelType,
        peerKind: input.peerKind,
        userId: input.message.userId,
        messageTs: input.message.ts,
        sourceMessageTs: input.message.ts,
        ...(input.threadTs ? { threadTs: input.threadTs } : {}),
        canonicalChatId: input.canonicalChatId,
        sessionKey: input.resolved.sessionKey,
        sessionName: input.resolved.sessionName,
        agentId: input.resolved.agent.id,
        routePattern: input.resolved.route?.pattern,
        routeSession: input.resolved.route?.session,
        envelopeId: input.message.envelopeId,
        eventId: input.message.eventId,
        eventTimeMs: input.message.eventTimeMs,
        createdAt: Date.now(),
      }),
    );
  }

  private async publishSlackThreadCreatedEvent(input: {
    message: SlackNormalizedMessage;
    resolved: ResolvedRoute;
    canonicalChatId: string;
    instanceId: string;
    peerKind: "dm" | "group";
    threadTs: string;
  }): Promise<void> {
    await this.publishInteraction(
      SLACK_THREAD_CREATED_TOPIC,
      compactInteractionPayload({
        provider: "slack",
        source: "slack.socket_mode",
        eventType: "thread.created",
        accountId: this.options.accountId,
        routeAccountId: this.options.routeAccountId ?? this.options.accountId,
        instanceId: input.instanceId,
        teamId: input.message.teamId,
        originTeamId: input.message.originTeamId,
        sourceTeamId: input.message.sourceTeamId,
        userTeamId: input.message.userTeamId,
        eventTeamId: input.message.eventTeamId,
        payloadTeamId: input.message.payloadTeamId,
        authorizedTeamIds: input.message.authorizedTeamIds,
        localTeamId: input.message.localTeamId,
        channelId: input.message.channelId,
        channelType: input.message.channelType,
        peerKind: input.peerKind,
        userId: input.message.userId,
        messageTs: input.message.ts,
        sourceMessageTs: input.message.ts,
        threadTs: input.threadTs,
        canonicalChatId: input.canonicalChatId,
        sessionKey: input.resolved.sessionKey,
        sessionName: input.resolved.sessionName,
        agentId: input.resolved.agent.id,
        routePattern: input.resolved.route?.pattern,
        routeSession: input.resolved.route?.session,
        envelopeId: input.message.envelopeId,
        eventId: input.message.eventId,
        eventTimeMs: input.message.eventTimeMs,
        createdAt: Date.now(),
      }),
    );
  }

  private async processFiles(
    message: SlackNormalizedMessage,
    agentCwd: string,
  ): Promise<readonly ProcessedSlackFile[]> {
    if (message.files.length === 0) return [];

    const processed: ProcessedSlackFile[] = [];
    for (let index = 0; index < message.files.length; index++) {
      const file = message.files[index];
      if (!file) continue;
      processed.push(await this.processFile(message, file, index, agentCwd));
    }
    return processed;
  }

  private async processFile(
    message: SlackNormalizedMessage,
    file: SlackNormalizedFile,
    index: number,
    agentCwd: string,
  ): Promise<ProcessedSlackFile> {
    const hydrated = await this.hydrateFileMetadata(file);
    const resolvedFile = hydrated.file;
    const downloadUrl = slackFileDownloadUrl(resolvedFile);
    if (!downloadUrl) {
      const downloadError = hydrated.error ?? "Slack file metadata did not include a private download URL";
      log.warn("Slack file metadata unavailable", {
        fileId: resolvedFile.id,
        fileAccess: resolvedFile.fileAccess,
        error: downloadError,
      });
      return { ...resolvedFile, downloadError };
    }

    const isAudio = isSlackAudioFile(resolvedFile);
    const maxBytes = isAudio ? MAX_AUDIO_BYTES : MAX_MEDIA_BYTES;
    try {
      const download = await this.webClient.downloadFile({ url: downloadUrl, maxBytes });
      const mimeType = resolvedFile.mimeType ?? download.contentType ?? "application/octet-stream";
      const messageId = `${message.ts}-${resolvedFile.id || index}`;
      const localPath = await saveToAgentAttachments(download.buffer, agentCwd, messageId, mimeType);
      if (!isAudio) return { ...resolvedFile, mimeType, localPath };

      try {
        const transcription = await (this.options.transcribeAudio ?? transcribeAudio)(download.buffer, mimeType);
        return {
          ...resolvedFile,
          mimeType,
          localPath,
          transcript: transcription.text,
          transcriptionProvider: transcription.provider,
          transcriptionModel: transcription.model,
        };
      } catch (error) {
        log.warn("Slack audio transcription failed", {
          fileId: resolvedFile.id,
          mimeType,
          error: error instanceof Error ? error.message : String(error),
        });
        return {
          ...resolvedFile,
          mimeType,
          localPath,
          transcriptionError: error instanceof Error ? error.message : String(error),
        };
      }
    } catch (error) {
      log.warn("Slack file download failed", {
        fileId: resolvedFile.id,
        mimeType: resolvedFile.mimeType,
        sizeBytes: resolvedFile.sizeBytes,
        error: error instanceof Error ? error.message : String(error),
      });
      return {
        ...resolvedFile,
        downloadError: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private async hydrateFileMetadata(
    file: SlackNormalizedFile,
  ): Promise<{ readonly file: SlackNormalizedFile; readonly error?: string }> {
    if (slackFileDownloadUrl(file)) return { file };
    if (!file.id || file.id.startsWith("file-")) {
      return { file, error: "Slack file metadata is missing a stable file ID" };
    }

    const filesInfo = (this.webClient as Partial<SlackWebApiClient>).filesInfo;
    if (typeof filesInfo !== "function") {
      return { file, error: "Slack Web API client cannot hydrate file metadata" };
    }

    let hydrated = file;
    let lastError = "Slack files.info returned no private download URL";
    for (const [attempt, delayMs] of SLACK_FILE_INFO_RETRY_DELAYS_MS.entries()) {
      if (delayMs > 0) await delay(delayMs);
      try {
        const response = await filesInfo.call(this.webClient, { file: file.id });
        const resolved = normalizeSlackFile(response.file, 0);
        if (resolved) hydrated = { ...hydrated, ...resolved, id: file.id };
        if (slackFileDownloadUrl(hydrated)) {
          log.info("Slack file metadata hydrated", {
            fileId: file.id,
            fileAccess: file.fileAccess,
            attempts: attempt + 1,
          });
          return { file: hydrated };
        }
        lastError = "Slack files.info returned no private download URL";
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    return { file: hydrated, error: lastError };
  }
}

function isSlackBotMessageCandidate(event: SlackEventPayload): boolean {
  return Boolean(cleanSlackId(event.bot_id) || event.subtype === "bot_message");
}

function slackAuthorizationTeamIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return uniqueCleanSlackIds(
    value.map((authorization) => {
      if (!authorization || typeof authorization !== "object" || Array.isArray(authorization)) return undefined;
      return (authorization as Record<string, unknown>).team_id;
    }),
  );
}

function hasSlackBotInstallationProof(input: {
  localTeamId: string;
  authorizationsPresent: boolean;
  authorizedTeamIds: readonly string[];
  legacyInstallationTeamIds: readonly string[];
}): boolean {
  if (input.authorizationsPresent) return input.authorizedTeamIds.includes(input.localTeamId);
  return input.legacyInstallationTeamIds.length === 1 && input.legacyInstallationTeamIds[0] === input.localTeamId;
}

function slackTeamProvenance(message: SlackNormalizedMessage): Record<string, unknown> {
  return {
    teamId: message.teamId,
    originTeamId: message.originTeamId ?? null,
    sourceTeamId: message.sourceTeamId ?? null,
    userTeamId: message.userTeamId ?? null,
    eventTeamId: message.eventTeamId ?? null,
    payloadTeamId: message.payloadTeamId ?? null,
    authorizedTeamIds: message.authorizedTeamIds,
    localTeamId: message.localTeamId ?? null,
  };
}

function withAbortableTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(message);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(() => run(controller.signal)), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function resolveSlackActorIdentity(input: {
  chatId: string;
  instanceAliases: SlackInstanceAliasResolution;
  platformUserId: string;
  alternatePlatformUserIds?: readonly string[];
  senderKind?: "user" | "bot";
}): SlackActorIdentity {
  if (input.senderKind === "bot") {
    return resolveSlackBotActorIdentity({
      instanceAliases: input.instanceAliases,
      platformUserIds: uniqueCleanSlackIds([input.platformUserId, ...(input.alternatePlatformUserIds ?? [])]),
    });
  }

  const scoped = resolveScopedSlackIdentity(
    input.instanceAliases,
    (instanceId) => resolvePlatformIdentity({ channel: "slack", instanceId, platformUserId: input.platformUserId }),
    (identity) => (identity.ownerType && identity.ownerId ? `${identity.ownerType}:${identity.ownerId}` : null),
  );

  // An explicit configured slug/UUID alias collision must fail closed even when a
  // participant was cached from an earlier, non-conflicting resolution. Evaluating
  // ambiguity before the participant fast path prevents a stale cache from masking
  // a later owner conflict across equivalent instance aliases.
  if (scoped.reason === SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON) {
    return {
      actorType: "unknown",
      rawSenderId: input.platformUserId,
      normalizedSenderId: input.platformUserId,
      identityConfidence: 0,
      identityProvenance: buildSlackInstanceProvenance(input.instanceAliases, {
        reason: SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON,
        matchedInstance: null,
      }),
    };
  }

  // chat_participants is a derived copy of earlier resolutions that unlink or
  // re-link does not rewrite; the live scoped platform identity is the only
  // authority for who this Slack sender is.
  const identity = scoped.identity;
  if (identity?.ownerType === "agent" && identity.ownerId) {
    return {
      actorType: "agent",
      actorAgentId: identity.ownerId,
      platformIdentityId: identity.id,
      rawSenderId: input.platformUserId,
      normalizedSenderId: identity.normalizedPlatformUserId,
      identityConfidence: identity.confidence,
      identityProvenance: buildSlackInstanceProvenance(input.instanceAliases, {
        reason: scoped.reason,
        matchedInstance: scoped.matchedInstance,
      }),
    };
  }
  if (identity?.ownerType === "contact" && identity.ownerId) {
    return {
      actorType: "contact",
      contactId: identity.ownerId,
      platformIdentityId: identity.id,
      rawSenderId: input.platformUserId,
      normalizedSenderId: identity.normalizedPlatformUserId,
      identityConfidence: identity.confidence,
      identityProvenance: buildSlackInstanceProvenance(input.instanceAliases, {
        reason: scoped.reason,
        matchedInstance: scoped.matchedInstance,
      }),
    };
  }

  return {
    actorType: "unknown",
    rawSenderId: input.platformUserId,
    normalizedSenderId: input.platformUserId,
    identityConfidence: 0,
    identityProvenance: buildSlackInstanceProvenance(input.instanceAliases, {
      reason: SLACK_IDENTITY_NOT_FOUND_REASON,
      matchedInstance: null,
    }),
  };
}

function resolveSlackBotActorIdentity(input: {
  instanceAliases: SlackInstanceAliasResolution;
  platformUserIds: readonly string[];
}): SlackActorIdentity {
  const platformUserIds = uniqueCleanSlackIds(input.platformUserIds);
  const primaryPlatformUserId = platformUserIds[0] ?? "unknown";
  const outcomes: SlackBotIdentityResolutionOutcome[] = platformUserIds.map((platformUserId) => ({
    platformUserId,
    resolution: resolveScopedSlackIdentity(
      input.instanceAliases,
      (instanceId) => resolvePlatformIdentity({ channel: "slack", instanceId, platformUserId }),
      (identity) => (identity.ownerType && identity.ownerId ? `${identity.ownerType}:${identity.ownerId}` : null),
    ),
  }));

  if (outcomes.some((outcome) => outcome.resolution.reason === SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON)) {
    return unknownSlackBotActor({
      instanceAliases: input.instanceAliases,
      primaryPlatformUserId,
      outcomes,
      botIdentityReason: "ambiguous_instance_alias",
      aliasReason: SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON,
    });
  }

  const resolved = outcomes.filter(
    (outcome): outcome is SlackBotIdentityResolutionOutcome & { resolution: { identity: PlatformIdentity } } =>
      Boolean(outcome.resolution.identity),
  );
  const agentOwnerIds = new Set(
    resolved
      .map((outcome) =>
        outcome.resolution.identity.ownerType === "agent" ? outcome.resolution.identity.ownerId : null,
      )
      .filter((ownerId): ownerId is string => Boolean(ownerId)),
  );
  const allResolvedIdsBelongToOneAgent =
    resolved.length > 0 &&
    agentOwnerIds.size === 1 &&
    resolved.every(
      (outcome) =>
        outcome.resolution.identity.ownerType === "agent" &&
        outcome.resolution.identity.ownerId === Array.from(agentOwnerIds)[0],
    );

  if (!allResolvedIdsBelongToOneAgent) {
    const hasAgent = resolved.some((outcome) => outcome.resolution.identity.ownerType === "agent");
    const hasNonAgent = resolved.some((outcome) => outcome.resolution.identity.ownerType !== "agent");
    return unknownSlackBotActor({
      instanceAliases: input.instanceAliases,
      primaryPlatformUserId,
      outcomes,
      botIdentityReason:
        resolved.length === 0
          ? "identity_not_found"
          : hasAgent && hasNonAgent
            ? "conflicting_platform_owners"
            : hasAgent
              ? "conflicting_agents"
              : "contact_identity_not_agent",
      aliasReason: SLACK_IDENTITY_NOT_FOUND_REASON,
    });
  }

  const matched = resolved[0]!;
  const identity = matched.resolution.identity;
  return {
    actorType: "agent",
    actorAgentId: identity.ownerId!,
    platformIdentityId: identity.id,
    rawSenderId: primaryPlatformUserId,
    normalizedSenderId: identity.normalizedPlatformUserId,
    identityConfidence: identity.confidence,
    identityProvenance: {
      ...buildSlackInstanceProvenance(input.instanceAliases, {
        reason: matched.resolution.reason,
        matchedInstance: matched.resolution.matchedInstance,
      }),
      senderKind: "bot",
      matchedPlatformUserId: matched.platformUserId,
      candidatePlatformUserIds: platformUserIds,
      botIdentityReason: "resolved_agent",
      platformIdentityCandidates: botIdentityCandidateProvenance(outcomes),
    },
  };
}

function unknownSlackBotActor(input: {
  instanceAliases: SlackInstanceAliasResolution;
  primaryPlatformUserId: string;
  outcomes: readonly SlackBotIdentityResolutionOutcome[];
  botIdentityReason: string;
  aliasReason: typeof SLACK_AMBIGUOUS_INSTANCE_ALIAS_REASON | typeof SLACK_IDENTITY_NOT_FOUND_REASON;
}): SlackActorIdentity {
  return {
    actorType: "unknown",
    rawSenderId: input.primaryPlatformUserId,
    normalizedSenderId: input.primaryPlatformUserId,
    identityConfidence: 0,
    identityProvenance: {
      ...buildSlackInstanceProvenance(input.instanceAliases, {
        reason: input.aliasReason,
        matchedInstance: null,
      }),
      senderKind: "bot",
      candidatePlatformUserIds: input.outcomes.map((outcome) => outcome.platformUserId),
      botIdentityReason: input.botIdentityReason,
      platformIdentityCandidates: botIdentityCandidateProvenance(input.outcomes),
    },
  };
}

function botIdentityCandidateProvenance(
  outcomes: readonly SlackBotIdentityResolutionOutcome[],
): Array<Record<string, unknown>> {
  return outcomes.map((outcome) => ({
    platformUserId: outcome.platformUserId,
    matchedInstance: outcome.resolution.matchedInstance,
    reason: outcome.resolution.reason,
    ownerType: outcome.resolution.identity?.ownerType ?? null,
  }));
}

function uniqueCleanSlackIds(values: readonly unknown[]): string[] {
  return Array.from(new Set(values.map(cleanSlackId).filter((value): value is string => Boolean(value))));
}

function isSlackLinkOpenClickEnvelope(envelope: SlackSocketEnvelope): boolean {
  const payload = asRecord(envelope.payload);
  if (!payload || stringField(payload, "type") !== "block_actions") return false;
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  return (
    actions.length > 0 &&
    actions.every((action) => stringField(asRecord(action), "action_id") === SLACK_LINK_OPEN_ACTION_ID)
  );
}

function isSlackBlockKitInteractionType(value: string | undefined): boolean {
  return (
    value === "block_actions" ||
    value === "view_submission" ||
    value === "view_closed" ||
    value === "block_suggestion" ||
    value === "shortcut" ||
    value === "message_action"
  );
}

function summarizeSlackInteractionAction(value: unknown): Record<string, unknown> {
  const action = asRecord(value);
  if (!action) return { type: "unknown" };
  return compactInteractionPayload({
    actionId: stringField(action, "action_id"),
    blockId: stringField(action, "block_id"),
    type: stringField(action, "type"),
    value: stringField(action, "value"),
    selectedOption: selectedOptionValue(action),
    selectedUser: stringField(action, "selected_user"),
    selectedChannel: stringField(action, "selected_channel"),
    selectedConversation: stringField(action, "selected_conversation"),
    actionTs: stringField(action, "action_ts"),
  });
}

function summarizeSlackLinkSharedLink(value: unknown): Record<string, unknown> {
  const link = asRecord(value);
  if (!link) return {};
  return compactInteractionPayload({
    url: stringField(link, "url"),
    domain: stringField(link, "domain"),
  });
}

function directSlackWorkObjectEvent(value: unknown): Record<string, unknown> | undefined {
  const record = asRecord(value);
  const type = stringField(record, "type");
  return type === "link_shared" || type === "entity_details_requested" ? record : undefined;
}

function selectedOptionValue(action: Record<string, unknown> | undefined): unknown {
  if (!action) return undefined;
  const selectedOption = recordField(action, "selected_option");
  const selectedValue = stringField(selectedOption, "value");
  if (selectedValue) return selectedValue;
  const selectedOptions = Array.isArray(action.selected_options) ? action.selected_options : undefined;
  if (!selectedOptions) return undefined;
  return selectedOptions.map((option) => stringField(asRecord(option), "value")).filter(Boolean);
}

/** Where a response handle points, without its secret: the host and the first path segment, for a log line. */
function slackResponseUrlShape(value: string): string {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.hostname}/${url.pathname.split("/")[1] ?? ""}`;
  } catch (error) {
    return `unparseable (${error instanceof Error ? error.name : typeof error})`;
  }
}

function slackInteractionResponseUrl(record: Record<string, unknown>): string | undefined {
  const direct = stringField(record, "response_url");
  if (direct) return direct;
  const responseUrls = Array.isArray(record.response_urls) ? record.response_urls : [];
  for (const item of responseUrls) {
    const responseUrl = stringField(item, "response_url");
    if (responseUrl) return responseUrl;
  }
  return undefined;
}

function firstRecord(value: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(value)) return undefined;
  return asRecord(value[0]);
}

function recordField(record: unknown, key: string): Record<string, unknown> | undefined {
  const value = asRecord(record)?.[key];
  return asRecord(value);
}

function stringField(record: unknown, key: string): string | undefined {
  const value = asRecord(record)?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function compactInteractionPayload(input: Record<string, unknown>): Record<string, unknown> {
  const output: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null && value !== "") output[key] = value;
  }
  return output;
}

function syncSlackSessionSubscription(
  sessionKey: string,
  chatId: string,
  options: { forceInput?: boolean; strict?: boolean } = {},
): void {
  try {
    const existingSubscriptions = listSessionSubscriptions(sessionKey);
    const existingSubscription = existingSubscriptions.find((subscription) => subscription.chatId === chatId);
    const hasPrimary = existingSubscriptions.some((subscription) => subscription.role === "primary");
    const hasOutputTarget = existingSubscriptions.some((subscription) => subscription.outputAttachedAt !== undefined);
    const role = existingSubscription?.role ?? (options.forceInput || hasPrimary ? "input" : "primary");
    const setOutputTarget =
      existingSubscription?.outputAttachedAt !== undefined ||
      (!existingSubscription && role === "primary") ||
      (!hasOutputTarget && role === "primary");
    attachChatToSession({
      sessionKey,
      chatId,
      role,
      attachedByType: "system",
      attachedReason: "slack-socket-mode",
      setOutputTarget,
    });
  } catch (error) {
    log.warn("Failed to record Slack session_chat_subscription", {
      sessionKey,
      chatId,
      error: error instanceof Error ? error.message : String(error),
    });
    if (options.strict) throw error;
  }
}

export async function createSlackNativeRuntimeFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    channel?: ChannelConfig;
    channels?: Record<string, ChannelConfig>;
    resolveSecret?: SlackCredentialResolver;
    onRuntimeDisabled?: (channel: ChannelConfig, reason: "missing_credentials") => void;
  } = {},
): Promise<SlackNativeRuntime | null> {
  const routerConfig = configStore.getConfig();
  const channels = options.channels ?? routerConfig.channels ?? {};
  const credentials = await resolveSlackCredentialConfigFromEnv(env, {
    channels,
    channel: options.channel,
    resolveSecret: options.resolveSecret,
    authority: { kind: "internal-service", service: "slack-channel-runtime" },
  });
  if (!credentials) {
    log.warn("Slack native runtime disabled: configure a Slack channel with brokered credentials");
    if (options.channel) options.onRuntimeDisabled?.(options.channel, "missing_credentials");
    return null;
  }

  const instanceAliases = resolveSlackInstanceAliases(routerConfig, credentials.instanceId);
  const scope: SlackTargetScope = {
    accountId: credentials.accountId,
    routeAccountId: credentials.routeAccountId,
    instanceId: credentials.instanceId,
    connection: credentials.connection,
    instanceAliases: instanceAliases.scopedAliases,
  };
  const routingPolicy = slackRoutingPolicyFromChannelDefaults(options.channel?.defaults, env);
  const webClient = new SlackWebApiClient({
    appToken: credentials.appToken,
    botToken: credentials.botToken,
    apiBaseUrl: credentials.apiBaseUrl,
    fileProxyUrl: credentials.fileProxyUrl,
    defaultHeaders: credentials.requestHeaders,
  });
  const processor = new SlackSocketModeService({
    appToken: credentials.appToken,
    botToken: credentials.botToken,
    accountId: credentials.accountId,
    routeAccountId: credentials.routeAccountId,
    instanceId: credentials.instanceId,
    routingPolicy,
    webClient,
    credentialIntakeEnabled: !credentials.gateway,
  });
  const socketMode = credentials.gateway
    ? new SlackGatewayModeService({
        claimUrl: credentials.gateway.claimUrl,
        completionBaseUrl: credentials.gateway.completionBaseUrl,
        requestHeaders: credentials.gateway.requestHeaders,
        processor,
      })
    : processor;
  const delivery = new SlackTextDelivery(webClient, routingPolicy, scope);
  const actions = new SlackChatActionDelivery(webClient, scope);
  const reactionPresence = new SlackReactionPresence(
    webClient,
    {
      reactionName: env.RAVI_SLACK_WORKING_REACTION?.trim() || "hourglass_flowing_sand",
    },
    scope,
  );
  const reactionMode = slackReactionPresenceModeFromEnv(env.RAVI_SLACK_REACTION_PRESENCE);
  const assistantPresenceEnabled = slackAssistantPresenceEnabledFromEnv(env.RAVI_SLACK_ASSISTANT_STATUS);
  const presence = assistantPresenceEnabled
    ? new SlackPresenceStack(
        new SlackAssistantThreadPresence(
          webClient,
          {
            statusText: env.RAVI_SLACK_ASSISTANT_STATUS_TEXT?.trim() || "is working...",
          },
          scope,
        ),
        reactionMode === "off" ? null : reactionPresence,
        { reactionMode },
      )
    : reactionPresence;
  log.info("Slack native runtime configured", {
    accountId: credentials.accountId,
    instanceId: credentials.instanceId,
    connection: credentials.connection,
    source: credentials.source,
    assistantPresenceEnabled,
    reactionPresenceMode: reactionMode,
  });
  return {
    id: credentials.accountId,
    accountId: credentials.accountId,
    canonicalInstanceId: instanceAliases.canonical,
    instanceId: credentials.instanceId,
    connection: credentials.connection,
    delivery,
    actions,
    presence,
    socketMode,
  };
}

export async function createSlackNativeRuntimesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    channels?: Record<string, ChannelConfig>;
    resolveSecret?: SlackCredentialResolver;
    onRuntimeDisabled?: (channel: ChannelConfig, reason: "missing_credentials") => void;
    onRuntimeError?: (channel: ChannelConfig, error: unknown) => void;
  } = {},
): Promise<SlackNativeRuntime[]> {
  const channels = options.channels ?? configStore.getConfig().channels ?? {};
  const configuredChannels = enabledSlackChannels(channels);
  const runtimes: SlackNativeRuntime[] = [];
  for (const channel of configuredChannels) {
    try {
      const runtime = await createSlackNativeRuntimeFromEnv(env, {
        channels,
        channel,
        resolveSecret: options.resolveSecret,
        onRuntimeDisabled: options.onRuntimeDisabled,
      });
      if (runtime) runtimes.push(runtime);
    } catch (error) {
      options.onRuntimeError?.(channel, error);
    }
  }
  return runtimes;
}

function enabledSlackChannels(channels: Record<string, ChannelConfig> | undefined): ChannelConfig[] {
  if (!channels) return [];
  return Object.values(channels)
    .filter((channel) => channel.enabled !== false && channel.provider === "slack")
    .sort((a, b) => a.name.localeCompare(b.name));
}

function slackAssistantPresenceEnabledFromEnv(value: string | undefined): boolean {
  if (!value) return true;
  return !["0", "false", "off", "no"].includes(value.trim().toLowerCase());
}

function slackReactionPresenceModeFromEnv(value: string | undefined): SlackReactionPresenceMode {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return "off";
  if (["always", "true", "1", "on", "yes"].includes(normalized)) return "always";
  if (["off", "false", "0", "none", "no"].includes(normalized)) return "off";
  return "off";
}

function publicPresenceResult(result: NativePresenceDeliveryResult): Record<string, unknown> {
  return {
    provider: result.provider,
    status: result.status,
    reason: result.reason,
    raw: result.raw,
  };
}

function publicError(error: unknown): Record<string, unknown> {
  return error instanceof Error
    ? {
        name: error.name,
        message: error.message,
      }
    : {
        message: String(error),
      };
}

const SLACK_LEADING_ESCAPED_GT = /^(\s*)((?:&gt;)+)/;

// Slack delivers `>` as `&gt;`, so `>>` arrives as `&gt;&gt;`.
function parseSlackMessagePrefix(text: string): ChannelMessagePrefix | null {
  return parseChannelMessagePrefix(
    text.replace(
      SLACK_LEADING_ESCAPED_GT,
      (_match, space: string, escaped: string) => `${space}${">".repeat(escaped.length / "&gt;".length)}`,
    ),
  );
}

function formatSlackPrompt(
  message: SlackNormalizedMessage,
  files: readonly ProcessedSlackFile[] = [],
  senderDisplayName: string | null = null,
): string {
  const parts = [
    `Slack ${message.channelId}`,
    message.thread.inboundThreadTs ? `thread:${message.thread.inboundThreadTs}` : undefined,
    `mid:${message.ts}`,
    new Date(message.eventTimeMs).toISOString(),
    slackTextMentionsUser(message.text, message.selfUserId) ? "@mention" : undefined,
  ].filter(Boolean);
  const sender = senderDisplayName ? `${senderDisplayName} (<@${message.userId}>)` : `<@${message.userId}>`;
  return `[${parts.join(" ")}]\n${sender}: ${formatSlackMessageBody(message, files)}`;
}

function slackBackendIngressIdentity(input: {
  instanceId: string;
  agentId: string;
  message: SlackNormalizedMessage;
  actorIdentity: SlackActorIdentity;
}): {
  requestId: string;
  idempotencyKey: string;
  localActorId: string;
} {
  const messageIdentity = slackBackendDigest([input.instanceId, input.message.channelId, input.message.ts]);
  const requestIdentity = slackBackendDigest([
    messageIdentity,
    input.message.eventId ?? "",
    input.message.envelopeId ?? "",
  ]);
  const actorIdentity = slackBackendDigest([
    input.instanceId,
    input.actorIdentity.actorType,
    input.actorIdentity.contactId ??
      input.actorIdentity.actorAgentId ??
      input.actorIdentity.normalizedSenderId ??
      input.message.userId,
    input.agentId,
  ]);
  return {
    requestId: `slack_request_${requestIdentity}`,
    idempotencyKey: slackIngressIdempotencyKey(input.instanceId, input.message.channelId, input.message.ts),
    localActorId: `slack_actor_${actorIdentity}`,
  };
}

export function encodeSlackBackendConversationId(message: SlackNormalizedMessage): string {
  return message.thread.outboundThreadTs
    ? `${message.channelId}~${message.thread.outboundThreadTs}`
    : message.channelId;
}

export function decodeSlackBackendConversationId(conversationId: string): {
  channelId: string;
  threadTs?: string;
} {
  const separator = conversationId.indexOf("~");
  if (separator === -1) return { channelId: conversationId };
  const channelId = conversationId.slice(0, separator);
  const threadTs = conversationId.slice(separator + 1);
  if (!channelId || !threadTs || threadTs.includes("~")) {
    throw new Error("invalid_slack_backend_conversation");
  }
  return { channelId, threadTs };
}

function slackBackendConversationId(message: SlackNormalizedMessage): string {
  return encodeSlackBackendConversationId(message);
}

function slackBackendContent(message: SlackNormalizedMessage, files: readonly ProcessedSlackFile[]): ChannelContent {
  const content: ChannelContent = [];
  const text = message.text.trim();
  if (text) content.push({ type: "text", text });
  for (const file of files) {
    const name = fileDisplayName(file);
    const mediaType = file.mimeType?.match(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]*$/)
      ? file.mimeType
      : undefined;
    content.push({
      type: "artifact",
      artifactId: `slack_file_${slackBackendDigest([file.id])}`,
      ...(name && Buffer.byteLength(name, "utf8") <= 256 ? { name } : {}),
      ...(mediaType ? { mediaType } : {}),
      ...(file.sizeBytes !== undefined && Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0
        ? { sizeBytes: file.sizeBytes }
        : {}),
    });
  }
  if (content.length === 0) content.push({ type: "text", text: "[message]" });
  return content;
}

/** The key the ingress of a Slack message is accepted under: what names a repeat of it. */
function slackIngressIdempotencyKey(instanceId: string, channelId: string, ts: string): string {
  return `slack_ingress_${slackBackendDigest([instanceId, channelId, ts])}`;
}

/** What names a slash command where a Slack message would have its `ts`: derived from the envelope, so a repeat has it too. */
function slashMessageTs(envelopeKey: string): string {
  return `slash.${slackBackendDigest([envelopeKey]).slice(0, 16)}`;
}

function slackBackendDigest(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u001f"), "utf8").digest("hex").slice(0, 32);
}

function durableSlackEnvelope(envelope: SlackSocketEnvelope): SlackSocketEnvelope {
  return JSON.parse(
    JSON.stringify(envelope, (key, value) => {
      const normalizedKey = key.toLowerCase();
      if (normalizedKey === "token" || normalizedKey === "response_url" || normalizedKey === "response_urls") {
        return undefined;
      }
      return value;
    }),
  ) as SlackSocketEnvelope;
}

function positiveDuration(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeSlackFiles(value: unknown): SlackNormalizedFile[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((file, index) => normalizeSlackFile(file, index))
    .filter((file): file is SlackNormalizedFile => Boolean(file));
}

function normalizeSlackFile(value: unknown, index: number): SlackNormalizedFile | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const id = firstString(record.id) ?? `file-${index}`;
  return {
    id,
    ...(firstString(record.mode) ? { mode: firstString(record.mode) } : {}),
    ...(firstString(record.file_access) ? { fileAccess: firstString(record.file_access) } : {}),
    ...(firstString(record.name) ? { name: firstString(record.name) } : {}),
    ...(firstString(record.title) ? { title: firstString(record.title) } : {}),
    ...(firstString(record.mimetype) ? { mimeType: firstString(record.mimetype) } : {}),
    ...(firstString(record.filetype) ? { fileType: firstString(record.filetype) } : {}),
    ...(firstNumber(record.size) !== undefined ? { sizeBytes: firstNumber(record.size) } : {}),
    ...(firstString(record.media_display_type) ? { mediaDisplayType: firstString(record.media_display_type) } : {}),
    ...(firstString(record.url_private) ? { privateUrl: firstString(record.url_private) } : {}),
    ...(firstString(record.url_private_download)
      ? { privateDownloadUrl: firstString(record.url_private_download) }
      : {}),
  };
}

function firstString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function firstNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function inferSlackMessageType(message: SlackNormalizedMessage): string {
  if (message.files.some(isSlackAudioFile)) return "audio";
  if (message.files.length > 0) return "media";
  return "text";
}

function buildSlackMessageContent(
  message: SlackNormalizedMessage,
  files: readonly ProcessedSlackFile[],
): Record<string, unknown> {
  const type = inferSlackMessageType(message);
  return {
    type,
    text: message.text,
    threadTs: message.thread.inboundThreadTs ?? null,
    outboundThreadTs: message.thread.outboundThreadTs ?? null,
    ...(files.length > 0 ? { files: files.map(publicSlackFileMetadata) } : {}),
  };
}

function publicSlackFileMetadata(file: ProcessedSlackFile): Record<string, unknown> {
  return {
    id: file.id,
    mode: file.mode ?? null,
    fileAccess: file.fileAccess ?? null,
    name: file.name ?? null,
    title: file.title ?? null,
    mimeType: file.mimeType ?? null,
    fileType: file.fileType ?? null,
    sizeBytes: file.sizeBytes ?? null,
    mediaDisplayType: file.mediaDisplayType ?? null,
    localPath: file.localPath ?? null,
    transcript: file.transcript ?? null,
    transcriptionProvider: file.transcriptionProvider ?? null,
    transcriptionModel: file.transcriptionModel ?? null,
    downloadError: file.downloadError ?? null,
    transcriptionError: file.transcriptionError ?? null,
  };
}

function formatSlackMessageBody(message: SlackNormalizedMessage, files: readonly ProcessedSlackFile[]): string {
  const parts: string[] = [];
  const text = message.text.trim();
  if (text) parts.push(text);
  for (const file of files) {
    parts.push(formatSlackFileForPrompt(file));
  }
  return parts.length > 0 ? parts.join("\n\n") : "[message]";
}

function formatSlackFileForPrompt(file: ProcessedSlackFile): string {
  const kind = isSlackAudioFile(file) ? "Audio" : "Attachment";
  const details = [fileDisplayName(file), file.mimeType, formatBytes(file.sizeBytes)].filter(Boolean).join(", ");
  const lines = [`[${kind}${details ? `: ${details}` : ""}]`];
  if (isSlackAudioFile(file)) {
    if (file.transcript?.trim()) {
      lines.push("Transcript:", file.transcript.trim());
    } else {
      lines.push("Transcript: unavailable");
    }
  }
  if (file.localPath) lines.push(`file: ${file.localPath}`);
  return lines.join("\n");
}

function fileDisplayName(file: SlackNormalizedFile): string | undefined {
  return file.title ?? file.name ?? (file.id ? `file ${file.id}` : undefined);
}

function formatBytes(bytes: number | undefined): string | undefined {
  if (bytes === undefined) return undefined;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function isSlackAudioFile(file: Pick<SlackNormalizedFile, "mimeType" | "fileType" | "mediaDisplayType">): boolean {
  const mimeType = file.mimeType?.toLowerCase();
  const fileType = file.fileType?.toLowerCase();
  const mediaDisplayType = file.mediaDisplayType?.toLowerCase();
  return Boolean(
    mimeType?.startsWith("audio/") ||
      mediaDisplayType === "audio" ||
      fileType === "m4a" ||
      fileType === "mp3" ||
      fileType === "ogg" ||
      fileType === "wav" ||
      fileType === "webm",
  );
}

function slackFileDownloadUrl(file: SlackNormalizedFile): string | undefined {
  return file.privateDownloadUrl ?? file.privateUrl;
}

function presenceCanShow(delivery: NativePresenceDelivery, target: MessageTarget): boolean {
  return delivery.canShow ? delivery.canShow(target) : true;
}
