/**
 * The exclusion the files kept next to the saved logins (the uncertain-renewal marks, the lost-login notice) share with the
 * writers of the saved logins themselves. `storage.ts` registers it (the store lock); the files that cannot import
 * `storage.ts` (it imports them) run their read-modify-write through it.
 *
 * What happens when the lock is not taken within its wait is decided by the caller, per operation: an operation that
 * could take back or shrink what another writer is protecting (the pruning of the marks, the removal of a mark or of a
 * notice) gives the `withoutLock` fallback, which does NOT touch the files; an operation that only adds (recording a
 * notice) runs as it is, best effort, and the files stay readable either way.
 */
type Exclusion = (env: NodeJS.ProcessEnv, run: () => void, withoutLock: (() => void) | undefined) => void;

let exclusion: Exclusion | null = null;

export function setStoreExclusion(next: Exclusion): void {
  exclusion = next;
}

/** Tests only: the registered exclusion, to put it back after a test replaced it. */
export function currentStoreExclusionForTests(): Exclusion | null {
  return exclusion;
}

export function underStoreExclusion<T>(env: NodeJS.ProcessEnv, run: () => T, withoutLock?: () => T): T {
  if (!exclusion) return run();
  let result: T | undefined;
  let ran = false;
  exclusion(
    env,
    () => {
      result = run();
      ran = true;
    },
    withoutLock
      ? () => {
          result = withoutLock();
          ran = true;
        }
      : undefined,
  );
  if (!ran) return run();
  return result as T;
}
