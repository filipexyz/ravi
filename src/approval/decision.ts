import "../channels/slack/grantors.js";
import { isInstallationOwnerContact } from "../permissions/source/owner-contacts.js";
import { actorCanGrantRequestedPermission } from "./grantor.js";
import { slackApprovalDecisionFromActionId } from "./slack-blocks.js";
import {
  getApprovalRequest,
  getApprovalRequestByMessageId,
  isApprovalRequestOpen,
  listApprovalDeliveries,
  type ApprovalDecisionValue,
  type ApprovalRequestRecord,
} from "./store.js";
import { isApprovalReactionEmoji } from "../utils/reaction-emoji.js";

export type ApprovalInboundIgnoreReason =
  | "unrelated_event"
  | "unknown_request"
  | "not_open"
  | "wrong_message"
  | "wrong_account"
  | "wrong_chat"
  | "wrong_channel"
  | "unauthorized_grantor"
  | "missing_actor"
  | "not_an_approval";

export type ApprovalInboundEvaluation =
  | { readonly kind: "ignore"; readonly reason: ApprovalInboundIgnoreReason }
  | {
      readonly kind: "decide";
      readonly request: ApprovalRequestRecord;
      readonly decision: ApprovalDecisionValue;
      readonly actorId: string;
      readonly reason?: string;
      /** Handle to answer the click privately (Slack `response_url`), when there is one. */
      readonly responseUrlId?: string;
    };

export interface ApprovalInboundEvent {
  readonly topic: string;
  readonly data: Record<string, unknown>;
}

const SLACK_CHANNEL = "slack";

export function evaluateApprovalInboundEvent(event: ApprovalInboundEvent, now: number): ApprovalInboundEvaluation {
  const candidate = parseApprovalCandidate(event);
  if (!candidate) return { kind: "ignore", reason: "unrelated_event" };

  const request =
    (candidate.requestId ? getApprovalRequest(candidate.requestId) : null) ??
    (candidate.messageId ? getApprovalRequestByMessageId(candidate.messageId) : null);
  if (!request) return { kind: "ignore", reason: "unknown_request" };
  // A question asked of one person (an MCP elicitation) is answered only by
  // that person through its own waiter; no reaction, reply or click decides it here.
  if (request.type === "elicitation") return { kind: "ignore", reason: "not_an_approval" };
  if (!isApprovalRequestOpen(request, now)) return { kind: "ignore", reason: "not_open" };

  if (candidate.channel && candidate.channel !== request.channel) {
    return { kind: "ignore", reason: "wrong_channel" };
  }
  if (usesReactionOrReply(request.channel) && event.topic === "ravi.inbound.interaction") {
    return { kind: "ignore", reason: "wrong_channel" };
  }
  if (request.channel === SLACK_CHANNEL && event.topic !== "ravi.inbound.interaction") {
    return { kind: "ignore", reason: "wrong_channel" };
  }
  if (candidate.accountId && candidate.accountId !== request.accountId) {
    return { kind: "ignore", reason: "wrong_account" };
  }
  const deliveries = event.topic === "ravi.inbound.interaction" ? listApprovalDeliveries(request.id) : [];
  if (deliveries.length > 0) {
    // Private cards: each one belongs to one person. A click counts only from
    // the person the card was sent to, in the chat it was sent to. Ephemeral
    // cards are correlated by person rather than message ts, because only that
    // person can see or click them.
    if (!candidate.actorId) return { kind: "ignore", reason: "missing_actor" };
    const actorId = candidate.actorId.toUpperCase();
    const delivery = deliveries.find((entry) => entry.userId.toUpperCase() === actorId);
    if (!delivery) return { kind: "ignore", reason: "unauthorized_grantor" };
    if (candidate.chatId && candidate.chatId !== delivery.chatId) {
      return { kind: "ignore", reason: "wrong_chat" };
    }
    if (delivery.kind === "dm" && candidate.messageId && candidate.messageId !== delivery.messageId) {
      return { kind: "ignore", reason: "wrong_message" };
    }
  } else {
    if (candidate.messageId && request.messageId && candidate.messageId !== request.messageId) {
      return { kind: "ignore", reason: "wrong_message" };
    }
    if (candidate.chatId && candidate.chatId !== request.chatId) {
      return { kind: "ignore", reason: "wrong_chat" };
    }
  }
  if (candidate.requestId && candidate.requestId !== request.id) {
    return { kind: "ignore", reason: "unknown_request" };
  }
  if (!candidate.actorId) return { kind: "ignore", reason: "missing_actor" };

  const grantor = actorCanGrantRequestedPermission({
    channel: request.channel,
    accountId: request.accountId,
    instanceId: request.instanceId ?? candidate.instanceId ?? request.accountId,
    senderId: candidate.actorId,
    permission: request.permission,
    objectType: request.objectType,
    objectId: request.objectId,
  });
  if (!grantor.allowed) return { kind: "ignore", reason: "unauthorized_grantor" };
  // The exit of a plan or a spec is the installation owner's to answer: another admin who holds the capability is not
  // the person it was asked of (it is asked in the owner's private chat and nowhere else, so this is the second lock).
  if (
    (request.type === "plan" || request.type === "spec") &&
    !(grantor.subjectType === "contact" && isInstallationOwnerContact(grantor.subjectId))
  ) {
    return { kind: "ignore", reason: "unauthorized_grantor" };
  }

  return {
    kind: "decide",
    request,
    decision: candidate.decision,
    actorId: candidate.actorId,
    ...(candidate.reason ? { reason: candidate.reason } : {}),
    ...(candidate.responseUrlId ? { responseUrlId: candidate.responseUrlId } : {}),
  };
}

interface ApprovalCandidate {
  readonly requestId?: string;
  readonly messageId?: string;
  readonly accountId?: string;
  readonly chatId?: string;
  readonly instanceId?: string;
  readonly actorId?: string;
  readonly channel?: string;
  readonly decision: ApprovalDecisionValue;
  readonly reason?: string;
  readonly responseUrlId?: string;
}

function parseApprovalCandidate(event: ApprovalInboundEvent): ApprovalCandidate | null {
  if (event.topic === "ravi.inbound.interaction") {
    const decision = slackApprovalDecisionFromActionId(stringField(event.data, "actionId"));
    if (!decision) return null;
    return {
      requestId: stringField(event.data, "value"),
      messageId: stringField(event.data, "messageTs"),
      accountId: stringField(event.data, "accountId"),
      chatId: stringField(event.data, "channelId"),
      instanceId: stringField(event.data, "instanceId"),
      actorId: stringField(event.data, "userId"),
      channel: SLACK_CHANNEL,
      decision,
      responseUrlId: stringField(event.data, "responseUrlId"),
    };
  }

  if (event.topic === "ravi.inbound.reaction") {
    const messageId = stringField(event.data, "targetMessageId");
    if (!messageId) return null;
    return {
      messageId,
      actorId: stringField(event.data, "senderId"),
      decision: isApprovalReactionEmoji(stringField(event.data, "emoji")) ? "approved" : "rejected",
    };
  }

  if (event.topic === "ravi.inbound.reply") {
    const messageId = stringField(event.data, "targetMessageId");
    if (!messageId) return null;
    const text = stringField(event.data, "text");
    return {
      messageId,
      actorId: stringField(event.data, "senderId"),
      decision: "rejected",
      ...(text ? { reason: text } : {}),
    };
  }

  return null;
}

function usesReactionOrReply(channel: string): boolean {
  return channel !== SLACK_CHANNEL;
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
