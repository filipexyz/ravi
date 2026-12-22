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
