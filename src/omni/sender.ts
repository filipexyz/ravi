/**
 * Omni Sender
 *
 * HTTP client for the omni REST API. Sends messages,
 * typing indicators, reactions, and media via omni-managed channel instances.
 */

import { readFileSync } from "node:fs";
import { createOmniClient, type OmniClient } from "./client.js";
import { logger } from "../utils/logger.js";
// Namespace import: a test that mocks the router database partially must still load this module.
import * as sentRecord from "../router/router-db.js";
import type { OmniUserMention } from "./mentions.js";
import {
  type GuardedSession,
  guardedSessionForInstanceChat,
  guardTextForGuardedSession,
} from "../knowledge/egress/guard.js";

const log = logger.child("omni:sender");

const MAX_RETRIES = 3;

/**
 * Determine if an error is retryable (network/server errors, not client errors).
 */
function isRetryable(err: unknown): boolean {
  if (err instanceof TypeError) return true; // fetch network error (ECONNREFUSED etc.)
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status: number }).status;
    return status >= 500; // Only retry 5xx, not 4xx
  }
  return false; // Don't retry unknown errors (could be application bugs)
}

export interface OmniSenderOptions {
  /** Knowledge guard row for (Omni instance UUID, normalized JID); defaults to the knowledge.db lookup. */
  knowledgeGuard?: (instanceId: string, to: string) => GuardedSession | null;
  /**
   * Records the provider id of a sent message as Ravi's (the daemon passes `dbRecordChannelSentMessage`). Off by
   * default: a sender built elsewhere (a CLI command, a test) writes nothing.
   */
  recordSentMessage?: (input: { providerMessageId: string; instanceId: string }) => void;
}

export class OmniSender {
  private client: OmniClient;
  private knowledgeGuard: (instanceId: string, to: string) => GuardedSession | null;
  private recordSentMessage: (input: { providerMessageId: string; instanceId: string }) => void;

  constructor(apiUrl: string, apiKey: string, options: OmniSenderOptions = {}) {
    this.client = createOmniClient({ baseUrl: apiUrl, apiKey });
    this.knowledgeGuard = options.knowledgeGuard ?? ((instanceId, to) => guardedSessionForInstanceChat(instanceId, to));
    this.recordSentMessage = options.recordSentMessage ?? (() => {});
  }

  /**
   * Proof for another account of Ravi that receives this message: Ravi wrote it, not the person whose number this
   * instance uses. Never fails a send that already happened.
   */
  private recordSent(instanceId: string, messageId: string | undefined): void {
    if (!messageId) return;
    try {
      this.recordSentMessage({ providerMessageId: messageId, instanceId });
    } catch (err) {
      log.warn("Failed to record the provider id of a sent message", { instanceId, error: err });
    }
  }

  /**
   * Last hop of the Knowledge egress guard: a text bound for a packet
   * conversation passes the guard even when an upstream path skipped it.
   */
  private guardKnowledgeEgress(instanceId: string, to: string, text: string): string {
    return this.guardKnowledgeEgressDetailed(instanceId, to, text).text;
  }

  private guardKnowledgeEgressDetailed(
    instanceId: string,
    to: string,
    text: string,
  ): { text: string; guarded: boolean } {
    let guarded: GuardedSession | null = null;
    try {
      guarded = this.knowledgeGuard(instanceId, to);
    } catch (err) {
      log.warn("Knowledge guard lookup failed", { instanceId, error: err });
    }
    return guarded ? { text: guardTextForGuardedSession(text, guarded).text, guarded: true } : { text, guarded: false };
  }

  /**
   * Retry wrapper with exponential backoff.
   */
  private async withRetry<T>(operation: () => Promise<T>, context: string): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      try {
        return await operation();
      } catch (err) {
        lastError = err;
        if (attempt < MAX_RETRIES && isRetryable(err)) {
          const delayMs = attempt * 1000;
          log.warn(`${context} failed (attempt ${attempt}/${MAX_RETRIES}), retrying in ${delayMs}ms`, { error: err });
          await new Promise((r) => setTimeout(r, delayMs));
        } else {
          break;
        }
      }
    }
    throw lastError;
  }

  /**
   * Send a text message via omni.
   */
  async send(
    instanceId: string,
    to: string,
    text: string,
    optionsOrThreadId?: string | { threadId?: string; mentions?: OmniUserMention[] },
  ): Promise<{ messageId?: string }> {
    const original = text;
    const guard = this.guardKnowledgeEgressDetailed(instanceId, to, text);
    text = guard.text;
    // Only a text the guard emptied is dropped; anything else goes as before.
    if (guard.guarded && original.trim() && !text.trim()) {
      log.warn("Message dropped by the Knowledge egress guard", { instanceId });
      return {};
    }
    try {
      const options =
        typeof optionsOrThreadId === "string" ? { threadId: optionsOrThreadId } : (optionsOrThreadId ?? {});
      const result = (await this.withRetry(
        () =>
          this.client.messages.send({
            instanceId,
            to,
            text,
            ...(options.threadId ? { threadId: options.threadId } : {}),
            ...(options.mentions?.length ? { mentions: options.mentions } : {}),
          }),
        `send(${instanceId})`,
      )) as { messageId?: string };
      this.recordSent(instanceId, result.messageId);
      return { messageId: result.messageId };
    } catch (err) {
      log.error("Failed to send message", { instanceId, to, error: err });
      throw err;
    }
  }

  /**
   * Send a typing presence indicator.
   * @param active - true = start typing, false = stop (paused)
   */
  async sendTyping(instanceId: string, to: string, active = true): Promise<void> {
    try {
      await this.client.messages.sendPresence({
        instanceId,
        to,
        type: active ? "typing" : "paused",
        duration: active ? 30_000 : 0,
      });
    } catch (err) {
      // Typing indicators are best-effort — don't throw
      log.debug("Failed to send typing indicator", { instanceId, to, active, error: err });
    }
  }

  /**
   * Send an emoji reaction to a message.
   */
  async sendReaction(instanceId: string, to: string, messageId: string, emoji: string): Promise<void> {
    try {
      await this.withRetry(
        () => this.client.messages.sendReaction({ instanceId, to, messageId, emoji }),
        `sendReaction(${instanceId})`,
      );
    } catch (err) {
      log.error("Failed to send reaction", { instanceId, to, messageId, emoji, error: err });
      throw err;
    }
  }

  /**
   * Delete a channel message sent by the current instance.
   */
  async deleteMessage(instanceId: string, to: string, messageId: string): Promise<void> {
    try {
      await this.withRetry(
        () => this.client.messages.deleteChannel({ instanceId, channelId: to, messageId }),
        `deleteMessage(${instanceId})`,
      );
    } catch (err) {
      log.error("Failed to delete message", { instanceId, to, messageId, error: err });
      throw err;
    }
  }

  /**
   * Edit a channel message sent by the current instance.
   */
  async editMessage(instanceId: string, to: string, messageId: string, text: string): Promise<void> {
    text = this.guardKnowledgeEgress(instanceId, to, text);
    try {
      await this.withRetry(
        () => this.client.messages.editChannel({ instanceId, channelId: to, messageId, text }),
        `editMessage(${instanceId})`,
      );
    } catch (err) {
      log.error("Failed to edit message", { instanceId, to, messageId, error: err });
      throw err;
    }
  }

  /**
   * Send a media file (image, video, document, audio).
   * Reads the file as base64 and sends via omni.
   */
  async sendMedia(
    instanceId: string,
    to: string,
    localPath: string,
    type: "image" | "video" | "audio" | "document",
    filename: string,
    caption?: string,
    voiceNote?: boolean,
  ): Promise<{ messageId?: string }> {
    if (caption) caption = this.guardKnowledgeEgress(instanceId, to, caption);
    try {
      const data = readFileSync(localPath);
      const base64 = data.toString("base64");
      const result = await this.client.messages.sendMedia({
        instanceId,
        to,
        type,
        base64,
        filename,
        caption,
        ...(voiceNote ? { voiceNote: true } : {}),
      });
      this.recordSent(instanceId, result.messageId);
      return { messageId: result.messageId };
    } catch (err) {
      log.error("Failed to send media", { instanceId, to, localPath, type, error: err });
      throw err;
    }
  }

  /**
   * Send a WhatsApp sticker.
   *
   * Omni exposes stickers as a dedicated contract instead of generic media.
   * Using /messages/send/media with type=sticker returns 400 on WhatsApp.
   */
  async sendSticker(instanceId: string, to: string, localPath: string): Promise<{ messageId?: string }> {
    try {
      const data = readFileSync(localPath);
      const base64 = data.toString("base64");
      const result = await this.client.messages.sendSticker({
        instanceId,
        to,
        base64,
      });
      this.recordSent(instanceId, result.messageId);
      return { messageId: result.messageId };
    } catch (err) {
      log.error("Failed to send sticker", { instanceId, to, localPath, error: err });
      throw err;
    }
  }

  /**
   * Mark messages as read in a chat.
   */
  async markRead(instanceId: string, chatId: string, messageIds: string[]): Promise<void> {
    try {
      await this.client.messages.batchMarkRead({
        instanceId,
        chatId,
        messageIds,
      });
    } catch (err) {
      // Best-effort — don't throw
      log.debug("Failed to mark messages as read", { instanceId, chatId, error: err });
    }
  }

  /**
   * Get the underlying omni client for advanced operations (CLI commands).
   */
  getClient(): OmniClient {
    return this.client;
  }
}

/**
 * The daemon's Omni sender: every id it sends goes to Ravi's send record, which a sibling account that receives the
 * message in a direct chat reads to tell an agent account of Ravi from a person who shares the number.
 */
export function createRecordingOmniSender(apiUrl: string, apiKey: string): OmniSender {
  return new OmniSender(apiUrl, apiKey, { recordSentMessage: (input) => sentRecord.dbRecordChannelSentMessage(input) });
}
