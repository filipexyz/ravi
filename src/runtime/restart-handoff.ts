import { logger } from "../utils/logger.js";
import { commitRestartLedgerReceipts, type RestartLedgerInput } from "./start-admission-inbox.js";

const log = logger.child("runtime:restart-handoff");

/** What the host knows, in memory only, about one restored input of a session: the restart epochs whose
 * snapshots listed it, whether a turn has claimed it for the provider, and whether the provider has taken it.
 * A message is copied, spread and compared as data on its way to the provider, so none of this lives on it:
 * the queue looks the entry up by pending ID. Nothing here is serialized. */
interface Entry {
  epochs: Set<string>;
  /** The streaming session whose turn holds the input between the handoff and the provider's first event. */
  claim?: object;
  /** The ledger receipts are written: the provider took the input. */
  settled: boolean;
}

const MAX_ENTRIES_PER_SESSION = 2000;
const pending = new Map<string, Map<string, Entry>>();

export function registerRestartHandoff(sessionKey: string, pendingId: string, restartEpoch: string): void {
  let session = pending.get(sessionKey);
  if (!session) pending.set(sessionKey, (session = new Map()));
  const entry = session.get(pendingId);
  if (!entry) {
    session.set(pendingId, { epochs: new Set([restartEpoch]), settled: false });
    // Forget the oldest settled inputs first. An unsettled one is still owed its receipt.
    for (const [id, old] of session) {
      if (session.size <= MAX_ENTRIES_PER_SESSION) break;
      if (old.settled) session.delete(id);
    }
  } else if (entry.settled && !entry.epochs.has(restartEpoch)) {
    // A later restart listed the same input again: it is a new delivery, owed its own receipt.
    session.set(pendingId, { epochs: new Set([restartEpoch]), settled: false });
  } else {
    entry.epochs.add(restartEpoch);
  }
}

/** True when the same input must not reach the provider again through this turn: another turn holds it, or the
 * provider already took it. A replay of the turn that holds it is not another delivery. */
export function isRestartHandoffTaken(sessionKey: string, pendingId: string | undefined, turn: object): boolean {
  const entry = pendingId ? pending.get(sessionKey)?.get(pendingId) : undefined;
  return !!entry && (entry.settled || (entry.claim !== undefined && entry.claim !== turn));
}

/** The turn holds these inputs from the handoff until the provider's first event. */
export function claimRestartHandoffs(sessionKey: string, pendingIds: ReadonlyArray<string | undefined>, turn: object) {
  const session = pending.get(sessionKey);
  for (const id of pendingIds) {
    const entry = id ? session?.get(id) : undefined;
    if (entry && !entry.settled) entry.claim = turn;
  }
}

/** The turn ended without the provider taking its inputs: they can be restored or retried again. */
export function releaseRestartHandoffs(
  sessionKey: string,
  pendingIds: ReadonlyArray<string | undefined>,
  turn: object,
) {
  const session = pending.get(sessionKey);
  for (const id of pendingIds) {
    const entry = id ? session?.get(id) : undefined;
    if (entry?.claim === turn) entry.claim = undefined;
  }
}

/** Records the receipts of every input of one provider turn in one write, for every epoch that listed it. The
 * entries are marked settled only after the write succeeds, so a failed write leaves them for the next attempt. */
export function settleRestartHandoffs(sessionKey: string, pendingIds: ReadonlyArray<string | undefined>): void {
  const session = pending.get(sessionKey);
  if (!session) return;
  const entries: Entry[] = [];
  const inputs: RestartLedgerInput[] = [];
  for (const pendingId of new Set(pendingIds)) {
    const entry = pendingId ? session.get(pendingId) : undefined;
    if (!pendingId || !entry || entry.settled) continue;
    entries.push(entry);
    for (const restartEpoch of entry.epochs) inputs.push({ sessionKey, restartEpoch, pendingId });
  }
  if (!inputs.length) return;
  commitRestartLedgerReceipts(inputs);
  for (const entry of entries) {
    entry.settled = true;
    entry.claim = undefined;
  }
}

/** The provider took the turn: its restored inputs are delivered now, and a redelivered wake must not restore
 * them again. A failed write is logged and costs only that guarantee, never the turn that is already running. */
export function acknowledgeRestartHandoffs(session: {
  sessionKey: string;
  restartReceiptPendingIds?: (string | undefined)[];
}): void {
  const ids = session.restartReceiptPendingIds;
  if (!ids) return;
  try {
    settleRestartHandoffs(session.sessionKey, ids);
    session.restartReceiptPendingIds = undefined;
  } catch (error) {
    // The IDs stay: the next provider event tries again, and the end of the turn still releases the claim.
    log.error("Could not record restart handoff receipts", { sessionKey: session.sessionKey, error });
  }
}
