/**
 * Waits for the outcome of one `CHANNEL_OUTBOUND` job, for a command that wants to say "delivered" or "failed" instead
 * of only "queued" (an agent that sends a media file has no other way to know it went out).
 *
 * The channel runner reports every outcome twice: a delivery event on `ravi.session.<session>.delivery` (for a
 * failure too) and the outbound receipt (for a send). Both are read; whichever speaks first wins. A failure that the
 * runner will retry is not an outcome: the wait goes on until the time is up, then reports `pending`.
 */

import { type ChannelOutboundReceipt, getChannelOutboundReceipt } from "./outbound-receipts.js";
import { nats } from "../nats.js";

export const OUTBOUND_OUTCOME_DEFAULT_TIMEOUT_MS = 30_000;
const OUTBOUND_OUTCOME_POLL_MS = 500;

export type ChannelOutboundOutcome =
  | {
      readonly status: "delivered";
      readonly provider?: string;
      readonly messageId?: string;
      readonly deliveredAt?: number;
    }
  | { readonly status: "failed"; readonly reason?: string; readonly error?: string }
  /** Nothing final in time: the job is still queued or retrying. */
  | { readonly status: "pending"; readonly lastError?: string };

export interface WaitForOutboundOutcomeInput {
  readonly sessionName: string;
  readonly jobId: string;
  readonly idempotencyKey: string;
  readonly timeoutMs?: number;
}

export interface WaitForOutboundOutcomeDependencies {
  readonly subscribe?: (
    topic: string,
    options: { signal: AbortSignal },
  ) => AsyncIterable<{ data: Record<string, unknown> }>;
  readonly getReceipt?: (idempotencyKey: string) => ChannelOutboundReceipt | null;
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function outcomeFromEvent(
  data: Record<string, unknown>,
  input: WaitForOutboundOutcomeInput,
): ChannelOutboundOutcome | null {
  const sameJob = data.jobId === input.jobId || data.idempotencyKey === input.idempotencyKey;
  if (!sameJob) return null;
  if (data.status === "delivered") {
    const provider = textOf(data.provider);
    const messageId = textOf(data.messageId);
    return {
      status: "delivered",
      ...(provider ? { provider } : {}),
      ...(messageId ? { messageId } : {}),
      ...(typeof data.deliveredAt === "number" ? { deliveredAt: data.deliveredAt } : {}),
    };
  }
  // `dropped` is a policy outcome (suppressed or not deliverable): final as well.
  if (data.status === "dropped" || (data.status === "failed" && data.retryable === false)) {
    const reason = textOf(data.reason);
    const error = textOf(data.error);
    return { status: "failed", ...(reason ? { reason } : {}), ...(error ? { error } : {}) };
  }
  return null;
}

/** Resolves with the first final outcome, or `pending` when the time is up. Never rejects on a lost connection. */
export async function waitForChannelOutboundOutcome(
  input: WaitForOutboundOutcomeInput,
  dependencies: WaitForOutboundOutcomeDependencies = {},
): Promise<ChannelOutboundOutcome> {
  const timeoutMs = input.timeoutMs ?? OUTBOUND_OUTCOME_DEFAULT_TIMEOUT_MS;
  const subscribe =
    dependencies.subscribe ??
    ((topic: string, options: { signal: AbortSignal }) => nats.subscribe(topic, { signal: options.signal }));
  const getReceipt = dependencies.getReceipt ?? getChannelOutboundReceipt;
  const sleep = dependencies.sleep ?? sleepAbortable;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let lastError: string | undefined;

  const fromEvents = (async (): Promise<ChannelOutboundOutcome | null> => {
    try {
      for await (const event of subscribe(`ravi.session.${input.sessionName}.delivery`, {
        signal: controller.signal,
      })) {
        const outcome = outcomeFromEvent(event.data, input);
        if (outcome) return outcome;
        if (event.data.jobId === input.jobId && typeof event.data.error === "string") lastError = event.data.error;
      }
    } catch {
      // no-cause: a lost event connection only loses this path; the receipt poll below still decides.
    }
    return null;
  })();

  const fromReceipt = (async (): Promise<ChannelOutboundOutcome | null> => {
    while (!controller.signal.aborted) {
      try {
        const receipt = getReceipt(input.idempotencyKey);
        if (receipt) {
          if (receipt.lastErrorMessage) lastError = receipt.lastErrorMessage;
          // `sent` is already out on the platform; the later states are only bookkeeping.
          if (receipt.state === "sent" || receipt.state === "persisted" || receipt.state === "complete") {
            return {
              status: "delivered",
              ...(receipt.provider ? { provider: receipt.provider } : {}),
              ...(receipt.deliveryMessageId || receipt.platformMessageId
                ? { messageId: (receipt.deliveryMessageId ?? receipt.platformMessageId) as string }
                : {}),
              ...(receipt.sentAt !== undefined ? { deliveredAt: receipt.sentAt } : {}),
            };
          }
          if (receipt.state === "suppressed") {
            return { status: "failed", reason: receipt.suppressionReason ?? "suppressed" };
          }
        }
      } catch {
        // no-cause: the receipt table is read again on the next tick; a read error is not an outcome.
      }
      await sleep(OUTBOUND_OUTCOME_POLL_MS, controller.signal);
    }
    return null;
  })();

  try {
    const first = await Promise.race([
      fromEvents.then((outcome) => outcome ?? new Promise<null>(() => {})),
      fromReceipt.then((outcome) => outcome ?? new Promise<null>(() => {})),
      new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null), { once: true })),
    ]);
    return first ?? { status: "pending", ...(lastError ? { lastError } : {}) };
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
