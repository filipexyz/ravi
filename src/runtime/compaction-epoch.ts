import type { RuntimeHostStreamingSession } from "./host-session.js";

/**
 * Counts how many times a live runtime entered compaction (`compactionEpoch`). The prompt hooks of apps send a block
 * whole again after a compaction, because the model may no longer have it in its context (spec apps/hooks). Only the
 * transition into `compacting` counts; the provider repeats an identical status on every internal step.
 */
export function countCompactionEntry(
  streaming: Pick<RuntimeHostStreamingSession, "compactionEpoch">,
  event: { type: string; status?: string },
  wasCompacting: boolean,
): void {
  if (event.type === "status" && event.status === "compacting" && !wasCompacting) {
    streaming.compactionEpoch = (streaming.compactionEpoch ?? 0) + 1;
  }
}

/** The live runtime a turn is about to reach, or null when there is none to have read an earlier block. */
export function appHookContinuityOf(
  live: Pick<RuntimeHostStreamingSession, "done" | "traceRunId" | "compactionEpoch"> | undefined,
): { runKey: string; compactionEpoch: number } | null {
  if (!live || live.done || !live.traceRunId) return null;
  return { runKey: live.traceRunId, compactionEpoch: live.compactionEpoch ?? 0 };
}
