/**
 * Collects the sources of the session queue state and derives it (see session-queue-state.ts).
 *
 * Durable sources are read from the database here (saved capacity refusals, thread waits). The live
 * part is asked of the runtime host with a short timeout; when it does not answer, the result says so
 * (`live: null`, `liveError`) instead of reporting everyone as idle. Each source reports its own
 * coverage: a source that failed or does not exist yet is "unavailable" with the cause, never "zero".
 *
 * Read-only: no source is initialized here (no schema is created by a read).
 */

import { isBridgeSessionRef } from "../bridge/isolation.js";
import { getDb } from "../router/router-db.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import { readThreadWaitsBatch } from "../threads/wait.js";
import { requestReply } from "../utils/request-reply.js";
import {
  RETAINED_START_LIST_LIMIT,
  classifyRetainedStart,
  isRetainedStartClaimed,
  listRetainedStarts,
  promptLane,
  resolveRetainedStartTarget,
  retainedStartEnvelope,
} from "./start-admission-resume.js";
import {
  SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS,
  SESSION_QUEUE_SNAPSHOT_TOPIC,
  deriveSessionQueueState,
  deriveSessionQueueStates,
  indexSessionQueueSources,
  type SessionQueueLiveSnapshot,
  type SessionQueueRetainedStart,
  type SessionQueueSources,
  type SessionQueueState,
  type SessionQueueThreadWait,
} from "./session-queue-state.js";

export interface SessionQueueLiveResult {
  live: SessionQueueLiveSnapshot | null;
  /** Why the live part is missing: the host did not answer in time, or the request failed. */
  liveError: string | null;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** The whole snapshot must be well formed before anything reads it: a partial reply is an error, not a crash. */
const LIVE_ACTIVITIES = new Set(["starting", "turn", "tool", "compacting"]);
const isNumberOrNull = (value: unknown) => value === null || isFiniteNumber(value);
const isStringOrNull = (value: unknown) => value === null || typeof value === "string";

function isValidLiveSession(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.sessionName === "string" &&
    typeof entry.busy === "boolean" &&
    (entry.activity === null || LIVE_ACTIVITIES.has(entry.activity as string)) &&
    isStringOrNull(entry.toolName) &&
    isNumberOrNull(entry.toolSince) &&
    isFiniteNumber(entry.heldMessages) &&
    isNumberOrNull(entry.heldSince) &&
    isNumberOrNull(entry.lastActivity)
  );
}

function isValidPendingStart(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.sessionName === "string" &&
    (entry.lane === "interactive" || entry.lane === "background") &&
    isNumberOrNull(entry.since)
  );
}

function isValidCredentialHold(entry: Record<string, unknown>): boolean {
  return (
    typeof entry.sessionName === "string" &&
    isFiniteNumber(entry.since) &&
    isStringOrNull(entry.provider) &&
    isStringOrNull(entry.model)
  );
}

export function validateSessionQueueLiveSnapshot(value: unknown): string | null {
  if (!value || typeof value !== "object") return "runtime host answered without a snapshot";
  const snapshot = value as Record<string, unknown>;
  if (!isFiniteNumber(snapshot.takenAt)) return "runtime host snapshot has no takenAt";
  const pool = snapshot.pool as Record<string, unknown> | undefined;
  if (
    !pool ||
    typeof pool !== "object" ||
    !["active", "limit", "backgroundLimit", "interactiveReserved", "pendingStarts"].every((field) =>
      isFiniteNumber(pool[field]),
    )
  ) {
    return "runtime host snapshot has no valid pool";
  }
  const checks = {
    sessions: isValidLiveSession,
    pendingStarts: isValidPendingStart,
    credentialHolds: isValidCredentialHold,
  } as const;
  for (const field of ["sessions", "pendingStarts", "credentialHolds"] as const) {
    const list = snapshot[field];
    if (!Array.isArray(list)) return `runtime host snapshot has no ${field} list`;
    // Every field the state derivation reads is checked: a partial entry is an error, never a default.
    if (!list.every((entry) => entry && typeof entry === "object" && checks[field](entry as Record<string, unknown>))) {
      return `runtime host snapshot has a malformed ${field} entry`;
    }
  }
  return null;
}

export async function requestSessionQueueLiveSnapshot(
  timeoutMs = SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS,
  request: typeof requestReply = requestReply,
): Promise<SessionQueueLiveResult> {
  try {
    const reply = await request<{ snapshot?: unknown }>(SESSION_QUEUE_SNAPSHOT_TOPIC, {}, timeoutMs);
    const invalid = validateSessionQueueLiveSnapshot(reply?.snapshot);
    if (invalid) return { live: null, liveError: invalid };
    return { live: reply.snapshot as SessionQueueLiveSnapshot, liveError: null };
  } catch (error) {
    // Matched by message, not class: the timeout error class is not part of every request-reply double.
    if (error instanceof Error && error.message.startsWith("Request timeout")) {
      return { live: null, liveError: `runtime host did not answer within ${timeoutMs} ms` };
    }
    return { live: null, liveError: error instanceof Error ? error.message : String(error) };
  }
}

/** Coverage of one durable source: read, absent (never created on this installation) or failed. */
export interface SessionQueueSourceCoverage {
  status: "ok" | "unavailable";
  error: string | null;
}

export interface RetainedStartsForQueue {
  items: SessionQueueRetainedStart[];
  /** The listing hit its limit: more open requests exist than were read. */
  truncated: boolean;
  coverage: SessionQueueSourceCoverage;
}

/**
 * Every object `ensureLocalInboxSchema` creates (tables and indexes): the inbox reader runs that DDL on
 * each call, so the queue reads it only when all of them already exist and the DDL is a no-op.
 */
const LOCAL_INBOX_SCHEMA_OBJECTS = [
  "inbox_items",
  "inbox_item_events",
  "idx_inbox_items_status_updated",
  "idx_inbox_items_source",
  "idx_inbox_runtime_bootstrap",
  "idx_inbox_bootstrap_dependents",
  "idx_inbox_items_snoozed",
  "idx_inbox_item_events_item",
] as const;

function localInboxTablesExist(): boolean {
  const placeholders = LOCAL_INBOX_SCHEMA_OBJECTS.map(() => "?").join(", ");
  const rows = getDb()
    .prepare(`SELECT name FROM sqlite_master WHERE type IN ('table', 'index') AND name IN (${placeholders})`)
    .all(...LOCAL_INBOX_SCHEMA_OBJECTS) as { name: string }[];
  return rows.length === LOCAL_INBOX_SCHEMA_OBJECTS.length;
}

/**
 * Open saved capacity refusals, in the order the resume pass reads them (oldest refusal first, then
 * insertion), each classified the way the pass would:
 * - `claimed`: a resume claimed it (claim fence) or it is `assigned` (running, or its outcome is uncertain);
 * - `closing`: expired, superseded, invalid, or bound to a name the session no longer has;
 * - `eligible`: the next pass would try it.
 * Each request is attributed to the session the resume pass would run it under (a renamed session by
 * its current name, via the saved key), not to the saved name. Private bridge conversations are left
 * out by name and by key. Read once per command; never creates the inbox schema.
 */
export function readRetainedStartsForQueue(
  now: number = Date.now(),
  deps: { inboxExists?: () => boolean } = {},
): RetainedStartsForQueue {
  let listed: ReturnType<typeof listRetainedStarts>;
  try {
    if (!(deps.inboxExists ?? localInboxTablesExist)()) {
      return {
        items: [],
        truncated: false,
        coverage: {
          status: "unavailable",
          error: "the local inbox schema is missing or incomplete on this installation",
        },
      };
    }
    listed = listRetainedStarts();
  } catch (error) {
    return { items: [], truncated: false, coverage: unavailableSource(error) };
  }
  const items: SessionQueueRetainedStart[] = [];
  for (const item of listed) {
    const envelope = retainedStartEnvelope(item);
    const metadata = (item.metadata ?? {}) as { sessionName?: unknown; sessionKey?: unknown };
    const savedName = envelope?.sessionName ?? (typeof metadata.sessionName === "string" ? metadata.sessionName : "?");
    const sessionKey = envelope?.sessionKey ?? (typeof metadata.sessionKey === "string" ? metadata.sessionKey : null);
    const target = envelope ? resolveRetainedStartTarget(envelope) : null;
    const sessionName = target && "sessionName" in target ? target.sessionName : savedName;
    if (isBridgeSessionRef(sessionName) || isBridgeSessionRef(savedName) || isBridgeSessionRef(sessionKey)) continue;
    const claimed = item.status === "assigned" || isRetainedStartClaimed(item.id);
    const eligibility = claimed
      ? ("claimed" as const)
      : target && "invalid" in target
        ? ("closing" as const)
        : classifyRetainedStart(item, now).outcome === "resumed"
          ? ("eligible" as const)
          : ("closing" as const);
    items.push({
      itemId: item.id,
      sessionName,
      sessionKey,
      refusedAt: item.occurredAt ?? item.createdAt,
      lane: envelope ? promptLane(envelope.prompt) : null,
      eligibility,
    });
  }
  return { items, truncated: listed.length >= RETAINED_START_LIST_LIMIT, coverage: { status: "ok", error: null } };
}

function sessionKeyForReply(reply: string): string | null {
  return getSession(reply)?.sessionKey ?? getSessionByName(reply)?.sessionKey ?? null;
}

export interface ThreadWaitsForQueue {
  waits: SessionQueueThreadWait[];
  coverage: SessionQueueSourceCoverage;
}

/**
 * Every session's wait, read in one batch with the precedence of `readThreadWait` (handoff, decision,
 * CI follow, background task), attributed by session key to the session's current name. Bridge
 * conversations are left out.
 */
export function readThreadWaitsForQueue(now: number): ThreadWaitsForQueue {
  try {
    const waits: SessionQueueThreadWait[] = [];
    for (const [key, wait] of readThreadWaitsBatch(now, sessionKeyForReply)) {
      const name = getSession(key)?.name ?? key;
      if (isBridgeSessionRef(key) || isBridgeSessionRef(name)) continue;
      waits.push({ sessionName: name, kind: wait.kind, ref: wait.ref, since: wait.since });
    }
    return { waits, coverage: { status: "ok", error: null } };
  } catch (error) {
    return { waits: [], coverage: unavailableSource(error) };
  }
}

export interface SessionQueueReadResult extends SessionQueueLiveResult {
  readAt: number;
  /** When the runtime host took the live snapshot, or null without one. */
  observedAt: number | null;
  states: SessionQueueState[];
  retained: {
    open: number;
    eligible: number;
    claimed: number;
    closing: number;
    truncated: boolean;
  };
  /** What each source contributed: a source that is unavailable is not an empty queue. */
  coverage: {
    retained: SessionQueueSourceCoverage;
    waits: SessionQueueSourceCoverage;
  };
}

function summarizeRetained(retained: RetainedStartsForQueue): SessionQueueReadResult["retained"] {
  return {
    open: retained.items.length,
    eligible: retained.items.filter((item) => item.eligibility === "eligible").length,
    claimed: retained.items.filter((item) => item.eligibility === "claimed").length,
    closing: retained.items.filter((item) => item.eligibility === "closing").length,
    truncated: retained.truncated,
  };
}

/** The whole picture: every session any source mentions. */
export async function readSessionQueue(
  input: { now?: number; live?: SessionQueueLiveResult } = {},
): Promise<SessionQueueReadResult> {
  const now = input.now ?? Date.now();
  const liveResult = input.live ?? (await requestSessionQueueLiveSnapshot());
  const retained = readRetainedStartsForQueue(now);
  const waits = readThreadWaitsForQueue(now);
  const sources: SessionQueueSources = {
    live: liveResult.live,
    liveError: liveResult.liveError,
    retained: retained.items,
    threadWaits: waits.waits,
  };
  return {
    ...liveResult,
    readAt: now,
    observedAt: liveResult.live?.takenAt ?? null,
    states: deriveSessionQueueStates(sources),
    retained: summarizeRetained(retained),
    coverage: { retained: retained.coverage, waits: waits.coverage },
  };
}

/**
 * State of specific sessions (the thread column): their own thread wait is passed in, already read by
 * the caller, so no session is read twice.
 */
export function deriveQueueStatesForSessions(
  sessions: { sessionName: string; wait: SessionQueueThreadWait | null }[],
  live: SessionQueueLiveResult,
  retained: RetainedStartsForQueue = readRetainedStartsForQueue(),
): Map<string, SessionQueueState> {
  const index = indexSessionQueueSources({
    live: live.live,
    liveError: live.liveError,
    retained: retained.items,
    threadWaits: sessions.flatMap((session) => (session.wait ? [session.wait] : [])),
  });
  const out = new Map<string, SessionQueueState>();
  for (const session of sessions) {
    out.set(session.sessionName, deriveSessionQueueState(session.sessionName, index));
  }
  return out;
}

/** A durable source that could not be read: reported as unavailable with its cause, never as empty. */
function unavailableSource(cause: unknown): { status: "unavailable"; error: string } {
  return { status: "unavailable", error: cause instanceof Error ? cause.message : String(cause) };
}

/**
 * Retained start requests that could not be read, or not read whole, are unknown, never "none": a thread whose failed
 * turn may still be resumed by one of them must not read as idle. Marks every state whose activity is `idle` as
 * unknown with its reason; a running activity is known, and an activity already unknown keeps its own reason.
 */
export function markQueueUnknownWhenRetainedIncomplete(
  states: Map<string, SessionQueueState>,
  retained: RetainedStartsForQueue,
): void {
  if (retained.coverage.status === "ok" && !retained.truncated) return;
  for (const [name, state] of states) {
    if (state.activity !== "idle") continue;
    states.set(name, {
      ...state,
      activity: "unknown",
      activityUnknownReason: "os pedidos retidos não puderam ser lidos por inteiro",
    });
  }
}
