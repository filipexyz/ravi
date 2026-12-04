import { approvalOrigin, runtimeCommandSource } from "../runtime/context-source.js";
import { randomUUID } from "node:crypto";
import { authorizeBridgeAction } from "../bridge/native.js";
import { nats as runtimeNats } from "../nats.js";
import { isChatOnlyAgent, isToolOrExecCapability } from "../permissions/agent-default-capabilities-provider.js";
import { materializeSubjectCapabilities } from "../permissions/provider-runtime.js";
import { askResourceSource } from "../permissions/source/resource-ask.js";
import { isCompleteCandidate } from "../permissions/source/candidate.js";
import { askSnapshotSource } from "../permissions/source/snapshot-ask.js";
import { PermissionSourceError } from "../permissions/source/types.js";
import {
  recordAndEmitPermissionDenial,
  listPermissionDenials,
  resolvePermissionDenials,
  emitPermissionGrantAudit,
  type PermissionDenial,
} from "../permissions/denials.js";
import {
  applyPermissionGrant,
  resolveGrantScopeRef,
  type PermissionGrantScopeValue,
} from "../permissions/apply-grant.js";
import { buildAuditContextProvenance } from "../permissions/audit-provenance.js";
import { buildAuthorizationGuidance, formatCanonicalCapability } from "../permissions/authorization-guidance.js";
import {
  dbGetChat,
  dbGetContext,
  dbUpdateContextCapabilities,
  type ContextCapability,
  type ContextRecord,
} from "../router/router-db.js";
import { isRuntimeContextLive } from "../runtime/context-liveness.js";
import { updateSlackText } from "../channels/slack/text-send.js";
import { respondToSlackInteraction } from "../channels/slack/interactions.js";
import { requestReply as runtimeRequestReply } from "../utils/request-reply.js";
import { logger } from "../utils/logger.js";
import { evaluateApprovalInboundEvent, type ApprovalInboundEvaluation } from "./decision.js";
import { findSlackUserIdForContact, listSlackApprovalGrantorUserIds } from "../channels/slack/grantors.js";
import {
  buildPermissionGrantMetadata,
  describeGrantScope,
  readPermissionGrantMetadata,
  sameGrantTuple,
  type PermissionGrantMetadata,
} from "./grant-metadata.js";
import {
  buildSlackApprovalFinalMessage,
  buildSlackApprovalRequestMessage,
  buildSlackPermissionGrantMessage,
} from "./slack-blocks.js";
import {
  APPROVAL_CALLER_INVALID_REASON,
  attachApprovalRequestMessageId,
  claimApprovalDecision,
  createApprovalRequest,
  expireApprovalRequest,
  getApprovalRequest,
  listApprovalDeliveries,
  listPendingApprovalRequestsForChat,
  recordApprovalDeliveries,
  recordApprovalGrantOutcome,
  setApprovalCardScope,
  type ApprovalCardRequestType,
  type ApprovalDeliveryKind,
  type ApprovalRequestRecord,
} from "./store.js";
import { DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS, DEFAULT_APPROVAL_TIMEOUT_MS } from "./timeouts.js";
import { resolveVerifiedSenderOwner } from "./grantor.js";
import { targetIsPersonDirectChat } from "./direct-chat-target.js";
import { getContactById } from "../contacts.js";

const log = logger.child("approval:service");
export { DEFAULT_APPROVAL_TIMEOUT_MS };

export interface ApprovalFinalizeSlackInput {
  readonly requestId: string;
  readonly accountId: string;
  readonly chatId: string;
  readonly messageId: string;
  readonly text: string;
  readonly blocks: readonly Record<string, unknown>[];
}

export interface ApprovalRespondSlackInput {
  readonly responseUrlId: string;
  readonly payload: Record<string, unknown>;
}

export interface ApprovalServiceDependencies {
  nats: Pick<typeof runtimeNats, "emit" | "subscribe">;
  requestReply: typeof runtimeRequestReply;
  now: () => number;
  finalizeSlackApproval: (input: ApprovalFinalizeSlackInput) => Promise<void>;
  /** Answers one Slack click privately through its `response_url`. */
  respondSlackInteraction: (input: ApprovalRespondSlackInput) => Promise<void>;
  /**
   * Channels whose `ravi.inbound.pollVote` events name each voter, so a poll
   * vote can be tied to one person. Only there does `requestPersonAnswer`
   * send a native poll; elsewhere the options go as text and are answered by
   * quote-reply. No inbound source in Ravi publishes poll votes today, so the
   * default lists none.
   */
  attributedPollVoteChannels: ReadonlySet<string>;
}

const defaultApprovalServiceDependencies: ApprovalServiceDependencies = {
  nats: runtimeNats,
  requestReply: runtimeRequestReply,
  now: Date.now,
  finalizeSlackApproval: async (input) => {
    // The waiter inherits the requesting agent's ALS. Send only durable ids to
    // the host gateway; rendering and credential use happen in its own context.
    await approvalServiceDependencies.requestReply(
      "ravi.outbound.approval.finalize",
      { requestId: input.requestId, messageId: input.messageId },
      DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS,
    );
  },
  respondSlackInteraction: async (input) => {
    await respondToSlackInteraction(input);
  },
  attributedPollVoteChannels: new Set<string>(),
};

let approvalServiceDependencies = defaultApprovalServiceDependencies;
const publishedApprovalResponses = new Set<string>();

export function setApprovalServiceDependenciesForTest(overrides?: Partial<ApprovalServiceDependencies>): void {
  approvalServiceDependencies = {
    ...defaultApprovalServiceDependencies,
    ...(overrides ?? {}),
  };
  publishedApprovalResponses.clear();
}

function approvalResponseDedupeKey(data: Record<string, unknown>): string {
  const messageId = typeof data.messageId === "string" ? data.messageId.trim() : "";
  if (messageId) return `message:${messageId}`;
  const sessionName = typeof data.sessionName === "string" ? data.sessionName : "";
  const type = typeof data.type === "string" ? data.type : "";
  return `session:${sessionName}:${type}`;
}

/** One `ravi.approval.response` per request. Reaction traffic must not republish. */
export async function emitApprovalResponseOnce(data: Record<string, unknown>): Promise<boolean> {
  const key = approvalResponseDedupeKey(data);
  if (publishedApprovalResponses.has(key)) {
    log.info("Skipping duplicate approval.response", { key });
    return false;
  }
  publishedApprovalResponses.add(key);
  const emitId = typeof data._emitId === "string" && data._emitId.trim() ? data._emitId : `approval-${key}`;
  await approvalServiceDependencies.nats.emit("ravi.approval.response", {
    ...data,
    _emitId: emitId,
    timestamp: typeof data.timestamp === "number" ? data.timestamp : Date.now(),
  });
  return true;
}

export interface ApprovalTarget {
  channel: string;
  accountId: string;
  chatId: string;
  threadId?: string;
  instanceId?: string;
}

export interface CascadingApprovalOptions {
  callerContextId?: string;
  resolvedSource?: ApprovalTarget;
  approvalSource?: ApprovalTarget;
  type: ApprovalCardRequestType;
  sessionName: string;
  agentId: string;
  text: string;
  timeoutMs?: number;
  autoApproveWithoutSource?: boolean;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: () => void;
  /** Present on permission denials that may be granted as a durable profile. */
  grant?: PermissionGrantMetadata | null;
  /** Slack user id of the person whose call was denied. */
  requesterUserId?: string;
}

export interface ContextAuthorizationOptions {
  context: ContextRecord;
  permission: string;
  objectType: string;
  objectId: string;
  timeoutMs?: number;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: () => void;
}

export interface ContextAuthorizationResult {
  allowed: boolean;
  approved: boolean;
  inherited: boolean;
  reason?: string;
  context: ContextRecord;
}

export interface RequestApprovalOptions {
  callerContextId?: string;
  timeoutMs?: number;
  type?: ApprovalCardRequestType;
  sessionName?: string;
  agentId?: string;
  permission?: string;
  objectType?: string;
  objectId?: string;
  delegated?: boolean;
  grant?: PermissionGrantMetadata | null;
  /** Slack user id of the person whose call was denied, for the card mention. */
  requesterUserId?: string;
}

interface ApprovalDeliveryReply {
  messageId?: string;
  deliveries?: Array<{ userId?: unknown; kind?: unknown; chatId?: unknown; messageId?: unknown }>;
}

export async function requestApproval(
  source: ApprovalTarget,
  text: string,
  options?: RequestApprovalOptions,
): Promise<{ approved: boolean; reason?: string; messageId?: string }> {
  const now = approvalServiceDependencies.now();
  const caller = options?.callerContextId ? dbGetContext(options.callerContextId) : undefined;
  if (options?.callerContextId && (!caller || !isRuntimeContextLive(caller))) {
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid };
  }
  const timeoutMs = Math.min(
    options?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    caller?.expiresAt ? Math.max(0, caller.expiresAt - now) : Infinity,
  );
  const requestId = randomUUID();
  const type = options?.type ?? "permission";
  const slack = isSlackChannel(source.channel);
  const grantInput = slack ? (options?.grant ?? null) : null;
  const grant = grantInput ? { ...grantInput, reason: compactReason(text) } : null;

  // Slack cards go privately to the people who can grant the request, and to
  // nobody else. When nobody can, say so now instead of posting a card no one
  // can use and holding the tool call for the whole approval window.
  const grantors = slack
    ? listSlackApprovalGrantorUserIds({
        instanceId: source.instanceId ?? source.accountId,
        permission: options?.permission,
        objectType: options?.objectType,
        objectId: options?.objectId,
      })
    : [];
  // A grant card goes to the admins when there are any (they can grant the
  // admin profile); otherwise to whoever can grant the exact capability.
  const recipients = grant && grant.adminUserIds.length > 0 ? [...grant.adminUserIds] : grantors;
  if (slack && recipients.length === 0) {
    const reason = buildNoSlackGrantorReason(type, options);
    log.warn("No Slack grantor for approval request", {
      channel: source.channel,
      accountId: source.accountId,
      sessionName: options?.sessionName,
      permission: options?.permission,
      objectType: options?.objectType,
      objectId: options?.objectId,
    });
    return { approved: false, reason };
  }

  // Dedupe: one open grant card per (chat, subject, capability). A second
  // denied call in the same chat waits on the card already on screen.
  if (grant) {
    const duplicate = findOpenGrantRequest(grant, source.chatId, approvalServiceDependencies.now());
    if (duplicate) {
      log.info("Waiting on the open permission grant card", {
        requestId: duplicate.id,
        chatId: grant.targets.chatId,
        capability: formatCanonicalCapability(grant.capability),
      });
      return waitForExistingApproval(duplicate, timeoutMs);
    }
  }

  const slackDelivery = slack
    ? grant
      ? buildSlackPermissionGrantMessage({
          requestId,
          ...(options?.requesterUserId ? { requesterUserId: options.requesterUserId } : {}),
          capabilityText: formatCanonicalCapability(grant.capability),
          reason: grant.reason ?? text,
          ...(options?.agentId ? { agentId: options.agentId } : {}),
          ...(options?.sessionName ? { sessionName: options.sessionName } : {}),
          adminUserIds: grant.adminUserIds,
          allowed: grant.allowed,
          scopes: grant.scopes,
        })
      : buildSlackApprovalRequestMessage({
          requestId,
          type,
          text,
          agentId: options?.agentId,
          sessionName: options?.sessionName,
          delegated: options?.delegated,
        })
    : null;
  const deliveryText =
    slackDelivery?.text ?? buildReactionApprovalText(type, text, options?.agentId, options?.delegated === true);

  const created = createApprovalRequest({
    id: requestId,
    type,
    channel: source.channel,
    accountId: source.accountId,
    chatId: source.chatId,
    instanceId: source.instanceId ?? source.accountId,
    threadId: source.threadId,
    sessionName: options?.sessionName,
    agentId: options?.agentId,
    callerContextId: options?.callerContextId,
    permission: options?.permission,
    objectType: options?.objectType,
    objectId: options?.objectId,
    ...(grant ? { grant } : {}),
    createdAt: now,
    expiresAt: now + timeoutMs,
  });

  if (created.status === "expired") return { approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid };

  let sendResult: ApprovalDeliveryReply;
  try {
    sendResult = await approvalServiceDependencies.requestReply<ApprovalDeliveryReply>(
      "ravi.outbound.deliver",
      {
        channel: source.channel,
        accountId: source.accountId,
        to: source.chatId,
        text: deliveryText,
        // Names the request this text shows, so a channel that lists open
        // requests (voice calls) never pairs one request's text with another's id.
        approvalRequestId: requestId,
        ...(slackDelivery ? { blocks: slackDelivery.blocks, privateTo: recipients } : {}),
        ...(source.threadId ? { threadId: source.threadId } : {}),
      },
      Math.min(timeoutMs, DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS),
    );
  } catch (err) {
    const current = getApprovalRequest(requestId);
    expireApprovalRequest(requestId, approvalServiceDependencies.now());
    log.warn("Failed to send approval request", { error: err });
    return {
      approved: false,
      reason:
        current?.reason === APPROVAL_REFUSAL_REASON.callerInvalid
          ? APPROVAL_REFUSAL_REASON.callerInvalid
          : APPROVAL_REFUSAL_REASON.sendFailed,
    };
  }

  const deliveries = parseApprovalDeliveries(sendResult.deliveries, approvalServiceDependencies.now());
  if (deliveries.length > 0) {
    recordApprovalDeliveries(requestId, deliveries);
  }
  const messageId = sendResult.messageId ?? deliveries[0]?.messageId;
  if (!messageId) {
    expireApprovalRequest(requestId, approvalServiceDependencies.now());
    log.warn("Approval request returned without messageId");
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.sendFailed };
  }

  const pending = attachApprovalRequestMessageId(requestId, messageId) ?? getApprovalRequest(requestId);
  if (!pending?.messageId) {
    expireApprovalRequest(requestId, approvalServiceDependencies.now());
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.correlationFailed };
  }

  log.info("Waiting for approval response", {
    requestId,
    messageId,
    channel: source.channel,
    privateCards: deliveries.length,
  });
  const result = await waitForApprovalResponse(
    requestId,
    Math.max(0, now + timeoutMs - approvalServiceDependencies.now()),
  );
  return { ...result, messageId };
}

function parseApprovalDeliveries(
  value: ApprovalDeliveryReply["deliveries"],
  now: number,
): Array<{ userId: string; kind: ApprovalDeliveryKind; chatId: string; messageId: string; createdAt: number }> {
  if (!Array.isArray(value)) return [];
  const deliveries: Array<{
    userId: string;
    kind: ApprovalDeliveryKind;
    chatId: string;
    messageId: string;
    createdAt: number;
  }> = [];
  for (const entry of value) {
    const userId = typeof entry?.userId === "string" ? entry.userId.trim() : "";
    const chatId = typeof entry?.chatId === "string" ? entry.chatId.trim() : "";
    const messageId = typeof entry?.messageId === "string" ? entry.messageId.trim() : "";
    const kind = entry?.kind === "dm" ? "dm" : entry?.kind === "ephemeral" ? "ephemeral" : null;
    if (!userId || !chatId || !messageId || !kind) continue;
    deliveries.push({ userId, kind, chatId, messageId, createdAt: now });
  }
  return deliveries;
}

/**
 * The open card that already covers this (chat, subject, capability). Two denied
 * calls in one chat must not produce two cards the admin has to reason about.
 */
function findOpenGrantRequest(
  grant: PermissionGrantMetadata,
  approvalChatId: string,
  now: number,
): ApprovalRequestRecord | null {
  const chatId = approvalChatId?.trim() || grant.targets.chatId;
  if (!chatId) return null;
  for (const candidate of listPendingApprovalRequestsForChat(chatId, now)) {
    const candidateGrant = readPermissionGrantMetadata(candidate);
    if (candidateGrant && sameGrantTuple(candidateGrant, grant)) return candidate;
  }
  return null;
}

/**
 * Wait on a card someone else is already holding. Only the waiter that created
 * the request claims its decision; this path just observes the outcome so the
 * second blocked call proceeds with the same grant.
 */
async function waitForExistingApproval(
  request: ApprovalRequestRecord,
  timeoutMs: number,
): Promise<{ approved: boolean; reason?: string; messageId?: string }> {
  const startedAt = Date.now();
  for (;;) {
    const current = getApprovalRequest(request.id) ?? request;
    if (current.status === "decided") {
      return {
        approved: current.decision === "approved",
        ...(current.decision === "rejected" ? { reason: current.reason ?? "rejected" } : {}),
        ...(current.messageId ? { messageId: current.messageId } : {}),
      };
    }
    if (current.status === "expired") {
      return { approved: false, reason: APPROVAL_REFUSAL_REASON.timeout };
    }
    if (Date.now() - startedAt >= timeoutMs) {
      return { approved: false, reason: APPROVAL_REFUSAL_REASON.timeout };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Fixed refusal texts this service returns. Every refusal site uses these
 * constants, and `isFixedApprovalRefusalReason` accepts exactly them (plus
 * the no-grantor text built for the same request), so a new site cannot
 * drift from the allowlist.
 */
export const APPROVAL_REFUSAL_REASON = {
  sendFailed:
    "Não foi possível entregar o pedido de aprovação no canal de origem. Verifique a disponibilidade do canal e do adaptador de aprovação.",
  correlationFailed: "Falha ao correlacionar pedido de aprovação.",
  timeout: "Timeout — nenhuma resposta em 5 minutos.",
  noSource: "Não há chat de origem para pedir aprovação.",
  callerInvalid: APPROVAL_CALLER_INVALID_REASON,
  grantNotRecorded: "The permission grant result could not be recorded.",
  grantNotApplied: "The permission grant could not be applied.",
} as const;

/**
 * Refusal reasons this service writes from fixed text. Any other reason may
 * carry an exception message or the text a human typed when rejecting, so a
 * caller that shows the reason outside the approval flow keeps only these.
 */
const FIXED_APPROVAL_REFUSAL_REASONS: ReadonlySet<string> = new Set(Object.values(APPROVAL_REFUSAL_REASON));

/** True when `reason` is fixed text this service wrote for this request. */
export function isFixedApprovalRefusalReason(
  reason: string,
  type: ApprovalCardRequestType,
  options?: RequestApprovalOptions,
): boolean {
  return FIXED_APPROVAL_REFUSAL_REASONS.has(reason) || reason === buildNoSlackGrantorReason(type, options);
}

function buildNoSlackGrantorReason(type: ApprovalCardRequestType, options: RequestApprovalOptions | undefined): string {
  const asked =
    options?.permission && options.objectType && options.objectId
      ? formatCanonicalCapability({
          permission: options.permission,
          objectType: options.objectType,
          objectId: options.objectId,
        })
      : "admin:system:*";
  const what = type === "plan" ? "este plano" : type === "spec" ? "esta spec" : asked;
  return `Ninguém neste Slack pode aprovar ${what}: nenhuma pessoa vinculada a um usuário do Slack tem a permissão ${asked}. Nenhum pedido foi enviado. Quem tem essa permissão precisa vincular o próprio usuário do Slack ao seu contato, ou conceder a permissão direto ao agente.`;
}

export async function requestPollAnswer(
  source: ApprovalTarget,
  pollName: string,
  optionLabels: string[],
  options?: { timeoutMs?: number; selectableCount?: number },
): Promise<{ selectedLabels: string[] } | { freeText: string }> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;

  let sendResult: { messageId?: string };
  try {
    sendResult = await approvalServiceDependencies.requestReply<{ messageId?: string }>(
      "ravi.outbound.deliver",
      {
        channel: source.channel,
        accountId: source.accountId,
        to: source.chatId,
        poll: {
          name: pollName,
          values: optionLabels,
          selectableCount: options?.selectableCount ?? 1,
        },
      },
      timeoutMs,
    );
  } catch (err) {
    log.warn("Failed to send poll question", { error: err });
    return { freeText: err instanceof Error ? err.message : String(err) };
  }

  if (!sendResult.messageId) {
    log.warn("Poll request returned without messageId");
    return { freeText: "Failed to send poll." };
  }

  log.info("Poll sent, waiting for vote or reply", { messageId: sendResult.messageId, optionLabels });
  return waitForPollAnswer(sendResult.messageId, timeoutMs);
}

/**
 * Channels whose quote-replies reach the daemon as `ravi.inbound.reply` with
 * the quoted message id and the platform's sender id (the Omni channels).
 * Slack is not one: its person-bound questions use a private modal.
 */
export const PERSON_ANSWER_REPLY_CHANNELS: ReadonlySet<string> = new Set(["whatsapp", "telegram", "discord"]);

const MAX_PERSON_ANSWER_OPTIONS = 12;
/** The longest choice label `requestPersonAnswer` sends; a longer one is `invalid_request`. */
export const MAX_PERSON_ANSWER_OPTION_LENGTH = 100;
/** The longest question `requestPersonAnswer` sends; a longer one is `invalid_request`. */
export const MAX_PERSON_ANSWER_QUESTION_LENGTH = 4_000;

export type PersonAnswerKind = "poll" | "reply";

export interface PersonAnswerRequest {
  /** The person's own direct chat (see `resolvePersonDirectChatTarget`). */
  readonly target: ApprovalTarget;
  /** The only person whose answer counts. */
  readonly expectedActor: { readonly contactId: string };
  /** `poll`: pick one of `options`. `reply`: free text by quote-reply. */
  readonly kind: PersonAnswerKind;
  /** The question, as the person reads it. */
  readonly text: string;
  /** The choices of a `poll`: 2 to 12 distinct labels. */
  readonly options?: readonly string[];
  readonly timeoutMs?: number;
  /**
   * The caller stopped waiting: the question closes at once (`timeout`, reason
   * `aborted`), so a reply that comes later is an ordinary message.
   */
  readonly signal?: AbortSignal;
}

export type PersonAnswerValue =
  | { readonly kind: "choice"; readonly label: string }
  | { readonly kind: "text"; readonly text: string };

export type PersonAnswerSendFailure = "invalid_request" | "unsupported_channel" | "delivery_failed" | "no_message_id";
export type PersonAnswerWrongActor = "actor_not_found" | "actor_not_allowed" | "target_not_actor_dm";

export type PersonAnswerResult =
  | {
      readonly status: "answered";
      readonly messageId: string;
      readonly contactId: string;
      readonly answer: PersonAnswerValue;
      /** Answers from anyone else, ignored before this one. */
      readonly ignoredAnswers: number;
    }
  | {
      readonly status: "timeout";
      readonly messageId: string;
      /**
       * `listener_failed`: the inbound stream ended in an error, so no answer could arrive.
       * `aborted`: the caller stopped waiting (`signal`).
       */
      readonly reason: "expired" | "listener_failed" | "aborted";
      readonly ignoredAnswers: number;
    }
  | { readonly status: "send_failed"; readonly reason: PersonAnswerSendFailure }
  | { readonly status: "wrong_actor"; readonly reason: PersonAnswerWrongActor };

interface OpenPersonQuestion {
  readonly messageId: string;
  readonly target: ApprovalTarget;
  readonly contactId: string;
}

/**
 * The questions `requestPersonAnswer` sent and still waits on. In this process
 * only: the daemon asks, and its inbound consumer reads this before it turns a
 * quote-reply into a prompt. An entry lives exactly as long as its wait. A set
 * of entries, not a map by message id: an id is unique per chat on some
 * platforms, not per account.
 */
const openPersonQuestions = new Set<OpenPersonQuestion>();

/**
 * Whether a `ravi.inbound.reply` event can be about a person-bound question at all: those are asked
 * only in a direct chat without a thread, and a message id is not unique across chats on every
 * platform. The consumer marks a reply written in a group or in a thread; an event without the marks
 * is read as a direct chat.
 */
function replyIsInDirectChat(data: Record<string, unknown>): boolean {
  return data.isGroup !== true && !stringField(data, "threadId");
}

/** Whether a `ravi.inbound.reply` event comes from the person asked, through the account they were asked on. */
function replyIsFromPerson(target: ApprovalTarget, contactId: string, data: Record<string, unknown>): boolean {
  const eventAccountId = stringField(data, "accountId");
  return (
    (!eventAccountId || eventAccountId === target.accountId) &&
    senderIsPerson(target, contactId, senderForms(data.senderId, data.senderJid), stringField(data, "instanceId"))
  );
}

/**
 * Whether a quote-reply, as the inbound consumer announces it on
 * `ravi.inbound.reply`, is the answer to a question `requestPersonAnswer`
 * still waits on: it quotes that question, has text, was written in a direct
 * chat, and comes from the person asked through the account they were asked on. This is the waiter's own test,
 * so the consumer records the message without a turn exactly when the waiter
 * takes it as the answer. Anyone else's reply, and a reply to a question that
 * was answered or timed out, is an ordinary message. Never throws: a reply
 * that cannot be judged is an ordinary message too.
 */
export function answersOpenPersonQuestion(reply: Record<string, unknown>): boolean {
  if (openPersonQuestions.size === 0) return false;
  const targetMessageId = stringField(reply, "targetMessageId");
  if (!targetMessageId || !stringField(reply, "text") || !replyIsInDirectChat(reply)) return false;
  try {
    for (const open of openPersonQuestions) {
      if (open.messageId === targetMessageId && replyIsFromPerson(open.target, open.contactId, reply)) return true;
    }
  } catch (error) {
    // The waiter judges the reply on its own; here an unreadable sender only means an ordinary message.
    log.warn("Could not tell whether a reply answers an open person-bound question", {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
  return false;
}

/**
 * Ask one person one question in their direct chat and wait for their answer.
 *
 * Person-bound: only a quote-reply (or, on a channel listed in
 * `attributedPollVoteChannels`, a poll vote) whose platform sender resolves to
 * `expectedActor` answers it; anyone else's answer is ignored and counted. The
 * target must be that person's own direct chat, checked before anything is
 * sent (`wrong_actor` otherwise). A failure to send is `send_failed`, never an
 * answer. Nothing here logs the question or the answer. While it waits, the
 * question is open for `answersOpenPersonQuestion`.
 */
export async function requestPersonAnswer(request: PersonAnswerRequest): Promise<PersonAnswerResult> {
  const timeoutMs = request.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  const target = request.target;
  const channel = target?.channel?.trim().toLowerCase() ?? "";
  const contactId = request.expectedActor?.contactId?.trim() ?? "";
  const question = typeof request.text === "string" ? request.text.trim() : "";
  const options = normalizePersonAnswerOptions(request);
  if (
    !question ||
    question.length > MAX_PERSON_ANSWER_QUESTION_LENGTH ||
    !target?.accountId?.trim() ||
    !target.chatId?.trim() ||
    !contactId ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs <= 0 ||
    options === null
  ) {
    return { status: "send_failed", reason: "invalid_request" };
  }

  const contact = getContactById(contactId);
  if (!contact?.id) return { status: "wrong_actor", reason: "actor_not_found" };
  if (contact.id !== contactId) return { status: "wrong_actor", reason: "actor_not_found" };
  if (contact.status === "blocked") return { status: "wrong_actor", reason: "actor_not_allowed" };
  if (!PERSON_ANSWER_REPLY_CHANNELS.has(channel)) return { status: "send_failed", reason: "unsupported_channel" };
  if (target.threadId || !targetIsPersonDirectChat({ ...target, channel }, contactId)) {
    return { status: "wrong_actor", reason: "target_not_actor_dm" };
  }

  const nativePoll =
    request.kind === "poll" &&
    approvalServiceDependencies.attributedPollVoteChannels.has(channel) &&
    options.length > 0;
  const payload: Record<string, unknown> = {
    channel,
    accountId: target.accountId,
    to: target.chatId,
    ...(nativePoll
      ? { poll: { name: question, values: [...options], selectableCount: 1 } }
      : { text: buildPersonQuestionText(question, request.kind === "poll" ? options : []) }),
  };

  let sendResult: { messageId?: unknown };
  try {
    sendResult = await approvalServiceDependencies.requestReply<{ messageId?: unknown }>(
      "ravi.outbound.deliver",
      payload,
      Math.min(timeoutMs, DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS),
    );
  } catch (error) {
    log.warn("Failed to send a person-bound question", {
      channel,
      errorName: error instanceof Error ? error.name : typeof error,
    });
    return { status: "send_failed", reason: "delivery_failed" };
  }
  const messageId = typeof sendResult?.messageId === "string" ? sendResult.messageId.trim() : "";
  if (!messageId) {
    log.warn("Person-bound question returned without messageId", { channel });
    return { status: "send_failed", reason: "no_message_id" };
  }

  log.info("Person-bound question sent, waiting for that person", {
    messageId,
    channel,
    kind: request.kind,
    nativePoll,
  });
  const open: OpenPersonQuestion = { messageId, target: { ...target, channel }, contactId };
  openPersonQuestions.add(open);
  try {
    return await waitForPersonAnswer({
      messageId,
      target: open.target,
      contactId,
      options: request.kind === "poll" ? options : [],
      nativePoll,
      timeoutMs,
      ...(request.signal ? { signal: request.signal } : {}),
    });
  } finally {
    openPersonQuestions.delete(open);
  }
}

function normalizePersonAnswerOptions(request: PersonAnswerRequest): string[] | null {
  if (request.kind === "reply") return request.options === undefined || request.options.length === 0 ? [] : null;
  if (request.kind !== "poll" || !Array.isArray(request.options)) return null;
  const labels: string[] = [];
  for (const option of request.options) {
    const label = typeof option === "string" ? option.replace(/\s+/g, " ").trim() : "";
    if (!label || label.length > MAX_PERSON_ANSWER_OPTION_LENGTH) return null;
    if (labels.some((existing) => existing.toLowerCase() === label.toLowerCase())) return null;
    labels.push(label);
  }
  return labels.length >= 2 && labels.length <= MAX_PERSON_ANSWER_OPTIONS ? labels : null;
}

function buildPersonQuestionText(question: string, options: readonly string[]): string {
  if (options.length === 0) {
    return `${question}\n\n_Responda citando esta mensagem._`;
  }
  const lines = options.map((label, index) => `${index + 1}. ${label}`);
  return `${question}\n\n${lines.join("\n")}\n\n_Responda citando esta mensagem, com o número ou o texto da opção._`;
}

/**
 * The option a quoted reply names: its exact label (any case), or else its
 * number. A label is read first, so with options "5", "10" and "1" the reply
 * "1" names the option "1", never the first one.
 */
function matchPersonAnswerOption(text: string, options: readonly string[]): string | null {
  const normalized = text.replace(/\s+/g, " ").trim();
  const lowered = normalized.toLowerCase();
  const exact = options.find((label) => label.toLowerCase() === lowered);
  if (exact !== undefined) return exact;
  if (/^\d{1,2}$/.test(normalized)) {
    const index = Number.parseInt(normalized, 10) - 1;
    return options[index] ?? null;
  }
  return null;
}

/** A platform sender as the inbound consumer gives it: bare id, plus the namespaced LID form. */
function senderForms(senderId: unknown, rawJid: unknown): { senderId: string; senderAliases: string[] } | null {
  const raw = typeof rawJid === "string" ? rawJid.trim() : "";
  const lid = /^(\d+)@lid$/i.exec(raw);
  const bare = typeof senderId === "string" && senderId.trim() ? senderId.trim() : raw.replace(/@.*$/, "");
  if (!bare) return null;
  return { senderId: bare, senderAliases: lid ? [`lid:${lid[1]}`] : [] };
}

function senderIsPerson(
  target: ApprovalTarget,
  contactId: string,
  forms: { senderId: string; senderAliases: string[] } | null,
  eventInstanceId: string | undefined,
): boolean {
  if (!forms) return false;
  const owner = resolveVerifiedSenderOwner({
    channel: target.channel,
    senderId: forms.senderId,
    ...(forms.senderAliases.length ? { senderAliases: forms.senderAliases } : {}),
    instanceId: eventInstanceId ?? target.instanceId ?? target.accountId,
    accountId: target.accountId,
  });
  return owner?.ownerType === "contact" && owner.ownerId === contactId;
}

async function waitForPersonAnswer(input: {
  messageId: string;
  target: ApprovalTarget;
  contactId: string;
  options: readonly string[];
  nativePoll: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<PersonAnswerResult> {
  const { messageId, target, contactId, options, nativePoll, timeoutMs, signal } = input;
  const stream = nativePoll
    ? approvalServiceDependencies.nats.subscribe("ravi.inbound.reply", "ravi.inbound.pollVote")
    : approvalServiceDependencies.nats.subscribe("ravi.inbound.reply");
  let ignoredAnswers = 0;

  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => finish({ status: "timeout", messageId, reason: "aborted", ignoredAnswers });
    const finish = (result: PersonAnswerResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      stream.return?.(undefined);
      resolve(result);
    };
    const timer = setTimeout(() => {
      log.warn("Person-bound question timed out", { messageId, ignoredAnswers });
      finish({ status: "timeout", messageId, reason: "expired", ignoredAnswers });
    }, timeoutMs);
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });

    const answered = (answer: PersonAnswerValue) =>
      finish({ status: "answered", messageId, contactId, answer, ignoredAnswers });

    (async () => {
      try {
        for await (const event of stream) {
          if (settled) return;
          const data = (event.data ?? {}) as Record<string, unknown>;
          if (event.topic === "ravi.inbound.reply") {
            if (stringField(data, "targetMessageId") !== messageId) continue;
            // Another chat's message that happens to carry the same id is not about this question.
            if (!replyIsInDirectChat(data)) continue;
            if (!replyIsFromPerson(target, contactId, data)) {
              ignoredAnswers += 1;
              log.info("Ignoring an answer from someone else", { messageId });
              continue;
            }
            const text = typeof data.text === "string" ? data.text.trim() : "";
            if (!text) continue;
            const label = options.length > 0 ? matchPersonAnswerOption(text, options) : null;
            answered(label ? { kind: "choice", label } : { kind: "text", text });
            return;
          }

          if (!nativePoll || event.topic !== "ravi.inbound.pollVote") continue;
          if (stringField(data, "pollMessageId") !== messageId) continue;
          const votes = Array.isArray(data.votes) ? data.votes : [];
          const chosen = new Set<string>();
          let othersVoted = false;
          for (const vote of votes) {
            if (!vote || typeof vote !== "object") continue;
            const name = typeof (vote as { name?: unknown }).name === "string" ? (vote as { name: string }).name : "";
            const voters = (vote as { voters?: unknown }).voters;
            if (!Array.isArray(voters)) continue;
            for (const voter of voters) {
              const forms = senderForms(undefined, voter);
              if (senderIsPerson(target, contactId, forms, undefined)) {
                const label = options.find((option) => option === name.trim());
                if (label) chosen.add(label);
              } else if (forms) {
                othersVoted = true;
              }
            }
          }
          if (chosen.size === 1) {
            answered({ kind: "choice", label: [...chosen][0] as string });
            return;
          }
          if (othersVoted && chosen.size === 0) {
            ignoredAnswers += 1;
            log.info("Ignoring a poll vote from someone else", { messageId });
          }
        }
      } catch (error) {
        log.warn("Person-bound answer listener failed", {
          messageId,
          errorName: error instanceof Error ? error.name : typeof error,
        });
        finish({ status: "timeout", messageId, reason: "listener_failed", ignoredAnswers });
      }
    })();
  });
}

export async function requestCascadingApproval(
  opts: CascadingApprovalOptions,
): Promise<{ approved: boolean; reason?: string; isDelegated: boolean }> {
  const targetSource = opts.resolvedSource ?? opts.approvalSource;
  if (!targetSource?.channel || !targetSource.chatId) {
    if (opts.autoApproveWithoutSource !== false) {
      log.info(`${opts.type} auto-approved (no source available)`, { sessionName: opts.sessionName });
      return { approved: true, isDelegated: false };
    }
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.noSource, isDelegated: false };
  }

  const isDelegated = !opts.resolvedSource && !!opts.approvalSource;
  opts.beforeExternalApproval?.();
  log.info(`${opts.type} approval requested`, { sessionName: opts.sessionName, isDelegated });

  approvalServiceDependencies.nats
    .emit("ravi.approval.request", {
      type: opts.type,
      sessionName: opts.sessionName,
      agentId: opts.agentId,
      delegated: isDelegated,
      channel: targetSource.channel,
      chatId: targetSource.chatId,
      timestamp: Date.now(),
      ...(opts.eventData ?? {}),
    })
    .catch(() => {});

  const result = await requestApproval(targetSource, opts.text, {
    timeoutMs: opts.timeoutMs,
    callerContextId: opts.callerContextId,
    type: opts.type,
    sessionName: opts.sessionName,
    agentId: opts.agentId,
    delegated: isDelegated,
    permission: stringField(opts.eventData, "permission"),
    objectType: stringField(opts.eventData, "objectType"),
    objectId: stringField(opts.eventData, "objectId"),
    ...(opts.grant ? { grant: opts.grant } : {}),
    ...(opts.requesterUserId ? { requesterUserId: opts.requesterUserId } : {}),
  });

  await emitApprovalResponseOnce({
    type: opts.type,
    sessionName: opts.sessionName,
    agentId: opts.agentId,
    approved: result.approved,
    reason: result.reason,
    ...(result.messageId ? { messageId: result.messageId } : {}),
    ...(opts.eventData ?? {}),
  }).catch(() => {});

  return { ...result, isDelegated };
}

export async function authorizeRuntimeContext(opts: ContextAuthorizationOptions): Promise<ContextAuthorizationResult> {
  const { context, permission, objectType, objectId } = opts;

  if (!isRuntimeContextLive(context)) {
    const reason = `Permission denied: runtime context ${context.contextId} is revoked or expired`;
    return denyRuntimeContext(opts, reason, "runtime_context_not_live");
  }

  if (context.metadata?.bridgeTurnId !== undefined) return authorizeBridgeAction(opts);

  if (isChatOnlyAgent(context.agentId) && isToolOrExecCapability({ permission, objectType })) {
    const reason = `Permission denied: agent:${context.agentId ?? "unknown"} is chat-only and cannot use ${permission} ${objectType}:${objectId}`;
    return denyRuntimeContext(opts, reason, "runtime_chat_only_ceiling");
  }

  // A half-asked capability (an empty permission, object type or object id) is refused here, before anyone is asked: a card for
  // "use tool ''" would be a prompt about nothing, and approving it would store a capability with no object. The old matcher
  // let a holder of a wildcard inherit it; nobody does now.
  if (!isCompleteCandidate({ permission, objectType, objectId })) {
    const reason = `Permission denied: the capability asked is incomplete (${permission || "?"} ${objectType || "?"}:${objectId || "?"}); an empty permission, object type or object id is never granted and nobody was asked.`;
    return denyRuntimeContext(opts, reason, "runtime_capability_incomplete");
  }

  // Whether the turn already holds what it asks is asked of the permission source. A source that cannot answer is neither
  // "holds" nor "does not hold": the turn is refused with the cause and NOBODY is asked (a prompt for every tool during an
  // outage would be a storm of cards, and a person could grant what the source could not decide).
  let held: boolean;
  try {
    held = askResourceSource({ kind: "context", context }, permission, objectType, [objectId]);
  } catch (error) {
    if (!(error instanceof PermissionSourceError)) throw error;
    const reason = `Permission denied: the permission source could not answer (${error.code}: ${error.message}), so nothing was decided and nobody was asked. Retry; if it keeps failing, run \`ravi doctor\`.`;
    return denyRuntimeContext(opts, reason, "runtime_authority_unavailable");
  }
  if (held) {
    return { allowed: true, approved: false, inherited: true, context };
  }

  // An actor that reached the agent from an external surface without resolving to
  // a contact must not escalate: the approval card would go back to that same
  // surface, so the unidentified actor could approve its own request. The CLI and
  // gateway already fail closed for this actor; the tool path does the same.
  if (isUnresolvedExternalActor(context)) {
    const reason = `Permission denied: the actor of this turn is not identified (no linked contact), so ${permission} ${objectType}:${objectId} cannot be requested for approval. Link the actor's identity first.`;
    return denyRuntimeContext(opts, reason, "runtime_actor_unresolved");
  }

  const resolvedSource = toApprovalTarget(runtimeCommandSource(context));
  const approvalSource = resolvedSource ? undefined : toApprovalTarget(approvalOrigin(context));

  // An approval that is not routed privately to grantors is posted into the turn's own
  // conversation. In a direct chat the only person there is the one who asked: when that
  // person cannot grant what is asked, nobody who sees the prompt can decide it, and it
  // would ask the requester to approve their own missing permission. Fail closed instead.
  if (
    resolvedSource &&
    !isSlackChannel(resolvedSource.channel) &&
    directChatRequesterCannotGrant(context, { permission, objectType, objectId })
  ) {
    return denyRuntimeContext(
      opts,
      buildNoApproverInDirectChatReason({ permission, objectType, objectId }),
      "runtime_requester_cannot_grant",
    );
  }

  const text = buildPermissionRequestText(permission, objectType, objectId, context);
  const grant = buildRuntimePermissionGrant(context, { permission, objectType, objectId });
  const result = await requestCascadingApproval({
    resolvedSource,
    approvalSource,
    // The card is bound to this turn: revoking or expiring the caller cancels it.
    callerContextId: context.contextId,
    type: "permission",
    sessionName: context.sessionName ?? context.contextId,
    agentId: context.agentId ?? "unknown",
    text,
    timeoutMs: opts.timeoutMs,
    autoApproveWithoutSource: false,
    beforeExternalApproval: opts.beforeExternalApproval,
    ...(grant ? { grant } : {}),
    ...(grant ? requesterUserIdFor(grant, resolvedSource ?? approvalSource) : {}),
    eventData: {
      ...(opts.eventData ?? {}),
      contextId: context.contextId,
      permission,
      objectType,
      objectId,
    },
  });

  if (!result.approved) {
    const reason =
      result.reason ??
      `Permission denied: agent:${context.agentId ?? "unknown"} requires ${permission} on ${objectType}:${objectId}`;
    return denyRuntimeContext(opts, reason, "runtime_context_permission_denied");
  }

  const updated = dbUpdateContextCapabilities(
    context.contextId,
    dedupeCapabilities([...context.capabilities, { permission, objectType, objectId, source: "approval" }]),
  );
  applyContextSnapshot(context, updated);

  return {
    allowed: true,
    approved: true,
    inherited: false,
    reason: result.reason,
    context,
  };
}

function isUnresolvedExternalActor(context: ContextRecord): boolean {
  return context.metadata?.actorResolution === "missing_contact";
}

function parseRuntimePrincipal(value: unknown): { type: string; id: string } | null {
  if (typeof value !== "string") return null;
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) return null;
  return { type: value.slice(0, separator), id: value.slice(separator + 1) };
}

/**
 * True when the turn's actor is a contact talking to the agent in a direct chat and that
 * contact does not hold the requested capability. Only the actor can answer a prompt posted
 * into a direct chat, so such a prompt could never reach anyone allowed to decide it.
 * Channel-neutral: it reads the actor and surface principals and the chat type the core
 * already records for every conversation.
 */
function directChatRequesterCannotGrant(
  context: ContextRecord,
  capability: { permission: string; objectType: string; objectId: string },
): boolean {
  const actor = parseRuntimePrincipal(context.metadata?.actorPrincipal);
  const surface = parseRuntimePrincipal(context.metadata?.surfacePrincipal);
  if (actor?.type !== "contact" || surface?.type !== "chat") return false;
  if (dbGetChat(surface.id)?.chatType !== "dm") return false;
  const capabilities = materializeSubjectCapabilities("contact", actor.id);
  // A half-asked capability is held by nobody, so nobody who sees the prompt could decide it either: refuse.
  return !(isCompleteCandidate(capability) && askSnapshotSource(capabilities, [capability]));
}

export function buildNoApproverInDirectChatReason(capability: {
  permission: string;
  objectType: string;
  objectId: string;
}): string {
  const asked = formatCanonicalCapability(capability);
  return `Ninguém nesta conversa pode aprovar ${asked}: o pedido apareceria só para quem pediu, que não tem essa permissão. Nenhum pedido foi enviado. Quem administra o Ravi pode ver o plano de menor privilégio para essa negativa com ravi permissions resolve <id-da-negativa>.`;
}

/**
 * What a Slack denial card may offer for this turn. Only a Slack turn with a
 * canonical chat and a resolvable subject gets grant metadata; every other
 * case keeps today's one-shot approval card.
 */
function buildRuntimePermissionGrant(
  context: ContextRecord,
  capability: { permission: string; objectType: string; objectId: string },
): PermissionGrantMetadata | null {
  const source = runtimeCommandSource(context);
  if (!source || !isSlackChannel(source.channel)) return null;
  const instanceId = source.instanceId ?? source.accountId;
  try {
    const adminUserIds = listSlackApprovalGrantorUserIds({
      instanceId,
      permission: "admin",
      objectType: "system",
      objectId: "*",
    });
    const denialId = latestOpenDenialId(context, capability);
    return buildPermissionGrantMetadata({
      context,
      capability,
      adminUserIds,
      ...(typeof denialId === "number" ? { denialId } : {}),
    });
  } catch (error) {
    log.warn("Could not build permission grant metadata", {
      contextId: context.contextId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function latestOpenDenialId(
  context: ContextRecord,
  capability: { permission: string; objectType: string; objectId: string },
): number | undefined {
  const agentId = context.agentId;
  if (!agentId) return undefined;
  const provenance = buildAuditContextProvenance({ context });
  const scope = {
    chatId: provenance?.source?.chatId ?? context.source?.chatId ?? undefined,
    contactId: contactIdFromPrincipal(provenance?.actorPrincipal),
  };
  const open = listPermissionDenials({ subjectType: "agent", subjectId: agentId, resolved: false });
  for (let index = open.length - 1; index >= 0; index -= 1) {
    const denial = open[index];
    if (
      denial.relation === capability.permission &&
      denial.objectType === capability.objectType &&
      denial.objectId === capability.objectId &&
      denialMatchesScope(denial, scope)
    ) {
      return denial.id;
    }
  }
  return undefined;
}

interface DenialScopeFilter {
  readonly chatId?: string;
  readonly contactId?: string;
}

/**
 * A denial is only attributable to a scope when its provenance says so. A
 * denial with no provenance is kept: it cannot be assigned to another chat.
 */
function denialMatchesScope(denial: PermissionDenial, scope: DenialScopeFilter): boolean {
  const context = denialProvenanceContext(denial);
  const denialChatId = stringValue(nestedValue(context, "source", "chatId"));
  if (scope.chatId && denialChatId && denialChatId !== scope.chatId) return false;
  const denialContactId = contactIdFromPrincipal(stringValue(context?.actorPrincipal));
  if (scope.contactId && denialContactId && denialContactId !== scope.contactId) return false;
  return true;
}

/**
 * Which open denials a grant may close. A chat grant only covers its own chat;
 * a contact or chat-tag grant covers the requester's denials; an agent-only
 * grant stays agent-wide.
 */
function denialScopeSelector(
  grant: PermissionGrantMetadata,
  request: ApprovalRequestRecord,
  scope: PermissionGrantScopeValue | null,
): DenialScopeFilter {
  if (!scope) return {};
  if (scope === "chat") {
    const chatId = request.chatId?.trim();
    return chatId ? { chatId } : {};
  }
  const contactId = grant.targets.contactId;
  return contactId ? { contactId } : {};
}

function denialProvenanceContext(denial: PermissionDenial): Record<string, unknown> | null {
  const context = denial.detail?.context;
  return context && typeof context === "object" && !Array.isArray(context)
    ? (context as Record<string, unknown>)
    : null;
}

function nestedValue(record: Record<string, unknown> | null, ...path: string[]): unknown {
  let current: unknown = record;
  for (const key of path) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function contactIdFromPrincipal(principal: string | undefined): string | undefined {
  const normalized = principal?.trim();
  if (!normalized?.startsWith("contact:")) return undefined;
  const contactId = normalized.slice("contact:".length).trim();
  return contactId.length > 0 ? contactId : undefined;
}

function requesterUserIdFor(
  grant: PermissionGrantMetadata,
  source: ApprovalTarget | undefined,
): { requesterUserId?: string } {
  const contactId = grant.targets.contactId;
  if (!contactId) return {};
  const userId = findSlackUserIdForContact({ contactId, instanceId: source?.instanceId ?? source?.accountId });
  return userId ? { requesterUserId: userId } : {};
}

function denyRuntimeContext(
  opts: ContextAuthorizationOptions,
  reason: string,
  blockType: string,
): ContextAuthorizationResult {
  const { context, permission, objectType, objectId } = opts;

  const provenance = buildAuditContextProvenance({ context });
  recordAndEmitPermissionDenial({
    subjectType: "agent",
    subjectId: context.agentId ?? undefined,
    agentId: context.agentId,
    sessionKey: context.sessionKey,
    sessionName: context.sessionName,
    contextId: context.contextId,
    relation: permission,
    objectType,
    objectId,
    reason,
    detail: provenance ? { context: provenance } : undefined,
    audit: {
      type: permissionDeniedAuditType(objectType),
      agentId: context.agentId ?? "unknown",
      denied: `${objectType}:${objectId}`,
      reason,
      blockType,
      ...(provenance ? { context: provenance } : {}),
    },
  });
  return {
    allowed: false,
    approved: false,
    inherited: false,
    reason,
    context,
  };
}

function permissionDeniedAuditType(objectType: string): string {
  if (objectType === "tool") return "tool";
  if (objectType === "executable") return "executable";
  if (objectType === "session") return "session_scope";
  return "scope";
}

function buildReactionApprovalText(
  type: ApprovalCardRequestType,
  text: string,
  agentId: string | undefined,
  delegated: boolean,
): string {
  const label = type === "plan" ? "Plano pendente" : type === "spec" ? "Spec pendente" : "Permissão solicitada";
  if (delegated) {
    return `📋 *${label}* (de _${agentId ?? "unknown"}_)\n\n${text}\n\n_Reaja com 👍 ou ❤️ pra aprovar, ou responda pra rejeitar._`;
  }
  return `📋 *${label}*\n\n${text}\n\n_Reaja com 👍 ou ❤️ pra aprovar, ou responda pra rejeitar._`;
}

function buildPermissionRequestText(
  permission: string,
  objectType: string,
  objectId: string,
  context: ContextRecord,
): string {
  const sessionLabel = context.sessionName ?? context.sessionKey ?? context.contextId;
  const capability = { permission, objectType, objectId };
  const guidance = buildAuthorizationGuidance({
    capability,
    subject: context.agentId ? { type: "agent", id: context.agentId } : undefined,
    scope: "current-context",
    includeProviderOwnedTags: true,
  });
  return [
    `Sessão: ${sessionLabel}`,
    `Capability: ${formatCanonicalCapability(capability)}`,
    "Escopo: contexto atual",
    "",
    "Autorizar só para este contexto?",
    `Recorrente: ${guidance.preferredPath.message}`,
    `Fallback técnico: ${guidance.rawCapabilityFallback}`,
  ].join("\n");
}

async function waitForApprovalResponse(
  requestId: string,
  timeoutMs: number,
): Promise<{ approved: boolean; reason?: string }> {
  const stream = approvalServiceDependencies.nats.subscribe(
    "ravi.inbound.interaction",
    "ravi.inbound.reaction",
    "ravi.inbound.reply",
  );

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      stream.return?.(undefined);
    };

    const finish = (result: { approved: boolean; reason?: string }) => {
      if (settled) return;
      clearTimeout(timer);
      clearInterval(callerTimer);
      cleanup();
      resolve(result);
    };

    const checkCaller = () => {
      if (settled) return true;
      const current = getApprovalRequest(requestId);
      if (current?.status !== "expired" || current.reason !== APPROVAL_REFUSAL_REASON.callerInvalid) return false;
      void finalizeApprovalMessage(current, "expired").catch((error) => {
        log.warn("Failed to finalize approval after caller ended", { requestId, error });
      });
      finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid });
      return true;
    };
    const callerTimer = getApprovalRequest(requestId)?.callerContextId ? setInterval(checkCaller, 100) : undefined;
    const timer = setTimeout(() => {
      if (checkCaller()) return;
      const now = approvalServiceDependencies.now();
      const expired = expireApprovalRequest(requestId, now);
      if (expired) {
        void finalizeApprovalMessage(expired, "expired").catch((error) => {
          log.warn("Failed to finalize expired Slack approval message", { requestId, error });
        });
      }
      log.warn("Approval timed out", { requestId });
      finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.timeout });
    }, timeoutMs);

    if (checkCaller()) return;
    (async () => {
      try {
        for await (const event of stream) {
          if (checkCaller()) return;
          const evaluation = evaluateApprovalInboundEvent(
            { topic: event.topic, data: event.data as Record<string, unknown> },
            approvalServiceDependencies.now(),
          );
          if (evaluation.kind === "ignore") {
            log.info("Ignoring inbound approval event", {
              requestId,
              topic: event.topic,
              reason: evaluation.reason,
            });
            continue;
          }
          if (evaluation.request.id !== requestId) continue;

          if (evaluation.kind === "scope") {
            setApprovalCardScope({
              requestId,
              userId: evaluation.actorId,
              scope: evaluation.scope,
              now: approvalServiceDependencies.now(),
            });
            await reRenderGrantCard(
              evaluation.request,
              evaluation.actorId,
              evaluation.scope,
              evaluation.responseUrlId,
            ).catch((error) => log.warn("Failed to re-render the grant card scope", { requestId, error }));
            continue;
          }

          const claimed = claimApprovalDecision({
            id: requestId,
            decision: evaluation.decision,
            decidedBy: evaluation.actorId,
            reason: evaluation.reason,
            ...(evaluation.grant ? { grantIntent: evaluation.grant.intent } : {}),
            ...(evaluation.grant?.scope ? { grantScope: evaluation.grant.scope } : {}),
            now: approvalServiceDependencies.now(),
          });
          if (!claimed) {
            log.info("Approval decision lost the single-use claim", { requestId });
            continue;
          }

          const grantOutcome = await applyGrantForDecision(claimed, evaluation).catch((error) => {
            log.warn("Failed to apply a permission grant", { requestId, error });
            return { detail: "grant failed", failed: true };
          });

          const grantFailed =
            claimed.grant && claimed.decision === "approved"
              ? !grantOutcome || grantOutcome.failed === true
              : grantOutcome?.failed === true;
          if (claimed.grant && claimed.decision === "approved") {
            const outcome = grantFailed ? "failed" : "applied";
            if (!recordApprovalGrantOutcome(claimed.id, outcome)) {
              finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.grantNotRecorded });
              return;
            }
          }
          await finalizeApprovalMessage(
            claimed,
            claimed.decision ?? evaluation.decision,
            { actorId: evaluation.actorId, responseUrlId: evaluation.responseUrlId },
            grantOutcome?.detail,
          ).catch((error) => {
            log.warn("Failed to finalize Slack approval message", { requestId, error });
          });
          // A grant click that could not write the grant does not let the
          // blocked call through: the next denial opens a fresh card.
          if (grantFailed) {
            finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.grantNotApplied });
            return;
          }
          finish({
            approved: claimed.decision === "approved",
            ...(claimed.decision === "rejected" ? { reason: claimed.reason ?? evaluation.reason } : {}),
          });
          return;
        }
      } catch (err) {
        finish({ approved: false, reason: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}

/**
 * Apply the grant a click chose, then close the denial ledger row. The click's
 * scope was validated against the stored grant before the claim, so the only
 * thing left here is the durable write and its audit trail.
 */
async function applyGrantForDecision(
  request: ApprovalRequestRecord,
  evaluation: Extract<ApprovalInboundEvaluation, { kind: "decide" }>,
): Promise<{ detail?: string; failed?: boolean } | null> {
  const grant = readPermissionGrantMetadata(request);
  const click = evaluation.grant;
  if (!grant || !click || request.decision !== "approved") return null;

  const scopeRef = click.scope ? resolveGrantScopeRef(click.scope, grant.targets.chatId) : null;
  const scopeLabel = click.scope ?? null;
  const idempotencyKey = `permission-grant:${request.id}:${click.intent}:${scopeLabel ?? "agent"}`;
  const now = approvalServiceDependencies.now();

  let applied: ReturnType<typeof applyPermissionGrant> | null = null;
  let errorText: string | undefined;
  try {
    applied = applyPermissionGrant({
      intent: click.intent,
      scope: scopeRef,
      capability: grant.capability,
      ...(grant.targets.contactId ? { contactId: grant.targets.contactId } : {}),
      ...(grant.targets.agentId ? { agentId: grant.targets.agentId } : {}),
      actor: {
        channel: request.channel,
        ...(request.decidedBy ? { userId: request.decidedBy } : {}),
        ...(grant.targets.contactId ? { contactId: grant.targets.contactId } : {}),
      },
      requestId: request.id,
      ...(typeof grant.denialId === "number" ? { denialId: grant.denialId } : {}),
      idempotencyKey,
      createdBy: "approval.grant-card",
      // The decider is the verified platform user who clicked the card.
      policyActor: {
        actorType: "user",
        actorId: request.decidedBy ?? null,
        evidence: { via: "approval.grant-card", channel: request.channel, requestId: request.id },
      },
      now,
    });
  } catch (error) {
    errorText = error instanceof Error ? error.message : String(error);
    log.warn("Permission grant could not be applied", { requestId: request.id, error: errorText });
  }

  let resolvedDenials = 0;
  if (applied) {
    const denialSubjectId = grant.targets.agentId ?? request.agentId;
    const denialScope = denialScopeSelector(grant, request, click.scope);
    resolvedDenials = resolvePermissionDenials({
      relation: grant.capability.permission,
      objectType: grant.capability.objectType,
      objectId: grant.capability.objectId,
      ...(denialSubjectId ? { subjectType: "agent", subjectId: denialSubjectId } : {}),
      ...denialScope,
      now,
    });
  }

  emitPermissionGrantAudit({
    agentId: request.agentId ?? grant.targets.agentId ?? "unknown",
    requestId: request.id,
    ...(typeof grant.denialId === "number" ? { denialId: grant.denialId } : {}),
    capability: formatCanonicalCapability(grant.capability),
    intent: click.intent,
    scope: scopeLabel ?? "agent",
    clicker: {
      channel: request.channel,
      userId: request.decidedBy,
      ...(evaluation.actorId ? { actorId: evaluation.actorId } : {}),
    },
    profile: applied?.profile ?? null,
    capabilities: applied?.capabilities.map(formatCanonicalCapability) ?? [],
    agentCeiling: {
      agentId: grant.targets.agentId ?? null,
      changed: applied?.operations.some((op) => op.kind === "agent-ceiling" && op.status === "applied") ?? false,
    },
    changed: applied?.changed ?? false,
    replay: applied?.replay ?? false,
    applied: Boolean(applied),
    resolvedDenials,
    operations: applied?.operations ?? [],
    ...(errorText ? { error: errorText } : {}),
    timestamp: new Date(now).toISOString(),
  });

  if (!applied) return { detail: "grant failed", failed: true };
  const target = scopeLabel ? ` in ${describeGrantScope(scopeLabel)}` : " (agent ceiling)";
  return {
    detail:
      click.intent === "full-access"
        ? `Full access${target}`
        : `Granted ${formatCanonicalCapability(grant.capability)}${target}`,
  };
}

/** Re-render one person's private card after they picked a scope. */
async function reRenderGrantCard(
  request: ApprovalRequestRecord,
  actorId: string,
  scope: PermissionGrantScopeValue,
  responseUrlId: string | undefined,
): Promise<void> {
  const grant = readPermissionGrantMetadata(request);
  if (!grant || !responseUrlId) return;
  const requesterUserId = grant.targets.contactId
    ? findSlackUserIdForContact({
        contactId: grant.targets.contactId,
        instanceId: request.instanceId ?? request.accountId,
      })
    : null;
  const payload = buildSlackPermissionGrantMessage({
    requestId: request.id,
    ...(requesterUserId ? { requesterUserId } : {}),
    capabilityText: formatCanonicalCapability(grant.capability),
    ...(grant.reason ? { reason: grant.reason } : {}),
    ...(request.agentId ? { agentId: request.agentId } : {}),
    ...(request.sessionName ? { sessionName: request.sessionName } : {}),
    adminUserIds: grant.adminUserIds,
    allowed: grant.allowed,
    scopes: grant.scopes,
    selectedScope: scope,
  });
  log.info("Re-rendering the grant card scope", { requestId: request.id, actorId, scope });
  await approvalServiceDependencies.respondSlackInteraction({
    responseUrlId,
    payload: { replace_original: true, text: payload.text, blocks: payload.blocks },
  });
}

function compactReason(value: string | undefined): string | undefined {
  const compact = value?.replace(/\s+/g, " ").trim();
  if (!compact) return undefined;
  return compact.length > 300 ? `${compact.slice(0, 297)}...` : compact;
}

/**
 * Takes the buttons away once a request is settled. Private cards: the clicker's
 * own card is replaced through its `response_url`, DM cards are edited in place.
 * Other people's ephemeral cards cannot be edited by the app; a later click on
 * one is answered privately with the outcome (see slack-click-feedback).
 */
async function finalizeApprovalMessage(
  request: ApprovalRequestRecord,
  outcome: "approved" | "rejected" | "expired",
  clicker?: { readonly actorId?: string; readonly responseUrlId?: string },
  detail?: string,
): Promise<void> {
  if (!request.messageId) return;
  if (!isSlackChannel(request.channel)) {
    if (request.callerContextId && outcome === "expired") {
      await approvalServiceDependencies.requestReply(
        "ravi.outbound.approval.finalize",
        { requestId: request.id, messageId: request.messageId },
        DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS,
      );
    }
    return;
  }
  const message = buildSlackApprovalFinalMessage({
    type: request.type,
    outcome,
    reason: request.reason ?? undefined,
    decidedBy: outcome === "expired" ? undefined : (request.decidedBy ?? undefined),
    ...(outcome === "approved" && detail ? { detail } : {}),
  });
  const deliveries = listApprovalDeliveries(request.id);
  if (deliveries.length === 0) {
    await approvalServiceDependencies.finalizeSlackApproval({
      requestId: request.id,
      accountId: request.accountId,
      chatId: request.chatId,
      messageId: request.messageId,
      text: message.text,
      blocks: message.blocks,
    });
    return;
  }

  const clickerId = clicker?.actorId?.toUpperCase();
  const updates: Array<Promise<void>> = [];
  for (const delivery of deliveries) {
    if (delivery.kind === "dm") {
      updates.push(
        approvalServiceDependencies.finalizeSlackApproval({
          requestId: request.id,
          accountId: request.accountId,
          chatId: delivery.chatId,
          messageId: delivery.messageId,
          text: message.text,
          blocks: message.blocks,
        }),
      );
      continue;
    }
    if (clicker?.responseUrlId && clickerId && delivery.userId.toUpperCase() === clickerId) {
      updates.push(
        approvalServiceDependencies.respondSlackInteraction({
          responseUrlId: clicker.responseUrlId,
          payload: { replace_original: true, text: message.text, blocks: message.blocks },
        }),
      );
    }
  }
  const results = await Promise.allSettled(updates);
  for (const result of results) {
    if (result.status === "rejected") {
      log.warn("Failed to update a private Slack approval card", { requestId: request.id, error: result.reason });
    }
  }
}

/** Host delivery boundary: the request and its persisted delivery own all output. */
export async function finalizeStoredSlackApprovalDelivery(input: {
  requestId: string;
  messageId: string;
}): Promise<void> {
  const request = getApprovalRequest(input.requestId);
  if (!request || request.type === "elicitation" || !isSlackChannel(request.channel) || request.status === "pending") {
    throw new Error("Slack approval is not ready for finalization.");
  }
  const outcome = request.status === "expired" ? "expired" : request.decision;
  if (!outcome) throw new Error("Slack approval has no final decision.");
  const deliveries = listApprovalDeliveries(request.id);
  const matching = deliveries.filter((delivery) => delivery.kind === "dm" && delivery.messageId === input.messageId);
  const chatId =
    deliveries.length > 0
      ? matching.length === 1
        ? matching[0].chatId
        : undefined
      : request.messageId === input.messageId
        ? request.chatId
        : undefined;
  if (!chatId) throw new Error("Slack approval delivery was not found.");
  let detail: string | undefined;
  const grant = readPermissionGrantMetadata(request);
  if (outcome === "approved" && grant) {
    if (!request.grantOutcome) throw new Error("Slack approval grant result is not ready.");
    if (request.grantOutcome === "failed") {
      detail = "grant failed";
    } else {
      const scope = request.grantScope as PermissionGrantScopeValue | undefined;
      const target = scope ? ` in ${describeGrantScope(scope)}` : " (agent ceiling)";
      detail =
        request.grantIntent === "full-access"
          ? `Full access${target}`
          : `Granted ${formatCanonicalCapability(grant.capability)}${target}`;
    }
  }
  const message = buildSlackApprovalFinalMessage({
    type: request.type,
    outcome,
    reason: request.reason ?? undefined,
    decidedBy: outcome === "expired" ? undefined : (request.decidedBy ?? undefined),
    ...(detail ? { detail } : {}),
  });
  await updateSlackText(
    {
      accountId: request.accountId,
      chatId,
      messageId: input.messageId,
      text: message.text,
      blocks: message.blocks,
    },
    { authority: { kind: "internal-service", service: "approval-delivery" } },
  );
}

async function waitForPollAnswer(
  messageId: string,
  timeoutMs: number,
): Promise<{ selectedLabels: string[] } | { freeText: string }> {
  const stream = approvalServiceDependencies.nats.subscribe("ravi.inbound.reply", "ravi.inbound.pollVote");

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      stream.return?.(undefined);
    };

    const timer = setTimeout(() => {
      cleanup();
      log.warn("Poll answer timed out", { messageId });
      resolve({ freeText: "Timeout — nenhuma resposta." });
    }, timeoutMs);

    (async () => {
      try {
        for await (const event of stream) {
          if (event.topic === "ravi.inbound.reply") {
            const data = event.data as { targetMessageId?: string; text?: string };
            if (data.targetMessageId !== messageId) continue;
            clearTimeout(timer);
            cleanup();
            resolve({ freeText: data.text ?? "" });
            return;
          }

          const data = event.data as { pollMessageId?: string; votes?: Array<{ name: string; voters: string[] }> };
          if (data.pollMessageId !== messageId) continue;
          const selected = (data.votes ?? []).filter((vote) => vote.voters.length > 0).map((vote) => vote.name);
          if (selected.length === 0) continue;
          clearTimeout(timer);
          cleanup();
          resolve({ selectedLabels: selected });
          return;
        }
      } catch (err) {
        clearTimeout(timer);
        cleanup();
        resolve({ freeText: err instanceof Error ? err.message : String(err) });
      }
    })();
  });
}

function toApprovalTarget(source: ContextRecord["source"]): ApprovalTarget | undefined {
  if (!source) return undefined;
  return {
    channel: source.channel,
    accountId: source.accountId,
    chatId: source.chatId,
    ...(source.threadId ? { threadId: source.threadId } : {}),
  };
}

function dedupeCapabilities(capabilities: ContextCapability[]): ContextCapability[] {
  const seen = new Set<string>();
  const result: ContextCapability[] = [];
  for (const capability of capabilities) {
    const key = `${capability.permission}:${capability.objectType}:${capability.objectId}:${capability.source ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(capability);
  }
  return result;
}

function applyContextSnapshot(target: ContextRecord, updated: ContextRecord): void {
  target.capabilities = updated.capabilities;
  target.lastUsedAt = updated.lastUsedAt;
  target.revokedAt = updated.revokedAt;
  target.expiresAt = updated.expiresAt;
  target.metadata = updated.metadata;
}

function isSlackChannel(channel: string): boolean {
  return channel.trim().toLowerCase() === "slack";
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
