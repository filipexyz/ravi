import { createHash, randomUUID } from "node:crypto";
import { authorizeBridgeAction } from "../bridge/native.js";
import { nats as runtimeNats } from "../nats.js";
import { isChatOnlyAgent, isToolOrExecCapability } from "../permissions/agent-default-capabilities-provider.js";
import { askResourceSource } from "../permissions/source/resource-ask.js";
import { isCompleteCandidate } from "../permissions/source/candidate.js";
import { PermissionSourceError } from "../permissions/source/types.js";
import { recordAndEmitPermissionDenial } from "../permissions/denials.js";
import { buildAuditContextProvenance } from "../permissions/audit-provenance.js";
import { formatCanonicalCapability } from "../permissions/authorization-guidance.js";
import { dbGetContext, type ContextRecord } from "../router/router-db.js";
import { isRuntimeContextLive } from "../runtime/context-liveness.js";
import { updateSlackText } from "../channels/slack/text-send.js";
import { respondToSlackInteraction } from "../channels/slack/interactions.js";
import { requestReply as runtimeRequestReply } from "../utils/request-reply.js";
import { logger } from "../utils/logger.js";
import { evaluateApprovalInboundEvent } from "./decision.js";
import { listSlackApprovalGrantorUserIds } from "../channels/slack/grantors.js";
import { buildSlackApprovalFinalMessage, buildSlackApprovalRequestMessage } from "./slack-blocks.js";
import {
  APPROVAL_CALLER_INVALID_REASON,
  attachApprovalRequestMessageId,
  claimApprovalDecision,
  createApprovalRequest,
  expireApprovalRequest,
  getApprovalRequest,
  listApprovalDeliveries,
  recordApprovalDeliveries,
  type ApprovalCardRequestType,
  type ApprovalDeliveryKind,
  type ApprovalRequestRecord,
} from "./store.js";
import { DEFAULT_APPROVAL_DELIVERY_TIMEOUT_MS, DEFAULT_APPROVAL_TIMEOUT_MS } from "./timeouts.js";
import { resolveVerifiedSenderOwner } from "./grantor.js";
import { resolvePersonDirectChatTarget, targetIsPersonDirectChat } from "./direct-chat-target.js";
import { isInstallationOwnerContact } from "../permissions/source/owner-contacts.js";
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
  /**
   * The installation owner whose authority the turn carries (`ownerContactOfTurn`), read by the caller from the turn's
   * context: never from text. A plan or spec exit is asked of the verified owner alone and only in the owner's own
   * private chat on the instance of the turn, so a turn of anybody else is refused and nothing is posted.
   */
  turnOwnerContactId?: string;
  /**
   * The contact behind the turn, owner or not (`personContactOfTurn`). With no chat at all, a turn with no person
   * behind it (a job, an automation) passes; a turn of a person who is not the owner is refused like any other.
   */
  turnPersonContactId?: string;
  eventData?: Record<string, unknown>;
  beforeExternalApproval?: () => void;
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
  /**
   * Ask this one contact and nobody else: on Slack the private cards go only to their linked Slack user, and the
   * decision gate (`evaluateApprovalInboundEvent`) takes a plan or spec answer only from the installation owner.
   */
  onlyContactId?: string;
}

interface ApprovalDeliveryReply {
  messageId?: string;
  deliveries?: Array<{ userId?: unknown; kind?: unknown; chatId?: unknown; messageId?: unknown }>;
}

/**
 * How a request ended, as a closed set: what the caller audits. `reason` is a human text (a person's own words when they
 * reject), never the thing to log or publish.
 */
export type ApprovalSettlement =
  | "approved"
  | "rejected" // a person decided no (persisted decision)
  | "expired" // nobody answered in time
  | "undeliverable" // the request never reached anybody
  | "no_recipient" // nobody on this channel could be asked
  | "caller_ended" // the turn that asked is gone
  | "failed"; // the wait itself broke

export interface ApprovalResult {
  approved: boolean;
  reason?: string;
  messageId?: string;
  settlement?: ApprovalSettlement;
  /** The platform id of who decided, when a person did. */
  decidedBy?: string;
}

export async function requestApproval(
  source: ApprovalTarget,
  text: string,
  options?: RequestApprovalOptions,
): Promise<ApprovalResult> {
  const now = approvalServiceDependencies.now();
  const caller = options?.callerContextId ? dbGetContext(options.callerContextId) : undefined;
  if (options?.callerContextId && (!caller || !isRuntimeContextLive(caller))) {
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid, settlement: "caller_ended" };
  }
  const timeoutMs = Math.min(
    options?.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS,
    caller?.expiresAt ? Math.max(0, caller.expiresAt - now) : Infinity,
  );
  const requestId = randomUUID();
  const type = options?.type ?? "permission";
  const slack = isSlackChannel(source.channel);

  // Slack cards go privately to the people who can grant the request, and to
  // nobody else. When nobody can, say so now instead of posting a card no one
  // can use and holding the tool call for the whole approval window.
  const grantors = slack
    ? listSlackApprovalGrantorUserIds({
        instanceId: source.instanceId ?? source.accountId,
        permission: options?.permission,
        objectType: options?.objectType,
        objectId: options?.objectId,
        ...(options?.onlyContactId?.trim() ? { onlyContactId: options.onlyContactId.trim() } : {}),
      })
    : [];
  const onlyContactId = options?.onlyContactId?.trim();
  // The list above is already limited to this contact before its cap; the verified owner of each Slack user is read
  // again here so the cards go to no one whose link does not resolve to them now.
  const recipients = onlyContactId
    ? grantors.filter(
        (userId) =>
          resolveVerifiedSenderOwner({
            channel: "slack",
            instanceId: source.instanceId ?? source.accountId,
            accountId: source.accountId,
            senderId: userId,
          })?.ownerId === onlyContactId,
      )
    : grantors;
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
    return { approved: false, reason, settlement: "no_recipient" };
  }

  const slackDelivery = slack
    ? buildSlackApprovalRequestMessage({
        requestId,
        type,
        text,
        agentId: options?.agentId,
        sessionName: options?.sessionName,
        delegated: options?.delegated,
      })
    : null;
  const deliveryText =
    slackDelivery?.text ??
    buildReactionApprovalText(type, text, options?.agentId, options?.delegated === true, options?.sessionName);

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
    createdAt: now,
    expiresAt: now + timeoutMs,
  });

  if (created.status === "expired") {
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid, settlement: "caller_ended" };
  }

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
    const callerEnded = current?.reason === APPROVAL_REFUSAL_REASON.callerInvalid;
    return {
      approved: false,
      reason: callerEnded ? APPROVAL_REFUSAL_REASON.callerInvalid : APPROVAL_REFUSAL_REASON.sendFailed,
      settlement: callerEnded ? "caller_ended" : "undeliverable",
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
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.sendFailed, settlement: "undeliverable" };
  }

  const pending = attachApprovalRequestMessageId(requestId, messageId) ?? getApprovalRequest(requestId);
  if (!pending?.messageId) {
    expireApprovalRequest(requestId, approvalServiceDependencies.now());
    return { approved: false, reason: APPROVAL_REFUSAL_REASON.correlationFailed, settlement: "undeliverable" };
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
 * Fixed refusal texts this service returns. Every refusal site uses these
 * constants, so a new site cannot drift from them.
 */
export const APPROVAL_REFUSAL_REASON = {
  sendFailed:
    "Não foi possível entregar o pedido de aprovação no canal de origem. Verifique a disponibilidade do canal e do adaptador de aprovação.",
  correlationFailed: "Falha ao correlacionar pedido de aprovação.",
  timeout: "Timeout — nenhuma resposta em 5 minutos.",
  callerInvalid: APPROVAL_CALLER_INVALID_REASON,
  /**
   * A plan or spec exit asked from a turn that is not the verified installation owner's (a contact, a group member, an
   * agent relay with no owner behind it). Nothing was posted anywhere: the cause, the way on and that retrying changes
   * nothing are all in the text, because the agent reads it as the tool's answer.
   */
  exitNotOwner:
    "[EXIT_NOT_OWNER] Saída de plano/spec recusada: só o dono verificado da instalação aprova, e este turno não carrega a autoridade dele (quem falou não é o dono, o turno veio de uma chamada ou de um aparelho pareado, ou o chat tem concessões de contato que limitam o turno). Nada foi postado em nenhum chat. Repetir não muda isso. O agente continua no modo e entrega o plano ou a spec como resposta ou artefato, para o dono decidir na própria conversa dele.",
  /**
   * The owner's turn, but Ravi cannot prove a private chat of the owner on this turn's instance (no direct chat seen,
   * the chat is not the owner's alone, or the owner has no linked address there). The pedido is never posted in the
   * chat of the turn instead.
   */
  exitOwnerUnreachable:
    "[EXIT_OWNER_UNREACHABLE] Saída de plano/spec recusada: o dono verificado não tem uma conversa privada comprovada nesta instância para receber o pedido, e o pedido nunca é postado no chat do turno. Nada foi postado. Repetir não muda isso até o dono falar uma vez com este agente em privado nesta instância. O agente continua no modo e entrega o plano ou a spec como resposta ou artefato.",
} as const;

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

/**
 * The exit of a plan or spec: the one question the host asks a person about a turn that is already running.
 *
 * It is asked of the verified installation owner alone, and only in the owner's own private chat on the instance of
 * the turn (`resolvePersonDirectChatTarget`), never in the chat of the turn: a group, a contact's chat or another
 * admin's DM never sees the plan, and nobody but the owner can answer it (the decision gate and the Slack recipients
 * both hold that line). A turn that is not the owner's, and an owner who HAS a chat but that Ravi cannot reach privately,
 * are refused on the spot with a text that names the cause and the way on. A turn with no source at all has nobody to ask
 * and passes, as it always did, with the audit event saying so: a job, a cron or an automation with no person behind it,
 * and a verified owner with no chat (the owner at their own terminal or CLI, leaving the mode: there is no one else to
 * ask, and asking the owner of themselves is useless). Only a person who is not the owner is refused without a chat.
 *
 * Every outcome emits `ravi.approval.exit` with who decided, the session and the sha256 of the text, never the text.
 */
export async function requestCascadingApproval(
  opts: CascadingApprovalOptions,
): Promise<{ approved: boolean; reason?: string; isDelegated: boolean }> {
  const targetSource = opts.resolvedSource ?? opts.approvalSource;
  const isDelegated = !opts.resolvedSource && !!opts.approvalSource;
  const exitAsk = opts.type === "plan" || opts.type === "spec";
  const ownerContactId = opts.turnOwnerContactId?.trim() || undefined;
  const ownerVerified = ownerContactId !== undefined && isInstallationOwnerContact(ownerContactId);
  if (!targetSource?.channel || !targetSource.chatId) {
    // No chat to ask in. A job or automation has no person behind it and passes; a turn a person who is not the owner
    // stands behind (a relay of a contact's request, say) does not get the pass the lack of a chat would give.
    if (exitAsk && !ownerVerified && opts.turnPersonContactId?.trim()) {
      return refuseExit(opts, "not_owner", isDelegated);
    }
    log.info(`${opts.type} auto-approved (no source available)`, { sessionName: opts.sessionName });
    if (exitAsk) emitExitApprovalAudit(opts, "auto_approved", { reason: "no_source" });
    return { approved: true, isDelegated: false };
  }

  let askSource = targetSource;
  let onlyContactId: string | undefined;
  if (exitAsk) {
    if (!ownerVerified || !ownerContactId) {
      return refuseExit(opts, "not_owner", isDelegated);
    }
    const privateChat = resolvePersonDirectChatTarget({
      channel: targetSource.channel,
      accountId: targetSource.accountId,
      instanceId: targetSource.instanceId ?? null,
      contactId: ownerContactId,
    });
    // Slack addresses a person, not a chat: the card is an ephemeral message only they see, or their DM with the app,
    // sent to the owner's linked Slack user alone (`onlyContactId`), so it does not wait for a catalogued direct chat
    // (a DM known only through a thread has none). Every other channel needs the owner's proved direct chat.
    if (privateChat) {
      askSource = privateChat;
    } else if (!isSlackChannel(targetSource.channel)) {
      return refuseExit(opts, "owner_unreachable", isDelegated, ownerContactId);
    }
    onlyContactId = ownerContactId;
  }

  opts.beforeExternalApproval?.();
  log.info(`${opts.type} approval requested`, { sessionName: opts.sessionName, isDelegated });

  approvalServiceDependencies.nats
    .emit("ravi.approval.request", {
      type: opts.type,
      sessionName: opts.sessionName,
      agentId: opts.agentId,
      delegated: isDelegated,
      channel: askSource.channel,
      chatId: askSource.chatId,
      timestamp: Date.now(),
      ...(opts.eventData ?? {}),
    })
    .catch(() => {});

  const result = await requestApproval(askSource, opts.text, {
    timeoutMs: opts.timeoutMs,
    callerContextId: opts.callerContextId,
    type: opts.type,
    sessionName: opts.sessionName,
    agentId: opts.agentId,
    delegated: isDelegated,
    permission: stringField(opts.eventData, "permission"),
    objectType: stringField(opts.eventData, "objectType"),
    objectId: stringField(opts.eventData, "objectId"),
    ...(onlyContactId ? { onlyContactId } : {}),
  });

  // Nobody on Slack could be asked: the owner has no linked, able Slack user here. Same refusal as an unreachable owner.
  if (exitAsk && result.settlement === "no_recipient") {
    return refuseExit(opts, "owner_unreachable", isDelegated, onlyContactId);
  }

  await emitApprovalResponseOnce({
    type: opts.type,
    sessionName: opts.sessionName,
    agentId: opts.agentId,
    approved: result.approved,
    reason: result.reason,
    ...(result.messageId ? { messageId: result.messageId } : {}),
    ...(opts.eventData ?? {}),
  }).catch(() => {});

  if (exitAsk) {
    const audited = exitSettlementAudit(result.settlement);
    emitExitApprovalAudit(opts, audited.outcome, {
      ...(audited.reason ? { reason: audited.reason } : {}),
      ownerContactId: onlyContactId,
      ...(result.settlement === "approved" || result.settlement === "rejected"
        ? result.decidedBy
          ? { decidedBy: result.decidedBy }
          : {}
        : {}),
    });
  }

  return { approved: result.approved, ...(result.reason ? { reason: result.reason } : {}), isDelegated };
}

/**
 * A plan or spec exit refused before anybody was asked: the audit event, and the terminal `ravi.approval.response` that
 * whoever follows the session (the stream, a trigger on `ravi.approval.response`) has always received when a request
 * ended. A refusal is its own terminal and does not go through the once-per-request guard: two refusals in one session
 * are two answers.
 */
async function refuseExit(
  opts: CascadingApprovalOptions,
  cause: "not_owner" | "owner_unreachable",
  isDelegated: boolean,
  ownerContactId?: string,
): Promise<{ approved: false; reason: string; isDelegated: boolean }> {
  const reason =
    cause === "not_owner" ? APPROVAL_REFUSAL_REASON.exitNotOwner : APPROVAL_REFUSAL_REASON.exitOwnerUnreachable;
  emitExitApprovalAudit(opts, "refused", { reason: cause, ...(ownerContactId ? { ownerContactId } : {}) });
  try {
    await approvalServiceDependencies.nats.emit("ravi.approval.response", {
      type: opts.type,
      sessionName: opts.sessionName,
      agentId: opts.agentId,
      approved: false,
      reason,
      ...(opts.eventData ?? {}),
      _emitId: `approval-refused-${randomUUID()}`,
      timestamp: Date.now(),
    });
  } catch (error) {
    // The refusal already stands for the agent; a lost response event is named in the log with its cause.
    log.warn("Exit refusal response event was not published", {
      type: opts.type,
      sessionName: opts.sessionName,
      error: error instanceof Error ? error.message : String(error),
    });
  }
  return { approved: false, reason, isDelegated };
}

/**
 * What the exit audit says about how the ask ended: a closed outcome and a closed cause, never the person's words. A
 * delivery that failed or a wait that ran out is not a refusal by the owner.
 */
function exitSettlementAudit(settlement: ApprovalSettlement | undefined): {
  outcome: "approved" | "rejected" | "undeliverable" | "expired" | "failed";
  reason?: string;
} {
  switch (settlement) {
    case "approved":
      return { outcome: "approved" };
    case "rejected":
      return { outcome: "rejected", reason: "owner_rejected" };
    case "expired":
      return { outcome: "expired", reason: "timeout" };
    case "undeliverable":
      return { outcome: "undeliverable", reason: "delivery_failed" };
    case "caller_ended":
      return { outcome: "failed", reason: "caller_ended" };
    default:
      return { outcome: "failed", reason: "wait_failed" };
  }
}

function emitExitApprovalAudit(
  opts: CascadingApprovalOptions,
  outcome: "auto_approved" | "refused" | "approved" | "rejected" | "undeliverable" | "expired" | "failed",
  detail: { reason?: string; ownerContactId?: string; decidedBy?: string },
): void {
  approvalServiceDependencies.nats
    .emit("ravi.approval.exit", {
      type: opts.type,
      outcome,
      sessionName: opts.sessionName,
      agentId: opts.agentId,
      textSha256: createHash("sha256").update(opts.text).digest("hex"),
      ...(detail.reason ? { reason: detail.reason } : {}),
      ...(detail.ownerContactId ? { ownerContactId: detail.ownerContactId } : {}),
      ...(detail.decidedBy ? { decidedBy: detail.decidedBy } : {}),
      timestamp: Date.now(),
    })
    .catch((error) => {
      // The decision already stands; a lost audit line is named in the log with its cause rather than hidden.
      log.warn("Exit approval audit event was not published", {
        type: opts.type,
        outcome,
        sessionName: opts.sessionName,
        error: error instanceof Error ? error.message : String(error),
      });
    });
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
  // a contact is refused when the turn does not hold the capability. The CLI and gateway
  // already fail closed for this actor; the tool path does the same.
  if (isUnresolvedExternalActor(context)) {
    const reason = `Permission denied: the actor of this turn is not identified (no linked contact), so this turn cannot hold ${permission} ${objectType}:${objectId}. Link the actor's identity first.`;
    return denyRuntimeContext(opts, reason, "runtime_actor_unresolved");
  }

  // No approval is ever asked in a chat (owner decision, 04/12/2026: "essas
  // autorizações não podem mais chegar. ou passa, ou falha"). A turn that lacks
  // the capability is refused now, with the cause; nothing is posted to the
  // turn's conversation, the owner or any other person in the session.
  return denyRuntimeContext(
    opts,
    buildCapabilityMissingReason(context, { permission, objectType, objectId }),
    "runtime_context_permission_denied",
    { resolveHint: true },
  );
}

/**
 * The refusal a turn gets when it lacks a capability. It names who is missing
 * what and the way to grant it ahead of time; it never asks anyone to approve.
 */
export function buildCapabilityMissingReason(
  context: Pick<ContextRecord, "agentId">,
  capability: { permission: string; objectType: string; objectId: string },
): string {
  const asked = formatCanonicalCapability(capability);
  const agent = `agent:${context.agentId ?? "unknown"}`;
  return `Permission denied: ${agent} does not hold ${asked} in this turn. Nobody is asked to approve it in the chat: the action either passes because the policy already grants it, or fails. To allow it from now on, the operator grants ${asked} ahead of time.`;
}

/** Names the recorded denial, so the operator can open its least-privilege plan. */
export function withDenialResolveHint(reason: string, denialId: number): string {
  return `${reason} \`ravi permissions resolve ${denialId}\` shows the least-privilege plan for this denial.`;
}

function isUnresolvedExternalActor(context: ContextRecord): boolean {
  return context.metadata?.actorResolution === "missing_contact";
}

function denyRuntimeContext(
  opts: ContextAuthorizationOptions,
  reason: string,
  blockType: string,
  options: { readonly resolveHint?: boolean } = {},
): ContextAuthorizationResult {
  const { context, permission, objectType, objectId } = opts;

  const provenance = buildAuditContextProvenance({ context });
  const denial = recordAndEmitPermissionDenial({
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
    reason: options.resolveHint && typeof denial?.id === "number" ? withDenialResolveHint(reason, denial.id) : reason,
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
  sessionName?: string,
): string {
  const label = type === "plan" ? "Plano pendente" : type === "spec" ? "Spec pendente" : "Permissão solicitada";
  // A plan or spec exit is asked in the owner's private chat, not in the chat where the turn runs: say whose it is.
  if ((type === "plan" || type === "spec") && agentId && sessionName) {
    return `📋 *${label}* (de _${agentId}_, sessão _${sessionName}_)\n\n${text}\n\n_Reaja com 👍 ou ❤️ pra aprovar, ou responda pra rejeitar._`;
  }
  if (delegated) {
    return `📋 *${label}* (de _${agentId ?? "unknown"}_)\n\n${text}\n\n_Reaja com 👍 ou ❤️ pra aprovar, ou responda pra rejeitar._`;
  }
  return `📋 *${label}*\n\n${text}\n\n_Reaja com 👍 ou ❤️ pra aprovar, ou responda pra rejeitar._`;
}

async function waitForApprovalResponse(
  requestId: string,
  timeoutMs: number,
): Promise<Omit<ApprovalResult, "messageId">> {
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

    const finish = (result: Omit<ApprovalResult, "messageId">) => {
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
      finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.callerInvalid, settlement: "caller_ended" });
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
      finish({ approved: false, reason: APPROVAL_REFUSAL_REASON.timeout, settlement: "expired" });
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

          const claimed = claimApprovalDecision({
            id: requestId,
            decision: evaluation.decision,
            decidedBy: evaluation.actorId,
            reason: evaluation.reason,
            now: approvalServiceDependencies.now(),
          });
          if (!claimed) {
            log.info("Approval decision lost the single-use claim", { requestId });
            continue;
          }

          await finalizeApprovalMessage(claimed, claimed.decision ?? evaluation.decision, {
            actorId: evaluation.actorId,
            responseUrlId: evaluation.responseUrlId,
          }).catch((error) => {
            log.warn("Failed to finalize Slack approval message", { requestId, error });
          });
          finish({
            approved: claimed.decision === "approved",
            settlement: claimed.decision === "approved" ? "approved" : "rejected",
            ...(evaluation.actorId ? { decidedBy: evaluation.actorId } : {}),
            ...(claimed.decision === "rejected" ? { reason: claimed.reason ?? evaluation.reason } : {}),
          });
          return;
        }
      } catch (err) {
        finish({ approved: false, reason: err instanceof Error ? err.message : String(err), settlement: "failed" });
      }
    })();
  });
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
  const message = buildSlackApprovalFinalMessage({
    type: request.type,
    outcome,
    reason: request.reason ?? undefined,
    decidedBy: outcome === "expired" ? undefined : (request.decidedBy ?? undefined),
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

function isSlackChannel(channel: string): boolean {
  return channel.trim().toLowerCase() === "slack";
}

function stringField(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
