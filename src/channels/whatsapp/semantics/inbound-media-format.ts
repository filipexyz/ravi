/**
 * How an inbound WhatsApp media message is described as text: the words the prompt uses (`[Audio]`, `[Image: <file>]`,
 * `[Audio]\nTranscript:...`). Pure, with no transcription client or file access, so the native dispatcher, which the
 * CLI registry loads, can use it too. Moved verbatim from `inbound-media.ts`, which re-exports it; behavior is pinned by
 * the pipeline golden of the Omni consumer (`src/omni/consumer-golden.test.ts`).
 */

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

export const isInboundAudio = (type: string | undefined): boolean => type === "audio" || type === "voice";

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
