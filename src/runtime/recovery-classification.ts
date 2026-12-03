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
 * Abort reasons that mean a person, the parent or the host stopped the turn on purpose or because policy changed
 * (stop, reset, delete, shutdown, provider switch, a task released the session, a goal or model change reloaded
 * it, the actor lost authority). Nobody needs a failure notice for these, and repeating the work would not help.
 * Every entry is a reason some producer in src/ really sets (the test proves it): a stale entry is a lie.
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
  "task_terminal_no_serving_task",
  "goal_activation_reload",
  "model_change_restart",
  "crash_recovery_ownership_lost",
  "deferred_abort",
  "channel_runtime_interrupt",
  "cli_session_reset",
  "cli_session_delete",
  "cli_session_prune_inactive",
  "cli_agent_session_reset",
  "slash_reset",
  "voice_cancel_turn",
  "automation_child_run_closed",
  "ephemeral_session_expired",
  "turn_authority_reduced",
  "turn_actor_no_longer_eligible",
]);

/**
 * The reasons that mean the PROVIDER ended the turn and nothing recovers it: the runtime records
 * `provider_interrupted` when the provider closed the stream and no abort of ours was in flight. This is an
 * ALLOWLIST on purpose: an abort reason this table does not know stays quiet (a false failure notice to a parent
 * is worse than a late one, and a new stop-on-purpose reason must never read as a failure).
 */
export const RUNTIME_UNRECOVERED_ABORT_REASONS: ReadonlySet<string> = new Set(["provider_interrupted"]);

/**
 * stopped: on purpose or by policy. restarts: the runtime restarts this reason and gives up after a fixed number
 * of restarts, recording `dispatch.restart_suppressed`; until then the turn is being recovered. unrecovered: the
 * provider ended the turn and the runtime does not restart that. unknown: a reason this table does not know, or no
 * reason at all; it is read as quiet, the same as `restarts`.
 */
export type AbortRecoveryKind = "stopped" | "restarts" | "unrecovered" | "unknown";

/** A deferred abort records the base reason with this suffix (the abort waited for a tool result to be delivered). */
const DEFERRED_SUFFIX = "_deferred";

export function classifyAbortRecovery(reason: string | null | undefined): AbortRecoveryKind {
  if (!reason) return "unknown";
  const base =
    reason.endsWith(DEFERRED_SUFFIX) && reason.length > DEFERRED_SUFFIX.length
      ? reason.slice(0, -DEFERRED_SUFFIX.length)
      : reason;
  if (RUNTIME_STOPPED_ON_PURPOSE_ABORT_REASONS.has(base) || base.startsWith("explicit_abort")) return "stopped";
  if (Object.hasOwn(RUNTIME_RECOVERY_RESTART_LIMITS, base)) return "restarts";
  if (RUNTIME_UNRECOVERED_ABORT_REASONS.has(base)) return "unrecovered";
  return "unknown";
}
