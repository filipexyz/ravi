import type { SlackNormalizedMessage } from "./types.js";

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
