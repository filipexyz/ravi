/**
 * Where an inbound WhatsApp message goes once the Ravi core knows who sent it
 * and which chat it belongs to: no route (held for review), a gate that says
 * no, or the session the message lands in. Independent of the transport that
 * delivered the message.
 *
 * Moved from `src/omni/consumer.ts` (slice 0 of the native WhatsApp channel,
 * dispatch block 1/2). The steps and their order are unchanged:
 *
 * 1. `matchRoute` (pure). No route: the sender or chat is saved as pending and
 *    announced once (`pending`).
 * 2. Subscription precedence: a chat already subscribed to a session is routed
 *    there, unless the subscription would jump instances or an automatic
 *    subscription loses to a route that forces another session.
 * 3. The `channel.message.received` trace, then agent-origin and provider echo
 *    messages are observed and not dispatched (`ignored`).
 * 4. Group policy, DM policy, the owner session guard and the per-agent contact
 *    scope, each of which can hold the message for review or reject it
 *    (`ignored`). Sentinel agents skip the contact scope.
 * 5. Only after every gate passes: `commitMatchedRoute`, the chat subscription,
 *    the session participant and the `route.resolved` trace (`routed`).
 *
 * The caller owns what a result means for its own bookkeeping (for the Omni
 * consumer: completing or releasing the redelivery claim) and everything after
 * the route: media, prompt, publication.
 *
 * What `src/omni/consumer-dispatch-golden.test.ts` pins for this layer, captured
 * from the consumer before the move (commit 5e7999f3): the matched route handed
 * to the commit, the pending saves and their announcement, the route traces
 * (rejected and resolved) with their reasons and payloads, the contact scope
 * checks, the chat subscriptions and session participants after the commit, and
 * the messages saved for agent-origin observations. Not pinned: log messages
 * (the logger name changed from `omni:consumer` to `whatsapp:inbound-route`).
 */

import { getContact, getContactName, isContactAllowedForAgent, saveAccountPending } from "../../../contacts.js";
import { nats } from "../../../nats.js";
import {
  attachChatToSession,
  commitMatchedRoute,
  detachChatFromSession,
  findSessionByAttachedChat,
  getSession,
  isChatCompatibleWithSession,
  listSessionSubscriptions,
  matchRoute,
  previewCommittedSessionKey,
} from "../../../router/index.js";
import { dbSaveMessageMeta, dbUpsertSessionParticipant } from "../../../router/router-db.js";
import type { AgentConfig, ResolvedRoute, RouterConfig } from "../../../router/types.js";
import type { MessageActorMetadata } from "../../../runtime/message-types.js";
import {
  type NormalizedSessionTraceSource,
  type RouteRejectionReason,
  recordChannelMessageReceivedTrace,
  recordRouteRejectedTrace,
  recordRouteResolvedTrace,
} from "../../../session-trace/channel-trace.js";
import { logger } from "../../../utils/logger.js";
import { logRef } from "../../log-ref.js";
import { evaluateOwnerDmGuard } from "../../owner-dm-guard.js";
import { type PendingReviewInput, pendingReviewEvents } from "../../pending-review-event.js";
import { resolveSubscriptionPrecedence } from "../../subscription-precedence.js";
import { rawPayloadString } from "./raw-payload.js";

const log = logger.child("whatsapp:inbound-route");

/** Announces a sender or chat held for owner review (`ravi.contacts.pending`, `ravi.chats.pending`). */
export function emitPendingReviewEvent(input: PendingReviewInput): void {
  for (const event of pendingReviewEvents(input)) {
    nats
      .emit(event.topic, event.payload)
      .catch((err) => log.warn("Failed to emit pending notification", { topic: event.topic, error: err }));
  }
}

/** Saves the actor of an inbound message under its provider message id. No-op without a message id or chat. */
export function saveInboundMessageMeta(input: {
  externalId?: string;
  chatJid: string;
  actorMetadata: MessageActorMetadata;
  extra?: { transcription?: string; mediaPath?: string; mediaType?: string };
}): void {
  const { externalId, chatJid, actorMetadata, extra = {} } = input;
  if (!externalId || !chatJid) return;
  dbSaveMessageMeta(externalId, chatJid, {
    canonicalChatId: actorMetadata.canonicalChatId,
    actorType: actorMetadata.actorType,
    contactId: actorMetadata.contactId,
    agentId: actorMetadata.actorAgentId,
    platformIdentityId: actorMetadata.platformIdentityId,
    rawSenderId: actorMetadata.rawSenderId,
    normalizedSenderId: actorMetadata.normalizedSenderId,
    identityConfidence: actorMetadata.identityConfidence,
    identityProvenance: actorMetadata.identityProvenance,
    ...extra,
  });
}

/** Everything the route needs to know about the message, already normalized by the identity and ledger layers. */
export interface InboundRouteInput {
  routerConfig: RouterConfig;
  /** The transport event, for the traces. */
  event: {
    id: string;
    subject: string;
    /** The envelope type the transport used (`message.received`). */
    type: string;
    timestamp: number;
  };
  /** Provider channel type as the transport names it (`whatsapp-baileys`). */
  channelType: string;
  instanceId: string;
  /** Channel name used in session keys (`whatsapp`). */
  sessionChannel: string;
  effectiveAccountId: string;
  chatJid: string;
  canonicalChatId: string;
  isGroup: boolean;
  sessionGroupId: string | undefined;
  threadId: string | undefined;
  peerKind: "channel" | undefined;
  routePhone: string;
  routePhoneAliases: readonly string[] | undefined;
  senderPhone: string;
  resolvedSenderPhone: string | undefined;
  externalId: string | undefined;
  contentType: string | null;
  contentPreview: string | null;
  rawPayload: Record<string, unknown> | undefined;
  msgTs: number;
  providerSelfEcho: boolean;
  /** The actor after an edit has inherited the author of the original message. */
  actor: {
    metadata: MessageActorMetadata;
    type: string | undefined;
    agentId: string | undefined;
    contactId: string | undefined;
    platformIdentityId: string | undefined;
    rawSenderId: string | undefined;
    normalizedSenderId: string | undefined;
  };
  /** Set when the message edits an earlier one whose author the actor inherited. */
  editedMessageId: string | null;
  timing: {
    pluginReceivedAtMs: number | null;
    handlerStartedAt: number;
    consumerLagMs: number | null;
  };
}

export type InboundRouteOutcome =
  /** No route matched: the sender or chat is saved as pending. */
  | { kind: "pending"; isNew: boolean }
  /** A gate stopped the message; the trace carries the reason. */
  | { kind: "ignored"; reason: RouteRejectionReason }
  /** Every gate passed and the route is committed. */
  | { kind: "routed"; resolved: ResolvedRoute; agentMode: NonNullable<AgentConfig["mode"]> };

export function resolveInboundRoute(input: InboundRouteInput): InboundRouteOutcome {
  const {
    routerConfig,
    event,
    channelType,
    instanceId,
    sessionChannel,
    effectiveAccountId,
    chatJid,
    canonicalChatId,
    isGroup,
    sessionGroupId,
    threadId,
    peerKind,
    routePhone,
    routePhoneAliases,
    senderPhone,
    resolvedSenderPhone,
    rawPayload,
    msgTs,
    providerSelfEcho,
    actor,
    timing,
  } = input;
  const effectiveActorMetadata = actor.metadata;
  const effectiveActorType = actor.type;
  const effectiveActorAgentId = actor.agentId;
  const effectiveContactId = actor.contactId;
  const effectivePlatformIdentityId = actor.platformIdentityId;
  const effectiveRawSenderId = actor.rawSenderId;
  const effectiveNormalizedSenderId = actor.normalizedSenderId;

  // Match route (pure) — no DB writes yet. The session row is only
  // committed after every policy/scope gate passes so rejected inbounds
  // don't leave orphan sessions behind (spec contacts/identity-graph/
  // unified-model: identity → policy → route resolution → persist).
  let matched = matchRoute(routerConfig, {
    phone: routePhone,
    ...(routePhoneAliases ? { phoneAliases: routePhoneAliases } : {}),
    channel: sessionChannel,
    accountId: effectiveAccountId,
    isGroup,
    groupId: sessionGroupId,
    threadId,
    peerKind,
  });

  if (!matched) {
    const isNew = saveAccountPending(effectiveAccountId, routePhone, {
      chatId: chatJid,
      isGroup,
    });
    log.info("No route for message, saved as pending", {
      instanceId,
      accountId: effectiveAccountId,
      channelType,
      peer: logRef(routePhone),
      canonicalChatId,
      reviewKind: isGroup ? "chat" : "contact",
      isNew,
    });
    if (isNew) {
      emitPendingReviewEvent({
        channel: channelType,
        accountId: effectiveAccountId,
        senderId: senderPhone,
        chatId: chatJid,
        isGroup,
      });
    }
    return { kind: "pending", isNew };
  }

  // sessions/attach: if the canonical chat is already subscribed to a
  // session, route the inbound there instead of to the route-derived
  // session, with one exception: an automatic subscription (routing's own
  // bookkeeping) loses to a route that forces another session, and is
  // released after the commit. An explicit attach (user or agent) keeps the
  // chat on its session and drops the route's forced session for that chat,
  // so the commit neither redirects away from it nor renames it to the
  // route's name. The decision is shared with the Slack path.
  // See .ravi/specs/sessions/attach/SPEC.md (Instance Isolation) and
  // src/channels/subscription-precedence.ts
  const existingSubscription = findSessionByAttachedChat(canonicalChatId);
  let staleSubscription: typeof existingSubscription = null;
  if (
    existingSubscription &&
    (existingSubscription.sessionKey !== matched.sessionKey || Boolean(matched.route?.session?.trim()))
  ) {
    const ownerSession = getSession(existingSubscription.sessionKey);
    const ownerAgent = ownerSession ? routerConfig.agents[ownerSession.agentId] : undefined;
    // Instance isolation: never let the subscription override jump
    // across Omni instances. If the override would route an inbound
    // from instance A into a session that lives on instance B, the
    // session's outbound would later be emitted via instance B —
    // hitting a different WhatsApp account entirely. The 2026-05-21
    // production loop was caused by exactly this jump. Fall back to
    // the route-derived session when this is detected.
    const compatibleSession = isChatCompatibleWithSession(canonicalChatId, existingSubscription.sessionKey);
    if (!compatibleSession) {
      log.warn("Subscription override would jump instances — ignoring subscription, using route resolution", {
        chatId: canonicalChatId,
        subscriptionSession: logRef(existingSubscription.sessionKey),
        routeSession: logRef(matched.sessionKey),
      });
    } else if (ownerSession && ownerAgent) {
      const precedence = resolveSubscriptionPrecedence({
        matched,
        subscription: existingSubscription,
        ownerAgentId: ownerSession.agentId,
        ownerAgent,
        chatId: canonicalChatId,
        threadId,
        defaultDmScope: routerConfig.defaultDmScope,
      });
      if (precedence.kind === "route-wins") {
        log.info("Route session replaces automatic chat subscription", {
          chatId: canonicalChatId,
          subscriptionSession: logRef(existingSubscription.sessionKey),
          subscriptionAgentId: ownerSession.agentId,
          routeSession: logRef(precedence.routeSession),
          routeAgentId: matched.agentId,
        });
        staleSubscription = existingSubscription;
      } else {
        if (precedence.rerouted) {
          log.info("Inbound rerouted by session subscription", {
            chatId: canonicalChatId,
            fromSession: logRef(matched.sessionKey),
            toSession: logRef(existingSubscription.sessionKey),
          });
        }
        // The original route stays (minus a forced session that is not the
        // subscription's) so policy lookups can still consult its `policy`
        // override. The subscription doesn't expose a route — instance-level
        // policy is the next fallback.
        matched = precedence.matched;
      }
    } else {
      log.warn("Subscription points to a missing session or agent — falling back to route resolution", {
        chatId: canonicalChatId,
        subscriptionSession: logRef(existingSubscription.sessionKey),
        hasSession: !!ownerSession,
        hasAgent: !!ownerAgent,
      });
    }
  }

  const traceSource: NormalizedSessionTraceSource = {
    channel: sessionChannel,
    accountId: effectiveAccountId,
    instanceId,
    chatId: chatJid,
    threadId: threadId ?? null,
    messageId: input.externalId ?? null,
    canonicalChatId: effectiveActorMetadata.canonicalChatId ?? null,
    actorType: effectiveActorMetadata.actorType ?? null,
    contactId: effectiveActorMetadata.contactId ?? null,
    actorAgentId: effectiveActorMetadata.actorAgentId ?? null,
    platformIdentityId: effectiveActorMetadata.platformIdentityId ?? null,
    rawSenderId: effectiveActorMetadata.rawSenderId ?? null,
    normalizedSenderId: effectiveActorMetadata.normalizedSenderId ?? null,
    identityConfidence: effectiveActorMetadata.identityConfidence ?? null,
    identityProvenance: effectiveActorMetadata.identityProvenance ?? null,
  };

  // Fail-soft trace recorder shared by every trace on this path. Trace
  // writes must never crash the inbound handler, so each call is guarded
  // with a single warn-on-failure pattern instead of repeating try/catch
  // at every site.
  const safeTrace = <T>(description: string, fn: () => T): T | null => {
    try {
      return fn();
    } catch (error) {
      log.warn(description, { session: logRef(matched.sessionKey), messageId: input.externalId, error });
      return null;
    }
  };

  // `route.rejected` emitter for the policy / scope rejection sites
  // below. `sessionName` is null because the session row hasn't been
  // committed yet — that's the orphan-prevention contract.
  const rejectRoute = (reason: RouteRejectionReason, payloadJson: Record<string, unknown>) => {
    safeTrace("Failed to record route.rejected trace", () =>
      recordRouteRejectedTrace({
        sessionKey: matched.sessionKey,
        sessionName: null,
        agentId: matched.agent.id,
        timestamp: msgTs,
        source: traceSource,
        reason,
        payloadJson,
      }),
    );
  };

  // Factual "we received this message" trace fires before any rejection
  // gate. `sessionName` may be unknown until `commitMatchedRoute` runs,
  // so the trace is keyed by the matched `sessionKey` only — that's
  // enough for `sessions trace` lookups and for follow-up traces
  // (`route.resolved` / `route.rejected`) to be correlated.
  safeTrace("Failed to record channel.message.received trace", () =>
    recordChannelMessageReceivedTrace({
      sessionKey: matched.sessionKey,
      sessionName: null,
      agentId: matched.agent.id,
      timestamp: msgTs,
      source: traceSource,
      payloadJson: {
        eventId: event.id,
        subject: event.subject,
        omniType: event.type,
        instanceId,
        channelType,
        contentType: input.contentType,
        isGroup,
        senderId: senderPhone,
        resolvedSenderPhone,
        canonicalChatId,
        actorType: effectiveActorType,
        contactId: effectiveActorType === "contact" ? (effectiveContactId ?? null) : null,
        actorAgentId: effectiveActorAgentId ?? null,
        platformIdentityId: effectivePlatformIdentityId ?? null,
        pluginReceivedAtMs: timing.pluginReceivedAtMs,
        consumerHandlerStartedAt: timing.handlerStartedAt,
        consumerLagMs: timing.consumerLagMs,
        chatName: rawPayloadString(rawPayload, "chatName") ?? null,
        routePhone,
      },
      preview: input.contentPreview,
    }),
  );

  if (effectiveActorType === "agent" || providerSelfEcho) {
    saveInboundMessageMeta({
      externalId: input.externalId,
      chatJid,
      actorMetadata: effectiveActorMetadata,
    });
    rejectRoute("agent_actor_observed", {
      reason: providerSelfEcho && effectiveActorType !== "agent" ? "provider_self_echo" : "agent_actor_observed",
      actorAgentId: effectiveActorAgentId ?? null,
      platformIdentityId: effectivePlatformIdentityId ?? null,
      routeSessionKey: matched.sessionKey,
      routeAgentId: matched.agent.id,
    });
    log.info("Agent-origin channel message observed; suppressing runtime dispatch", {
      instanceId,
      accountId: effectiveAccountId,
      chat: logRef(chatJid),
      sender: logRef(senderPhone),
      actorAgentId: effectiveActorAgentId,
      providerSelfEcho,
      routeSession: logRef(matched.sessionKey),
    });
    return { kind: "ignored", reason: "agent_actor_observed" };
  }

  // -- Policy resolution helper --
  // Lookup order: route.policy → instance config → default
  const resolvePolicy = (
    policyName: "groupPolicy" | "dmPolicy",
    routePolicy: string | undefined,
    defaultValue: string,
  ): string => {
    // 1. Explicit override on the matched route
    if (routePolicy) return routePolicy;
    // 2. Instance config (from instances table via RouterConfig)
    const instance = routerConfig.instances?.[effectiveAccountId];
    if (instance) {
      const val = policyName === "groupPolicy" ? instance.groupPolicy : instance.dmPolicy;
      if (val) return val;
    }
    return defaultValue;
  };

  // -- Group policy enforcement --
  // Skip policy check if the group has an explicit route (not wildcard) —
  // having a specific route is an implicit approval.
  const hasExplicitRoute = matched.route && matched.route.pattern !== "*";
  if (isGroup && !hasExplicitRoute) {
    const groupPolicy = resolvePolicy("groupPolicy", matched.route?.policy, "open");
    if (groupPolicy === "closed") {
      log.info("Group rejected by policy (closed)", { chat: logRef(chatJid), accountId: effectiveAccountId });
      rejectRoute("group_closed", { groupPolicy, chatJid, accountId: effectiveAccountId });
      return { kind: "ignored", reason: "group_closed" };
    }
    if (groupPolicy === "allowlist") {
      const contact = getContact(chatJid);
      if (!contact || contact.status !== "allowed") {
        const isNew = saveAccountPending(effectiveAccountId, chatJid, {
          chatId: chatJid,
          isGroup: true,
          name: getContactName(chatJid) ?? undefined,
        });
        log.info("Group not in allowlist, saved as pending", {
          chat: logRef(chatJid),
          accountId: effectiveAccountId,
          canonicalChatId,
          reviewKind: "chat",
          isNew,
        });
        if (isNew) {
          emitPendingReviewEvent({
            channel: channelType,
            accountId: effectiveAccountId,
            senderId: senderPhone,
            chatId: chatJid,
            isGroup: true,
          });
        }
        rejectRoute("group_allowlist_pending", {
          groupPolicy,
          chatJid,
          accountId: effectiveAccountId,
          contactStatus: contact?.status ?? null,
        });
        return { kind: "ignored", reason: "group_allowlist_pending" };
      }
    }
    // "open" → falls through normally
  }

  // -- DM policy enforcement --
  if (!isGroup) {
    const dmPolicy = resolvePolicy("dmPolicy", matched.route?.policy, "open");
    if (dmPolicy === "closed") {
      log.info("DM rejected by policy (closed)", { sender: logRef(senderPhone), accountId: effectiveAccountId });
      rejectRoute("dm_closed", { dmPolicy, senderPhone, accountId: effectiveAccountId });
      return { kind: "ignored", reason: "dm_closed" };
    }
    if (dmPolicy === "pairing") {
      const contact = getContact(senderPhone);
      if (!contact || contact.status !== "allowed") {
        const isNew = saveAccountPending(effectiveAccountId, senderPhone, {
          chatId: chatJid,
          isGroup: false,
        });
        log.info("DM contact not approved (pairing policy), saved as pending", {
          sender: logRef(senderPhone),
          accountId: effectiveAccountId,
          canonicalChatId,
          reviewKind: "contact",
          isNew,
        });
        if (isNew) {
          emitPendingReviewEvent({
            channel: channelType,
            accountId: effectiveAccountId,
            senderId: senderPhone,
            chatId: chatJid,
            isGroup: false,
          });
        }
        rejectRoute("dm_pairing_pending", {
          dmPolicy,
          senderPhone,
          accountId: effectiveAccountId,
          contactStatus: contact?.status ?? null,
        });
        return { kind: "ignored", reason: "dm_pairing_pending" };
      }
    }
    // "open" → falls through normally
  }

  // -- Owner session guard --
  // A DM from anyone but the owner never lands in an agent's shared DM
  // session, whatever the instance policy, routes or attached chats say
  // (spec channels/owner-dm-guard). It reads the session the commit will
  // land in: a route that forces a session redirects there, away from
  // `matched.sessionKey`.
  if (!isGroup) {
    const landingSessionKey = previewCommittedSessionKey(matched, { threadId });
    const ownerGuard = evaluateOwnerDmGuard({
      peerKind: peerKind ?? "dm",
      sessionKey: landingSessionKey,
      senderContactId: effectiveActorType === "contact" ? effectiveContactId : null,
    });
    if (ownerGuard.blocked) {
      const isNew = saveAccountPending(effectiveAccountId, senderPhone, {
        chatId: chatJid,
        isGroup: false,
      });
      log.warn("DM from a non-owner held: it would land in the owner's shared session", {
        sender: logRef(senderPhone),
        accountId: effectiveAccountId,
        canonicalChatId,
        session: logRef(landingSessionKey),
        reviewKind: "contact",
        isNew,
        reason: ownerGuard.reason,
      });
      if (isNew) {
        emitPendingReviewEvent({
          channel: channelType,
          accountId: effectiveAccountId,
          senderId: senderPhone,
          chatId: chatJid,
          isGroup: false,
        });
      }
      // An installation with no owner after the grace period is told apart from a colleague held by an owner's
      // session: the trace and the result carry the cause (NO_OWNER), not the generic one.
      const noOwnerClosed = ownerGuard.reason === "no_owner_dm_closed";
      const heldReason = noOwnerClosed ? "dm_no_owner_closed" : "dm_owner_session_non_owner";
      rejectRoute(heldReason, {
        senderPhone,
        accountId: effectiveAccountId,
        sessionKey: landingSessionKey,
        contactId: effectiveActorType === "contact" ? (effectiveContactId ?? null) : null,
        ...(noOwnerClosed ? { code: "NO_OWNER" } : {}),
      });
      return { kind: "ignored", reason: heldReason };
    }
  }

  // -- Per-agent contact scoping --
  const agentMode = matched.agent.mode ?? "active";
  if (agentMode !== "sentinel") {
    const checkId = isGroup ? chatJid : senderPhone;
    if (!isContactAllowedForAgent(checkId, matched.agent.id)) {
      log.info("Contact not allowed for agent", { check: logRef(checkId), agentId: matched.agent.id });
      rejectRoute("agent_contact_scope_denied", { checkId, agentId: matched.agent.id, isGroup });
      return { kind: "ignored", reason: "agent_contact_scope_denied" };
    }
  }

  // All policy / scope gates passed — commit the route, bind the
  // session to the canonical chat, register the participant, and emit
  // `route.resolved`.
  const resolved = commitMatchedRoute(matched, {
    phone: routePhone,
    isGroup,
    groupId: sessionGroupId,
    threadId,
    peerKind,
  });
  // sessions/attach: first-time chats become `primary`; subsequent chats
  // routed into an existing session become `input`. Idempotent on
  // re-routing the same chat. Inbound never writes legacy bindings.
  // See .ravi/specs/sessions/attach/SPEC.md
  try {
    // The route's forced session beat an automatic subscription: release it
    // so the chat is rebound to the session the commit landed in. The decision
    // only lets the route win when the chat can be attached to that session
    // (the forced session, or the route's own key while the forced name does
    // not exist yet), so the attach below is not refused after this release.
    if (staleSubscription && staleSubscription.sessionKey !== resolved.sessionKey) {
      detachChatFromSession(staleSubscription.sessionKey, canonicalChatId);
    }
    const existingSubscriptions = listSessionSubscriptions(resolved.sessionKey);
    const existingSubscription = existingSubscriptions.find((s) => s.chatId === canonicalChatId);
    const hasPrimary = existingSubscriptions.some((s) => s.role === "primary");
    const hasOutputTarget = existingSubscriptions.some((s) => s.outputAttachedAt !== undefined);
    const role = existingSubscription?.role ?? (hasPrimary ? "input" : "primary");
    const setOutputTarget =
      existingSubscription?.outputAttachedAt !== undefined ||
      (!existingSubscription && role === "primary") ||
      (!hasOutputTarget && role === "primary");
    attachChatToSession({
      sessionKey: resolved.sessionKey,
      chatId: canonicalChatId,
      role,
      attachedByType: "system",
      attachedReason: "inbound-route",
      // Inbound routing keeps the subscription index warm, but it must not
      // steal the session's output attachment after an operator attached a
      // different chat as the output surface.
      setOutputTarget,
    });
  } catch (error) {
    // Conflict means the chat is currently attached to another session;
    // the override block above already detected and reused that owner
    // (so we shouldn't reach this path with a conflicting chat). Log
    // defensively and let the inbound continue — active subscriptions
    // are the sole attach source of truth.
    log.warn("Failed to record session_chat_subscription", {
      chatId: canonicalChatId,
      session: logRef(resolved.sessionKey),
      error: error instanceof Error ? error.message : String(error),
    });
  }
  dbUpsertSessionParticipant({
    sessionKey: resolved.sessionKey,
    ownerType: effectiveActorType === "agent" ? "agent" : effectiveContactId ? "contact" : "unknown",
    ownerId: effectiveActorType === "agent" ? (effectiveActorAgentId ?? null) : (effectiveContactId ?? null),
    platformIdentityId: effectivePlatformIdentityId ?? null,
    role: effectiveActorType === "agent" ? "agent" : effectiveContactId ? "human" : "unknown",
    metadata: {
      rawSenderId: effectiveRawSenderId,
      normalizedSenderId: effectiveNormalizedSenderId,
      canonicalChatId,
      ...(input.editedMessageId !== null ? { inheritedFromEditedMessageId: input.editedMessageId } : {}),
    },
    seenAt: msgTs,
  });

  safeTrace("Failed to record route.resolved trace", () =>
    recordRouteResolvedTrace({
      sessionKey: resolved.sessionKey,
      sessionName: resolved.sessionName,
      agentId: resolved.agent.id,
      timestamp: msgTs,
      source: traceSource,
      payloadJson: {
        sessionKey: resolved.sessionKey,
        sessionName: resolved.sessionName,
        agentId: resolved.agent.id,
        dmScope: resolved.dmScope,
        route: resolved.route
          ? {
              pattern: resolved.route.pattern,
              priority: resolved.route.priority ?? null,
              policy: resolved.route.policy ?? null,
              dmScope: resolved.route.dmScope ?? null,
              session: resolved.route.session ?? null,
            }
          : null,
        peerKind: peerKind ?? (isGroup ? "group" : "dm"),
        groupId: sessionGroupId ?? null,
        threadId: threadId ?? null,
      },
    }),
  );

  return { kind: "routed", resolved, agentMode };
}
