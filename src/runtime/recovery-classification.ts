import { FATAL_TOOL_FAILURE_REASON } from "./fatal-tool-failure.js";

/**
 * What the runtime does with a turn that ended without an assistant message. One source for the dispatcher (which
 * restarts a stashed session) and for every reader that must not report a turn as lost while the runtime is still
 * recovering it (thread health, the parent's attention notice). Nothing here knows a channel.
 */

export const RUNTIME_EVENT_LOOP_CLOSED_REASON = "runtime_event_loop_closed";
export const PROVIDER_TURN_INACTIVE_REASON = "provider_turn_inactive";
export const PROVIDER_TRANSPORT_FAILURE_REASON = "provider_transport_failure";
export const STUCK_SESSION_RECLAIM_REASON = "stuck_session_reclaim";
export const MAX_RUNTIME_EVENT_LOOP_RESTARTS = 2;
export const MAX_PROVIDER_TURN_INACTIVE_RESTARTS = 1;
export const MAX_PROVIDER_TRANSPORT_FAILURE_RESTARTS = 2;
export const MAX_FATAL_TOOL_FAILURE_RESTARTS = 1;
export const MAX_STUCK_SESSION_RECLAIM_RESTARTS = 1;

/** Reasons the runtime restarts a session for, with the number of restarts it allows before it gives up. */
export const RUNTIME_RECOVERY_RESTART_LIMITS: Readonly<Partial<Record<string, number>>> = {
  [STUCK_SESSION_RECLAIM_REASON]: MAX_STUCK_SESSION_RECLAIM_RESTARTS,
  [RUNTIME_EVENT_LOOP_CLOSED_REASON]: MAX_RUNTIME_EVENT_LOOP_RESTARTS,
  [PROVIDER_TURN_INACTIVE_REASON]: MAX_PROVIDER_TURN_INACTIVE_RESTARTS,
  [PROVIDER_TRANSPORT_FAILURE_REASON]: MAX_PROVIDER_TRANSPORT_FAILURE_RESTARTS,
  [FATAL_TOOL_FAILURE_REASON]: MAX_FATAL_TOOL_FAILURE_RESTARTS,
};

/**
 * Abort reasons that mean a person, the parent or the host stopped the turn on purpose (stop, reset, shutdown,
 * provider switch, a task released the session, a goal or model change reloaded it). Nobody needs a failure
 * notice for these.
 */
export const RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS: ReadonlySet<string> = new Set([
  "user_interrupt",
  "runtime_aborted",
  "explicit_abort",
  "shutdown_all",
  "provider_change",
  "nats_abort_request",
  "task_terminal_release",
  "task_blocked_release",
  "goal_activation_reload",
  "model_change_restart",
  "crash_recovery_ownership_lost",
  "deferred_abort",
]);

/**
 * stopped: on purpose. restarts: the runtime restarts this reason and gives up after a fixed number of restarts,
 * recording `dispatch.restart_suppressed`; until then the turn is being recovered. unrecovered: the turn ended
 * for a reason the runtime does not restart, so nothing is recovering it. A missing reason is unknown and stays
 * with the safe reading (`restarts`).
 */
export type AbortRecoveryKind = "stopped" | "restarts" | "unrecovered";

export function classifyAbortRecovery(reason: string | null | undefined): AbortRecoveryKind {
  if (!reason) return "restarts";
  if (RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS.has(reason) || reason.startsWith("explicit_abort")) return "stopped";
  if (Object.hasOwn(RUNTIME_RECOVERY_RESTART_LIMITS, reason)) return "restarts";
  return "unrecovered";
}
