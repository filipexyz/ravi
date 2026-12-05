import { executeWrite } from "../../db/write-retry.js";
import { getDb } from "../../router/router-db.js";
import type { ChannelOutboundFinalFailure, ChannelOutboundReceipt } from "../outbound-receipts.js";

/**
 * Delivery of the completion of a thread asked for from a chat outside Slack (#1369).
 *
 * The completion is ONE outbound message to the asking chat, keyed by request and close. Handing it to the outbox is
 * not delivering it: the channel may refuse it for good (an invalid recipient, a text the transport rejects), or keep
 * retrying while the phone is unreachable. This record follows that one message from hand-off to its outcome:
 *
 * - `pending`: handed to the outbox, no outcome yet;
 * - `delivered`: the channel accepted it (the outbound receipt says sent);
 * - `failed`: the channel refused it for good, or a policy suppressed it; never retried;
 * - `held`: not confirmed after `THREAD_COMPLETION_HELD_AFTER_MS`; the channel may still deliver it later.
 *
 * The operator is told once per state that needs them (`held`, then `failed` if it comes to that), in the Slack
 * thread they own and in the parent's inbox: the asking chat is exactly the one that did not get the message.
 */

/** A completion not confirmed by the channel after this long is reported as held (the channel may still send it). */
export const THREAD_COMPLETION_HELD_AFTER_MS = 15 * 60_000;

export type ThreadCompletionDeliveryState = "pending" | "delivered" | "held" | "failed";

export interface ThreadCompletionDelivery {
  requestId: string;
  idempotencyKey: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handedOffAt: number;
  settledAt: number | null;
  noticedState: "held" | "failed" | null;
  noticedAt: number | null;
}

interface Row {
  request_id: string;
  idempotency_key: string;
  state: ThreadCompletionDeliveryState;
  cause: string | null;
  handed_off_at: number;
  settled_at: number | null;
  noticed_state: "held" | "failed" | null;
  noticed_at: number | null;
}

function fromRow(row: Row): ThreadCompletionDelivery {
  return {
    requestId: row.request_id,
    idempotencyKey: row.idempotency_key,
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

/** Records the hand-off of a close's completion; a new close (reopened thread) starts over with its own key. */
export function recordThreadCompletionHandOff(input: { requestId: string; idempotencyKey: string; now: number }): void {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `INSERT INTO slack_thread_completion_delivery
           (request_id, idempotency_key, state, cause, handed_off_at, settled_at, noticed_state, noticed_at, updated_at)
         VALUES (?, ?, 'pending', NULL, ?, NULL, NULL, NULL, ?)
         ON CONFLICT(request_id) DO UPDATE SET
           idempotency_key = excluded.idempotency_key, state = 'pending', cause = NULL,
           handed_off_at = excluded.handed_off_at, settled_at = NULL, noticed_state = NULL, noticed_at = NULL,
           updated_at = excluded.updated_at
         WHERE slack_thread_completion_delivery.idempotency_key != excluded.idempotency_key`,
      )
      .run(input.requestId, input.idempotencyKey, input.now, input.now),
  );
}

export function getThreadCompletionDelivery(requestId: string): ThreadCompletionDelivery | null {
  const row = getDb().prepare("SELECT * FROM slack_thread_completion_delivery WHERE request_id = ?").get(requestId) as
    | Row
    | undefined;
  return row ? fromRow(row) : null;
}

/**
 * Completions the reconciliation still owes something: no outcome yet, held (the channel may still deliver or refuse
 * it), or refused without the operator told yet.
 */
export function listOpenThreadCompletionDeliveries(): ThreadCompletionDelivery[] {
  return (
    getDb()
      .prepare(
        `SELECT * FROM slack_thread_completion_delivery
         WHERE state IN ('pending','held') OR (state = 'failed' AND (noticed_state IS NULL OR noticed_state != 'failed'))
         ORDER BY handed_off_at`,
      )
      .all() as Row[]
  ).map(fromRow);
}

/** Moves the completion of this key to an outcome; false when another reconciler already did, or the key changed. */
export function settleThreadCompletionDelivery(input: {
  requestId: string;
  idempotencyKey: string;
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
           WHERE request_id = ? AND idempotency_key = ? AND state IN ('pending','held') AND state != ?`,
        )
        .run(input.state, input.cause, input.now, input.now, input.requestId, input.idempotencyKey, input.state),
    ).changes > 0
  );
}

/** Claims the one notice of the completion's current state (held or failed); false when already told. */
export function claimThreadCompletionNotice(input: {
  requestId: string;
  idempotencyKey: string;
  state: "held" | "failed";
  now: number;
}): boolean {
  return (
    executeWrite(getDb(), (db) =>
      db
        .prepare(
          `UPDATE slack_thread_completion_delivery
           SET noticed_state = ?, noticed_at = ?, updated_at = ?
           WHERE request_id = ? AND idempotency_key = ? AND state = ?
             AND (noticed_state IS NULL OR noticed_state != ?)`,
        )
        .run(input.state, input.now, input.now, input.requestId, input.idempotencyKey, input.state, input.state),
    ).changes > 0
  );
}

/** Gives the notice back after it could not be handed off, so the next reconciliation tries again. */
export function releaseThreadCompletionNotice(input: {
  requestId: string;
  idempotencyKey: string;
  previous: "held" | "failed" | null;
  now: number;
}): void {
  executeWrite(getDb(), (db) =>
    db
      .prepare(
        `UPDATE slack_thread_completion_delivery SET noticed_state = ?, noticed_at = NULL, updated_at = ?
         WHERE request_id = ? AND idempotency_key = ?`,
      )
      .run(input.previous, input.now, input.requestId, input.idempotencyKey),
  );
}
