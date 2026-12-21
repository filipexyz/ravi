import { commitRestartLedgerReceipts, type RestartLedgerInput } from "./start-admission-inbox.js";

/** Restart epoch of each restored input still waiting for its handoff, by session and pending ID.
 * A message is copied, spread and compared as data on its way to the provider, so
 * nothing about the handoff lives on it: the queue claims the entry by identity when
 * the turn is handed over. Nothing here is serialized. */
const pending = new Map<string, Map<string, string>>();

export function registerRestartHandoff(sessionKey: string, pendingId: string, restartEpoch: string): void {
  let session = pending.get(sessionKey);
  if (!session) pending.set(sessionKey, (session = new Map()));
  session.set(pendingId, restartEpoch);
}

/** Records the receipts of every input of one provider turn in one write. Registrations are
 * forgotten only after it succeeds, so a failed write leaves them for the next attempt. */
export function settleRestartHandoffs(sessionKey: string, pendingIds: ReadonlyArray<string | undefined>): void {
  const session = pending.get(sessionKey);
  if (!session) return;
  const inputs: RestartLedgerInput[] = [];
  for (const pendingId of new Set(pendingIds)) {
    const restartEpoch = pendingId ? session.get(pendingId) : undefined;
    if (pendingId && restartEpoch) inputs.push({ sessionKey, restartEpoch, pendingId });
  }
  if (!inputs.length) return;
  commitRestartLedgerReceipts(inputs);
  for (const input of inputs) session.delete(input.pendingId);
  if (!session.size) pending.delete(sessionKey);
}
