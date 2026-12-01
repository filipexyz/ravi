/**
 * What the Ravi core does with the media of an inbound WhatsApp message,
 * independent of the transport that delivered it: save the bytes as an agent
 * attachment, transcribe audio, describe the result in the prompt and in the
 * message metadata, and recover the media of a quoted message.
 *
 * Moved verbatim from `src/omni/consumer.ts` (slice 0 of the native WhatsApp
 * channel). The transport only tells this layer how to obtain the bytes
 * (`loadBuffer`); everything else is the same for any transport. Behavior is
 * pinned by the pipeline golden of the consumer (`src/omni/consumer-golden.test.ts`).
 */

import { readdir } from "node:fs/promises";
import { transcribeAudio } from "../../../transcribe/openai.js";
import { MAX_AUDIO_BYTES, saveToAgentAttachments } from "../../../utils/media.js";
import { logger } from "../../../utils/logger.js";

const log = logger.child("whatsapp:inbound-media");

export interface InboundMediaContent {
  type?: string;
  text?: string;
  mediaUrl?: string;
  mimeType?: string;
}

/** What was recovered from the media: the saved file and, for audio, its transcript. */
export interface InboundMediaResult {
  localPath?: string;
  transcript?: string;
}

/** What the transport is asked for: the bytes, capped for audio. */
export interface InboundMediaRequest {
  maxBytes: number | undefined;
  mimeType: string;
}

export interface ProcessInboundMediaInput {
  content: InboundMediaContent;
  externalId: string;
  agentCwd: string;
  /** Transport hook that returns the media bytes, or null when they are not available. */
  loadBuffer: (request: InboundMediaRequest) => Promise<Buffer | null>;
}

export const isInboundAudio = (type: string | undefined): boolean => type === "audio" || type === "voice";

/**
 * Process media: obtain the bytes from the transport, save them to the agent
 * attachments and transcribe audio.
 */
export async function processInboundMedia(input: ProcessInboundMediaInput): Promise<InboundMediaResult | null> {
  const { content, externalId, agentCwd } = input;
  if (!content.mediaUrl || content.type === "text" || !content.type) return null;

  const mimeType = content.mimeType ?? "application/octet-stream";
  const isAudio = isInboundAudio(content.type);
  const maxBytes = isAudio ? MAX_AUDIO_BYTES : undefined;

  const buffer = await input.loadBuffer({ maxBytes, mimeType });
  if (!buffer) return null;

  // Audio needs both: transcript for the prompt and durable file path for later editing/rendering work.
  if (isAudio) {
    let localPath: string | undefined;
    try {
      localPath = await saveToAgentAttachments(buffer, agentCwd, externalId, mimeType);
    } catch (err) {
      log.warn("Failed to save audio to agent attachments", { error: err });
    }

    try {
      const result = await transcribeAudio(buffer, mimeType);
      return { transcript: result.text, localPath };
    } catch (err) {
      log.warn("Audio transcription failed", { error: err });
      return localPath ? { localPath } : null;
    }
  }

  // Images, videos, documents, stickers: save to agent attachments
  try {
    const dest = await saveToAgentAttachments(buffer, agentCwd, externalId, mimeType);
    return { localPath: dest };
  } catch (err) {
    log.warn("Failed to save media to agent attachments", { error: err });
    return null;
  }
}

/**
 * The media fields stored with the message metadata. `mediaType` is only set
 * when something was recovered (a transcript or a file).
 */
export function inboundMediaMetadata(
  content: InboundMediaContent,
  mediaResult: InboundMediaResult | null | undefined,
): { transcription?: string; mediaPath?: string; mediaType?: string } {
  return {
    transcription: mediaResult?.transcript,
    mediaPath: mediaResult?.localPath,
    mediaType: mediaResult?.transcript || mediaResult?.localPath ? content.type : undefined,
  };
}

/**
 * Format message content as text for the prompt.
 * mediaResult comes from processInboundMedia() — undefined for text-only messages.
 */
export function formatInboundContent(content: InboundMediaContent, mediaResult?: InboundMediaResult | null): string {
  if (content.type === "text" || !content.type) {
    return content.text ?? "[message]";
  }

  if (content.type === "edit") {
    return `[Message edited]\n${content.text ?? "[message]"}`;
  }

  const isAudio = isInboundAudio(content.type);

  // Audio with transcript
  if (isAudio && mediaResult?.transcript) {
    const fileLine = mediaResult.localPath ? `\nfile: ${mediaResult.localPath}` : "";
    return `[Audio]\nTranscript:\n${mediaResult.transcript}${fileLine}`;
  }

  // Audio without transcript but with file
  if (isAudio && mediaResult?.localPath) {
    return `[Audio]\nfile: ${mediaResult.localPath}`;
  }

  if (isAudio) {
    return "[Audio]";
  }

  // Other media (image, video, document, sticker)
  const parts: string[] = [];
  const label = content.type.charAt(0).toUpperCase() + content.type.slice(1);

  if (mediaResult?.localPath) {
    parts.push(`[${label}: ${mediaResult.localPath}]`);
  } else {
    parts.push(`[${label}]`);
  }

  if (content.text) {
    parts.push(content.text);
  }

  return parts.join("\n");
}

/**
 * Find a previously-saved attachment file by message externalId.
 * Attachments are saved as `{timestamp}-{externalId}.{ext}` by saveToAgentAttachments.
 */
export async function findAttachmentByMessageId(agentCwd: string, messageId: string): Promise<string | undefined> {
  try {
    const attachDir = `${agentCwd}/attachments`;
    const safeId = messageId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const files = await readdir(attachDir);
    const match = files.find((f) => f.includes(safeId));
    return match ? `${attachDir}/${match}` : undefined;
  } catch {
    // no-cause: A missing or unreadable attachments folder means no saved file for the quoted message; the reply simply has no file line.
    return undefined;
  }
}

/** The quoted message as the transport parsed it; `recoverQuotedMedia` fills it in place. */
export interface QuotedMessageContext {
  quotedText?: string;
  quotedId?: string;
  quotedMediaType?: string;
}

/** Media fields stored with the metadata of the quoted message. */
export interface QuotedMessageMediaMetadata {
  mediaType?: string;
  transcription?: string;
  mediaPath?: string;
}

export interface RecoverQuotedMediaInput {
  replyContext: QuotedMessageContext;
  /** Stored metadata of the quoted message, when the ledger has it. */
  replyMeta: QuotedMessageMediaMetadata | null | undefined;
  agentCwd: string;
}

/**
 * If a reply references media, recover durable metadata from the quoted message:
 * the media type and the transcript go into `replyContext` (mutated in place) and
 * the saved file path is returned.
 */
export async function recoverQuotedMedia(input: RecoverQuotedMediaInput): Promise<string | undefined> {
  const { replyContext, replyMeta, agentCwd } = input;
  let replyMediaPath: string | undefined;
  if (replyContext.quotedId) {
    const transcript = replyMeta?.transcription?.trim();
    if (replyMeta?.mediaType && !replyContext.quotedMediaType) {
      replyContext.quotedMediaType = replyMeta.mediaType;
    }
    if (transcript) {
      const mediaType = replyMeta?.mediaType ?? replyContext.quotedMediaType;
      replyContext.quotedText =
        mediaType === "audio" || mediaType === "voice"
          ? `[Audio]\nTranscript:\n${transcript}`
          : `${replyContext.quotedText ?? `[${mediaType ?? "media"}]`}\nTranscript:\n${transcript}`;
    }
    if (replyMeta?.mediaPath) {
      replyMediaPath = replyMeta.mediaPath;
    }
  }

  // If reply references media but metadata has no stored path, try to find the saved attachment.
  if (replyContext.quotedId && replyContext.quotedMediaType && !replyMediaPath) {
    replyMediaPath = await findAttachmentByMessageId(agentCwd, replyContext.quotedId);
    log.debug("Reply media lookup", {
      quotedId: replyContext.quotedId,
      quotedMediaType: replyContext.quotedMediaType,
      agentCwd,
      found: !!replyMediaPath,
      path: replyMediaPath,
    });
  }
  return replyMediaPath;
}
