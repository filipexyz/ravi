/**
 * Session queue state: one reader that tells, for each session, what it is doing (activity) and which
 * of its requests are waiting, and why (request queues), plus what it waits on from someone else.
 *
 * Before this, the truth was spread over places no reader joined: the live runtime pool (daemon memory:
 * running sessions, messages held behind the current turn, sessions held for a credential), saved
 * capacity refusals (`runtime_start_rejected` in the local inbox, resumed by a 60 s pass, the same list
 * `ravi sessions retained list` shows), and the thread wait (CI, review, merge, decision...).
 *
 * Activity and requests are reported SEPARATELY: a session can run one turn, hold two messages behind a
 * tool, and still have a saved capacity refusal for another request. A single "state" would hide two of
 * the three. The one-line summary (`state`, `reason`) is only a headline over the full record.
 *
 * Everything is DERIVED on each read from the existing sources; nothing new is stored. This module is
 * pure. A missing live snapshot never turns into "idle": the activity is `unknown`, with the reason.
 *
 * Read-only. Priority and ordering are a separate change.
 */

export const SESSION_QUEUE_SNAPSHOT_TOPIC = "ravi.session.queue.snapshot";
/** The CLI waits this long for the runtime host to answer before reporting the live part as unknown. */
export const SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS = 3_000;

export type SessionQueueStateKind = "running" | "queued" | "waiting" | "idle" | "unknown";
export type SessionQueueReason =
  | "no_slot"
  | "no_credential"
  | "behind_own_turn"
  | "ci"
  | "review"
  | "decision"
  | "parent"
  | "task";

export type SessionQueueActivityKind = "running" | "idle" | "unknown";
/** What a running session is doing. */
export type SessionQueueActivity = "starting" | "turn" | "tool" | "compacting";
export type SessionQueueLane = "interactive" | "background";

/** One session as the runtime host sees it, at the moment of the snapshot. */
export interface SessionQueueLiveSession {
  sessionName: string;
  /** Live runtime that is starting, in a turn, in a tool or compacting. */
  busy: boolean;
  activity: SessionQueueActivity | null;
  toolName: string | null;
  /** When the running tool started, if any. */
  toolSince: number | null;
  /** Messages held behind the current turn of the same session. */
  heldMessages: number;
  /** Oldest `queuedAt` among the held messages, when known. */
  heldSince: number | null;
  lastActivity: number | null;
}

export interface SessionQueuePendingStart {
  sessionName: string;
  lane: SessionQueueLane;
  since: number | null;
}

export interface SessionQueueCredentialHold {
  sessionName: string;
  since: number;
  provider: string | null;
  model: string | null;
}

/** The runtime host's view, built in the daemon and sent on request. */
export interface SessionQueueLiveSnapshot {
  takenAt: number;
  pool: {
    active: number;
    limit: number;
    backgroundLimit: number;
    interactiveReserved: number;
    pendingStarts: number;
  };
  sessions: SessionQueueLiveSession[];
  pendingStarts: SessionQueuePendingStart[];
  credentialHolds: SessionQueueCredentialHold[];
}

/**
 * A saved capacity refusal still open (`runtime_start_rejected`), as the resume pass sees it:
 * - `eligible`: the next pass would try it;
 * - `claimed`: a resume run claimed it (running, or its outcome is uncertain after a crash): never run blindly;
 * - `closing`: expired, superseded or invalid: the next pass closes it without running it.
 */
export type SessionQueueRetainedEligibility = "eligible" | "claimed" | "closing";

export interface SessionQueueRetainedStart {
  itemId: string;
  sessionName: string;
  sessionKey: string | null;
  refusedAt: number;
  lane: SessionQueueLane | null;
  eligibility: SessionQueueRetainedEligibility;
}

/** A thread wait, as `ravi sessions threads` reads it. */
export interface SessionQueueThreadWait {
  sessionName: string;
  kind: string;
  ref: string | null;
  since: number | null;
}

export interface SessionQueueSavedRequests {
  /** Open saved refusals of this session. */
  count: number;
  eligible: number;
  claimed: number;
  closing: number;
  /** Lane of the oldest eligible request (the one placed). */
  lane: SessionQueueLane | null;
  /** Oldest open refusal of this session, whatever its disposition. */
  oldestSince: number;
  /** Oldest ELIGIBLE refusal: the age of what actually waits for a slot (an expired one does not age it). */
  eligibleSince: number | null;
  /** 1-based place of its oldest eligible request among the eligible requests of its lane, in pass order. */
  position: number | null;
  /** Eligible requests of the same lane ahead of it. */
  ahead: number | null;
}

export interface SessionQueueRequests {
  /** Saved capacity refusals (durable). */
  saved: SessionQueueSavedRequests | null;
  /** A start waiting for a slot in the host's memory, right now. */
  pendingStart: { lane: SessionQueueLane; since: number | null } | null;
  /** Held until a credential of its pool is usable. */
  noCredential: { since: number; provider: string | null; model: string | null } | null;
  /** Messages held for this session behind its own current turn. */
  behindOwnTurn: { count: number; since: number | null } | null;
}

export interface SessionQueueState {
  sessionName: string;
  /** Headline over the record below: running > queued > waiting > unknown > idle. */
  state: SessionQueueStateKind;
  reason: SessionQueueReason | null;
  since: number | null;
  activity: SessionQueueActivityKind;
  activityDetail: SessionQueueActivity | null;
  toolName: string | null;
  activitySince: number | null;
  /** Why the activity is unknown (the runtime host did not answer). */
  activityUnknownReason: string | null;
  requests: SessionQueueRequests;
  waiting: { reason: SessionQueueReason; kind: string; ref: string | null; since: number | null } | null;
}

/** Thread wait kinds (src/threads/wait.ts) to the fixed reason vocabulary. */
export function threadWaitReason(kind: string): SessionQueueReason {
  switch (kind) {
    case "ci":
      return "ci";
    case "review":
      return "review";
    case "decision":
      return "decision";
    case "task":
      return "task";
    default:
      // merge, dispatch, instruction: the parent (or the owner through it) has to act.
      return "parent";
  }
}

export interface SessionQueueSources {
  live: SessionQueueLiveSnapshot | null;
  /** Why `live` is null, when it is. */
  liveError?: string | null;
  /** In the order the resume pass reads them (oldest refusal first, then insertion). */
  retained: SessionQueueRetainedStart[];
  threadWaits: SessionQueueThreadWait[];
}

export interface SessionQueueIndex {
  liveKnown: boolean;
  liveError: string | null;
  live: Map<string, SessionQueueLiveSession>;
  pending: Map<string, SessionQueuePendingStart>;
  credential: Map<string, SessionQueueCredentialHold>;
  saved: Map<string, SessionQueueSavedRequests>;
  waits: Map<string, SessionQueueThreadWait>;
}

/**
 * Index the sources once. Saved requests keep the resume pass order; a place is counted only among the
 * eligible requests of the same lane (claimed, expired, superseded and invalid ones take no place). A
 * session with several requests is placed by its oldest eligible one.
 */
export function indexSessionQueueSources(sources: SessionQueueSources): SessionQueueIndex {
  const live = new Map<string, SessionQueueLiveSession>();
  const pending = new Map<string, SessionQueuePendingStart>();
  const credential = new Map<string, SessionQueueCredentialHold>();
  if (sources.live) {
    for (const session of sources.live.sessions) live.set(session.sessionName, session);
    for (const start of sources.live.pendingStarts) {
      if (!pending.has(start.sessionName)) pending.set(start.sessionName, start);
    }
    for (const hold of sources.live.credentialHolds) credential.set(hold.sessionName, hold);
  }

  const saved = new Map<string, SessionQueueSavedRequests>();
  const laneCounters = new Map<string, number>();
  for (const item of sources.retained) {
    let entry = saved.get(item.sessionName);
    if (!entry) {
      entry = {
        count: 0,
        eligible: 0,
        claimed: 0,
        closing: 0,
        lane: null,
        oldestSince: item.refusedAt,
        eligibleSince: null,
        position: null,
        ahead: null,
      };
      saved.set(item.sessionName, entry);
    }
    entry.count += 1;
    entry.oldestSince = Math.min(entry.oldestSince, item.refusedAt);
    if (item.eligibility === "claimed") entry.claimed += 1;
    else if (item.eligibility === "closing") entry.closing += 1;
    else {
      const laneKey = item.lane ?? "background";
      const index = laneCounters.get(laneKey) ?? 0;
      laneCounters.set(laneKey, index + 1);
      entry.eligible += 1;
      entry.eligibleSince =
        entry.eligibleSince === null ? item.refusedAt : Math.min(entry.eligibleSince, item.refusedAt);
      if (entry.position === null) {
        entry.position = index + 1;
        entry.ahead = index;
        entry.lane = item.lane;
      }
    }
  }

  const waits = new Map<string, SessionQueueThreadWait>();
  for (const wait of sources.threadWaits) waits.set(wait.sessionName, wait);
  return {
    liveKnown: sources.live !== null,
    liveError: sources.live ? null : (sources.liveError ?? "no answer from the runtime host"),
    live,
    pending,
    credential,
    saved,
    waits,
  };
}

/** Derive the full record of one session. */
export function deriveSessionQueueState(sessionName: string, index: SessionQueueIndex): SessionQueueState {
  const live = index.live.get(sessionName);
  const activity: SessionQueueActivityKind = !index.liveKnown ? "unknown" : live?.busy ? "running" : "idle";
  const pending = index.pending.get(sessionName);
  const credential = index.credential.get(sessionName);
  const saved = index.saved.get(sessionName) ?? null;
  const requests: SessionQueueRequests = {
    saved,
    pendingStart: pending ? { lane: pending.lane, since: pending.since } : null,
    noCredential: credential
      ? { since: credential.since, provider: credential.provider, model: credential.model }
      : null,
    behindOwnTurn: live && live.heldMessages > 0 ? { count: live.heldMessages, since: live.heldSince } : null,
  };
  const wait = index.waits.get(sessionName);
  const waiting = wait
    ? { reason: threadWaitReason(wait.kind), kind: wait.kind, ref: wait.ref, since: wait.since }
    : null;

  const record: SessionQueueState = {
    sessionName,
    state: "idle",
    reason: null,
    since: null,
    activity,
    activityDetail: activity === "running" ? (live?.activity ?? null) : null,
    toolName: activity === "running" && live?.activity === "tool" ? live.toolName : null,
    activitySince: activity === "running" && live?.activity === "tool" ? live.toolSince : null,
    activityUnknownReason: activity === "unknown" ? index.liveError : null,
    requests,
    waiting,
  };

  // Headline, first match wins. The full record above is what tells the whole story.
  if (activity === "running") return { ...record, state: "running", since: record.activitySince };
  const savedWaiting = saved && saved.eligible + saved.claimed > 0 ? saved : null;
  if (requests.pendingStart)
    return { ...record, state: "queued", reason: "no_slot", since: requests.pendingStart.since };
  if (savedWaiting) {
    return {
      ...record,
      state: "queued",
      reason: "no_slot",
      since: savedWaiting.eligibleSince ?? savedWaiting.oldestSince,
    };
  }
  if (requests.noCredential) {
    return { ...record, state: "queued", reason: "no_credential", since: requests.noCredential.since };
  }
  if (requests.behindOwnTurn) {
    return { ...record, state: "queued", reason: "behind_own_turn", since: requests.behindOwnTurn.since };
  }
  if (waiting) return { ...record, state: "waiting", reason: waiting.reason, since: waiting.since };
  if (activity === "unknown") return { ...record, state: "unknown" };
  return { ...record, since: live?.lastActivity ?? null };
}

/** Every session any source mentions. */
export function deriveSessionQueueStates(sources: SessionQueueSources): SessionQueueState[] {
  const index = indexSessionQueueSources(sources);
  const names = new Set<string>([
    ...index.live.keys(),
    ...index.pending.keys(),
    ...index.credential.keys(),
    ...index.saved.keys(),
    ...index.waits.keys(),
  ]);
  return [...names].map((name) => deriveSessionQueueState(name, index));
}

/** True when the session has nothing to show: idle, no request, no wait. */
export function isQuietSessionQueueState(state: SessionQueueState): boolean {
  return (
    state.state === "idle" &&
    !state.requests.saved &&
    !state.requests.pendingStart &&
    !state.requests.noCredential &&
    !state.requests.behindOwnTurn &&
    !state.waiting
  );
}

const STATE_RANK: Record<SessionQueueStateKind, number> = { running: 0, queued: 1, waiting: 2, unknown: 3, idle: 4 };

/** Sort for display: running, queued, waiting, unknown, idle; inside a state, by place then the longest first. */
export function sortSessionQueueStates(states: SessionQueueState[]): SessionQueueState[] {
  return [...states].sort(
    (a, b) =>
      STATE_RANK[a.state] - STATE_RANK[b.state] ||
      (a.requests.saved?.position ?? Number.MAX_SAFE_INTEGER) -
        (b.requests.saved?.position ?? Number.MAX_SAFE_INTEGER) ||
      (a.since ?? Number.MAX_SAFE_INTEGER) - (b.since ?? Number.MAX_SAFE_INTEGER) ||
      a.sessionName.localeCompare(b.sessionName),
  );
}

export function formatQueueDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${minutes % 60 ? `${minutes % 60}m` : ""}`;
}

function forPart(since: number | null, now: number): string {
  return since !== null ? ` for ${formatQueueDuration(now - since)}` : "";
}

/**
 * One English line: the activity, then every request queue, then the wait. The same text in
 * `sessions queue` and `sessions threads`. Only measured values: elapsed time since a known `since`,
 * counts and places in the current pass; no forecast.
 */
export function describeSessionQueueState(state: SessionQueueState, now: number): string {
  const parts: string[] = [];
  if (state.activity === "running") {
    const what =
      state.activityDetail === "tool" && state.toolName ? `tool ${state.toolName}` : (state.activityDetail ?? "turn");
    parts.push(`running (${what})${forPart(state.activitySince, now)}`);
  } else if (state.activity === "unknown") {
    parts.push(`activity unknown (${state.activityUnknownReason ?? "no answer from the runtime host"})`);
  } else {
    parts.push("idle");
  }
  const { saved, pendingStart, noCredential, behindOwnTurn } = state.requests;
  if (pendingStart) parts.push(`a start waiting for a slot${forPart(pendingStart.since, now)} (no_slot)`);
  if (saved) {
    const segments: string[] = [];
    if (saved.eligible > 0) {
      const place =
        saved.position !== null
          ? `, #${saved.position} of the eligible ${saved.lane ?? "background"} requests in the next resume pass (${saved.ahead} ahead)`
          : "";
      segments.push(
        `${saved.eligible} saved request${saved.eligible === 1 ? "" : "s"} waiting${forPart(saved.eligibleSince, now)} (no_slot)${place}`,
      );
    }
    if (saved.claimed > 0) segments.push(`${saved.claimed} being resumed or with an uncertain outcome`);
    if (saved.closing > 0) segments.push(`${saved.closing} expired or superseded, closing on the next pass`);
    parts.push(segments.join(", "));
  }
  if (noCredential) parts.push(`held for a credential${forPart(noCredential.since, now)} (no_credential)`);
  if (behindOwnTurn) {
    parts.push(
      `${behindOwnTurn.count} message${behindOwnTurn.count === 1 ? "" : "s"} behind its own turn${forPart(behindOwnTurn.since, now)} (behind_own_turn)`,
    );
  }
  if (state.waiting) {
    const ref = state.waiting.ref ? ` ${state.waiting.ref}` : "";
    const kind = state.waiting.kind !== state.waiting.reason ? `: ${state.waiting.kind}` : "";
    parts.push(`waiting${forPart(state.waiting.since, now)} (${state.waiting.reason}${kind}${ref})`);
  }
  return parts.join("; ");
}
