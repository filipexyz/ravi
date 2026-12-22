import { getDb } from "../../router/router-db.js";
import { PermissionSourceError, type PermissionSource } from "./types.js";

/**
 * The parity replay: for every person turn the trace remembers in a window, what the permission source decides NOW for
 * the same person, agent and chat, set beside the hash the turn recorded when it ran. Zero difference is the criterion
 * to move an area behind the source (PRs 1b to 1g): a difference is a turn whose permission the source would change.
 * It answers with ids and hashes only, and it is read-only.
 *
 * Only direct person turns (`turnOrigin: human`) are compared. A turn of a job, a relay or an overlay carries marks the
 * person-turn calculation does not build (spec permissions/source, "The equivalence ..."), so it has no row here.
 */
export interface ReplayRow {
  readonly agentId: string;
  readonly contactId: string;
  readonly chatId: string;
  /** The channel and account of the turn's source, handed to the source so it resolves the chat as the turn did. */
  readonly channel: string | null;
  readonly accountId: string | null;
  readonly turnId: string | null;
  readonly recordedHash: string;
  readonly recordedAt: number;
}

export interface ReplayDifference extends ReplayRow {
  readonly currentHash: string;
}

export interface ReplayUnavailable extends ReplayRow {
  readonly code: string;
  readonly message: string;
}

/** A direct person turn with no usable `permissions.decision` event: unknown, never counted as the same. */
export interface ReplayMissing {
  readonly agentId: string;
  readonly contactId: string;
  readonly chatId: string;
  readonly turnId: string;
  readonly startedAt: number;
  /**
   * Why the turn has no usable decision: nothing was written (or none says `human`), the decision has no readable
   * hash, or the payload of the decision or of the request could not be read at all.
   */
  readonly reason: ReplayMissingReason;
}

export type ReplayMissingReason =
  | "no_decision"
  | "decision_without_hash"
  | "decision_unreadable"
  | "request_unreadable";

export interface ReplayReport {
  readonly sinceMs: number;
  readonly days: number;
  /** Person turns found in the window, one per (agent, person, chat): the most recent. */
  readonly compared: number;
  readonly same: number;
  readonly different: readonly ReplayDifference[];
  readonly unavailable: readonly ReplayUnavailable[];
  /**
   * Direct person turns after the first recorded decision that have no usable decision event: the write failed, the
   * summary did, or the event does not say `human` while the turn does. Their permission is unknown, so they are listed
   * apart and never count as parity.
   */
  readonly missingDecision: readonly ReplayMissing[];
  /** When the first decision event in the window was written: turns before it were never recorded and are not counted. */
  readonly recordingStartedAt: number | null;
  /** How many days of the window the recording really covers (0 when nothing was recorded). */
  readonly coveredDays: number;
  /** Whether the recording covers the whole window (a day of slack): a short recording proves nothing about 30 days. */
  readonly windowCovered: boolean;
  /**
   * Direct person turns left out of the comparison because they carried the capabilities of a task (a task barrier on
   * the session): that part of their authority comes from the session, which the replay cannot rebuild from ids. By
   * design, not a defect: it is reported, never counted as the same or as different.
   */
  readonly excludedTaskSelf: number;
  /**
   * The criterion to move an area behind the source, in one place: something was compared, nothing differed, nothing was
   * unavailable or missing, the recording covers the window and the scan was not cut. A report that compared nothing is
   * never ready: "no difference" over zero turns says nothing.
   */
  readonly readyToMove: boolean;
  /** True when either list was cut by the scan limit: say so, never pretend it was all. */
  readonly truncated: boolean;
}

export const REPLAY_MAX_EVENTS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How late after the window start the first recorded decision may be and still count as covering it: a day, but never
 * more than a tenth of the window. The first decision is the first turn after recording began, so a quiet stretch must
 * not fail a 30-day window, and a one-day window must not pass on a recording that began an hour ago.
 */
function coverageTolerance(days: number): number {
  return Math.min(DAY_MS, (days * DAY_MS) / 10);
}

interface EventRow {
  agent_id: string | null;
  contact_id: string | null;
  canonical_chat_id: string | null;
  source_channel: string | null;
  source_account_id: string | null;
  turn_id: string | null;
  timestamp: number;
  payload_json: string | null;
}

/**
 * The most recent `permissions.decision` of each (agent, person, chat) among direct person turns in the window.
 *
 * The origin filter is in the query, before the limit, so the limit counts only the turns the replay compares: a window
 * with more of them than the scan reads says `truncated` instead of silently hiding some. The window is read through
 * `idx_session_events_permission_replay`. A decision whose payload cannot be read, or that carries no hash, is not
 * skipped: it comes back in `unusable`, so the turn is reported as having no usable decision.
 */
export function listReplayRows(
  sinceMs: number,
  maxEvents = REPLAY_MAX_EVENTS,
): { rows: ReplayRow[]; unusable: ReplayMissing[]; excludedTaskSelf: number; truncated: boolean } {
  const events = getDb()
    .prepare(
      `SELECT agent_id, contact_id, canonical_chat_id, source_channel, source_account_id, turn_id, timestamp, payload_json
       FROM session_events INDEXED BY idx_session_events_permission_replay
       WHERE event_type = 'permissions.decision' AND timestamp >= ?
         AND contact_id IS NOT NULL AND canonical_chat_id IS NOT NULL AND agent_id IS NOT NULL
         AND CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.turnOrigin') END = 'human'
       ORDER BY timestamp DESC
       LIMIT ?`,
    )
    .all(sinceMs, maxEvents + 1) as EventRow[];
  const truncated = events.length > maxEvents;
  const latest = new Map<string, ReplayRow>();
  const unusable: ReplayMissing[] = [];
  let excludedTaskSelf = 0;
  for (const event of events.slice(0, maxEvents)) {
    let hash: unknown = null;
    let reason: ReplayMissingReason = "decision_without_hash";
    try {
      const payload = event.payload_json
        ? (JSON.parse(event.payload_json) as { hash?: unknown; taskSelf?: unknown })
        : null;
      hash = payload?.hash ?? null;
      if (payload?.taskSelf === true) {
        // The task part of this turn's authority is built from its session, which ids cannot rebuild: left out, and counted.
        excludedTaskSelf += 1;
        continue;
      }
    } catch {
      // no-cause: the turn is reported with reason `decision_unreadable`; the parser's own message says nothing more about it.
      reason = "decision_unreadable";
    }
    if (typeof hash !== "string") {
      unusable.push({
        agentId: event.agent_id!,
        contactId: event.contact_id!,
        chatId: event.canonical_chat_id!,
        turnId: event.turn_id ?? "?",
        startedAt: event.timestamp,
        reason,
      });
      continue;
    }
    const key = `${event.agent_id}\u0000${event.contact_id}\u0000${event.canonical_chat_id}`;
    if (latest.has(key)) continue;
    latest.set(key, {
      agentId: event.agent_id!,
      contactId: event.contact_id!,
      chatId: event.canonical_chat_id!,
      channel: event.source_channel,
      accountId: event.source_account_id,
      turnId: event.turn_id,
      recordedHash: hash,
      recordedAt: event.timestamp,
    });
  }
  // A decision whose payload is not JSON cannot say its origin, so it cannot be filtered above. It is listed on its own,
  // whatever the request says: a turn whose request is outside the window or was never written is still reported.
  const broken = getDb()
    .prepare(
      `SELECT agent_id, contact_id, canonical_chat_id, turn_id, timestamp
       FROM session_events INDEXED BY idx_session_events_permission_replay
       WHERE event_type = 'permissions.decision' AND timestamp >= ?
         AND NOT COALESCE(json_valid(payload_json), 0)
       ORDER BY timestamp DESC
       LIMIT ?`,
    )
    .all(sinceMs, maxEvents + 1) as Pick<
    EventRow,
    "agent_id" | "contact_id" | "canonical_chat_id" | "turn_id" | "timestamp"
  >[];
  for (const event of broken.slice(0, maxEvents)) {
    unusable.push({
      agentId: event.agent_id ?? "?",
      contactId: event.contact_id ?? "?",
      chatId: event.canonical_chat_id ?? "?",
      turnId: event.turn_id ?? "?",
      startedAt: event.timestamp,
      reason: "decision_unreadable",
    });
  }
  return { rows: [...latest.values()], unusable, excludedTaskSelf, truncated: truncated || broken.length > maxEvents };
}

interface MissingRow {
  turn_id: string;
  agent_id: string;
  contact_id: string;
  canonical_chat_id: string;
  timestamp: number;
  unreadable: number;
}

/**
 * Direct person turns (an `adapter.request` with a person and a chat whose origin is `human`) that started at or after
 * the first decision event of the window and have no usable decision of their own: none at all, one whose origin is
 * not `human` while the turn's is, or one whose payload cannot be read. A request whose own payload cannot be read is
 * listed too (`request_unreadable`): its origin is unknown, so it is never assumed not to be a person turn. Before the
 * first decision event nothing was recording.
 *
 * Payloads are read behind `json_valid`, so one malformed row is reported with its turn instead of stopping the replay.
 * The origin is filtered in the query, before the limit, and a cut is reported (`truncated`).
 */
export function listMissingDecisions(
  sinceMs: number,
  maxEvents = REPLAY_MAX_EVENTS,
): { missing: ReplayMissing[]; recordingStartedAt: number | null; truncated: boolean } {
  const db = getDb();
  const first = db
    .prepare(
      "SELECT MIN(timestamp) AS at FROM session_events INDEXED BY idx_session_events_permission_replay WHERE event_type = 'permissions.decision' AND timestamp >= ?",
    )
    .get(sinceMs) as { at: number | null } | undefined;
  const recordingStartedAt = first?.at ?? null;
  if (recordingStartedAt === null) return { missing: [], recordingStartedAt, truncated: false };
  const rows = db
    .prepare(
      `SELECT a.turn_id, a.agent_id, a.contact_id, a.canonical_chat_id, a.timestamp,
              NOT COALESCE(json_valid(a.payload_json), 0) AS unreadable
       FROM session_events a INDEXED BY idx_session_events_permission_replay
       WHERE a.event_type = 'adapter.request' AND a.timestamp >= ? AND a.turn_id IS NOT NULL
         AND a.contact_id IS NOT NULL AND a.canonical_chat_id IS NOT NULL AND a.agent_id IS NOT NULL
         AND CASE
           WHEN COALESCE(json_valid(a.payload_json), 0) = 0 THEN 1
           ELSE json_extract(a.payload_json, '$.turn_provenance.origin') = 'human'
         END
         AND NOT EXISTS (
           SELECT 1 FROM session_events d
           WHERE d.turn_id = a.turn_id AND d.event_type = 'permissions.decision'
             AND CASE WHEN json_valid(d.payload_json) THEN json_extract(d.payload_json, '$.turnOrigin') END = 'human'
         )
       ORDER BY a.timestamp DESC
       LIMIT ?`,
    )
    .all(recordingStartedAt, maxEvents + 1) as MissingRow[];
  const truncated = rows.length > maxEvents;
  const missing = rows.slice(0, maxEvents).map((row) => ({
    agentId: row.agent_id,
    contactId: row.contact_id,
    chatId: row.canonical_chat_id,
    turnId: row.turn_id,
    startedAt: row.timestamp,
    reason: (row.unreadable ? "request_unreadable" : "no_decision") as ReplayMissingReason,
  }));
  return { missing, recordingStartedAt, truncated };
}

/** A turn can be both: no readable decision (found through its request) and a broken decision of its own. One line, the specific reason. */
function mergeMissing(fromRequests: readonly ReplayMissing[], unusable: readonly ReplayMissing[]): ReplayMissing[] {
  const byTurn = new Map<string, ReplayMissing>();
  for (const row of fromRequests) byTurn.set(row.turnId, row);
  const out: ReplayMissing[] = [];
  for (const row of unusable) {
    byTurn.delete(row.turnId);
    out.push(row);
  }
  return [...out, ...byTurn.values()];
}

export function replayPermissionDecisions(input: {
  source: PermissionSource;
  days: number;
  now?: number;
  maxEvents?: number;
}): ReplayReport {
  const now = input.now ?? Date.now();
  const sinceMs = now - input.days * DAY_MS;
  const decisions = listReplayRows(sinceMs, input.maxEvents);
  const absent = listMissingDecisions(sinceMs, input.maxEvents);
  const different: ReplayDifference[] = [];
  const unavailable: ReplayUnavailable[] = [];
  let same = 0;
  for (const row of decisions.rows) {
    try {
      const decision = input.source.decide({
        kind: "person-turn",
        agentId: row.agentId,
        contactId: row.contactId,
        chatId: row.chatId,
        ...(row.channel ? { channel: row.channel } : {}),
        ...(row.accountId ? { accountId: row.accountId } : {}),
      });
      if (decision.hash === row.recordedHash) same += 1;
      else different.push({ ...row, currentHash: decision.hash });
    } catch (error) {
      // A failed read is its own line, never a "same" and never a "different": nothing was decided (I6).
      const known = error instanceof PermissionSourceError;
      unavailable.push({
        ...row,
        code: known ? error.code : "AUTHORITY_UNAVAILABLE",
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const coveredMs = absent.recordingStartedAt === null ? 0 : Math.max(0, now - absent.recordingStartedAt);
  const missingDecision = mergeMissing(absent.missing, decisions.unusable);
  const windowCovered =
    absent.recordingStartedAt !== null && absent.recordingStartedAt <= sinceMs + coverageTolerance(input.days);
  const truncated = decisions.truncated || absent.truncated;
  return {
    sinceMs,
    days: input.days,
    compared: decisions.rows.length,
    same,
    different,
    unavailable,
    excludedTaskSelf: decisions.excludedTaskSelf,
    missingDecision,
    recordingStartedAt: absent.recordingStartedAt,
    coveredDays: Math.round(Math.min(coveredMs, input.days * DAY_MS) / (DAY_MS / 10)) / 10,
    windowCovered,
    readyToMove:
      decisions.rows.length > 0 &&
      different.length === 0 &&
      unavailable.length === 0 &&
      missingDecision.length === 0 &&
      windowCovered &&
      !truncated,
    truncated,
  };
}
