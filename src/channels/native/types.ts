import type { MessageTarget } from "../../runtime/message-types.js";
import type { ChannelChatActionContent } from "../chat-actions.js";

export interface NativeTextDeliveryRequest {
  readonly sessionName: string;
  readonly emitId?: string;
  readonly idempotencyKey: string;
  readonly target: MessageTarget;
  readonly text: string;
  /** `markdown`: `text` is the agent's Markdown, rendered by the adapter. Absent: already in the channel's format. */
  readonly format?: "markdown";
  /** Internal consumer assertion after validating a native bot's frozen terminal manifest. Never copied from a job. */
  readonly _trustedFrozenTarget?: true;
}

export interface NativeTextDeliveryResult {
  readonly provider: string;
  readonly messageId?: string;
  readonly platformMessageId?: string;
  readonly providerTimestamp?: number;
  readonly raw?: Record<string, unknown>;
}

export interface NativeTextDelivery {
  readonly channelId: string;
  supports(target: MessageTarget): boolean;
  deliverText(request: NativeTextDeliveryRequest): Promise<NativeTextDeliveryResult>;
}

export interface NativeChatActionDeliveryRequest {
  readonly sessionName: string;
  readonly emitId?: string;
  readonly idempotencyKey: string;
  readonly target: MessageTarget;
  readonly action: ChannelChatActionContent;
}

export interface NativeChatActionDeliveryResult {
  readonly provider: string;
  readonly messageId?: string;
  readonly platformMessageId?: string;
  readonly providerTimestamp?: number;
  readonly raw?: Record<string, unknown>;
}

export interface NativeChatActionDelivery {
  readonly channelId: string;
  supports(target: MessageTarget): boolean;
  executeChatAction(request: NativeChatActionDeliveryRequest): Promise<NativeChatActionDeliveryResult>;
}

/**
 * The kinds of file a native adapter is asked to deliver: the response attachment kinds plus the sticker (a small image
 * the chat shows as a sticker; no caption).
 */
export type NativeMediaKind = "image" | "video" | "audio" | "document" | "sticker";

export interface NativeMediaDeliveryRequest {
  readonly sessionName: string;
  readonly emitId?: string;
  readonly idempotencyKey: string;
  readonly target: MessageTarget;
  readonly type: NativeMediaKind;
  /** Absolute path of the local file to send. The adapter checks it before sending. */
  readonly filePath: string;
  /**
   * The SHA-256 (hex) and size the file had when the core verified it. An adapter that has to put the file somewhere
   * its transport can read (a link or a copy in a directory the transport is confined to) checks them again on what it
   * hands over, so the file that is sent is the file that was checked.
   */
  readonly sha256?: string;
  readonly size?: number;
  readonly filename?: string;
  readonly mimeType?: string;
  /**
   * The text under the file. An adapter may drop it for a kind its platform gives no caption (WhatsApp drops the
   * caption of audio and voice notes); the media still goes out, so whoever produces it tells the agent.
   */
  readonly caption?: string;
  /**
   * An audio file that is a voice note, not a music or audio file. An adapter may send it as plain audio when the
   * format cannot be a voice note on its platform (WhatsApp: only Ogg).
   */
  readonly voiceNote?: boolean;
}

export interface NativeMediaDeliveryResult {
  readonly provider: string;
  readonly messageId?: string;
  readonly platformMessageId?: string;
  readonly providerTimestamp?: number;
  readonly raw?: Record<string, unknown>;
}

export interface NativeMediaDelivery {
  readonly channelId: string;
  supports(target: MessageTarget): boolean;
  deliverMedia(request: NativeMediaDeliveryRequest): Promise<NativeMediaDeliveryResult>;
}

export interface NativePresenceDeliveryRequest {
  readonly sessionName: string;
  readonly target: MessageTarget;
  readonly active: boolean;
  readonly reason?: string;
}

export interface NativePresenceDeliveryResult {
  readonly provider: string;
  readonly status: "active" | "inactive" | "skipped";
  readonly reason?: string;
  readonly raw?: Record<string, unknown>;
}

export interface NativePresenceDelivery {
  readonly channelId: string;
  supports(target: MessageTarget): boolean;
  /**
   * Whether an active indicator on this target can be shown at all (for example, it names the message
   * or thread the platform anchors the indicator to). Omitted means yes. The channel decides; the
   * consumer uses it so that an active request it cannot show never replaces one already shown.
   */
  canShow?(target: MessageTarget): boolean;
  sendPresence(request: NativePresenceDeliveryRequest): Promise<NativePresenceDeliveryResult>;
}

export interface NativeSpeechDeliveryRequest {
  readonly sessionName: string;
  readonly emitId?: string;
  readonly target: MessageTarget;
  readonly text: string;
  readonly voice?: string;
  readonly interrupt?: boolean;
  readonly rawProvenance?: unknown;
}

export interface NativeSpeechDeliveryResult {
  readonly provider: string;
  readonly speechId?: string;
  readonly platformMessageId?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly raw?: Record<string, unknown>;
}

export interface NativeMeetingDelivery extends NativeTextDelivery {
  readonly channelId: "meet";
  deliverSpeech(request: NativeSpeechDeliveryRequest): Promise<NativeSpeechDeliveryResult>;
  leave?(request: {
    readonly sessionName: string;
    readonly target: MessageTarget;
    readonly reason?: string;
    readonly rawProvenance?: unknown;
  }): Promise<{ readonly provider: string; readonly raw?: Record<string, unknown> }>;
}
