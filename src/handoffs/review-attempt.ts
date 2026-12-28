/**
 * The daemon owns both liveness and launch. Keep them mutually exclusive from before stop through
 * installation of a successor, and from the last eligibility read through dispatcher acceptance.
 * This lock only coordinates in-flight work. The attempt record, not this map, fences replay.
 */
const active = new Map<string, Promise<void>>();

export function tryEnterReviewAttempt(id: string): (() => void) | null {
  if (active.has(id)) return null;
  let finish!: () => void;
  active.set(
    id,
    new Promise<void>((resolve) => {
      finish = resolve;
    }),
  );
  return () => {
    active.delete(id);
    finish();
  };
}

export function pendingReviewAttempt(id: string): Promise<void> | undefined {
  return active.get(id);
}
