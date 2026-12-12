/**
 * A reminder of an open decision at the end of the installation owner's DM (spec: decisions, "The decision comes back
 * to the end of the owner's DM"). Minimal by design: the Ravi only POSTS a new reminder; it never edits it again, never
 * removes it and never writes a final note on it. A reminder of a decision already answered stays in the conversation;
 * a click on it is refused by the core as stale, as on any old card.
 *
 * Only the installation's owner gets reminders (`--owner` is chosen by whoever asks and authorizes nothing). A reminder
 * is reserved in ONE write that also checks, atomically, that the decision is still open at that revision, blocking and
 * owned by that person, the per-decision cap and interval and the per-person hourly ceiling; only then is it posted, with
 * its receipt kept. The receipt names the message (live), or the reminder fails with the reason, recorded on the row and
 * in the decision's history (`decisions show`). A reminder is never posted again.
 *
 * Channel-free: a channel adapter (Slack today) supplies the conversation, the signals and the outbox.
 */

import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { isInstallationOwner } from "./org-tag.js";
import { getDecision } from "./store.js";
import type { Decision } from "./types.js";

/** Messages after the place the person last saw the decision that make it "old" in the conversation. */
export const OWNER_COPY_REMIND_AFTER_MESSAGES = 5;
/** Minimum time between two reminders of the same decision. */
export const OWNER_COPY_MIN_INTERVAL_MS = 30 * 60_000;
/** At most this many reminders per decision, whatever its revisions. */
export const OWNER_COPY_MAX = 3;
/** No reminder this long after the decision was first asked. */
export const OWNER_COPY_TTL_MS = 24 * 60 * 60_000;
/** At most this many reminders to one person per hour, all decisions together. */
export const OWNER_COPY_MAX_PER_RECIPIENT_HOUR = 6;
/** A post without the channel's answer for this long is recorded as late; after OWNER_COPY_TTL_MS it fails. */
export const OWNER_COPY_RECEIPT_TIMEOUT_MS = 10 * 60_000;
/** Decisions read per page of a pass. */
export const OWNER_COPY_PAGE = 50;

/** posting: handed to the channel, message not named yet; live: message named; failed: terminal, with the reason. */
export type OwnerCopyPhase = "posting" | "live" | "failed";

export interface OwnerCopy {
  readonly id: string;
  readonly decisionId: string;
  readonly revision: number;
  readonly seq: number;
  readonly recipientContactId: string;
  readonly accountId: string;
  readonly instanceId: string;
  /** The conversation the reminder was posted to; its drawing goes there. */
  readonly conversationRef: string;
  readonly canonicalChatId: string;
  readonly postKey: string;
  readonly messageRef: string | null;
  readonly postedAt: number;
  readonly phase: OwnerCopyPhase;
  /** The card was drawn on the reminder (one edit, handed off once, never again). */
  readonly drawn: boolean;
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
  drawn: number;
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
    drawn: row.drawn === 1,
    lastError: row.last_error,
  };
}

const TABLE = "decision_owner_copies";

/** The reminder's id and outbox key: the same decision and reminder number always name the same post. */
export function ownerCopyId(decisionId: string, seq: number): string {
  return `doc_${decisionId}_${seq}`;
}

/**
 * The decision may get a reminder now: open, blocking its thread, asked by a thread, owned by the installation's owner
 * now (tagged owner and allowed), younger than OWNER_COPY_TTL_MS since first asked.
 */
export function decisionWantsOwnerCopy(
  decision: Decision,
  now: number,
  isOwner: (contactId: string) => boolean = isInstallationOwner,
): boolean {
  return (
    decision.status === "open" &&
    decision.blocks === true &&
    decision.origin.type === "thread" &&
    decision.ownerType === "human" &&
    typeof decision.ownerId === "string" &&
    decision.ownerId.trim().length > 0 &&
    now - decision.askedAt < OWNER_COPY_TTL_MS &&
    isOwner(decision.ownerId.trim())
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

/** One page of decisions with a reminder still to observe (posting) or to draw (live, not drawn), by id. */
export function pageOwnerCopyDecisions(after: string, limit = OWNER_COPY_PAGE): string[] {
  return (
    getDb()
      .query(
        `SELECT DISTINCT decision_id AS id FROM ${TABLE}
         WHERE (phase='posting' OR (phase='live' AND drawn=0)) AND decision_id>? ORDER BY decision_id LIMIT ?`,
      )
      .all(after, limit) as Array<{ id: string }>
  ).map((row) => row.id);
}

/** One page of decisions that may want a reminder (open, blocking, thread, person, within the TTL), by id. */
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

/** The latest reminder of the current revision whose message is named: where the person last saw it in the DM. */
export function latestLiveOwnerCopy(decision: Decision, copies: readonly OwnerCopy[]): OwnerCopy | null {
  let best: OwnerCopy | null = null;
  for (const copy of copies)
    if (copy.phase === "live" && copy.revision === decision.revision && (!best || copy.seq > best.seq)) best = copy;
  return best;
}

/** Where the person last saw the decision (supplied by the channel adapter): null means nowhere in that conversation. */
export interface OwnerCopySignals {
  readonly anchorAt: number | null;
  readonly messagesAfter: number;
}

/** Whether the place the person last saw the decision is missing from the conversation or was pushed up. */
export function ownerCopyPushedUp(signals: OwnerCopySignals): boolean {
  return signals.anchorAt === null || signals.messagesAfter >= OWNER_COPY_REMIND_AFTER_MESSAGES;
}

/**
 * Reserves the next reminder in ONE write, or returns null. The write itself checks that the decision is still open at
 * the revision read, blocking and owned by this person; fewer than OWNER_COPY_MAX reminders of the decision; none in the
 * last OWNER_COPY_MIN_INTERVAL_MS; fewer than OWNER_COPY_MAX_PER_RECIPIENT_HOUR to this person in the last hour. Two
 * passes, even in two processes, cannot both reserve past these limits.
 */
export function reserveOwnerCopy(
  decision: Decision,
  where: { accountId: string; instanceId: string; conversationRef: string; canonicalChatId: string },
  postKeyOf: (id: string) => string,
  now: number,
): OwnerCopy | null {
  const owner = decision.ownerId!.trim();
  const seq = Math.max(0, ...listOwnerCopies(decision.id).map((copy) => copy.seq)) + 1;
  const id = ownerCopyId(decision.id, seq);
  const inserted = runThreadMutation(
    getDb(),
    `INSERT OR IGNORE INTO ${TABLE}
      (id,decision_id,revision,seq,recipient_contact_id,account_id,instance_id,conversation_ref,canonical_chat_id,
       post_key,posted_at,phase,drawn,created_at,updated_at)
     SELECT ?,?,?,?,?,?,?,?,?,?,?,'posting',0,?,?
     WHERE EXISTS (SELECT 1 FROM decisions WHERE id=? AND status='open' AND revision=? AND blocks=1 AND owner_id=?)
       AND (SELECT COUNT(*) FROM ${TABLE} WHERE decision_id=?) = ?
       AND (SELECT COUNT(*) FROM ${TABLE} WHERE decision_id=?) < ?
       AND NOT EXISTS (SELECT 1 FROM ${TABLE} WHERE decision_id=? AND posted_at>?)
       AND (SELECT COUNT(*) FROM ${TABLE} WHERE recipient_contact_id=? AND posted_at>?) < ?`,
    id,
    decision.id,
    decision.revision,
    seq,
    owner,
    where.accountId,
    where.instanceId,
    where.conversationRef,
    where.canonicalChatId,
    postKeyOf(id),
    now,
    now,
    now,
    decision.id,
    decision.revision,
    owner,
    decision.id,
    seq - 1,
    decision.id,
    OWNER_COPY_MAX,
    decision.id,
    now - OWNER_COPY_MIN_INTERVAL_MS,
    owner,
    now - 60 * 60_000,
    OWNER_COPY_MAX_PER_RECIPIENT_HOUR,
  ).changes;
  return inserted > 0 ? getOwnerCopy(id) : null;
}

function update(sql: string, ...params: unknown[]): boolean {
  return runThreadMutation(getDb(), `UPDATE ${TABLE} SET ${sql}`, ...(params as never[])).changes > 0;
}

/** The channel named the reminder's message. */
export function markOwnerCopyPosted(id: string, messageRef: string, now: number): boolean {
  return update(
    "phase='live',message_ref=?,last_error=NULL,updated_at=? WHERE id=? AND phase='posting'",
    messageRef,
    now,
    id,
  );
}

/** The post is late: recorded, and the reminder keeps waiting for that same job (the outbox may still deliver it). */
export function noteOwnerCopyLate(id: string, reason: string, now: number): boolean {
  return update("last_error=?,updated_at=? WHERE id=? AND phase='posting' AND last_error IS NULL", reason, now, id);
}

/**
 * Terminal: the reminder could not be posted (or its card not drawn). The reason stays on the row and is written to the
 * decision's history, so `decisions show` tells it. A reminder is never posted again.
 */
export function markOwnerCopyFailed(id: string, reason: string, now: number): boolean {
  const copy = getOwnerCopy(id);
  if (!copy || copy.phase === "failed") return false;
  const changed = update(
    "phase='failed',last_error=?,updated_at=? WHERE id=? AND phase IN ('posting','live')",
    reason.slice(0, 300),
    now,
    id,
  );
  if (changed)
    runThreadMutation(
      getDb(),
      "INSERT INTO decision_history(decision_id,type,actor,snapshot_json,created_at) VALUES (?,'owner-copy-failed',NULL,?,?)",
      copy.decisionId,
      JSON.stringify({ copy: copy.id, seq: copy.seq, revision: copy.revision, reason: reason.slice(0, 300) }),
      now,
    );
  return changed;
}

/** The card is drawn on the reminder once: only one pass hands that edit off (compare-and-set). */
export function claimOwnerCopyDraw(id: string, now: number): boolean {
  return update("drawn=1,updated_at=? WHERE id=? AND phase='live' AND drawn=0", now, id);
}

/**
 * The reminder a click arrived on, or null: a live reminder of this decision, at the click's revision, which is the
 * decision's current revision, at the very conversation and message the Ravi recorded. Any reminder of the decision
 * answers (the core records one answer). Who clicked is checked by the caller.
 */
export function findShownOwnerCard(
  click: { decisionId: string; revision: number; conversationRef: string; messageRef: string },
  read: (id: string) => Decision | null = getDecision,
): OwnerCopy | null {
  const decision = read(click.decisionId);
  if (!decision || decision.revision !== click.revision) return null;
  const row = getDb()
    .query(
      `SELECT * FROM ${TABLE} WHERE decision_id=? AND revision=? AND phase='live' AND conversation_ref=? AND message_ref=? LIMIT 1`,
    )
    .get(click.decisionId, click.revision, click.conversationRef, click.messageRef) as Row | null;
  return row ? toCopy(row) : null;
}

/** The reminder posted at this message, whatever its phase, or null: tells a click's receipt where to go. */
export function findOwnerCardByMessage(conversationRef: string, messageRef: string): OwnerCopy | null {
  const row = getDb()
    .query(`SELECT * FROM ${TABLE} WHERE conversation_ref=? AND message_ref=? LIMIT 1`)
    .get(conversationRef, messageRef) as Row | null;
  return row ? toCopy(row) : null;
}
