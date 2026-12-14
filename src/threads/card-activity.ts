import type { SessionQueueState } from "../runtime/session-queue-state.js";

/** Public facts only. Never carry prompt, tool, report, error or credential text to a shared root. */
export type ThreadCardActivity =
  | { kind: "queued"; position?: number }
  | { kind: "starting" | "unknown" | "credential" | "idle" | "interrupted" | "failed" | "attention" }
  | { kind: "running"; behind: number };

export interface ThreadCardObservation {
  queue: SessionQueueState;
  completeOrder: boolean;
  /**
   * The thread was never closed and reopened: a retained item can only be its bootstrap. After a reopen a
   * retained message may be a follow-up, so it never gets a place.
   */
  initial: boolean;
  turn: { startedAt: number; completedAt: number | null; status: string; requested: boolean } | null;
  attention: boolean;
}

/** A pool reservation is not a turn. A message waiting for the current turn is not a waiting session. */
export function threadCardActivity({
  queue,
  completeOrder,
  initial,
  turn,
  attention,
}: ThreadCardObservation): ThreadCardActivity {
  const { pendingStart, saved, noCredential, behindOwnTurn } = queue.requests;
  const executing =
    queue.activity === "running" &&
    (queue.activityDetail === "turn" || queue.activityDetail === "tool" || queue.activityDetail === "compacting");
  if (executing && turn?.requested && turn.completedAt === null) {
    if (attention) return { kind: "attention" };
    return { kind: "running", behind: behindOwnTurn?.count ?? 0 };
  }
  if (noCredential) return { kind: "credential" };
  if (queue.activity === "running" && (!turn?.completedAt || queue.activityDetail === "starting"))
    return { kind: "starting" };
  if (pendingStart) return { kind: "queued" };
  if (saved?.eligible && (!turn || (saved.eligibleSince ?? 0) > (turn.completedAt ?? Infinity))) {
    // Position belongs to the retained pass in this lane, never to an in-memory start or a supplement.
    const ranked =
      completeOrder &&
      initial &&
      !turn &&
      queue.activity === "idle" &&
      saved.count === 1 &&
      saved.lane !== null &&
      Number.isSafeInteger(saved.position) &&
      (saved.position ?? 0) > 0;
    return ranked && saved.position ? { kind: "queued", position: saved.position } : { kind: "queued" };
  }
  if (turn?.completedAt != null) {
    if (turn.status === "failed" || turn.status === "timeout") return { kind: "failed" };
    if (turn.status === "aborted" || turn.status === "interrupted") return { kind: "interrupted" };
    if (attention) return { kind: "attention" };
    if (turn.status === "complete") return { kind: "idle" };
  }
  if (queue.activity === "unknown" || attention) return { kind: attention ? "attention" : "unknown" };
  return { kind: "starting" };
}
