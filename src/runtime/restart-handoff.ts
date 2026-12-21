/** Host-only handoff callbacks of restored restart inputs, by session and pending ID.
 * A message is copied, spread and compared as data on its way to the provider,
 * so the callback never lives on it: the queue claims it by identity at the
 * moment the input is yielded. Nothing here is serialized. */
const handoffs = new Map<string, Map<string, () => void>>();

export function registerRestartHandoff(sessionKey: string, pendingId: string, commit: () => void): void {
  let session = handoffs.get(sessionKey);
  if (!session) handoffs.set(sessionKey, (session = new Map()));
  session.set(pendingId, commit);
}

/** Runs the callback once, synchronously, and forgets it. */
export function commitRestartHandoff(sessionKey: string, pendingId: string | undefined): void {
  if (!pendingId) return;
  const session = handoffs.get(sessionKey);
  const commit = session?.get(pendingId);
  if (!session || !commit) return;
  session.delete(pendingId);
  if (!session.size) handoffs.delete(sessionKey);
  commit();
}
