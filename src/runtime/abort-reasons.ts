/**
 * The abort reasons that decide whether a waiting restart notice survives an abort (spec
 * runtime/delivery-queue, "Aviso de corte do runtime"). One place: the callers that stop a session use these
 * constants, the dispatcher reads these sets, and a test reads every abort reason written in src/ and requires
 * each one to be classified here, so a new caller cannot silently diverge (the TUI's reset and stop once did).
 */

/** The TUI's stop and reset (src/tui/App.tsx). */
export const TUI_ABORT_REASON = "tui_abort";
export const TUI_RESET_REASON = "tui_reset";

/** The history ends: a reset, a deleted or pruned session. A notice of a cut in it would describe nothing. */
export const HISTORY_ENDING_ABORT_REASONS: ReadonlySet<string> = new Set([
  "slash_reset",
  TUI_RESET_REASON,
  "cli_session_reset",
  "cli_agent_session_reset",
  "cli_interactive_session_reset",
  "prompt_too_long_reset",
  "cli_session_delete",
  "cli_session_prune_inactive",
  "ephemeral_session_expired",
  // An edited message restarts the conversation from it: the session is reset right after the abort.
  "message_edited_restart",
]);

/**
 * A person (or the parent session) stopped the turn. The provider writes the same cut results for that stop,
 * and a waiting notice would call the person's stop a runtime cut.
 */
export const PERSON_STOP_ABORT_REASONS: ReadonlySet<string> = new Set([
  "user_interrupt",
  "explicit_abort",
  "nats_abort_request",
  "channel_runtime_interrupt",
  "voice_cancel_turn",
  TUI_ABORT_REASON,
]);

/**
 * A closed automation child run (a cron or trigger run whose turn ended and already returned to its parent).
 * Nothing resumes it: the cron runner closes the run and releases its runtime with this reason.
 */
export const CLOSED_CHILD_RUN_ABORT_REASON = "automation_child_run_closed";

/** The runtime or a task ended the turn: the history stays, and so does a waiting notice. */
export const RUNTIME_SIDE_ABORT_REASONS: ReadonlySet<string> = new Set([
  "task_terminal_release",
  "task_blocked_release",
  "task_terminal_no_serving_task",
  "goal_activation_reload",
  "automation_child_run_closed",
  "door_restart",
  "supervised_restart",
]);

/**
 * Whether an abort drops the session's waiting restart notices. Only a reason known to keep the history and to
 * come from the runtime keeps them: an unknown reason (a new caller, a free `reason` on the abort bus) drops
 * them, so the notice never tells the model "nobody refused" after a stop or a reset it does not know.
 */
export function abortDropsRestartNotices(reason: string): boolean {
  return !RUNTIME_SIDE_ABORT_REASONS.has(reason);
}

/**
 * Whether an abort ends the session's work for good, so the messages queued behind its turn are dropped
 * instead of stashed. A stash is kept for a later start of the same session; a closed child run never starts
 * again, so a stash there would only wait for the next daemon restart, whose snapshot turns it into a
 * "continue" resume of a run that already returned (11/12 22:54Z: seven closed cron runs cold-started).
 * The deferred form is the same abort executed after a tool barrier.
 */
export function abortDropsQueuedMessages(reason: string | undefined): boolean {
  return reason === CLOSED_CHILD_RUN_ABORT_REASON || reason === `${CLOSED_CHILD_RUN_ABORT_REASON}_deferred`;
}
