/**
 * Session queue state: one reader that tells, for each session, whether it is running, waiting for a
 * runtime slot, waiting for a credential, held behind its own turn, waiting on someone, or idle.
 *
 * Before this, the truth was spread over five places and no reader joined them: the live runtime pool
 * (daemon memory: running sessions, starts waiting for a slot, sessions held for a credential, messages
 * held behind the current turn), saved capacity refusals (`runtime_start_rejected` in the local inbox,
 * resumed oldest first every 60 s), and the thread wait (CI, review, merge, decision...). The operator
 * could not tell whether a thread was working, queued or forgotten.
 *
 * The state is DERIVED on every read from those sources; nothing new is stored. This module is pure:
 * it takes the live snapshot (or `null` when the runtime did not answer) and the durable facts, and
 * returns the state. A missing live snapshot never turns into "idle": the reader reports the live part
 * as unknown.
 *
 * Read-only by design. Priority and ordering are a separate change.
 */

export const SESSION_QUEUE_SNAPSHOT_TOPIC = "ravi.session.queue.snapshot";
/** The CLI waits this long for the runtime host to answer before reporting the live part as unknown. */
export const SESSION_QUEUE_SNAPSHOT_TIMEOUT_MS = 3_000;

export type SessionQueueStateKind = "running" | "queued" | "waiting" | "idle";
export type SessionQueueReason =
  | "no_slot"
  | "no_credential"
  | "behind_own_turn"
  | "ci"
  | "review"
  | "decision"
  | "parent"
  | "task";

/** What a running session is doing. */
export type SessionQueueActivity = "starting" | "turn" | "tool" | "compacting" | "resuming";

/** One session as the runtime host sees it, at the moment of the snapshot. */
export interface SessionQueueLiveSession {
  sessionName: string;
  sessionKey: string | null;
  agentId: string | null;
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
  lane: "interactive" | "background";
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

/** A saved capacity refusal still open (`runtime_start_rejected`). */
export interface SessionQueueRetainedStart {
  itemId: string;
  sessionName: string;
  sessionKey: string | null;
  refusedAt: number;
  /** Claimed by a resume run: it is starting, not waiting. */
  claimed: boolean;
}

/** A thread wait, as `ravi sessions threads` reads it. */
export interface SessionQueueThreadWait {
  sessionName: string;
  kind: string;
  ref: string | null;
  since: number | null;
}

export interface SessionQueueState {
  sessionName: string;
  state: SessionQueueStateKind;
  reason: SessionQueueReason | null;
  /** When the current state started, when the source knows it. */
  since: number | null;
  activity: SessionQueueActivity | null;
  toolName: string | null;
  /** Messages held behind this session's own turn (also shown while it runs). */
  heldMessages: number;
  /** For `queued` / `no_slot` from a saved refusal: 1-based place in the next resume pass, oldest first. */
  position: number | null;
  /** For `queued` / `no_slot` from a saved refusal: saved requests ahead of this one. */
  ahead: number | null;
  /** Thread wait detail (`waiting`). */
  waitKind: string | null;
  waitRef: string | null;
  /** False when the runtime host did not answer: running and held state are unknown, not absent. */
  liveKnown: boolean;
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
  retained: SessionQueueRetainedStart[];
  threadWaits: SessionQueueThreadWait[];
}

interface SessionQueueIndex {
  live: Map<string, SessionQueueLiveSession>;
  pending: Map<string, SessionQueuePendingStart>;
  credential: Map<string, SessionQueueCredentialHold>;
  retained: Map<string, { item: SessionQueueRetainedStart; position: number | null; ahead: number | null }>;
  waits: Map<string, SessionQueueThreadWait>;
}

/**
 * Index the sources once. Retained requests keep the order of the resume pass: oldest refusal first,
 * claimed ones are not waiting. A session with several saved requests is placed by its oldest one.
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

  const retained = new Map<
    string,
    { item: SessionQueueRetainedStart; position: number | null; ahead: number | null }
  >();
  const waitingItems = sources.retained
    .filter((item) => !item.claimed)
    .sort((a, b) => a.refusedAt - b.refusedAt || a.itemId.localeCompare(b.itemId));
  waitingItems.forEach((item, index) => {
    if (!retained.has(item.sessionName)) {
      retained.set(item.sessionName, { item, position: index + 1, ahead: index });
    }
  });
  for (const item of sources.retained) {
    if (item.claimed && !retained.has(item.sessionName)) {
      retained.set(item.sessionName, { item, position: null, ahead: null });
    }
  }

  const waits = new Map<string, SessionQueueThreadWait>();
  for (const wait of sources.threadWaits) waits.set(wait.sessionName, wait);
  return { live, pending, credential, retained, waits };
}

/**
 * Derive the state of one session. Precedence, first match wins:
 *   1. running  — live runtime starting / in a turn / in a tool / compacting, or a saved request being resumed
 *   2. queued no_slot — a start waiting for a pool slot (in memory), or a saved capacity refusal not yet resumed
 *   3. queued no_credential — held until a credential of its pool is usable
 *   4. queued behind_own_turn — live runtime between turns with messages still held for it
 *   5. waiting <reason> — a thread wait (CI, review, decision, the parent)
 *   6. idle
 * Without a live snapshot, 1, 3 and 4 cannot be known: the result carries `liveKnown: false` and only the
 * durable sources decide (a saved refusal still reads as queued, a thread wait as waiting).
 */
export function deriveSessionQueueState(
  sessionName: string,
  index: SessionQueueIndex,
  liveKnown: boolean,
): SessionQueueState {
  const base: SessionQueueState = {
    sessionName,
    state: "idle",
    reason: null,
    since: null,
    activity: null,
    toolName: null,
    heldMessages: 0,
    position: null,
    ahead: null,
    waitKind: null,
    waitRef: null,
    liveKnown,
  };
  const live = index.live.get(sessionName);
  if (live) base.heldMessages = live.heldMessages;

  if (live?.busy) {
    return {
      ...base,
      state: "running",
      activity: live.activity,
      toolName: live.toolName,
      since: live.activity === "tool" ? live.toolSince : null,
    };
  }
  const retained = index.retained.get(sessionName);
  if (retained?.item.claimed) {
    return { ...base, state: "running", activity: "resuming", since: retained.item.refusedAt };
  }
  const pending = index.pending.get(sessionName);
  if (pending) {
    return { ...base, state: "queued", reason: "no_slot", since: pending.since };
  }
  if (retained) {
    return {
      ...base,
      state: "queued",
      reason: "no_slot",
      since: retained.item.refusedAt,
      position: retained.position,
      ahead: retained.ahead,
    };
  }
  const credential = index.credential.get(sessionName);
  if (credential) {
    return { ...base, state: "queued", reason: "no_credential", since: credential.since };
  }
  if (live && live.heldMessages > 0) {
    return { ...base, state: "queued", reason: "behind_own_turn", since: live.heldSince };
  }
  const wait = index.waits.get(sessionName);
  if (wait) {
    return {
      ...base,
      state: "waiting",
      reason: threadWaitReason(wait.kind),
      since: wait.since,
      waitKind: wait.kind,
      waitRef: wait.ref,
    };
  }
  return { ...base, since: live?.lastActivity ?? null };
}

/** Every session any source mentions, with its state; idle sessions only when a source lists them. */
export function deriveSessionQueueStates(sources: SessionQueueSources): SessionQueueState[] {
  const index = indexSessionQueueSources(sources);
  const names = new Set<string>([
    ...index.live.keys(),
    ...index.pending.keys(),
    ...index.credential.keys(),
    ...index.retained.keys(),
    ...index.waits.keys(),
  ]);
  const liveKnown = sources.live !== null;
  return [...names].map((name) => deriveSessionQueueState(name, index, liveKnown));
}

/** Sort for display: running, queued, waiting, idle; inside a state, the longest first. */
export function sortSessionQueueStates(states: SessionQueueState[]): SessionQueueState[] {
  const rank: Record<SessionQueueStateKind, number> = { running: 0, queued: 1, waiting: 2, idle: 3 };
  return [...states].sort(
    (a, b) =>
      rank[a.state] - rank[b.state] ||
      (a.position ?? Number.MAX_SAFE_INTEGER) - (b.position ?? Number.MAX_SAFE_INTEGER) ||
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

/** One short English phrase, the same in `sessions queue` and `sessions threads`. */
export function describeSessionQueueState(state: SessionQueueState, now: number): string {
  const forPart = state.since !== null ? ` for ${formatQueueDuration(now - state.since)}` : "";
  const held = state.heldMessages > 0 ? `, ${state.heldMessages} held behind its turn` : "";
  switch (state.state) {
    case "running": {
      const what =
        state.activity === "tool" && state.toolName
          ? `tool ${state.toolName}`
          : state.activity === "resuming"
            ? "resuming a saved request"
            : (state.activity ?? "turn");
      return `running (${what})${forPart}${held}`;
    }
    case "queued": {
      const place =
        state.reason === "no_slot" && state.position !== null
          ? `, #${state.position} in the next resume pass, ${state.ahead} ahead`
          : "";
      return `queued${forPart} (${state.reason})${place}${held}`;
    }
    case "waiting": {
      const ref = state.waitRef ? ` ${state.waitRef}` : "";
      return `waiting${forPart} (${state.reason}${state.waitKind && state.waitKind !== state.reason ? `: ${state.waitKind}` : ""}${ref})`;
    }
    default:
      return state.liveKnown ? "idle" : "idle or unknown (runtime did not answer)";
  }
}
