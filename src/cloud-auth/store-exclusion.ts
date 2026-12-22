/**
 * The exclusion the files kept next to the saved logins (the uncertain-renewal marks, the lost-login notice) share with the
 * writers of the saved logins themselves. `storage.ts` registers it (the store lock); the files that cannot import
 * `storage.ts` (it imports them) run their read-modify-write through it. Best effort: if the lock cannot be taken in its
 * wait the work still runs, as it did before, and the files stay readable either way.
 */
type Exclusion = (env: NodeJS.ProcessEnv, run: () => void) => void;

let exclusion: Exclusion | null = null;

export function setStoreExclusion(next: Exclusion): void {
  exclusion = next;
}

export function underStoreExclusion<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  if (!exclusion) return run();
  let result: T | undefined;
  let ran = false;
  exclusion(env, () => {
    result = run();
    ran = true;
  });
  if (!ran) return run();
  return result as T;
}
