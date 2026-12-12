/**
 * An open thread decision a person owns comes back to the end of that person's direct conversation with the app (the
 * "owner DM") while it stays unanswered: a copy of its card, with the question and one button per option, posted as a
 * new message at the end once the place where the person last saw it (the thread's root card, when it lives in that
 * DM, or the last copy) has been pushed up by the conversation.
 *
 * Channel-free: this module keeps one row per copy ("emission") and decides, with plain rules over plain signals,
 * when the next copy is due, which copies leave the conversation and what each copy shows. A channel adapter (Slack
 * today) posts, edits and removes the copies and supplies the signals (how many messages came after the place the
 * person last saw the decision). The row is also the proof of origin for a click: a click answers only when it
 * arrives on the very message recorded here, for the revision that copy showed, while it is the copy in force, and the
 * clicker resolves to the decision's owner (the owner check is the core's, as for every card answer). The answer goes
 * through the one answer path, so two copies (or a copy and the root) answering at once record one answer.
 *
 * Noise ceiling: at most one copy in force per decision (a new copy retires the previous one, which the adapter
 * removes from the conversation); a copy only for a decision that blocks its thread; a minimum interval between
 * copies; at most OWNER_CARD_MAX_COPIES copies per revision and none after OWNER_CARD_TTL_MS since the question. Once
 * the decision is answered, changed or withdrawn, no new copy is posted and the copy in force is rewritten to say so,
 * without buttons.
 *
 * Spec: decisions (the decision comes back to the end of the owner's DM).
 */

import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import type { Decision } from "./types.js";

export type DecisionCardSurface = "owner_dm";
/**
 * pending: to post; shown: the copy in force (a click there may answer); retired: replaced by a newer copy, to remove
 * from the conversation; removed: its removal was handed to the channel; settled: rewritten to the decision's final
 * state; failed: could not be posted (the root card is still where the decision is answered).
 */
export type DecisionCardEmissionStatus = "pending" | "shown" | "retired" | "removed" | "settled" | "failed";
/** What a settled copy says, decided here from the decision's current state. */
export type DecisionCardSettledState = "answered" | "revised" | "withdrawn" | "superseded";

/** Messages after the place the person last saw the decision that make it "old" in the conversation. */
export const OWNER_CARD_REMIND_AFTER_MESSAGES = 5;
/** Minimum time between two copies of the same decision, whatever the conversation does. */
export const OWNER_CARD_MIN_INTERVAL_MS = 15 * 60_000;
/** At most this many copies per revision of the question. */
export const OWNER_CARD_MAX_COPIES = 6;
/** No new copy this long after the question was asked (or last reworded). */
export const OWNER_CARD_TTL_MS = 24 * 60 * 60_000;

export interface DecisionCardEmission {
  readonly id: string;
  readonly decisionId: string;
  readonly revision: number;
  readonly surface: DecisionCardSurface;
  readonly recipientContactId: string;
  /** 1 for the first copy of a revision, then 2, 3, … */
  readonly copy: number;
  readonly status: DecisionCardEmissionStatus;
  readonly instanceId: string | null;
  readonly conversationRef: string | null;
  readonly messageRef: string | null;
  /** When the copy was recorded as shown (ms). */
  readonly postedAt: number | null;
  readonly settledState: DecisionCardSettledState | null;
  readonly attempts: number;
  readonly nextAttemptAt: number;
  readonly lastError: string | null;
}

interface EmissionRow {
  id: string;
  decision_id: string;
  revision: number;
  surface: DecisionCardSurface;
  recipient_contact_id: string;
  copy: number;
  status: DecisionCardEmissionStatus;
  instance_id: string | null;
  conversation_ref: string | null;
  message_ref: string | null;
  posted_at: number | null;
  settled_state: DecisionCardSettledState | null;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}

function rowToEmission(row: EmissionRow): DecisionCardEmission {
  return {
    id: row.id,
    decisionId: row.decision_id,
    revision: row.revision,
    surface: row.surface,
    recipientContactId: row.recipient_contact_id,
    copy: row.copy,
    status: row.status,
    instanceId: row.instance_id,
    conversationRef: row.conversation_ref,
    messageRef: row.message_ref,
    postedAt: row.posted_at,
    settledState: row.settled_state,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
  };
}

const SELECT = "SELECT * FROM decision_card_emissions";

/** A copy's stable id: the same decision, revision, recipient and copy number always name the same copy. */
export function ownerCardEmissionId(decisionId: string, revision: number, contactId: string, copy = 1): string {
  return `dce_${decisionId}_${revision}_${contactId}_${copy}`;
}

/** A decision that may come back to its owner's DM: open, blocking its thread, asked by a thread, owned by one person. */
export function decisionWantsOwnerCard(decision: Decision): boolean {
  return (
    decision.status === "open" &&
    decision.blocks === true &&
    decision.origin.type === "thread" &&
    decision.ownerType === "human" &&
    typeof decision.ownerId === "string" &&
    decision.ownerId.trim().length > 0
  );
}

function insertCopy(decision: Decision, copy: number, now: number): DecisionCardEmission | null {
  const contactId = decision.ownerId!.trim();
  const id = ownerCardEmissionId(decision.id, decision.revision, contactId, copy);
  runThreadMutation(
    getDb(),
    `INSERT OR IGNORE INTO decision_card_emissions
      (id,decision_id,revision,surface,recipient_contact_id,copy,status,created_at,updated_at)
      VALUES (?,?,?,'owner_dm',?,?,'pending',?,?)`,
    id,
    decision.id,
    decision.revision,
    contactId,
    copy,
    now,
    now,
  );
  return getOwnerCardEmission(id);
}

/**
 * Written with the question (same write): the first copy of this revision, pending. It is posted only when it is due
 * (ownerCardCopyDue). Decisions asked before this release have no row and never come back.
 */
export function ensureOwnerCardEmission(decision: Decision, now = Date.now()): DecisionCardEmission | null {
  if (!decisionWantsOwnerCard(decision)) return null;
  return insertCopy(decision, 1, now);
}

export function getOwnerCardEmission(id: string): DecisionCardEmission | null {
  const row = getDb().query(`${SELECT} WHERE id=?`).get(id) as EmissionRow | null;
  return row ? rowToEmission(row) : null;
}

export function listOwnerCardEmissions(decisionId: string): DecisionCardEmission[] {
  return (getDb().query(`${SELECT} WHERE decision_id=? ORDER BY revision, copy`).all(decisionId) as EmissionRow[]).map(
    rowToEmission,
  );
}

/** Decisions with copies that may need work now: something to post, edit or remove. Oldest first. */
export function listOwnerCardDecisionsWithWork(now = Date.now(), limit = 25): string[] {
  return (
    getDb()
      .query(
        `SELECT e.decision_id AS id, MIN(e.created_at) AS first FROM decision_card_emissions e
         WHERE e.status IN ('pending','shown','retired') AND e.next_attempt_at <= ?
         GROUP BY e.decision_id ORDER BY first LIMIT ?`,
      )
      .all(now, limit) as Array<{ id: string }>
  ).map((row) => row.id);
}

/**
 * What the place where the person last saw the decision looks like now, supplied by the channel adapter:
 * `anchorAt` is when that place was posted (ms) and `messagesAfter` how many messages of the conversation came after
 * it; `anchorAt` null means the decision is not visible anywhere in that conversation (the thread lives elsewhere and
 * no copy is in force).
 */
export interface OwnerCardSignals {
  readonly now: number;
  readonly anchorAt: number | null;
  readonly messagesAfter: number;
}

/**
 * Whether the decision's next copy is due at the end of the conversation: the decision may come back
 * (decisionWantsOwnerCard), its question is younger than OWNER_CARD_TTL_MS, fewer than OWNER_CARD_MAX_COPIES copies of
 * this revision were shown, the last copy (if any) is at least OWNER_CARD_MIN_INTERVAL_MS old, and the place where the
 * person last saw it is missing from the conversation or was pushed up by OWNER_CARD_REMIND_AFTER_MESSAGES messages.
 */
export function ownerCardCopyDue(
  decision: Decision,
  copies: readonly Pick<DecisionCardEmission, "revision" | "status" | "postedAt">[],
  signals: OwnerCardSignals,
): boolean {
  if (!decisionWantsOwnerCard(decision)) return false;
  if (signals.now - decision.revisedAt >= OWNER_CARD_TTL_MS) return false;
  const thisRevision = copies.filter((copy) => copy.revision === decision.revision);
  const posted = thisRevision.filter((copy) => copy.postedAt !== null);
  if (posted.length >= OWNER_CARD_MAX_COPIES) return false;
  const lastPostedAt = Math.max(0, ...posted.map((copy) => copy.postedAt ?? 0));
  if (lastPostedAt > 0 && signals.now - lastPostedAt < OWNER_CARD_MIN_INTERVAL_MS) return false;
  if (signals.anchorAt === null) return true;
  return signals.messagesAfter >= OWNER_CARD_REMIND_AFTER_MESSAGES;
}

/** The next copy of the decision's current revision, pending (a no-op when one is already pending). */
export function nextOwnerCardCopy(decision: Decision, now = Date.now()): DecisionCardEmission | null {
  if (!decisionWantsOwnerCard(decision)) return null;
  const copies = listOwnerCardEmissions(decision.id).filter((copy) => copy.revision === decision.revision);
  const pending = copies.find((copy) => copy.status === "pending");
  if (pending) return pending;
  const last = Math.max(0, ...copies.map((copy) => copy.copy));
  return insertCopy(decision, last + 1, now);
}

/** The copy was posted at this message of this conversation: from now on a click there may answer. */
export function markOwnerCardShown(
  id: string,
  where: { instanceId: string; conversationRef: string; messageRef: string },
  now = Date.now(),
): boolean {
  return (
    runThreadMutation(
      getDb(),
      `UPDATE decision_card_emissions SET status='shown',instance_id=?,conversation_ref=?,message_ref=?,posted_at=?,
        last_error=NULL,next_attempt_at=0,updated_at=? WHERE id=? AND status='pending'`,
      where.instanceId,
      where.conversationRef,
      where.messageRef,
      now,
      now,
      id,
    ).changes > 0
  );
}

/**
 * Every other shown copy of the decision leaves the conversation: a click on it answers nothing from now on, and the
 * adapter removes it. Called once a newer copy is in force, so there is at most one copy in force.
 */
export function retireOwnerCardCopiesExcept(decisionId: string, keepId: string, now = Date.now()): number {
  return runThreadMutation(
    getDb(),
    `UPDATE decision_card_emissions SET status='retired',next_attempt_at=0,updated_at=?
      WHERE decision_id=? AND id<>? AND status='shown'`,
    now,
    decisionId,
    keepId,
  ).changes;
}

/** The removal of a retired copy was handed to the channel. */
export function markOwnerCardRemoved(id: string, now = Date.now()): boolean {
  return (
    runThreadMutation(
      getDb(),
      `UPDATE decision_card_emissions SET status='removed',last_error=NULL,updated_at=? WHERE id=? AND status='retired'`,
      now,
      id,
    ).changes > 0
  );
}

/** The copy now says the decision's final state and offers nothing to click (or, never posted, will never be). */
export function markOwnerCardSettled(id: string, state: DecisionCardSettledState, now = Date.now()): boolean {
  return (
    runThreadMutation(
      getDb(),
      `UPDATE decision_card_emissions SET status='settled',settled_state=?,last_error=NULL,updated_at=?
        WHERE id=? AND status IN ('pending','shown')`,
      state,
      now,
      id,
    ).changes > 0
  );
}

/** The copy could not be posted for a reason a retry will not fix (no DM with the app). */
export function markOwnerCardFailed(id: string, reason: string, now = Date.now()): boolean {
  return (
    runThreadMutation(
      getDb(),
      `UPDATE decision_card_emissions SET status='failed',last_error=?,updated_at=? WHERE id=? AND status='pending'`,
      reason.slice(0, 200),
      now,
      id,
    ).changes > 0
  );
}

/** Attempts after which a copy that never got posted gives up. */
export const OWNER_CARD_MAX_POST_ATTEMPTS = 10;

/**
 * A transient failure: try this copy again later (bounded backoff). A copy never posted gives up after a bounded
 * number of attempts; a copy to edit or remove is retried (its click is already refused or settled meanwhile).
 */
export function deferOwnerCard(id: string, reason: string, now = Date.now()): void {
  const row = getOwnerCardEmission(id);
  if (!row) return;
  if (row.status === "pending" && row.attempts + 1 >= OWNER_CARD_MAX_POST_ATTEMPTS) {
    markOwnerCardFailed(id, `GAVE_UP: ${reason}`, now);
    return;
  }
  const delay = Math.min(300_000, 30_000 * 2 ** Math.min(row.attempts, 4));
  runThreadMutation(
    getDb(),
    `UPDATE decision_card_emissions SET attempts=attempts+1,next_attempt_at=?,last_error=?,updated_at=?
      WHERE id=? AND status IN ('pending','shown','retired')`,
    now + delay,
    reason.slice(0, 200),
    now,
    id,
  );
}

/**
 * What a copy must show now, read from the decision's current state (never from an event): `open` while the decision
 * is open at the copy's revision; otherwise the settled state. A missing decision settles as withdrawn.
 */
export function ownerCardTargetState(
  emission: Pick<DecisionCardEmission, "decisionId" | "revision">,
  read: (id: string) => Decision | null,
): "open" | DecisionCardSettledState {
  const decision = read(emission.decisionId);
  if (!decision) return "withdrawn";
  // Recording the answer moves the decision one revision past the question it answered.
  if (decision.status === "answered") return emission.revision === decision.revision - 1 ? "answered" : "revised";
  if (decision.status === "superseded") {
    if (emission.revision !== decision.revision) return "revised";
    return decision.supersededBy ? "superseded" : "withdrawn";
  }
  return decision.revision === emission.revision ? "open" : "revised";
}

/**
 * The copy in force a click arrived on, or null: the same decision and revision, the same conversation and message the
 * Ravi recorded when it posted that copy, still the copy in force. Who clicked is checked by the caller (owner check).
 */
export function findShownOwnerCard(click: {
  decisionId: string;
  revision: number;
  conversationRef: string;
  messageRef: string;
}): DecisionCardEmission | null {
  const row = getDb()
    .query(
      `${SELECT} WHERE decision_id=? AND revision=? AND status='shown' AND conversation_ref=? AND message_ref=? LIMIT 1`,
    )
    .get(click.decisionId, click.revision, click.conversationRef, click.messageRef) as EmissionRow | null;
  return row ? rowToEmission(row) : null;
}

/** The copy posted at this message, whatever its state, or null: tells a click's receipt where to go. */
export function findOwnerCardByMessage(conversationRef: string, messageRef: string): DecisionCardEmission | null {
  const row = getDb()
    .query(`${SELECT} WHERE conversation_ref=? AND message_ref=? LIMIT 1`)
    .get(conversationRef, messageRef) as EmissionRow | null;
  return row ? rowToEmission(row) : null;
}
