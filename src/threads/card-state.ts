/**
 * The visible state of a thread's root card, decided in the core without any channel.
 *
 * The card is rewritten only when this state changes: status, the wait it shows, open decisions and
 * whether an answer is pending delivery. A progress note alone never rewrites it (2026-12-04: one card
 * was edited 161 times in a morning, ~1.3 k card edits in 12 h, each one a post in the person's DM that
 * the platform answers by clearing the activity indicator).
 *
 * The last shown state lives in memory: after a restart the first change of each card rewrites it once.
 */

export interface ThreadCardVisibleState {
  status: string;
  /** The wait label, only while the card shows a wait. */
  waitingOn?: string;
  /** The wait reference (PR, SHA) shown with a wait; ignored for any other status. */
  waitRef?: string;
  /** Open decisions shown on the card, by id and revision (a re-asked question rewrites its buttons). */
  decisionIds: readonly string[];
  /**
   * The open decisions the card offers buttons for (a decision whose card is shown in its owner's DM is named, not
   * offered): when one moves to the DM, the root card drops its buttons.
   */
  offeredDecisionIds?: readonly string[];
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
    state.status === "waiting" ? (state.waitingOn ?? null) : null,
    state.status === "waiting" ? (state.waitRef ?? null) : null,
    [...state.decisionIds].sort(),
    [...(state.offeredDecisionIds ?? state.decisionIds)].sort(),
    state.humanDecision,
    state.pendingAnswer,
    state.status === "closed" ? (state.closeResult ?? null) : null,
    state.runtime ?? null,
  ]);
}

const shownCardKeys = new Map<string, string>();

/** True when the card must be rewritten; records the key as shown. */
export function claimThreadCardState(requestId: string, key: string): boolean {
  if (shownCardKeys.get(requestId) === key) return false;
  shownCardKeys.set(requestId, key);
  return true;
}

/** The rewrite failed: forget the claim so the next change (or retry) rewrites it. */
export function releaseThreadCardState(requestId: string, key: string): void {
  if (shownCardKeys.get(requestId) === key) shownCardKeys.delete(requestId);
}

/** Test seam. */
export function resetThreadCardStatesForTests(): void {
  shownCardKeys.clear();
}
