/**
 * Collects the sources of the session queue state and derives it (see session-queue-state.ts).
 *
 * Durable sources are read from the database here (saved capacity refusals, thread waits). The live
 * part is asked of the runtime host with a short timeout; when it does not answer, the result says so
 * (`live: null`, `liveError`) instead of reporting everyone as idle.
 */

import { listHandoffs } from "../handoffs/store.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import { readThreadWait } from "../threads/wait.js";
import { dbListTriggers } from "../triggers/triggers-db.js";
import { isGhFollowTriggerName } from "../triggers/follow-trigger-names.js";
import { requestReply } from "../utils/request-reply.js";
import {
  RETAINED_START_LIST_LIMIT,
  classifyRetainedStart,
  isRetainedStartClaimed,
  listRetainedStarts,
  promptLane,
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

export async function requestSessionQueueLiveSnapshot(
  timeoutMs = SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS,
  request: typeof requestReply = requestReply,
): Promise<SessionQueueLiveResult> {
  try {
    const reply = await request<{ snapshot?: SessionQueueLiveSnapshot }>(SESSION_QUEUE_SNAPSHOT_TOPIC, {}, timeoutMs);
    if (!reply?.snapshot || !Array.isArray(reply.snapshot.sessions)) {
      return { live: null, liveError: "runtime host answered without a snapshot" };
    }
    return { live: reply.snapshot, liveError: null };
  } catch (error) {
    // Matched by message, not class: the timeout error class is not part of every request-reply double.
    if (error instanceof Error && error.message.startsWith("Request timeout")) {
      return { live: null, liveError: `runtime host did not answer within ${timeoutMs} ms` };
    }
    return { live: null, liveError: error instanceof Error ? error.message : String(error) };
  }
}

export interface RetainedStartsForQueue {
  items: SessionQueueRetainedStart[];
  /** The listing hit its limit: more open requests exist than were read. */
  truncated: boolean;
}

/**
 * Open saved capacity refusals, in the order the resume pass reads them (oldest refusal first, then
 * insertion), each classified the way the pass would: eligible, claimed (never run blindly: running or
 * uncertain), or closing (expired, superseded, invalid). Read once per command, not per line.
 */
export function readRetainedStartsForQueue(now: number = Date.now()): RetainedStartsForQueue {
  const items = listRetainedStarts();
  return {
    truncated: items.length >= RETAINED_START_LIST_LIMIT,
    items: items.map((item) => {
      const envelope = retainedStartEnvelope(item);
      const metadata = (item.metadata ?? {}) as { sessionName?: unknown; sessionKey?: unknown };
      const claimed = isRetainedStartClaimed(item.id);
      const eligibility = claimed
        ? ("claimed" as const)
        : classifyRetainedStart(item, now).outcome === "resumed"
          ? ("eligible" as const)
          : ("closing" as const);
      return {
        itemId: item.id,
        sessionName: envelope?.sessionName ?? (typeof metadata.sessionName === "string" ? metadata.sessionName : "?"),
        sessionKey: envelope?.sessionKey ?? (typeof metadata.sessionKey === "string" ? metadata.sessionKey : null),
        refusedAt: item.occurredAt ?? item.createdAt,
        lane: envelope ? promptLane(envelope.prompt) : null,
        eligibility,
      };
    }),
  };
}

function sessionNameForKey(key: string): string {
  return getSession(key)?.name ?? key;
}

/**
 * Thread waits of sessions that have one, from core records only (open handoffs and CI follows); the
 * per-session wait is read with the same function `sessions threads` uses.
 */
export function readThreadWaitsForQueue(
  now: number,
  extraSessionKeys: Iterable<string> = [],
): SessionQueueThreadWait[] {
  const keys = new Set<string>(extraSessionKeys);
  for (const handoff of listHandoffs()) keys.add(handoff.childSessionKey);
  for (const trigger of dbListTriggers({ enabledOnly: true })) {
    if (!isGhFollowTriggerName(trigger.name) || !trigger.replySession) continue;
    const session = getSession(trigger.replySession) ?? getSessionByName(trigger.replySession);
    if (session?.sessionKey) keys.add(session.sessionKey);
  }
  const waits: SessionQueueThreadWait[] = [];
  for (const key of keys) {
    const session = getSession(key);
    const name = session?.name ?? key;
    const wait = readThreadWait({ requestId: "", childSessionKey: key, childSessionName: session?.name, now });
    if (wait) waits.push({ sessionName: name, kind: wait.kind, ref: wait.ref, since: wait.since });
  }
  return waits;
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
  const sources: SessionQueueSources = {
    live: liveResult.live,
    liveError: liveResult.liveError,
    retained: retained.items,
    threadWaits: readThreadWaitsForQueue(now),
  };
  return {
    ...liveResult,
    readAt: now,
    observedAt: liveResult.live?.takenAt ?? null,
    states: deriveSessionQueueStates(sources),
    retained: summarizeRetained(retained),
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

export { sessionNameForKey };
