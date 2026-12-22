import { logger } from "../utils/logger.js";
import { commitRestartLedgerReceipts, type RestartLedgerInput } from "./start-admission-inbox.js";

const log = logger.child("runtime:restart-handoff");

/** What the host knows, in memory only, about one restored input of a session: the restart epochs whose
 * snapshots listed it, which of them the provider already settled, and the turn that holds it between the
 * handoff and the provider's first event. A message is copied, spread and compared as data on its way to the
 * provider, so none of this lives on it: the queue looks the entry up by pending ID. Nothing here is serialized. */
interface Entry {
  epochs: Set<string>;
  /** Epochs whose ledger receipt is written: the provider took the input. */
  settledEpochs: Set<string>;
  /** The streaming session whose turn holds the input until the provider's first event. */
  claim?: object;
  /** The attempt nonce the held (or last settled) turn gave the input: a replay of that exact attempt carries it. */
  attempt?: string;
  /** The provider confirmed `attempt`: it took the input in that attempt. */
  attemptConfirmed?: boolean;
  /** The epochs that listed the input when `attempt` handed it over: a copy restored for a later epoch is another
   * delivery and is not the copy that attempt consumed. */
  attemptEpochs?: Set<string>;
}

/** What identifies one copy of an input: the epoch it was restored for, whether the host marked it a replay and
 * the attempt nonce it carries. The nonce is made by the host at each handoff, so a copy that came out of a
 * snapshot never carries the one of this process, whatever delivery ID it persisted. */
export interface RestartCopy {
  restartEpoch?: string;
  replay: boolean;
  attempt?: string;
  /** The copy is a replay the host marked on a part carried under a new carrier: it is the same delivery of the
   * attempt only while the provider has not confirmed that attempt. */
  requireUnconfirmed?: boolean;
}

const MAX_ENTRIES_PER_SESSION = 2000;
const pending = new Map<string, Map<string, Entry>>();

export function registerRestartHandoff(sessionKey: string, pendingId: string, restartEpoch: string): void {
  let session = pending.get(sessionKey);
  if (!session) pending.set(sessionKey, (session = new Map()));
  const entry = session.get(pendingId);
  if (entry) {
    entry.epochs.add(restartEpoch);
    return;
  }
  session.set(pendingId, { epochs: new Set([restartEpoch]), settledEpochs: new Set() });
  // Forget the oldest fully settled inputs first. An unsettled one is still owed its receipt.
  for (const [id, old] of session) {
    if (session.size <= MAX_ENTRIES_PER_SESSION) break;
    if (old.settledEpochs.size > 0 && [...old.epochs].every((epoch) => old.settledEpochs.has(epoch)))
      session.delete(id);
  }
}

/** True when this copy of the input must not reach the provider: a live turn holds it, or the provider already
 * took it for the epoch this copy was restored for. The replay the host marked is the same delivery only when it
 * carries the delivery ID of the attempt that holds or took the input; a marked copy restored from a snapshot
 * has none, and is a second copy. A claim of a session that has ended holds nothing: its generator may never
 * resume to release it. */
export function isRestartHandoffTaken(sessionKey: string, pendingId: string | undefined, copy: RestartCopy): boolean {
  const entry = pendingId ? pending.get(sessionKey)?.get(pendingId) : undefined;
  if (!entry) return false;
  if (
    copy.replay &&
    copy.attempt !== undefined &&
    copy.attempt === entry.attempt &&
    !(copy.requireUnconfirmed && entry.attemptConfirmed)
  )
    return false;
  if (entry.claim !== undefined && !(entry.claim as { done?: boolean }).done) return true;
  // A copy of the attempt the provider confirmed was taken, whatever the receipt write did: consumption is a fact
  // of this process and outlives the turn that held the claim (a recovery queue or a new session sees it).
  if (
    copy.attempt !== undefined &&
    copy.attempt === entry.attempt &&
    entry.attemptConfirmed &&
    servedByAttempt(entry, copy)
  )
    return true;
  return copy.restartEpoch ? entry.settledEpochs.has(copy.restartEpoch) : entry.settledEpochs.size > 0;
}

/** A published snapshot predates the local attempt nonce. Confirmation covers only the
 * epochs served by that attempt, even if every ledger write failed through turn end. */
export function wasRestartEpochConfirmed(sessionKey: string, pendingId: string, epoch: string): boolean {
  const entry = pending.get(sessionKey)?.get(pendingId);
  return entry?.attemptConfirmed === true && entry.attemptEpochs?.has(epoch) === true;
}

/** True while this turn holds the input without the provider having taken it: the handoff claimed it and no event
 * that proves consumption has settled it. A start signal does not settle it. */
export function isRestartHandoffHeldBy(sessionKey: string, pendingId: string | undefined, turn: object): boolean {
  const entry = pendingId ? pending.get(sessionKey)?.get(pendingId) : undefined;
  return entry?.claim === turn;
}

/** True when the provider took this input in the attempt that carried it: the ledger holds its receipt for the epoch
 * the copy was restored for, or the provider confirmed the attempt that handed it over (consumption is a fact of the
 * running process: the receipt write may have been refused, and the receipt is only its record). Nothing else proves
 * consumption: a held claim alone, a start signal and an attempt nobody confirmed leave the input owed. */
export function isRestartInputConsumed(
  sessionKey: string,
  pendingId: string | undefined,
  copy: { restartEpoch?: string; restartAttempt?: string; replayAttempt?: string; requireUnconfirmed?: boolean },
): boolean {
  const entry = pendingId ? pending.get(sessionKey)?.get(pendingId) : undefined;
  if (!entry) return false;
  // The replay the host marked is the same delivery as the attempt that holds or took the input: the provider
  // reconciles it by the delivery ID, so it is still owed (see isRestartHandoffTaken).
  if (
    copy.replayAttempt !== undefined &&
    copy.replayAttempt === entry.attempt &&
    !(copy.requireUnconfirmed && entry.attemptConfirmed)
  )
    return false;
  if (copy.restartEpoch && entry.settledEpochs.has(copy.restartEpoch)) return true;
  return (
    copy.restartAttempt !== undefined &&
    entry.attempt === copy.restartAttempt &&
    entry.attemptConfirmed === true &&
    servedByAttempt(entry, copy)
  );
}

/** The copy is for an epoch the attempt was serving when it handed the input over (or names no epoch). */
function servedByAttempt(entry: Entry, copy: { restartEpoch?: string }): boolean {
  return !copy.restartEpoch || entry.attemptEpochs === undefined || entry.attemptEpochs.has(copy.restartEpoch);
}

/** The provider took the turn of this attempt: its inputs are consumed from now on, with or without a receipt. */
function confirmRestartAttempt(sessionKey: string, pendingIds: ReadonlyArray<string | undefined>, attempt: string) {
  const session = pending.get(sessionKey);
  for (const id of pendingIds) {
    const entry = id ? session?.get(id) : undefined;
    if (entry && entry.attempt === attempt) entry.attemptConfirmed = true;
  }
}

/** The turn holds these inputs from the handoff until the provider's first event. */
export function claimRestartHandoffs(
  sessionKey: string,
  pendingIds: ReadonlyArray<string | undefined>,
  turn: object,
  attempt: string,
) {
  const session = pending.get(sessionKey);
  for (const id of pendingIds) {
    const entry = id ? session?.get(id) : undefined;
    if (!entry) continue;
    // A live turn that holds the input keeps it: a second turn that delivers it whole does not take it over.
    if (entry.claim !== undefined && entry.claim !== turn && !(entry.claim as { done?: boolean }).done) continue;
    entry.claim = turn;
    if (entry.attempt !== attempt) entry.attemptConfirmed = false;
    entry.attempt = attempt;
    entry.attemptEpochs = new Set(entry.epochs);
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

/** Records the receipts of every input of one provider turn in one write, for every epoch that listed it and has
 * no receipt yet. The entries change only after the write succeeds, so a failed write leaves them for the next
 * attempt. */
export function settleRestartHandoffs(
  sessionKey: string,
  pendingIds: ReadonlyArray<string | undefined>,
  attempt?: string,
): void {
  const session = pending.get(sessionKey);
  if (!session) return;
  const entries: Entry[] = [];
  const inputs: RestartLedgerInput[] = [];
  const listed: Entry[] = [];
  for (const pendingId of new Set(pendingIds)) {
    const entry = pendingId ? session.get(pendingId) : undefined;
    if (!pendingId || !entry) continue;
    listed.push(entry);
    const owed = [...entry.epochs].filter((epoch) => !entry.settledEpochs.has(epoch));
    if (!owed.length) continue;
    entries.push(entry);
    for (const restartEpoch of owed) inputs.push({ sessionKey, restartEpoch, pendingId });
  }
  if (inputs.length) commitRestartLedgerReceipts(inputs);
  for (const entry of entries) for (const epoch of entry.epochs) entry.settledEpochs.add(epoch);
  // The provider took these inputs: no turn holds them any more, with or without a new receipt.
  for (const entry of listed) {
    // The receipt is the input's, whoever took it. The claim and the confirmation are the attempt's: an ACK of an
    // attempt a newer turn has replaced neither frees the newer turn's claim nor confirms its attempt.
    if (attempt !== undefined && entry.attempt !== attempt) continue;
    entry.claim = undefined;
    entry.attemptConfirmed = true;
  }
}

/** The provider took the turn: its restored inputs are delivered now, and a redelivered wake must not restore
 * them again. A failed write is logged and costs only that guarantee, never the turn that is already running. */
export function acknowledgeRestartHandoffs(session: {
  sessionKey: string;
  restartReceiptPendingIds?: (string | undefined)[];
  restartReceiptAttempt?: string;
  restartTurnTaken?: boolean;
}): void {
  // The provider took the turn: that is a fact of the running process, whatever the ledger write does next.
  session.restartTurnTaken = true;
  const ids = session.restartReceiptPendingIds;
  if (!ids) return;
  if (session.restartReceiptAttempt !== undefined) {
    confirmRestartAttempt(session.sessionKey, ids, session.restartReceiptAttempt);
  }
  try {
    settleRestartHandoffs(session.sessionKey, ids, session.restartReceiptAttempt);
    session.restartReceiptPendingIds = undefined;
    session.restartReceiptAttempt = undefined;
  } catch (error) {
    // The IDs stay: the next provider event tries again, and the end of the turn still releases the claim.
    log.error("Could not record restart handoff receipts", { sessionKey: session.sessionKey, error });
  }
}
