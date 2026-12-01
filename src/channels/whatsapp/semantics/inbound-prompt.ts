/**
 * The text and the context an inbound WhatsApp message becomes for the agent:
 * the envelope header, the quoted-message block, the message context and the
 * notice that tells the agent a message was edited. Independent of the
 * transport that delivered the message.
 *
 * Moved from `src/omni/consumer.ts` (slice 0 of the native WhatsApp channel,
 * dispatch block 2a). The functions are the former private methods of the
 * consumer; positional arguments became one object, the bodies are unchanged.
 *
 * What `src/omni/consumer-golden.test.ts` and
 * `src/omni/consumer-dispatch-golden.test.ts` pin for this layer, captured from
 * the consumer before the move: the full prompt of text, media, quote-reply,
 * group, thread, command and edit messages (header, timestamp, reply block, the
 * edit rebase notice with a dirty or clean workspace) and the context object
 * published with it. Not pinned: the `slack`, `discord` and `telegram` channel
 * names (the Omni consumer is the only caller that passes them).
 */

import { getContactName } from "../../../contacts.js";
import type { MessageActorMetadata, MessageContext } from "../../../runtime/message-types.js";
import type { WorkspaceChangeInspection } from "../../../omni/workspace-inspection.js";
import { stripJid } from "./identity.js";
import type { MessageEditInfo } from "./inbound-edit.js";
import { type InboundMediaResult, formatInboundContent } from "./inbound-media.js";

/** What the provider says the message quotes. */
export interface InboundReplyContext {
  quotedText?: string;
  quotedSender?: string;
  quotedId?: string;
  quotedMediaType?: string;
}

/** The part of the inbound payload the prompt reads. */
export interface InboundPromptMessage {
  externalId: string;
  content: {
    type: string;
    text?: string;
    mediaUrl?: string;
    mimeType?: string;
    localPath?: string;
    isVoiceNote?: boolean;
  };
}

export function channelDisplayName(channelType: string): string {
  const map: Record<string, string> = {
    "whatsapp-baileys": "WhatsApp",
    discord: "Discord",
    telegram: "Telegram",
    slack: "Slack",
  };
  return map[channelType] ?? channelType;
}

/**
 * Extract quoted/reply message context. Uses omni's normalized `replyToId`
 * (works for all channels), then enriches with WhatsApp's contextInfo when
 * available (quoted text, sender, media type).
 */
export function extractReplyContext(
  replyToId: string | undefined,
  rawPayload: Record<string, unknown> | undefined,
): InboundReplyContext | null {
  // Try WhatsApp-specific rich context first
  const whatsappContext = extractWhatsAppReplyContext(rawPayload);
  if (whatsappContext) return whatsappContext;

  // Fallback: use omni's normalized replyToId (Telegram, Discord, Slack, etc.)
  if (!replyToId) return null;
  return { quotedId: replyToId };
}

/**
 * Extract rich reply context from WhatsApp/Baileys rawPayload.
 * contextInfo lives inside message.{messageType}.contextInfo and includes
 * the full quoted message content, sender, and media type.
 */
export function extractWhatsAppReplyContext(
  rawPayload: Record<string, unknown> | undefined,
): InboundReplyContext | null {
  if (!rawPayload) return null;

  // viewOnceMessageV2 wraps the real message one level deeper
  let message = rawPayload.message as Record<string, unknown> | undefined;
  if (!message) return null;
  const viewOnce = message.viewOnceMessageV2 as Record<string, unknown> | undefined;
  if (viewOnce?.message) {
    message = viewOnce.message as Record<string, unknown>;
  }

  // All Baileys message types that can carry contextInfo
  const messageTypes = [
    "extendedTextMessage",
    "imageMessage",
    "videoMessage",
    "documentMessage",
    "audioMessage",
    "stickerMessage",
    "buttonsResponseMessage",
    "listResponseMessage",
    "contactMessage",
    "locationMessage",
  ];
  let contextInfo: Record<string, unknown> | undefined;

  for (const type of messageTypes) {
    const msgData = message[type] as Record<string, unknown> | undefined;
    if (msgData?.contextInfo) {
      contextInfo = msgData.contextInfo as Record<string, unknown>;
      break;
    }
  }

  if (!contextInfo) return null;

  const quotedId = contextInfo.stanzaId as string | undefined;
  if (!quotedId) return null;

  // Extract sender of the quoted message
  const rawParticipant = (contextInfo.participant as string) ?? (contextInfo.remoteJid as string);
  const quotedSender = rawParticipant ? stripJid(rawParticipant) : undefined;

  // Extract text and media type from quotedMessage
  const quotedMessage = contextInfo.quotedMessage as Record<string, unknown> | undefined;
  let quotedText: string | undefined;
  let quotedMediaType: string | undefined;

  if (quotedMessage) {
    // viewOnceMessageV2 inside quoted message
    let effectiveQuoted = quotedMessage;
    const qViewOnce = quotedMessage.viewOnceMessageV2 as Record<string, unknown> | undefined;
    if (qViewOnce?.message) {
      effectiveQuoted = qViewOnce.message as Record<string, unknown>;
    }

    if (typeof effectiveQuoted.conversation === "string") {
      quotedText = effectiveQuoted.conversation;
    } else if ((effectiveQuoted.extendedTextMessage as Record<string, unknown> | undefined)?.text) {
      quotedText = (effectiveQuoted.extendedTextMessage as Record<string, unknown>).text as string;
    } else if (effectiveQuoted.imageMessage) {
      const img = effectiveQuoted.imageMessage as Record<string, unknown>;
      quotedMediaType = "image";
      const caption = typeof img.caption === "string" ? img.caption : undefined;
      quotedText = caption ? `[image] ${caption}` : "[image]";
    } else if (effectiveQuoted.videoMessage) {
      const vid = effectiveQuoted.videoMessage as Record<string, unknown>;
      quotedMediaType = "video";
      const caption = typeof vid.caption === "string" ? vid.caption : undefined;
      quotedText = caption ? `[video] ${caption}` : "[video]";
    } else if (effectiveQuoted.documentMessage) {
      const doc = effectiveQuoted.documentMessage as Record<string, unknown>;
      quotedMediaType = "document";
      const caption = typeof doc.caption === "string" ? doc.caption : undefined;
      const filename = typeof doc.fileName === "string" ? doc.fileName : undefined;
      quotedText = caption ? `[document: ${filename ?? "file"}] ${caption}` : `[document: ${filename ?? "file"}]`;
    } else if (effectiveQuoted.audioMessage) {
      quotedMediaType = "audio";
      quotedText = "[audio]";
    } else if (effectiveQuoted.stickerMessage) {
      quotedMediaType = "sticker";
      quotedText = "[sticker]";
    }
  }

  return { quotedText, quotedSender, quotedId, quotedMediaType };
}

export interface FormatInboundEnvelopeInput {
  channelType: string;
  payload: InboundPromptMessage;
  isGroup: boolean;
  senderPhone: string;
  senderName: string;
  groupName: string | undefined;
  chatJid: string;
  timestamp: number;
  threadId?: string;
  mediaResult?: InboundMediaResult | null;
  replyContext?: InboundReplyContext | null;
  replyMediaPath?: string;
  /** Replaces the message content (an expanded `#command`). */
  contentOverride?: string;
  /** Says the message is one item of a media album (`formatAlbumNote`). */
  albumNote?: string;
}

export function formatInboundEnvelope(input: FormatInboundEnvelopeInput): string {
  const {
    channelType,
    payload,
    isGroup,
    senderPhone,
    senderName,
    groupName,
    chatJid,
    timestamp,
    threadId,
    mediaResult,
    replyContext,
    replyMediaPath,
    contentOverride,
    albumNote,
  } = input;
  const channelName = channelDisplayName(channelType);
  const dt = new Date(timestamp);
  const ts = dt.toLocaleString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  const dow = dt
    .toLocaleDateString("en-US", {
      timeZone: "America/Sao_Paulo",
      weekday: "short",
    })
    .toLowerCase();

  const baseContent = contentOverride ?? formatInboundContent(payload.content, mediaResult);
  const content = albumNote ? `${albumNote}\n${baseContent}` : baseContent;
  const midTag = payload.externalId ? ` mid:${payload.externalId}` : "";
  const threadTag = threadId ? ` thread:${threadId}` : "";

  // Build reply context block if present
  let replyBlock = "";
  if (replyContext?.quotedId) {
    const sender = replyContext.quotedSender
      ? getContactName(replyContext.quotedSender) || replyContext.quotedSender
      : "unknown";
    const quotedContent = replyContext.quotedText ?? "[message]";
    const mediaLine = replyMediaPath ? `\nfile: ${replyMediaPath}` : "";
    replyBlock = `\n[Replying to ${sender} mid:${replyContext.quotedId}]\n${quotedContent}${mediaLine}\n[/Replying]\n`;
  }

  if (isGroup) {
    const groupLabel = groupName || stripJid(chatJid);
    const header = `[${channelName} ${groupLabel} id:${chatJid}${threadTag}${midTag} ${ts} ${dow}] ${senderName}:`;
    return replyBlock ? `${header}${replyBlock}${content}` : `${header} ${content}`;
  }
  const nameTag = senderName !== senderPhone ? ` ${senderName}` : "";
  const header = `[${channelName} +${senderPhone}${nameTag}${midTag} ${ts} ${dow}]`;
  return replyBlock ? `${header}${replyBlock}${content}` : `${header} ${content}`;
}

export interface BuildInboundContextInput {
  channelType: string;
  accountId: string;
  instanceId: string;
  payload: Pick<InboundPromptMessage, "externalId">;
  isGroup: boolean;
  senderPhone: string;
  resolvedSenderPhone: string;
  senderName: string;
  groupName: string | undefined;
  groupMembers: string[] | undefined;
  mentionedContactsContext: MessageContext["mentionedContactsContext"] | undefined;
  chatJid: string;
  timestamp: number;
  actorMetadata?: MessageActorMetadata;
  editInfo?: MessageEditInfo | null;
}

export function buildInboundContext(input: BuildInboundContextInput): MessageContext & { instanceId: string } {
  const {
    channelType,
    accountId,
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
    timestamp,
    actorMetadata,
    editInfo,
  } = input;
  const groupId = isGroup ? stripJid(chatJid) : undefined;

  return {
    channelId: channelType,
    channelName: channelDisplayName(channelType),
    accountId,
    instanceId,
    chatId: chatJid,
    messageId: payload.externalId,
    senderId: senderPhone,
    senderName,
    senderPhone: resolvedSenderPhone,
    isGroup,
    ...(actorMetadata ?? {}),
    ...(groupName ? { groupName } : {}),
    ...(groupId ? { groupId } : {}),
    ...(groupMembers && groupMembers.length > 0 ? { groupMembers } : {}),
    ...(mentionedContactsContext && mentionedContactsContext.length > 0 ? { mentionedContactsContext } : {}),
    ...(editInfo
      ? {
          isEditedMessage: true,
          editedMessageId: editInfo.editedMessageId,
          editEventId: editInfo.editEventId,
          ...(editInfo.editedAt ? { editedAt: editInfo.editedAt } : {}),
        }
      : {}),
    timestamp,
  };
}

export function formatEditedMessageRestartNotice(
  editInfo: MessageEditInfo,
  restart: {
    aborted: boolean;
    reset: boolean;
    workspace: WorkspaceChangeInspection;
  },
): string {
  const lines = [
    "## Mensagem editada detectada pelo Omni",
    "",
    `Mensagem original: ${editInfo.editedMessageId}`,
    `Evento de edicao: ${editInfo.editEventId}`,
    `Sessao abortada: ${restart.aborted ? "sim" : "nao havia runtime ativo"}`,
    `Provider state resetado: ${restart.reset ? "sim" : "nao"}`,
  ];

  if (restart.workspace.state === "dirty") {
    lines.push(
      "",
      `Workspace do agente tem ${restart.workspace.changedFiles} arquivo(s) com alteracoes.`,
      "Antes de modificar arquivos novamente, peca autorizacao ao usuario para manter ou reverter essas alteracoes.",
      "Nao reverta nada sem autorizacao explicita.",
    );
    if (restart.workspace.preview.length > 0) {
      lines.push("", "Alteracoes detectadas:");
      for (const entry of restart.workspace.preview) {
        lines.push(`- ${entry}`);
      }
    }
  } else if (restart.workspace.state === "clean") {
    lines.push("", "Workspace do agente esta limpo. Processe a mensagem editada como substituta da anterior.");
  } else {
    lines.push(
      "",
      "O daemon nao inspeciona o workspace do agente. Antes de modificar arquivos, confira o estado local (git status).",
    );
  }

  lines.push("", "---", "");
  return lines.join("\n");
}
