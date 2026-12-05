import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import type { ChannelOutboundFinalFailure, ChannelOutboundReceipt } from "../outbound-receipts.js";

/**
 * Delivery of the completion of a thread asked for from a chat outside Slack (#1369).
 *
 * The completion is ONE outbound message to the asking chat per close. Its row is keyed by request and close
 * sequence (a reopened thread's next close has its own row; an earlier close keeps its outcome and its notice), and
 * is written BEFORE the message is handed to the outbox, with the message text frozen: a retry of the hand-off
 * publishes exactly the request the outbox already holds, even if what the text would say changed since (a Slack
 * link recorded later). Handing the message to the outbox is not delivering it:
 *
 * - `pending`: no outcome yet (or not handed off yet: `handedOffAt` null);
 * - `delivered`: the channel accepted it (the outbound receipt says sent);
 * - `failed`: the channel refused it for good, or a policy suppressed it; never retried;
 * - `held`: not confirmed after `THREAD_COMPLETION_HELD_AFTER_MS`; the channel may still deliver it later.
 *
 * The operator is told once per state that needs them (`held`, `failed`, and `delivered` after `held`). The state is
 * written first, the notice is published with keys that make a repeat a no-op, and only then is it marked told: a
 * reconciler that dies in between leaves the notice owed, and the next pass publishes it again.
 */

/** A completion not confirmed by the channel after this long is reported as held (the channel may still send it). */
export const THREAD_COMPLETION_HELD_AFTER_MS = 15 * 60_000;

export type ThreadCompletionDeliveryState = "pending" | "delivered" | "held" | "failed";
export type ThreadCompletionNoticeState = "held" | "failed" | "delivered";

export interface ThreadCompletionDelivery {
  requestId: string;
  closeSequence: number;
  idempotencyKey: string;
  /** The completion text, frozen when the close first prepared it. */
  text: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handedOffAt: number | null;
  settledAt: number | null;
  noticedState: ThreadCompletionNoticeState | null;
  noticedAt: number | null;
}

interface Row {
  request_id: string;
  close_sequence: number;
  idempotency_key: string;
  text: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handed_off_at: number | null;
  settled_at: number | null;
  noticed_state: ThreadCompletionNoticeState | null;
  noticed_at: number | null;
}

function fromRow(row: Row): ThreadCompletionDelivery {
  return {
    requestId: row.request_id,
    closeSequence: row.close_sequence,
    idempotencyKey: row.idempotency_key,
    text: row.text,
    state: row.state,
    cause: row.cause,
    handedOffAt: row.handed_off_at,
    settledAt: row.settled_at,
    noticedState: row.noticed_state,
    noticedAt: row.noticed_at,
  };
}

/**
 * The outcome the channel recorded for the completion's key, read from Ravi's own records (outbound receipt and the
 * record of a final refusal). A send that succeeded wins over an earlier refusal under the same key.
 */
export function decideThreadCompletionDelivery(input: {
  now: number;
  handedOffAt: number;
  receipt: ChannelOutboundReceipt | null;
  finalFailure: ChannelOutboundFinalFailure | null;
}): { state: Exclude<ThreadCompletionDeliveryState, "pending">; cause: string | null } | null {
  const { receipt } = input;
  if (receipt && (receipt.state === "sent" || receipt.state === "persisted" || receipt.state === "complete")) {
    // A complete receipt with a send-phase error never reached the platform (outbound-consumer.ts).
    if (receipt.state === "complete" && receipt.lastErrorPhase === "send") {
      return { state: "failed", cause: receipt.lastErrorMessage ?? "o canal recusou o envio" };
    }
    return { state: "delivered", cause: null };
  }
  if (receipt?.state === "suppressed") {
    return {
      state: "failed",
      cause: `suprimida pela política do canal (${receipt.suppressionReason ?? "sem motivo"})`,
    };
  }
  if (input.finalFailure) return { state: "failed", cause: input.finalFailure.error };
  if (input.now - input.handedOffAt >= THREAD_COMPLETION_HELD_AFTER_MS) {
    const minutes = Math.round((input.now - input.handedOffAt) / 60_000);
    const last = receipt?.lastErrorMessage ? `; último erro do canal: ${receipt.lastErrorMessage}` : "";
    return {
      state: "held",
      cause: receipt
        ? `o canal ainda não confirmou o envio depois de ${minutes} min${last}`
        : `o canal ainda não pegou a mensagem depois de ${minutes} min`,
    };
  }
  return null;
}

/**
 * The row of this close, created with the given text when it does not exist yet. An existing row keeps the text it
 * was created with: that is the text the outbox holds for this key.
 */
export function prepareThreadCompletion(input: {
  requestId: string;
  closeSequence: number;
  idempotencyKey: string;
  text: string;
  now: number;
}): ThreadCompletionDelivery {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `INSERT INTO slack_thread_completion_delivery
           (request_id, close_sequence, idempotency_key, text, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(request_id, close_sequence) DO NOTHING`,
      )
      .run(input.requestId, input.closeSequence, input.idempotencyKey, input.text, input.now, input.now),
  );
  return getThreadCompletionDelivery(input.requestId, input.closeSequence)!;
}

/** The outbox holds the message: from now on the reconciliation follows its outcome. The first time is kept. */
export function markThreadCompletionHandedOff(input: { requestId: string; closeSequence: number; now: number }): void {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `UPDATE slack_thread_completion_delivery
         SET handed_off_at = COALESCE(handed_off_at, ?), updated_at = ?
         WHERE request_id = ? AND close_sequence = ?`,
      )
      .run(input.now, input.now, input.requestId, input.closeSequence),
  );
}

export function getThreadCompletionDelivery(requestId: string, closeSequence: number): ThreadCompletionDelivery | null {
  const row = getDb()
    .prepare("SELECT * FROM slack_thread_completion_delivery WHERE request_id = ? AND close_sequence = ?")
    .get(requestId, closeSequence) as Row | undefined;
  return row ? fromRow(row) : null;
}

/**
 * Completions the reconciliation still owes something, for every close: handed off with no outcome yet, held (the
 * channel may still deliver or refuse it), refused without the operator told, or delivered after the operator was
 * told it was held.
 */
export function listOpenThreadCompletionDeliveries(): ThreadCompletionDelivery[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM slack_thread_completion_delivery
         WHERE handed_off_at IS NOT NULL
           AND (state IN ('pending','held')
             OR (state = 'failed' AND (noticed_state IS NULL OR noticed_state != 'failed'))
             OR (state = 'delivered' AND noticed_state = 'held'))
         ORDER BY handed_off_at, request_id, close_sequence`,
      )
      .all() as Row[]
  ).map(fromRow);
}

/** Moves this close's completion to an outcome; false when another reconciler already did. A refusal is final. */
export function settleThreadCompletionDelivery(input: {
  requestId: string;
  closeSequence: number;
  state: Exclude<ThreadCompletionDeliveryState, "pending">;
  cause: string | null;
  now: number;
}): boolean {
  return (
    executeWrite(getDb(), (db) =>
      db
        .prepare(
          `UPDATE slack_thread_completion_delivery
           SET state = ?, cause = ?, settled_at = ?, updated_at = ?
           WHERE request_id = ? AND close_sequence = ? AND state IN ('pending','held') AND state != ?`,
        )
        .run(input.state, input.cause, input.now, input.now, input.requestId, input.closeSequence, input.state),
    ).changes > 0
  );
}

/**
 * Records that the operator was told about the completion's current state. Called only AFTER the notice was
 * published; false when the state moved on or another reconciler already recorded it.
 */
export function markThreadCompletionNoticed(input: {
  requestId: string;
  closeSequence: number;
  state: ThreadCompletionNoticeState;
  now: number;
}): boolean {
  return (
    executeWrite(getDb(), (db) =>
      db
        .prepare(
          `UPDATE slack_thread_completion_delivery
           SET noticed_state = ?, noticed_at = ?, updated_at = ?
           WHERE request_id = ? AND close_sequence = ? AND state = ?
             AND (noticed_state IS NULL OR noticed_state != ?)`,
        )
        .run(input.state, input.now, input.now, input.requestId, input.closeSequence, input.state, input.state),
    ).changes > 0
  );
}
