/**
 * A thread decision a person owns also gets its own card, posted as a separate message in that person's direct
 * conversation with the app (the "owner DM"), instead of only living inside the thread's root card.
 *
 * Channel-free: this module keeps one row per card ("emission") and decides what each card must show. A channel adapter
 * (Slack today) posts the card, records where it went and edits it when the decision moves on. The row is also the
 * proof of origin for a click: a click answers only when it arrives on the very message recorded here, for the
 * revision the card showed, and the clicker resolves to the decision's owner (the owner check is the core's, as for
 * every card answer).
 *
 * One card per (decision, revision, surface, recipient). A new revision of the question gets a new card; the old one is
 * settled to say the question changed. An answered or withdrawn decision settles its card (no buttons).
 *
 * Spec: decisions (card in the owner's DM).
 */

import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import type { Decision } from "./types.js";

export type DecisionCardSurface = "owner_dm";
export type DecisionCardEmissionStatus = "pending" | "shown" | "settled" | "failed";
/** What a settled card says, decided here from the decision's current state. */
export type DecisionCardSettledState = "answered" | "revised" | "withdrawn" | "superseded";

export interface DecisionCardEmission {
  readonly id: string;
  readonly decisionId: string;
  readonly revision: number;
  readonly surface: DecisionCardSurface;
  readonly recipientContactId: string;
  readonly status: DecisionCardEmissionStatus;
  readonly instanceId: string | null;
  readonly conversationRef: string | null;
  readonly messageRef: string | null;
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
  status: DecisionCardEmissionStatus;
  instance_id: string | null;
  conversation_ref: string | null;
  message_ref: string | null;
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
    status: row.status,
    instanceId: row.instance_id,
    conversationRef: row.conversation_ref,
    messageRef: row.message_ref,
    settledState: row.settled_state,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
  };
}

const SELECT = "SELECT * FROM decision_card_emissions";

/** The card's stable id: the same decision, revision and recipient always name the same card. */
export function ownerCardEmissionId(decisionId: string, revision: number, contactId: string): string {
  return `dce_${decisionId}_${revision}_${contactId}`;
}

/** A decision that gets a card in its owner's DM: open, asked by a thread, and owned by one person. */
export function decisionWantsOwnerCard(decision: Decision): boolean {
  return (
    decision.status === "open" &&
    decision.origin.type === "thread" &&
    decision.ownerType === "human" &&
    typeof decision.ownerId === "string" &&
    decision.ownerId.trim().length > 0
  );
}

/** Creates the pending card for the decision's current revision when it wants one; never changes an existing row. */
export function ensureOwnerCardEmission(decision: Decision, now = Date.now()): DecisionCardEmission | null {
  if (!decisionWantsOwnerCard(decision)) return null;
  const contactId = decision.ownerId!.trim();
  const id = ownerCardEmissionId(decision.id, decision.revision, contactId);
  runThreadMutation(
    getDb(),
    `INSERT OR IGNORE INTO decision_card_emissions
      (id,decision_id,revision,surface,recipient_contact_id,status,created_at,updated_at)
      VALUES (?,?,?,'owner_dm',?,'pending',?,?)`,
    id,
    decision.id,
    decision.revision,
    contactId,
    now,
    now,
  );
  return getOwnerCardEmission(id);
}

export function getOwnerCardEmission(id: string): DecisionCardEmission | null {
  const row = getDb().query(`${SELECT} WHERE id=?`).get(id) as EmissionRow | null;
  return row ? rowToEmission(row) : null;
}

export function listOwnerCardEmissions(decisionId: string): DecisionCardEmission[] {
  return (
    getDb().query(`${SELECT} WHERE decision_id=? ORDER BY revision, created_at`).all(decisionId) as EmissionRow[]
  ).map(rowToEmission);
}

/**
 * Cards with work due now, oldest first: a pending card (to post), or a shown card whose decision is no longer open at
 * its revision (to settle). A shown card still current is not work, so it never crowds out a pending one.
 */
export function listOwnerCardWork(now = Date.now(), limit = 25): DecisionCardEmission[] {
  return (
    getDb()
      .query(
        `SELECT e.* FROM decision_card_emissions e LEFT JOIN decisions d ON d.id = e.decision_id
         WHERE e.next_attempt_at <= ? AND (e.status = 'pending'
           OR (e.status = 'shown' AND (d.id IS NULL OR d.status <> 'open' OR d.revision <> e.revision)))
         ORDER BY e.created_at LIMIT ?`,
      )
      .all(now, limit) as EmissionRow[]
  ).map(rowToEmission);
}

/** The card was posted at this message of this conversation: from now on a click there may answer. */
export function markOwnerCardShown(
  id: string,
  where: { instanceId: string; conversationRef: string; messageRef: string },
  now = Date.now(),
): boolean {
  return (
    runThreadMutation(
      getDb(),
      `UPDATE decision_card_emissions SET status='shown',instance_id=?,conversation_ref=?,message_ref=?,
        last_error=NULL,next_attempt_at=0,updated_at=? WHERE id=? AND status='pending'`,
      where.instanceId,
      where.conversationRef,
      where.messageRef,
      now,
      id,
    ).changes > 0
  );
}

/** The card now says the decision's final state and offers nothing to click. */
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

/**
 * The card could not be posted for a reason a retry will not fix (no DM with the app, unknown platform user): the
 * decision stays answerable on the thread's root card, which keeps its buttons for it.
 */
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

/** Attempts after which a card that never got posted gives up (the root card keeps its buttons). */
export const OWNER_CARD_MAX_POST_ATTEMPTS = 10;

/** A transient failure: try again later (bounded backoff). A card never posted gives up after a bounded number. */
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
      WHERE id=? AND status IN ('pending','shown')`,
    now + delay,
    reason.slice(0, 200),
    now,
    id,
  );
}

/**
 * What a card must show now, read from the decision's current state (never from an event): `open` while the decision
 * is open at the card's revision; otherwise the settled state. A missing decision settles as withdrawn.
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
 * The shown card a click arrived on, or null: the same decision and revision, the same conversation and message the
 * Ravi recorded when it posted the card, still open. Who clicked is checked by the caller (the owner check).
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

/** True when the decision's current revision has a shown card in its owner's DM: the thread root then omits its buttons. */
export function decisionHasShownOwnerCard(decision: Pick<Decision, "id" | "revision">): boolean {
  return Boolean(
    getDb()
      .query(`SELECT 1 FROM decision_card_emissions WHERE decision_id=? AND revision=? AND status='shown' LIMIT 1`)
      .get(decision.id, decision.revision),
  );
}

/** The open decisions the thread's root card still offers buttons for: those without a shown card in the owner's DM. */
export function decisionsOfferedOnThreadRoot<T extends Pick<Decision, "id" | "revision">>(pending: readonly T[]): T[] {
  return pending.filter((decision) => !decisionHasShownOwnerCard(decision));
}

/** The card posted at this message, whatever its state, or null: tells a click's receipt where to go. */
export function findOwnerCardByMessage(conversationRef: string, messageRef: string): DecisionCardEmission | null {
  const row = getDb()
    .query(`${SELECT} WHERE conversation_ref=? AND message_ref=? LIMIT 1`)
    .get(conversationRef, messageRef) as EmissionRow | null;
  return row ? rowToEmission(row) : null;
}
