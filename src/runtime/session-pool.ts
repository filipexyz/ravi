import { getSession, getSessionByName } from "../router/index.js";
import type { RuntimeHostStreamingSession } from "./host-session.js";
import type { RuntimeLaunchPrompt } from "./message-types.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";
import { CLOUD_RESULT_PROVENANCE_REASON, classifyTurnProvenance } from "./turn-provenance.js";

export const RUNTIME_SESSION_POOL_MAX_ENV = "RAVI_RUNTIME_SESSION_POOL_MAX";
export const LEGACY_RUNTIME_SESSION_POOL_MAX_ENV = "RAVI_STREAMING_POOL_MAX";
export const DEFAULT_RUNTIME_SESSION_POOL_MAX = 12;
export const RUNTIME_INTERACTIVE_RESERVED_SLOTS_ENV = "RAVI_RUNTIME_INTERACTIVE_RESERVED_SLOTS";
export const DEFAULT_RUNTIME_INTERACTIVE_RESERVED_SLOTS = 4;
export const RUNTIME_IDLE_SESSION_TTL_MS_ENV = "RAVI_RUNTIME_IDLE_SESSION_TTL_MS";
export const DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS = 5 * 60 * 1000;
export const RUNTIME_PENDING_START_TIMEOUT_MS_ENV = "RAVI_RUNTIME_PENDING_START_TIMEOUT_MS";
// A defensive queue watchdog, not the lifetime of a cached idle session.
// Admission is immediate; any remaining waiter must return to its durable transport promptly.
export const DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS = 30_000;
export const RUNTIME_TURN_INACTIVITY_MS_ENV = "RAVI_RUNTIME_TURN_INACTIVITY_MS";
export const DEFAULT_RUNTIME_TURN_INACTIVITY_MS = 15 * 60 * 1000;
export const RUNTIME_SESSION_RECLAIM_INTERVAL_MS = 60_000;

export interface RuntimeStreamingSessionIdentity {
  sessionName?: string | null;
  sessionKey?: string | null;
}

export type RuntimeSessionPoolClass = "task" | "group" | "dm" | "other";
export type RuntimeSessionStartLane = "interactive" | "background";

export interface RuntimeSessionPoolSnapshot {
  type: "runtime.session_pool.gauge";
  active: number;
  limit: number;
  pendingStarts: number;
  interactiveReserved: number;
  backgroundLimit: number;
  saturated: boolean;
  byAgent: Record<string, number>;
  byClass: Record<RuntimeSessionPoolClass, number>;
  timestamp: string;
}

export function resolveRuntimeSessionPoolMax(
  value = process.env[RUNTIME_SESSION_POOL_MAX_ENV] ?? process.env[LEGACY_RUNTIME_SESSION_POOL_MAX_ENV],
): number {
  if (value === undefined || value === null || value.trim() === "") {
    return DEFAULT_RUNTIME_SESSION_POOL_MAX;
  }

  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RUNTIME_SESSION_POOL_MAX;
  }

  return parsed;
}

export function resolveRuntimeInteractiveReservedSlots(
  value = process.env[RUNTIME_INTERACTIVE_RESERVED_SLOTS_ENV],
  maxConcurrentSessions = resolveRuntimeSessionPoolMax(),
): number {
  const maxReserved = Math.max(0, maxConcurrentSessions - 1);
  const fallback = Math.min(DEFAULT_RUNTIME_INTERACTIVE_RESERVED_SLOTS, maxReserved);
  if (value === undefined || value === null || value.trim() === "") {
    return fallback;
  }

  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }

  return Math.min(parsed, maxReserved);
}

export function resolveRuntimeIdleSessionTtlMs(value = process.env[RUNTIME_IDLE_SESSION_TTL_MS_ENV]): number {
  if (value === undefined || value === null || value.trim() === "") {
    return DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS;
  }

  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_RUNTIME_IDLE_SESSION_TTL_MS;
  }

  return parsed;
}

export function resolveRuntimeTurnInactivityMs(value = process.env[RUNTIME_TURN_INACTIVITY_MS_ENV]): number {
  if (value === undefined || value === null || value.trim() === "") {
    return DEFAULT_RUNTIME_TURN_INACTIVITY_MS;
  }

  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_RUNTIME_TURN_INACTIVITY_MS;
  }

  return parsed;
}

export function resolveRuntimePendingStartTimeoutMs(value = process.env[RUNTIME_PENDING_START_TIMEOUT_MS_ENV]): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : DEFAULT_RUNTIME_PENDING_START_TIMEOUT_MS;
}

export function resolveRuntimeStreamingSession(
  streamingSessions: Map<string, RuntimeHostStreamingSession>,
  identity: RuntimeStreamingSessionIdentity,
): { name: string; session: RuntimeHostStreamingSession } | null {
  const sessionName = normalizeIdentityValue(identity.sessionName);
  const sessionKey = normalizeIdentityValue(identity.sessionKey);

  if (sessionName) {
    const direct = streamingSessions.get(sessionName);
    if (direct) {
      return { name: sessionName, session: direct };
    }
  }

  if (sessionKey) {
    const direct = streamingSessions.get(sessionKey);
    if (direct) {
      return { name: sessionKey, session: direct };
    }

    const stored = getSession(sessionKey);
    if (stored?.name) {
      const named = streamingSessions.get(stored.name);
      if (named) {
        return { name: stored.name, session: named };
      }
    }
  }

  if (sessionName) {
    const stored = getSessionByName(sessionName) ?? getSession(sessionName);
    if (stored?.sessionKey) {
      const keyed = streamingSessions.get(stored.sessionKey);
      if (keyed) {
        return { name: stored.name ?? stored.sessionKey, session: keyed };
      }
    }
  }

  if (sessionKey) {
    for (const [name, session] of streamingSessions) {
      const stored = getSessionByName(name);
      if (stored?.sessionKey === sessionKey) {
        return { name, session };
      }
    }
  }

  return null;
}

export function buildRuntimeSessionPoolSnapshot(
  streamingSessions: Map<string, RuntimeHostStreamingSession>,
  options: { limit: number; pendingStarts?: number; interactiveReserved?: number },
): RuntimeSessionPoolSnapshot {
  const byAgent: Record<string, number> = {};
  const byClass: Record<RuntimeSessionPoolClass, number> = {
    task: 0,
    group: 0,
    dm: 0,
    other: 0,
  };

  for (const [sessionName, session] of streamingSessions) {
    const agentId = session.agentId || "unknown";
    byAgent[agentId] = (byAgent[agentId] ?? 0) + 1;
    byClass[classifyRuntimeStreamingSession(sessionName, session)] += 1;
  }

  return {
    type: "runtime.session_pool.gauge",
    active: streamingSessions.size,
    limit: options.limit,
    pendingStarts: options.pendingStarts ?? 0,
    interactiveReserved: options.interactiveReserved ?? 0,
    backgroundLimit: Math.max(0, options.limit - (options.interactiveReserved ?? 0)),
    saturated: streamingSessions.size >= options.limit,
    byAgent,
    byClass,
    timestamp: new Date().toISOString(),
  };
}

export function isObserverRuntimeSessionName(sessionName?: string | null): boolean {
  return Boolean(sessionName?.startsWith("obs:"));
}

export function isObserverRuntimeStart(sessionName?: string | null, prompt?: RuntimeLaunchPrompt | null): boolean {
  return isObserverRuntimeSessionName(sessionName) || Boolean(prompt?._observation);
}

/**
 * Group-create (and any other operator greeting) opts into the interactive
 * lane without rewriting turn provenance. The flag is not a general
 * escalation hatch: observers, task sessions, and non-bootstrap prompts
 * stay on their normal lane.
 */
function isInteractiveChannelIntro(prompt?: RuntimeLaunchPrompt | null): boolean {
  if (prompt?._interactiveStart !== true) return false;
  const origin = resolveRuntimeTurnOrigin(prompt._turnOrigin);
  return origin?.producer === "channel" && origin.action === "session.bootstrap";
}

/**
 * A turn a person waits for in real time on a surface with no chat (an adapter marks it with `_interactiveWait`).
 * Honoured only on the session-relay `send` origin the adapter gives it, so the field is not a way into the
 * interactive lane for automations, observers or tasks, and the core never reads the adapter's own data.
 */
export function isInteractiveWait(prompt?: RuntimeLaunchPrompt | null): boolean {
  if (prompt?._interactiveWait !== true) return false;
  const origin = resolveRuntimeTurnOrigin(prompt?._turnOrigin);
  return origin?.producer === "session-relay" && origin.action === "send";
}

export function classifyRuntimeSessionStartLane(
  sessionName?: string | null,
  prompt?: RuntimeLaunchPrompt | null,
): RuntimeSessionStartLane {
  if (isObserverRuntimeStart(sessionName, prompt)) {
    return "background";
  }
  if (sessionName && isTaskSessionName(sessionName)) {
    return "background";
  }
  // Automatic recovery can carry the original person's source or bootstrap
  // marker. It must still leave the interactive reserve for fresh requests.
  if (prompt?._daemonRestartResume || prompt?._resumeStashedMessages) return "background";
  if (isInteractiveChannelIntro(prompt)) {
    return "interactive";
  }
  if (isInteractiveWait(prompt)) {
    return "interactive";
  }
  const provenance = classifyTurnProvenance({ prompt });
  // A cloud result someone may be waiting on keeps the lane it had before it was marked system.
  if (provenance.reason === CLOUD_RESULT_PROVENANCE_REASON) {
    return "interactive";
  }
  if (provenance.background) {
    return "background";
  }
  const actorType = prompt?.source?.actorType ?? prompt?.context?.actorType;
  if (actorType === "agent" || actorType === "system") {
    return "background";
  }
  return "interactive";
}

function classifyRuntimeStreamingSession(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): RuntimeSessionPoolClass {
  if (session.currentTaskBarrierTaskId || isTaskSessionName(sessionName)) {
    return "task";
  }

  const stored = getSessionByName(sessionName);
  if (stored?.chatType === "group" || sessionName.includes(":group:")) {
    return "group";
  }
  if (stored?.chatType === "dm" || sessionName.includes(":dm:")) {
    return "dm";
  }

  return "other";
}

export function isTaskSessionName(sessionName: string): boolean {
  return /^task-[A-Za-z0-9_-]+-work(?:$|[:/])/.test(sessionName) || sessionName.endsWith("-work");
}

function normalizeIdentityValue(value: string | null | undefined): string | undefined {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return trimmed || undefined;
}
