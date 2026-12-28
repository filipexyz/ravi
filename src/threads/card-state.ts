/**
 * The visible state of a thread's root card, decided in the core without any channel.
 *
 * The card is rewritten only when this state changes: status, the activity phase (queued, starting,
 * running, finished turn, failure), the wait it shows, open decisions and whether an answer is pending
 * delivery. Progress (operations done, reports) is not part of it and never rewrites the root (2026-12-04:
 * one card was edited 161 times in a morning, ~1.3 k card edits in 12 h, each one a post in the person's DM
 * that the platform answers by clearing the activity indicator). Changes inside one phase are coalesced to
 * one rewrite per THREAD_CARD_COALESCE_MS (thread-card-store.ts).
 */
export interface ThreadCardVisibleState {
  status: string;
  activity?: string;
  /** The wait label, only while the card shows a wait. */
  waitingOn?: string;
  /** The wait reference (PR, SHA) shown with a wait; ignored for any other status. */
  waitRef?: string;
  /** Open decisions shown on the card, by id and revision (a re-asked question rewrites its buttons). */
  decisionIds: readonly string[];
  /** Whether a person can answer from the card. */
  humanDecision: boolean;
  /** An answer recorded but not delivered yet. */
  pendingAnswer: boolean;
  /** The closing result shown on a closed card. */
  closeResult?: string;
  /** The runtime label (provider, model). */
  runtime?: string;
}

export function threadCardStateKey(state: ThreadCardVisibleState): string {
  return JSON.stringify([
    state.status,
    state.activity ?? null,
    state.status === "waiting" ? (state.waitingOn ?? null) : null,
    state.status === "waiting" ? (state.waitRef ?? null) : null,
    [...state.decisionIds].sort(),
    state.humanDecision,
    state.pendingAnswer,
    state.status === "closed" ? (state.closeResult ?? null) : null,
    state.runtime ?? null,
  ]);
}
