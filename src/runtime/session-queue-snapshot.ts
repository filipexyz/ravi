/**
 * Builds the live part of the session queue state inside the runtime host (the daemon), where the pool,
 * the starts waiting for a slot and the credential holds live in memory. Read-only: it copies plain
 * values, never a handle, and answers a request on SESSION_QUEUE_SNAPSHOT_TOPIC.
 */

import { isBridgeSessionRef } from "../bridge/isolation.js";
import { getPendingRuntimeTurnSuccessors, type RuntimeHostStreamingSession } from "./host-session.js";
import { getSessionByName } from "../router/sessions.js";
import type { RuntimeSessionPoolSnapshot } from "./session-pool.js";
import type { RuntimeCredentialWaitSnapshot } from "./credential-wait.js";
import type { PendingRuntimeSessionStart } from "./session-launcher.js";
import type { SessionQueueActivity, SessionQueueLiveSession, SessionQueueLiveSnapshot } from "./session-queue-state.js";

export interface SessionQueueSnapshotSource {
  streamingSessions: ReadonlyMap<string, RuntimeHostStreamingSession>;
  pendingStarts: readonly PendingRuntimeSessionStart[];
  credentialHolds(): RuntimeCredentialWaitSnapshot[];
  pool(): RuntimeSessionPoolSnapshot;
  /** The stored key of a session name, so a renamed bridge session is recognized by key too. */
  keyForName(name: string): string | null;
  now?(): number;
}

/** Default key lookup: the router's session row for that name. */
export function routerKeyForName(name: string): string | null {
  // A failed read throws: the snapshot then leaves the entry out instead of treating it as "not a bridge".
  return getSessionByName(name)?.sessionKey ?? null;
}

function liveActivity(session: RuntimeHostStreamingSession): SessionQueueActivity | null {
  if (session.starting) return "starting";
  if (session.compacting) return "compacting";
  if (session.currentToolName) return "tool";
  if (session.turnActive) return "turn";
  return null;
}

export function buildLiveSessionQueueEntry(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): SessionQueueLiveSession {
  const activity = session.done ? null : liveActivity(session);
  // Messages "behind its own turn" are the successors of the turn in service, the same set the host
  // carries into a replacement runtime: the input the running turn is answering stays in pendingMessages
  // until the turn completes and is not waiting behind itself. Between turns, everything pending waits.
  // A session still starting has no turn in service yet: everything it holds is waiting.
  const turnInService = activity !== null && activity !== "starting";
  const waiting = session.done
    ? []
    : turnInService
      ? getPendingRuntimeTurnSuccessors(session)
      : (session.pendingMessages ?? []);
  const queuedTimes = waiting
    .map((message) => message.queuedAt)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return {
    sessionName,
    busy: activity !== null,
    activity,
    toolName: activity === "tool" ? (session.currentToolName ?? null) : null,
    toolSince: activity === "tool" && typeof session.toolStartTime === "number" ? session.toolStartTime : null,
    heldMessages: waiting.length,
    heldSince: queuedTimes.length > 0 ? Math.min(...queuedTimes) : null,
    lastActivity: typeof session.lastActivity === "number" ? session.lastActivity : null,
  };
}

export function buildSessionQueueLiveSnapshot(source: SessionQueueSnapshotSource): SessionQueueLiveSnapshot {
  const pool = source.pool();
  const sessions: SessionQueueLiveSession[] = [];
  // Private bridge conversations never leave the host on this generic surface, not even unfiltered on
  // the reply topic (human-bridge SPEC: generic list surfaces exclude the reserved namespace).
  const listable = (name: string, key?: string | null) => {
    if (isBridgeSessionRef(name) || isBridgeSessionRef(key)) return false;
    try {
      return !isBridgeSessionRef(source.keyForName(name));
    } catch {
      // no-cause: an identity that cannot be checked is left out of this generic list, never shown
      return false;
    }
  };
  for (const [name, session] of source.streamingSessions) {
    if (session.done || !listable(name, session.sessionKey)) continue;
    sessions.push(buildLiveSessionQueueEntry(name, session));
  }
  return {
    takenAt: source.now?.() ?? Date.now(),
    pool: {
      active: pool.active,
      limit: pool.limit,
      backgroundLimit: pool.backgroundLimit,
      interactiveReserved: pool.interactiveReserved,
      pendingStarts: pool.pendingStarts,
    },
    sessions,
    pendingStarts: source.pendingStarts
      .filter((start) => !start.cancelled && listable(start.sessionName))
      .map((start) => ({
        sessionName: start.sessionName,
        lane: start.lane ?? "background",
        since: typeof start.queuedAt === "number" ? start.queuedAt : null,
      })),
    credentialHolds: source
      .credentialHolds()
      .filter((hold) => listable(hold.sessionName))
      .map((hold) => ({
        sessionName: hold.sessionName,
        since: hold.since,
        provider: hold.selection.runtimeProvider ?? null,
        model: hold.selection.model ?? null,
      })),
  };
}
