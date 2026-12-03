import { getDb } from "../../router/router-db.js";
import { TURN_PERMISSION_DECISION_EVENT } from "./turn-decision-trace.js";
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

/** A direct person turn that has no `permissions.decision` event: unknown, never counted as the same. */
export interface ReplayMissing {
  readonly agentId: string;
  readonly contactId: string;
  readonly chatId: string;
  readonly turnId: string;
  readonly startedAt: number;
}

export interface ReplayReport {
  readonly sinceMs: number;
  readonly days: number;
  /** Person turns found in the window, one per (agent, person, chat): the most recent. */
  readonly compared: number;
  readonly same: number;
  readonly different: readonly ReplayDifference[];
  readonly unavailable: readonly ReplayUnavailable[];
  /**
   * Direct person turns after the first recorded decision that have no decision event (the write failed, or the summary
   * did): their permission is unknown, so they are listed apart and never count as parity.
   */
  readonly missingDecision: readonly ReplayMissing[];
  /** When the first decision event in the window was written: turns before it were never recorded and are not counted. */
  readonly recordingStartedAt: number | null;
  /** True when the window held more events than the scan reads: say so, never pretend it was all. */
  readonly truncated: boolean;
}

export const REPLAY_MAX_EVENTS = 20_000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface EventRow {
  agent_id: string | null;
  contact_id: string | null;
  canonical_chat_id: string | null;
  turn_id: string | null;
  created_at: number;
  payload_json: string | null;
}

/** The most recent `permissions.decision` of each (agent, person, chat) among direct person turns in the window. */
export function listReplayRows(
  sinceMs: number,
  maxEvents = REPLAY_MAX_EVENTS,
): { rows: ReplayRow[]; truncated: boolean } {
  const events = getDb()
    .prepare(
      `SELECT agent_id, contact_id, canonical_chat_id, turn_id, created_at, payload_json
       FROM session_events
       WHERE event_type = ? AND created_at >= ? AND contact_id IS NOT NULL AND canonical_chat_id IS NOT NULL
         AND agent_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT ?`,
    )
    .all(TURN_PERMISSION_DECISION_EVENT, sinceMs, maxEvents + 1) as EventRow[];
  const truncated = events.length > maxEvents;
  const latest = new Map<string, ReplayRow>();
  for (const event of events.slice(0, maxEvents)) {
    let payload: { hash?: unknown; turnOrigin?: unknown } | null = null;
    try {
      payload = event.payload_json
        ? (JSON.parse(event.payload_json) as { hash?: unknown; turnOrigin?: unknown })
        : null;
    } catch (error) {
      throw new Error(`A permissions.decision payload could not be read (turn ${event.turn_id ?? "?"}).`, {
        cause: error,
      });
    }
    if (payload?.turnOrigin !== "human" || typeof payload.hash !== "string") continue;
    const key = `${event.agent_id}\u0000${event.contact_id}\u0000${event.canonical_chat_id}`;
    if (latest.has(key)) continue;
    latest.set(key, {
      agentId: event.agent_id!,
      contactId: event.contact_id!,
      chatId: event.canonical_chat_id!,
      turnId: event.turn_id,
      recordedHash: payload.hash,
      recordedAt: event.created_at,
    });
  }
  return { rows: [...latest.values()], truncated };
}

interface MissingRow {
  turn_id: string;
  agent_id: string | null;
  contact_id: string | null;
  canonical_chat_id: string | null;
  created_at: number;
  payload_json: string | null;
}

/**
 * Direct person turns (an `adapter.request` with a person and a chat whose origin is `human`) that started at or after
 * the first decision event of the window and have none of their own. Before that first event nothing was recording.
 */
export function listMissingDecisions(
  sinceMs: number,
  maxEvents = REPLAY_MAX_EVENTS,
): { missing: ReplayMissing[]; recordingStartedAt: number | null } {
  const db = getDb();
  const first = db
    .prepare("SELECT MIN(created_at) AS at FROM session_events WHERE event_type = ? AND created_at >= ?")
    .get(TURN_PERMISSION_DECISION_EVENT, sinceMs) as { at: number | null } | undefined;
  const recordingStartedAt = first?.at ?? null;
  if (recordingStartedAt === null) return { missing: [], recordingStartedAt };
  const rows = db
    .prepare(
      `SELECT a.turn_id, a.agent_id, a.contact_id, a.canonical_chat_id, a.created_at, a.payload_json
       FROM session_events a
       WHERE a.event_type = 'adapter.request' AND a.created_at >= ? AND a.turn_id IS NOT NULL
         AND a.contact_id IS NOT NULL AND a.canonical_chat_id IS NOT NULL AND a.agent_id IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM session_events d WHERE d.turn_id = a.turn_id AND d.event_type = ?
         )
       ORDER BY a.created_at DESC
       LIMIT ?`,
    )
    .all(recordingStartedAt, TURN_PERMISSION_DECISION_EVENT, maxEvents) as MissingRow[];
  const missing: ReplayMissing[] = [];
  for (const row of rows) {
    let origin: unknown;
    try {
      const payload = row.payload_json
        ? (JSON.parse(row.payload_json) as { turn_provenance?: { origin?: unknown } })
        : null;
      origin = payload?.turn_provenance?.origin;
    } catch (error) {
      throw new Error(`An adapter.request payload could not be read (turn ${row.turn_id}).`, { cause: error });
    }
    if (origin !== "human") continue;
    missing.push({
      agentId: row.agent_id!,
      contactId: row.contact_id!,
      chatId: row.canonical_chat_id!,
      turnId: row.turn_id,
      startedAt: row.created_at,
    });
  }
  return { missing, recordingStartedAt };
}

export function replayPermissionDecisions(input: {
  source: PermissionSource;
  days: number;
  now?: number;
  maxEvents?: number;
}): ReplayReport {
  const now = input.now ?? Date.now();
  const sinceMs = now - input.days * DAY_MS;
  const { rows, truncated } = listReplayRows(sinceMs, input.maxEvents);
  const { missing, recordingStartedAt } = listMissingDecisions(sinceMs, input.maxEvents);
  const different: ReplayDifference[] = [];
  const unavailable: ReplayUnavailable[] = [];
  let same = 0;
  for (const row of rows) {
    try {
      const decision = input.source.decide({
        kind: "person-turn",
        agentId: row.agentId,
        contactId: row.contactId,
        chatId: row.chatId,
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
  return {
    sinceMs,
    days: input.days,
    compared: rows.length,
    same,
    different,
    unavailable,
    missingDecision: missing,
    recordingStartedAt,
    truncated,
  };
}
