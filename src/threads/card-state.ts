/** The key contains only visible facts. Sampling times are not progress. */
export interface ThreadCardVisibleState {
  status: string;
  activity?: string;
  progress?: string;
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
    state.progress ?? null,
    state.status === "waiting" ? (state.waitingOn ?? null) : null,
    state.status === "waiting" ? (state.waitRef ?? null) : null,
    [...state.decisionIds].sort(),
    state.humanDecision,
    state.pendingAnswer,
    state.status === "closed" ? (state.closeResult ?? null) : null,
    state.runtime ?? null,
  ]);
}
