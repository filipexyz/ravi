/**
 * The dispatch of an inbound WhatsApp message: from the normalized message to
 * the prompt the agent receives, independent of the transport that delivered
 * it. This is the entry point for both callers:
 *
 * - the Omni consumer (`src/omni/consumer.ts`), which publishes the result with
 *   `publishSessionPrompt`;
 * - the native WhatsApp driver, which publishes the same result through
 *   `acceptResolvedChannelIngress` (see `toResolvedChannelIngress`).
 *
 * `dispatchInbound` runs `resolveInboundRoute` (route, gates, session commit:
 * `inbound-route.ts`) and, once a session is committed, builds the prompt:
 * group and mention context, media, quoted message, the `>>` and `!!`
 * prefixes, sentinel observation, `/slash` and `#command` handling and the
 * restart of an edited turn. It never publishes. The caller publishes the
 * `publish` result and settles its own redelivery bookkeeping from the other
 * outcomes:
 *
 * - `pending`: no route, the sender or chat is held for review. Terminal.
 * - `ignored`: a gate or a `/slash` command ended the message. Terminal.
 * - `failed`: the message did not reach a terminal outcome (a `#command` that
 *   cannot be expanded, a message row that could not be saved). A retry may
 *   process it again.
 * - `publish`: publish `payload` to `session.name`. Before publishing, an
 *   active delivery (`delivery: "active"`) opens the turn (typing indicator,
 *   active target) unless `payload._skipTurn` is set, and announces
 *   `replyAnnouncement` when present.
 *
 * Moved from `src/omni/consumer.ts` (slice 0 of the native WhatsApp channel,
 * dispatch block 2b). The transport enters through `InboundDispatchPorts`:
 * the media bytes, the group metadata cache, the text reply of a `/slash`
 * command and the abort of a running turn.
 *
 * What `src/omni/consumer-golden.test.ts` and
 * `src/omni/consumer-dispatch-golden.test.ts` pin for this layer, captured from
 * the consumer before the move (commit 5e7999f3): everything published
 * (prompt, source, context, commands, delivery flags), the slash handler input,
 * the sentinel prompt, the command expansion and failure traces and events, the
 * edit restart (abort, reset, trace, rebase prompt) and the contact interaction
 * and message rows. Not pinned: log messages (the logger name changed from
 * `omni:consumer` to `whatsapp:inbound-dispatch`).
 */

import { channelMessagePrefixDelivery, parseChannelMessagePrefix } from "../../message-prefix.js";
import { expandRaviCommandPrompt, RaviCommandError } from "../../../commands/index.js";
import { getContactName, recordInbound } from "../../../contacts.js";
import { nats } from "../../../nats.js";
import { expandHome } from "../../../router/index.js";
import { dbGetMessageMeta } from "../../../router/router-db.js";
import { resetSession } from "../../../router/sessions.js";
import type { AgentConfig } from "../../../router/types.js";
import type {
  MessageActorMetadata,
  MessageContext,
  MessageTarget,
  RaviCommandPromptMetadata,
} from "../../../runtime/message-types.js";
import {
  buildRuntimeMessageEditRebasePlan,
  renderRuntimeMessageEditRebasePrompt,
  summarizeRuntimeMessageEditRebasePlan,
  type RuntimeMessageEditRebasePlan,
} from "../../../runtime/session-rebase.js";
import type { RuntimeAbortProvenance } from "../../../runtime/session-dispatcher.js";
import { recordRuntimeTraceEvent } from "../../../session-trace/runtime-trace.js";
import { inspectAgentWorkspaceChanges, type WorkspaceChangeInspection } from "../../../omni/workspace-inspection.js";
import { handleSlashCommand } from "../../../slash/index.js";
import { logger } from "../../../utils/logger.js";
import type { ResolvedChannelIngressRequest, ChannelIngressRequest } from "../../backend.js";
import { buildInboundGroupContext } from "./group-context.js";
import { resolveGroupName } from "./group-labels.js";
import type { MessageEditInfo } from "./inbound-edit.js";
import {
  inboundMediaMetadata,
  processInboundMedia,
  recoverQuotedMedia,
  type InboundMediaRequest,
} from "./inbound-media.js";
import {
  buildInboundContext,
  extractReplyContext,
  formatEditedMessageRestartNotice,
  formatInboundEnvelope,
} from "./inbound-prompt.js";
import {
  type InboundRouteInput,
  type InboundRouteOutcome,
  resolveInboundRoute,
  saveInboundMessageMeta,
} from "./inbound-route.js";
import { formatAlbumNote, inboundAlbums, readAlbumItem } from "./inbound-album.js";
import { rawPayloadString } from "./raw-payload.js";

const log = logger.child("whatsapp:inbound-dispatch");

/** The inbound message after identity and mention normalization. */
export interface InboundDispatchMessage {
  externalId: string;
  chatId: string;
  from: string;
  content: {
    type: string;
    text?: string;
    mediaUrl?: string;
    mimeType?: string;
    localPath?: string;
    isVoiceNote?: boolean;
  };
  replyToId?: string;
  rawPayload?: Record<string, unknown>;
}

export interface InboundDispatchInput
  extends Omit<InboundRouteInput, "contentType" | "contentPreview" | "resolvedSenderPhone"> {
  /** The sender's phone as the identity layer resolved it (the raw sender phone when no better one is known). */
  resolvedSenderPhone: string;
  message: InboundDispatchMessage;
  /** The edit this message makes, when it is one. */
  editInfo: MessageEditInfo | null;
  /** Set when the quote reply was already announced before routing. */
  quoteReplyAnnounced: boolean;
}

/** What the transport provides to the dispatch. */
export interface InboundDispatchPorts<TGroupMetadata extends { name?: string | null } = { name?: string | null }> {
  /** Group metadata from the transport's cache or API. */
  resolveGroupMetadata(input: {
    accountId: string;
    instanceId: string;
    chatId: string;
    channel: string;
    fallbackName: string | undefined;
  }): Promise<TGroupMetadata | null>;
  /** The member labels of the group, as the prompt lists them. */
  formatGroupMembers(metadata: TGroupMetadata | null): string[] | undefined;
  /** The media bytes, or null when they are not available. */
  loadMedia(
    request: InboundMediaRequest & {
      instanceId: string;
      chatId: string;
      externalId: string;
      mediaUrl: string | undefined;
    },
  ): Promise<Buffer | null>;
  /** Sends a text reply into a chat of the instance (the answer to a `/slash` command). */
  sendText(chatId: string, text: string): Promise<void>;
  /** Aborts the running turn of a session; true when a runtime was active. */
  abortRuntimeSession?: (sessionName: string, provenance: RuntimeAbortProvenance) => boolean;
  /**
   * Whether a quote reply answers a question Ravi asked this person and still waits on. Such a
   * reply is the answer, not a request to the agent: it is still announced, and its prompt is
   * recorded without a turn, as a `!!` message is. Asked before the caller announces the reply,
   * which is what closes the question. Without this port no reply is treated as an answer.
   */
  answersPersonQuestion?: (reply: InboundReplyAnnouncement) => boolean;
}

/** A quote reply announced to the approval and question flows (`ravi.inbound.reply`). */
export type InboundReplyAnnouncement = {
  targetMessageId: string;
  text: string;
  senderId: string;
  senderJid: string;
  instanceId: string;
  accountId: string;
  /**
   * Marked only when true: a person-bound question lives in a direct chat without a thread, and
   * a message id is not unique across chats on every platform.
   */
  isGroup?: true;
  threadId?: string;
};

/** The text a message becomes for an agent, and the delivery flags the publisher reads. */
export interface InboundPromptPayload {
  [key: string]: unknown;
  prompt: string;
  commands?: RaviCommandPromptMetadata[];
  source?: MessageTarget;
  _humanUrgent: boolean;
  context: MessageContext & { instanceId: string };
  deliveryBarrier?: "after_response";
  deliveryBarrierSource?: "explicit";
  _skipTurn?: true;
}

export type InboundDispatchResult =
  | { kind: "pending"; isNew: boolean }
  | { kind: "ignored"; reason: string }
  | { kind: "failed"; reason: "command_failed" }
  | { kind: "failed"; reason: "message_meta_save_failed"; error: unknown }
  | {
      kind: "publish";
      /** `sentinel` observes silently; `active` opens a turn unless `payload._skipTurn` is set. */
      delivery: "sentinel" | "active";
      session: { key: string; name: string };
      canonical: { chatId: string; messageId: string };
      payload: InboundPromptPayload;
      /** The target an active delivery opens its turn on. */
      source: MessageTarget | null;
      /** Announce a quote reply to the approval flow (`ravi.inbound.reply`). */
      replyAnnouncement: InboundReplyAnnouncement | null;
    };

export async function dispatchInbound<TGroupMetadata extends { name?: string | null }>(
  input: InboundDispatchInput,
  ports: InboundDispatchPorts<TGroupMetadata>,
): Promise<InboundDispatchResult> {
  const { message } = input;
  const route: InboundRouteOutcome = resolveInboundRoute({
    ...input,
    contentType: message.content?.type ?? null,
    contentPreview: message.content?.text ?? null,
  });
  if (route.kind === "pending") return route;
  if (route.kind === "ignored") return { kind: "ignored", reason: route.reason };
  return buildInboundPublication(input, ports, route);
}

async function buildInboundPublication<TGroupMetadata extends { name?: string | null }>(
  input: InboundDispatchInput,
  ports: InboundDispatchPorts<TGroupMetadata>,
  route: Extract<InboundRouteOutcome, { kind: "routed" }>,
): Promise<InboundDispatchResult> {
  const {
    message: payload,
    routerConfig,
    event,
    channelType,
    instanceId,
    sessionChannel,
    effectiveAccountId,
    chatJid,
    canonicalChatId,
    isGroup,
    threadId,
    senderPhone,
    resolvedSenderPhone,
    rawPayload,
    actor,
    editInfo,
  } = input;
  const effectiveActorMetadata = actor.metadata;
  const { resolved, agentMode } = route;
  const { sessionName, agent } = resolved;
  recordInboundContactInteraction(effectiveActorMetadata);

  // Resolve sender display name: pushName (from rawPayload) → contacts DB → phone
  const pushName = rawPayloadString(rawPayload, "pushName");
  const senderName =
    pushName || getContactName(resolvedSenderPhone) || getContactName(senderPhone) || resolvedSenderPhone;

  // Resolve group metadata from local Omni cache/API, then fall back to the inbound payload.
  const rawGroupName = isGroup ? resolveGroupName(rawPayload, chatJid) : undefined;
  const groupMetadata = isGroup
    ? await ports.resolveGroupMetadata({
        accountId: effectiveAccountId,
        instanceId,
        chatId: chatJid,
        channel: channelType,
        fallbackName: rawGroupName,
      })
    : null;
  const { groupName, groupMembers, mentionedContactsContext } = buildInboundGroupContext({
    isGroup,
    rawPayload,
    channel: sessionChannel,
    instanceId,
    rawGroupName,
    transportName: groupMetadata?.name,
    transportMembers: ports.formatGroupMembers(groupMetadata),
  });

  // Process media (download from omni disk → agent attachments, transcribe audio)
  const agentCwd = expandHome(agent.cwd);
  const mediaResult = await processInboundMedia({
    content: payload.content,
    externalId: payload.externalId,
    agentCwd,
    loadBuffer: (request) =>
      ports.loadMedia({
        ...request,
        instanceId,
        chatId: payload.chatId,
        externalId: payload.externalId,
        mediaUrl: payload.content.mediaUrl,
      }),
  });

  let metaSaveFailure: { error: unknown } | null = null;
  try {
    saveInboundMessageMeta({
      externalId: payload.externalId,
      chatJid,
      actorMetadata: effectiveActorMetadata,
      extra: inboundMediaMetadata(payload.content, mediaResult),
    });
  } catch (error) {
    metaSaveFailure = { error };
  }
  if (metaSaveFailure) {
    return { kind: "failed", reason: "message_meta_save_failed", error: metaSaveFailure.error };
  }

  // Extract reply/quoted message context (works across all channels)
  const replyContext = extractReplyContext(payload.replyToId, rawPayload);

  // If reply references media, recover durable metadata from the quoted message.
  const replyMediaPath = replyContext
    ? await recoverQuotedMedia({
        replyContext,
        replyMeta: replyContext.quotedId ? dbGetMessageMeta(replyContext.quotedId) : null,
        agentCwd,
      })
    : undefined;

  const rawText = editInfo?.newText ?? payload.content.text ?? "";
  const leadingPrefix = editInfo ? null : parseChannelMessagePrefix(payload.content.text);
  const prefixDelivery = channelMessagePrefixDelivery(leadingPrefix);
  const _skipTurn = prefixDelivery._skipTurn === true;
  const promptPayload = leadingPrefix
    ? { ...payload, content: { ...payload.content, text: leadingPrefix.body } }
    : payload;
  const promptText = leadingPrefix?.body ?? rawText;
  const humanUrgent = !leadingPrefix && isUrgentInboundText(rawText);
  const context = buildInboundContext({
    channelType,
    accountId: effectiveAccountId,
    instanceId,
    payload,
    isGroup,
    senderPhone,
    resolvedSenderPhone,
    senderName,
    groupName,
    groupMembers,
    mentionedContactsContext,
    chatJid,
    timestamp: event.timestamp,
    actorMetadata: effectiveActorMetadata,
    editInfo,
  });
  const canonical = { chatId: canonicalChatId, messageId: payload.externalId };
  const session = { key: resolved.sessionKey, name: sessionName };
  const albumItem = readAlbumItem(rawPayload);
  const albumNote = albumItem
    ? formatAlbumNote(
        payload.externalId ? inboundAlbums.recordItem(chatJid, albumItem.parentId, payload.externalId) : null,
      )
    : undefined;

  if (agentMode === "sentinel") {
    const sentinelEnvelope = formatInboundEnvelope({
      channelType,
      payload: promptPayload,
      isGroup,
      senderPhone,
      senderName,
      groupName,
      chatJid,
      timestamp: event.timestamp,
      threadId,
      mediaResult,
      replyContext,
      replyMediaPath,
      albumNote,
    });
    // Sentinel: observe silently, no typing indicator, no source
    return {
      kind: "publish",
      delivery: "sentinel",
      session,
      canonical,
      source: null,
      replyAnnouncement: null,
      payload: {
        prompt: `${sentinelEnvelope}\n(sentinel — observe, use whatsapp dm send --execute to reply if instructed)`,
        _humanUrgent: humanUrgent,
        context,
        ...prefixDelivery,
      },
    };
  }

  // Check for slash commands before emitting to agent
  if (rawText.startsWith("/")) {
    const handled = await handleSlashCommand({
      text: rawText,
      messageId: payload.externalId,
      senderId: senderPhone,
      chatId: chatJid,
      isGroup,
      channelType,
      accountId: effectiveAccountId,
      routerConfig,
      send: async (_accId, cId, text) => {
        await ports.sendText(cId, text);
      },
    });
    if (handled) {
      return { kind: "ignored", reason: "slash_command_handled" };
    }
  }

  // Active mode: send typing indicator, emit prompt with source
  const source: MessageTarget = {
    channel: channelType,
    accountId: effectiveAccountId,
    instanceId,
    chatId: chatJid,
    canonicalChatId,
    ...(threadId ? { threadId } : {}),
    ...(payload.externalId ? { sourceMessageId: payload.externalId } : {}),
    ...effectiveActorMetadata,
  };

  const commandExpansion = await expandInboundRaviCommand({
    rawText: promptText,
    sessionName,
    sessionKey: resolved.sessionKey,
    agent,
    source,
    context,
  });
  if (commandExpansion.status === "failed") {
    return { kind: "failed", reason: "command_failed" };
  }

  const envelope = formatInboundEnvelope({
    channelType,
    payload: promptPayload,
    isGroup,
    senderPhone,
    senderName,
    groupName,
    chatJid,
    timestamp: event.timestamp,
    threadId,
    mediaResult,
    replyContext,
    replyMediaPath,
    contentOverride: commandExpansion.content,
    albumNote,
  });
  const editRebasePlan = editInfo
    ? buildRuntimeMessageEditRebasePlan({
        sessionName,
        sessionKey: resolved.sessionKey,
        agentId: agent.id,
        chatId: chatJid,
        editedMessageId: editInfo.editedMessageId,
        editEventId: editInfo.editEventId,
        editedPrompt: envelope,
      })
    : null;
  const editRestart =
    editInfo && editRebasePlan
      ? await prepareEditedMessageRestart(ports, {
          sessionName,
          sessionKey: resolved.sessionKey,
          agent,
          source,
          context,
          editInfo,
          agentCwd,
          rebasePlan: editRebasePlan,
        })
      : null;
  const finalEnvelope =
    editRestart && editInfo && editRebasePlan
      ? renderRuntimeMessageEditRebasePrompt({
          restartNotice: formatEditedMessageRestartNotice(editInfo, editRestart),
          plan: editRebasePlan,
        })
      : envelope;

  // A quote reply is announced to the approval/poll flow, unless it already was before routing.
  const replyAnnouncement: InboundReplyAnnouncement | null =
    !input.quoteReplyAnnounced && payload.replyToId && payload.content.text
      ? {
          targetMessageId: payload.replyToId,
          text: payload.content.text,
          senderId: senderPhone,
          senderJid: payload.from,
          instanceId,
          accountId: effectiveAccountId,
          ...(isGroup ? { isGroup: true as const } : {}),
          ...(threadId ? { threadId } : {}),
        }
      : null;
  // An edit keeps its own path: its restart is already prepared by now.
  const answersPersonQuestion =
    replyAnnouncement !== null && !editInfo && ports.answersPersonQuestion?.(replyAnnouncement) === true;

  return {
    kind: "publish",
    delivery: "active",
    session,
    canonical,
    source,
    replyAnnouncement,
    payload: {
      prompt: finalEnvelope,
      commands: commandExpansion.commands,
      source,
      _humanUrgent: humanUrgent || Boolean(editInfo),
      context,
      ...prefixDelivery,
      ...(answersPersonQuestion ? { _skipTurn: true as const } : {}),
    },
  };
}

/**
 * The form the native channel backend takes: the unresolved request the driver
 * built from the transport event, plus what the dispatch decided.
 */
export function toResolvedChannelIngress(
  request: ChannelIngressRequest,
  publish: Extract<InboundDispatchResult, { kind: "publish" }>,
): ResolvedChannelIngressRequest {
  return {
    request,
    canonical: publish.canonical,
    session: publish.session,
    prompt: {
      ...publish.payload,
      prompt: publish.payload.prompt,
      source: { ...(publish.source ?? {}) },
      context: { ...publish.payload.context },
    },
  };
}

/** Messages that open with an urgency marker reach the agent flagged as urgent. */
function isUrgentInboundText(text: string): boolean {
  const normalized = text.trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.startsWith("urgent") ||
    normalized.startsWith("urgent:") ||
    normalized.startsWith("urgente") ||
    normalized.startsWith("urgente:") ||
    normalized.startsWith("p0:")
  );
}

function recordInboundContactInteraction(actorMetadata: MessageActorMetadata): void {
  if (actorMetadata.actorType !== "contact" || !actorMetadata.contactId) return;
  try {
    recordInbound(actorMetadata.contactId);
  } catch (error) {
    log.warn("Failed to record inbound contact interaction", {
      contactId: actorMetadata.contactId,
      error,
    });
  }
}

interface RaviCommandInput {
  rawText: string;
  sessionName: string;
  sessionKey: string;
  agent: AgentConfig;
  source: MessageTarget;
  context: MessageContext;
}

async function expandInboundRaviCommand(
  input: RaviCommandInput,
): Promise<{ status: "ready"; content?: string; commands?: RaviCommandPromptMetadata[] } | { status: "failed" }> {
  if (!input.rawText.trimStart().startsWith("#")) {
    return { status: "ready" };
  }

  try {
    const expanded = expandRaviCommandPrompt(
      {
        prompt: input.rawText,
        source: input.source,
        context: input.context,
      },
      { agent: input.agent },
    );
    const commandMetadata = expanded.commands?.at(-1);
    if (!commandMetadata) {
      return { status: "ready" };
    }

    recordRuntimeTraceEvent({
      sessionKey: input.sessionKey,
      sessionName: input.sessionName,
      agentId: input.agent.id,
      eventType: "command.invoked",
      eventGroup: "command",
      status: "expanded",
      source: input.source,
      messageId: input.context.messageId,
      payloadJson: commandMetadata,
    });

    return {
      status: "ready",
      content: expanded.prompt,
      commands: expanded.commands,
    };
  } catch (error) {
    if (error instanceof RaviCommandError) {
      await emitInboundRaviCommandFailure(input, error);
      return { status: "failed" };
    }
    throw error;
  }
}

async function emitInboundRaviCommandFailure(input: RaviCommandInput, error: RaviCommandError): Promise<void> {
  recordRuntimeTraceEvent({
    sessionKey: input.sessionKey,
    sessionName: input.sessionName,
    agentId: input.agent.id,
    eventType: "command.failed",
    eventGroup: "command",
    status: "failed",
    source: input.source,
    messageId: input.context.messageId,
    error: error.message,
    payloadJson: {
      code: error.code,
      commandId: error.commandId ?? null,
      originalText: input.rawText,
    },
  });

  await nats
    .emit(`ravi.session.${input.sessionName}.runtime`, {
      type: "command.failed",
      code: error.code,
      commandId: error.commandId ?? null,
      error: error.message,
      source: input.source,
      context: input.context,
      timestamp: new Date().toISOString(),
    })
    .catch((emitError) => {
      log.warn("Failed to emit command failure runtime event", {
        sessionName: input.sessionName,
        error: emitError,
      });
    });

  await nats
    .emit(`ravi.session.${input.sessionName}.response`, {
      error: error.message,
      target: input.source,
      _emitId: Math.random().toString(36).slice(2, 8),
      _instanceId: input.source.instanceId,
      _pid: process.pid,
      _v: 2,
    })
    .catch((emitError) => {
      log.warn("Failed to emit command failure response", {
        sessionName: input.sessionName,
        error: emitError,
      });
    });
}

async function prepareEditedMessageRestart(
  ports: Pick<InboundDispatchPorts, "abortRuntimeSession">,
  input: {
    sessionName: string;
    sessionKey: string;
    agent: AgentConfig;
    source: MessageTarget;
    context: MessageContext;
    editInfo: MessageEditInfo;
    agentCwd: string;
    rebasePlan: RuntimeMessageEditRebasePlan;
  },
): Promise<{
  aborted: boolean;
  reset: boolean;
  workspace: WorkspaceChangeInspection;
}> {
  const aborted =
    ports.abortRuntimeSession?.(input.sessionName, {
      source: "omni",
      action: "message.edited",
      reason: "message_edited_restart",
      actor: input.source.normalizedSenderId ?? input.context.senderId,
      correlationId: input.editInfo.editEventId,
      request: {
        messageId: input.editInfo.editedMessageId,
        editEventId: input.editInfo.editEventId,
      },
    }) ?? false;
  const reset = resetSession(input.sessionKey);
  const workspace = await inspectAgentWorkspaceChanges(input.agentCwd);

  try {
    recordRuntimeTraceEvent({
      sessionKey: input.sessionKey,
      sessionName: input.sessionName,
      agentId: input.agent.id,
      eventType: "channel.message.edited",
      eventGroup: "channel",
      status: "restarted",
      source: input.source,
      messageId: input.editInfo.editedMessageId,
      payloadJson: {
        editEventId: input.editInfo.editEventId,
        editSource: input.editInfo.source,
        editedAt: input.editInfo.editedAt ?? null,
        aborted,
        reset,
        workspace,
        rebase: summarizeRuntimeMessageEditRebasePlan(input.rebasePlan),
      },
    });
  } catch (error) {
    log.warn("Failed to record message edit restart trace", {
      sessionName: input.sessionName,
      messageId: input.editInfo.editedMessageId,
      error,
    });
  }

  log.info("Message edit restarted runtime session", {
    sessionName: input.sessionName,
    sessionKey: input.sessionKey,
    agentId: input.agent.id,
    editedMessageId: input.editInfo.editedMessageId,
    editEventId: input.editInfo.editEventId,
    aborted,
    reset,
    workspaceState: workspace.state,
    changedFiles: workspace.changedFiles,
    rebase: summarizeRuntimeMessageEditRebasePlan(input.rebasePlan),
  });

  return { aborted, reset, workspace };
}
