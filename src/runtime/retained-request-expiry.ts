/**
 * How long a request the runtime holds on someone's behalf stays worth running,
 * and how the person is told when it is dropped instead.
 *
 * Shared by the two places that hold a request until the runtime can start it:
 * a start refused for lack of capacity (saved in the local inbox, resumed by
 * `start-admission-resume`) and a start that found the credential pool empty
 * (held in memory, resumed by `credential-wait`). Same deadline, same event,
 * same notice, same rule that only a person is told.
 */

import { logger } from "../utils/logger.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { failureNoticeSource } from "./failure-notice.js";

const log = logger.child("runtime:retained-request");

/** A held request is worth running for this long; after that it expires and is dropped without running. */
export const RETAINED_REQUEST_TTL_MS = 4 * 60 * 60_000;

export type RetainedRequestCause = "capacity" | "credential";

const CAUSE_TEXT: Record<RetainedRequestCause, string> = {
  capacity: "por falta de capacidade",
  credential: "por falta de credencial do modelo",
};

export function formatRetainedRequestExpiredNotice(receipt: string, cause: RetainedRequestCause): string {
  return `Seu pedido salvo (recibo ${receipt}) não pôde ser retomado a tempo ${CAUSE_TEXT[cause]}. Se ainda precisar, envie de novo.`;
}

/**
 * Emits `dispatch.resume_expired` for the session and, when a person sent the
 * request (it has a chat source and is not background/automation), one notice
 * to that chat. Delivery failures are logged, never thrown.
 */
export async function notifyRetainedRequestExpired(
  emit: (topic: string, payload: Record<string, unknown>) => Promise<void>,
  input: {
    sessionName: string;
    prompt: RuntimeLaunchPrompt;
    receipt: string;
    cause: RetainedRequestCause;
    /** True when this person's conversation was already told: only the runtime event. */
    suppressNotice?: boolean;
  },
): Promise<{ notified: boolean }> {
  const { sessionName, prompt, receipt, cause } = input;
  await emit(`ravi.session.${sessionName}.runtime`, {
    type: "dispatch.resume_expired",
    receipt,
    cause,
    providerHandoff: false,
    timestamp: new Date().toISOString(),
  }).catch((error) => log.warn("Failed to emit retained request expiry event", { sessionName, error }));
  // Only a person waits for this; automation turns have no one to tell.
  if (input.suppressNotice || !failureNoticeSource(prompt)) return { notified: false };
  try {
    await emit(`ravi.session.${sessionName}.response`, {
      response: formatRetainedRequestExpiredNotice(receipt, cause),
      target: prompt.source,
      _emitId: `${cause}-expired:${receipt}`,
      _pid: process.pid,
      _v: 2,
    });
  } catch (error) {
    // Not delivered: the caller may tell the same chat with its next expired message.
    log.warn("Failed to emit retained request expiry notice", { sessionName, error });
    return { notified: false };
  }
  return { notified: true };
}

/**
 * How long a confirmed restart admission's judgment covers its own immediate start.
 * It never renews the deadline: past this, or after a deferral, the clock decides.
 */
export const CREDENTIAL_ADMISSION_GRACE_MS = 5 * 60_000;

/**
 * A credential hold at or past its four-hour deadline. The clock decides, except that
 * an input a confirmed restart admission kept is not lost to the seconds its own
 * immediate start takes (B26). Nothing resets the four hours.
 */
export function credentialHoldExpired(
  message: { credentialHeld?: true; queuedAt?: number; credentialAdmittedAt?: number },
  now: number,
): boolean {
  if (message.credentialHeld !== true || message.queuedAt === undefined) return false;
  const admitted = message.credentialAdmittedAt;
  const reference =
    typeof admitted === "number" &&
    Number.isFinite(admitted) &&
    admitted <= now &&
    now - admitted <= CREDENTIAL_ADMISSION_GRACE_MS
      ? admitted
      : now;
  return message.queuedAt <= reference - RETAINED_REQUEST_TTL_MS;
}

/**
 * Tell expired credential holds apart, as one notice per person's conversation.
 * Every receipt gets its runtime event. A conversation counts as told only after a
 * notice to a person was emitted, so a bot's or automation's input never uses up
 * the person's notice in the same conversation.
 */
export async function notifyExpiredRetainedMessages(
  emit: (topic: string, payload: Record<string, unknown>) => Promise<void>,
  sessionName: string,
  messages: Array<{ pendingId?: string; launchPrompt?: RuntimeLaunchPrompt; message: { content: string } }>,
  fallbackReceipt: () => string,
  /** Shared across one recheck, so a sibling expiring later in it does not tell the same person again. */
  told = new Set<string>(),
): Promise<void> {
  for (const message of messages) {
    const prompt = message.launchPrompt ?? { prompt: message.message.content };
    const person = failureNoticeSource(prompt);
    // One notice per person in each conversation: a second person in the same thread is told too.
    const sender = person
      ? (person.contactId ?? person.platformIdentityId ?? person.normalizedSenderId ?? person.rawSenderId)
      : undefined;
    const chat = person
      ? JSON.stringify([person.channel, person.accountId, person.instanceId, person.chatId, person.threadId, sender])
      : undefined;
    const { notified } = await notifyRetainedRequestExpired(emit, {
      sessionName,
      prompt,
      receipt: message.pendingId ?? fallbackReceipt(),
      cause: "credential",
      suppressNotice: chat !== undefined && told.has(chat),
    });
    if (notified && chat) told.add(chat);
  }
}
