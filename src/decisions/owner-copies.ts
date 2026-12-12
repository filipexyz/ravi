/**
 * An open thread decision a person owns comes back to the end of that person's direct conversation with the app (the
 * "owner DM") while it stays unanswered. Convergent design: every pass computes the DESIRED state from the decision
 * alone and compares it with the OBSERVED state (one row per copy the Ravi posted, with what the channel CONFIRMED
 * about it), then takes the smallest action, idempotent by its key. No transition is remembered as an event.
 *
 * Desired, per decision:
 * - open, blocking, asked by a thread, owned by one person, younger than OWNER_COPY_TTL_MS since it was first asked:
 *   exactly one copy in force at the end of the owner's DM showing the open card of the current revision;
 * - answered, withdrawn, superseded, or open past the TTL: no copy offers buttons; every posted copy shows the final note.
 *
 * Observed, per copy: phase `posting` (handed to the channel, message id not known yet), `live` (message id known;
 * `drawnKey` is what the channel confirmed it shows; `actionKey` an edit or removal handed off and not yet confirmed),
 * `done` (final note confirmed on a closed decision), `gone` (removal confirmed) or `failed` (terminal, with the reason).
 *
 * The copy in force is DERIVED, never stored: the live copy of the current revision, for the current owner, with the
 * highest sequence number. So there is never a second copy in force to retire in another write; every other live copy
 * is removed. Every write is a compare-and-set, so two passes never do the same thing twice.
 *
 * Noise ceiling, per decision (all revisions together): at most OWNER_COPY_MAX copies, at least OWNER_COPY_MIN_INTERVAL_MS
 * between two posts, a post only once the place the person last saw the decision was pushed up by
 * OWNER_COPY_REMIND_AFTER_MESSAGES messages (or the decision is not visible in that conversation at all).
 *
 * Channel-free: a channel adapter (Slack today) supplies the signals, resolves the conversation and hands the actions to
 * its outbox. Spec: decisions (the decision comes back to the end of the owner's DM).
 */

import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { getDecision } from "./store.js";
import type { Decision } from "./types.js";

/** Messages after the place the person last saw the decision that make it "old" in the conversation. */
export const OWNER_COPY_REMIND_AFTER_MESSAGES = 5;
/** Minimum time between two posts for the same decision. */
export const OWNER_COPY_MIN_INTERVAL_MS = 15 * 60_000;
/** At most this many copies per decision, whatever its revisions. */
export const OWNER_COPY_MAX = 6;
/** No copy offers buttons this long after the decision was first asked. */
export const OWNER_COPY_TTL_MS = 24 * 60 * 60_000;
/** A post or an action without the channel's answer for this long is a failure. */
export const OWNER_COPY_RECEIPT_TIMEOUT_MS = 10 * 60_000;
/** An edit or removal the channel refused this many times leaves the copy failed. */
export const OWNER_COPY_MAX_ACTION_ATTEMPTS = 5;
/** Decisions read per page of a pass. */
export const OWNER_COPY_PAGE = 50;

export type OwnerCopyPhase = "posting" | "live" | "done" | "gone" | "failed";
export type OwnerCopyFinal = "answered" | "withdrawn" | "superseded" | "expired";
/** What one copy must show now: the open card of a revision, a final note, or nothing (removed). */
export type OwnerCopyTarget =
  | { readonly kind: "open"; readonly revision: number }
  | { readonly kind: "final"; readonly state: OwnerCopyFinal }
  | { readonly kind: "delete" };

export interface OwnerCopy {
  readonly id: string;
  readonly decisionId: string;
  readonly revision: number;
  readonly seq: number;
  readonly recipientContactId: string;
  readonly accountId: string;
  readonly instanceId: string;
  /** The conversation the copy was posted to, recorded at the post; every later edit or removal goes there. */
  readonly conversationRef: string;
  readonly canonicalChatId: string;
  readonly postKey: string;
  readonly messageRef: string | null;
  readonly postedAt: number;
  readonly phase: OwnerCopyPhase;
  readonly drawnKey: string | null;
  readonly actionKey: string | null;
  readonly actionTarget: string | null;
  readonly actionAt: number | null;
  readonly attempts: number;
  readonly lastError: string | null;
}

interface Row {
  id: string;
  decision_id: string;
  revision: number;
  seq: number;
  recipient_contact_id: string;
  account_id: string;
  instance_id: string;
  conversation_ref: string;
  canonical_chat_id: string;
  post_key: string;
  message_ref: string | null;
  posted_at: number;
  phase: OwnerCopyPhase;
  drawn_key: string | null;
  action_key: string | null;
  action_target: string | null;
  action_at: number | null;
  attempts: number;
  last_error: string | null;
}

function toCopy(row: Row): OwnerCopy {
  return {
    id: row.id,
    decisionId: row.decision_id,
    revision: row.revision,
    seq: row.seq,
    recipientContactId: row.recipient_contact_id,
    accountId: row.account_id,
    instanceId: row.instance_id,
    conversationRef: row.conversation_ref,
    canonicalChatId: row.canonical_chat_id,
    postKey: row.post_key,
    messageRef: row.message_ref,
    postedAt: row.posted_at,
    phase: row.phase,
    drawnKey: row.drawn_key,
    actionKey: row.action_key,
    actionTarget: row.action_target,
    actionAt: row.action_at,
    attempts: row.attempts,
    lastError: row.last_error,
  };
}

const TABLE = "decision_owner_copies";

export function ownerCopyId(decisionId: string, seq: number): string {
  return `doc_${decisionId}_${seq}`;
}

/** The decision may have a copy with buttons now (see the module comment). */
export function decisionWantsOwnerCopy(decision: Decision, now: number): boolean {
  return (
    decision.status === "open" &&
    decision.blocks === true &&
    decision.origin.type === "thread" &&
    decision.ownerType === "human" &&
    typeof decision.ownerId === "string" &&
    decision.ownerId.trim().length > 0 &&
    now - decision.askedAt < OWNER_COPY_TTL_MS
  );
}

export function listOwnerCopies(decisionId: string): OwnerCopy[] {
  return (getDb().query(`SELECT * FROM ${TABLE} WHERE decision_id=? ORDER BY seq`).all(decisionId) as Row[]).map(
    toCopy,
  );
}

export function getOwnerCopy(id: string): OwnerCopy | null {
  const row = getDb().query(`SELECT * FROM ${TABLE} WHERE id=?`).get(id) as Row | null;
  return row ? toCopy(row) : null;
}

/** One page of decisions with a copy not yet terminal (posting or live), by id after `after`. */
export function pageOwnerCopyDecisions(after: string, limit = OWNER_COPY_PAGE): string[] {
  return (
    getDb()
      .query(
        `SELECT DISTINCT decision_id AS id FROM ${TABLE} WHERE phase IN ('posting','live') AND decision_id>?
         ORDER BY decision_id LIMIT ?`,
      )
      .all(after, limit) as Array<{ id: string }>
  ).map((row) => row.id);
}

/** One page of decisions that may want a copy (open, blocking, thread, person, within the TTL), by id after `after`. */
export function pageOwnerCopyCandidates(after: string, now: number, limit = OWNER_COPY_PAGE): string[] {
  return (
    getDb()
      .query(
        `SELECT id FROM decisions WHERE status='open' AND blocks=1 AND origin_type='thread' AND owner_type='human'
         AND asked_at>? AND id>? ORDER BY id LIMIT ?`,
      )
      .all(now - OWNER_COPY_TTL_MS, after, limit) as Array<{ id: string }>
  ).map((row) => row.id);
}

/** The copy in force (derived): live, current revision, current owner, highest sequence. Null when none. */
export function ownerCopyInForce(decision: Decision, copies: readonly OwnerCopy[]): OwnerCopy | null {
  const owner = decision.ownerId?.trim();
  let best: OwnerCopy | null = null;
  for (const copy of copies)
    if (
      copy.phase === "live" &&
      copy.revision === decision.revision &&
      copy.recipientContactId === owner &&
      (!best || copy.seq > best.seq)
    )
      best = copy;
  return best;
}

/** The final note a decision that offers no buttons any more shows. */
export function ownerCopyFinal(decision: Decision | null): OwnerCopyFinal {
  if (!decision) return "withdrawn";
  if (decision.status === "answered") return "answered";
  if (decision.status === "superseded") return decision.supersededBy ? "superseded" : "withdrawn";
  return "expired";
}

/**
 * What one live copy must show now. Wanted: the copy in force shows the open card, every other live copy is removed.
 * Not wanted any more: answered, withdrawn, superseded or past the TTL, every live copy shows the final note; open but
 * no longer for this person or no longer blocking, every live copy is removed.
 */
export function ownerCopyTarget(
  copy: OwnerCopy,
  decision: Decision | null,
  copies: readonly OwnerCopy[],
  now: number,
): OwnerCopyTarget {
  if (decision && decisionWantsOwnerCopy(decision, now)) {
    return ownerCopyInForce(decision, copies)?.id === copy.id
      ? { kind: "open", revision: decision.revision }
      : { kind: "delete" };
  }
  if (!decision || decision.status !== "open" || now - decision.askedAt >= OWNER_COPY_TTL_MS)
    return { kind: "final", state: ownerCopyFinal(decision) };
  return { kind: "delete" };
}

export function ownerCopyTargetKey(target: OwnerCopyTarget): string {
  if (target.kind === "open") return `open:${target.revision}`;
  if (target.kind === "final") return `final:${target.state}`;
  return "delete";
}

/**
 * What the place where the person last saw the decision looks like now, supplied by the channel adapter: `anchorAt`
 * (ms) is when that place was posted and `messagesAfter` how many messages came after it; `anchorAt` null means the
 * decision is not visible anywhere in that conversation.
 */
export interface OwnerCopySignals {
  readonly anchorAt: number | null;
  readonly messagesAfter: number;
}

/**
 * Whether a new copy is due: the decision is wanted, no copy of this revision is being posted, the copy cap and the
 * minimum interval (per decision) allow it, and the place the person last saw it is missing or was pushed up.
 */
export function ownerCopyDue(
  decision: Decision,
  copies: readonly OwnerCopy[],
  signals: OwnerCopySignals,
  now: number,
): boolean {
  if (!decisionWantsOwnerCopy(decision, now)) return false;
  if (copies.some((copy) => copy.phase === "posting")) return false;
  if (copies.length >= OWNER_COPY_MAX) return false;
  const last = Math.max(0, ...copies.map((copy) => copy.postedAt));
  if (last > 0 && now - last < OWNER_COPY_MIN_INTERVAL_MS) return false;
  if (signals.anchorAt === null) return true;
  return signals.messagesAfter >= OWNER_COPY_REMIND_AFTER_MESSAGES;
}

/**
 * Records the next copy as `posting`, with where it goes, before it is handed to the channel. Returns null when another
 * pass already took this sequence number (the caller then posts nothing).
 */
export function insertOwnerCopy(
  decision: Decision,
  where: { accountId: string; instanceId: string; conversationRef: string; canonicalChatId: string },
  postKeyOf: (id: string) => string,
  now: number,
  seq = Math.max(0, ...listOwnerCopies(decision.id).map((copy) => copy.seq)) + 1,
): OwnerCopy | null {
  const id = ownerCopyId(decision.id, seq);
  const inserted = runThreadMutation(
    getDb(),
    `INSERT OR IGNORE INTO ${TABLE}
      (id,decision_id,revision,seq,recipient_contact_id,account_id,instance_id,conversation_ref,canonical_chat_id,
       post_key,posted_at,phase,attempts,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'posting',0,?,?)`,
    id,
    decision.id,
    decision.revision,
    seq,
    decision.ownerId!.trim(),
    where.accountId,
    where.instanceId,
    where.conversationRef,
    where.canonicalChatId,
    postKeyOf(id),
    now,
    now,
    now,
  ).changes;
  return inserted > 0 ? getOwnerCopy(id) : null;
}

function update(sql: string, ...params: unknown[]): boolean {
  return runThreadMutation(getDb(), `UPDATE ${TABLE} SET ${sql}`, ...(params as never[])).changes > 0;
}

/** The channel named the message the copy was posted as: it is live (it shows the plain notice until drawn). */
export function markOwnerCopyPosted(id: string, messageRef: string, now: number): boolean {
  return update("phase='live',message_ref=?,updated_at=? WHERE id=? AND phase='posting'", messageRef, now, id);
}

/** Terminal: the copy could not be posted, or the channel kept refusing to change it. The reason stays on the row. */
export function markOwnerCopyFailed(id: string, reason: string, now: number): boolean {
  return update(
    "phase='failed',action_key=NULL,action_target=NULL,action_at=NULL,last_error=?,updated_at=? WHERE id=? AND phase IN ('posting','live')",
    reason.slice(0, 300),
    now,
    id,
  );
}

/** An edit or removal is about to be handed off: only one per copy at a time (compare-and-set). */
export function beginOwnerCopyAction(id: string, targetKey: string, actionKey: string, now: number): boolean {
  return update(
    "action_key=?,action_target=?,action_at=?,updated_at=? WHERE id=? AND phase='live' AND action_key IS NULL",
    actionKey,
    targetKey,
    now,
    now,
    id,
  );
}

/**
 * The channel confirmed the action: a removal makes the copy gone; an edit records what it now shows, and a final
 * note on a closed decision makes it done.
 */
export function confirmOwnerCopyAction(id: string, actionKey: string, closed: boolean, now: number): boolean {
  const copy = getOwnerCopy(id);
  if (!copy || copy.actionKey !== actionKey) return false;
  const target = copy.actionTarget ?? "";
  const phase = target === "delete" ? "gone" : closed && target.startsWith("final:") ? "done" : "live";
  return update(
    `phase=?,drawn_key=?,action_key=NULL,action_target=NULL,action_at=NULL,attempts=0,last_error=NULL,updated_at=?
     WHERE id=? AND action_key=? AND phase='live'`,
    phase,
    target === "delete" ? copy.drawnKey : target,
    now,
    id,
    actionKey,
  );
}

/**
 * The channel refused the action, or never answered. A message that no longer exists is gone; otherwise the next pass
 * tries again, until OWNER_COPY_MAX_ACTION_ATTEMPTS refusals leave the copy failed with the reason.
 */
export function failOwnerCopyAction(
  id: string,
  actionKey: string,
  reason: string,
  messageGone: boolean,
  now: number,
): void {
  const copy = getOwnerCopy(id);
  if (!copy || copy.actionKey !== actionKey) return;
  if (messageGone) {
    update(
      "phase='gone',action_key=NULL,action_target=NULL,action_at=NULL,last_error=?,updated_at=? WHERE id=? AND action_key=?",
      reason.slice(0, 300),
      now,
      id,
      actionKey,
    );
    return;
  }
  if (copy.attempts + 1 >= OWNER_COPY_MAX_ACTION_ATTEMPTS) {
    markOwnerCopyFailed(id, `GAVE_UP: ${reason}`, now);
    return;
  }
  update(
    "action_key=NULL,action_target=NULL,action_at=NULL,attempts=attempts+1,last_error=?,updated_at=? WHERE id=? AND action_key=?",
    reason.slice(0, 300),
    now,
    id,
    actionKey,
  );
}

/** A closed decision's copy already shows its final note: nothing more to do for it. */
export function markOwnerCopyDone(id: string, now: number): boolean {
  return update("phase='done',updated_at=? WHERE id=? AND phase='live' AND action_key IS NULL", now, id);
}

/**
 * The copy in force a click arrived on, or null: the same decision, revision, conversation and message the Ravi
 * recorded for the copy, and that copy is the one in force now (derived). Who clicked is checked by the caller.
 */
export function findShownOwnerCard(
  click: { decisionId: string; revision: number; conversationRef: string; messageRef: string },
  read: (id: string) => Decision | null = getDecision,
): OwnerCopy | null {
  const decision = read(click.decisionId);
  if (!decision || decision.revision !== click.revision) return null;
  const inForce = ownerCopyInForce(decision, listOwnerCopies(click.decisionId));
  if (!inForce || inForce.conversationRef !== click.conversationRef || inForce.messageRef !== click.messageRef)
    return null;
  return inForce;
}

/** The copy posted at this message, whatever its phase, or null: tells a click's receipt where to go. */
export function findOwnerCardByMessage(conversationRef: string, messageRef: string): OwnerCopy | null {
  const row = getDb()
    .query(`SELECT * FROM ${TABLE} WHERE conversation_ref=? AND message_ref=? LIMIT 1`)
    .get(conversationRef, messageRef) as Row | null;
  return row ? toCopy(row) : null;
}
