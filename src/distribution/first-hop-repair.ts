// B22 (Codex, 3rd re-read): the forward repair of a first hop whose PATH move failed (`promoting` +
// `pathPending`). It finishes the hop ONLY with B confirmed: B online in every role the hop recorded, from
// its own release, with its receipts, and saved in PM2's list with the recorded topology. Under the
// caller's update lock it reads the transaction again (nonce, phase, mark, pointer) before closing, and
// the close consumes the mark (journal.ts `finish`). Without B confirmed it never insists: the caller
// recovers the transaction as an ordinary interrupted one (the return to A, which accepts both pointers).
import { dirname } from "node:path";
import { managedRuntimeMatchesTarget } from "../managed-runtime.js";
import { managedRuntimeSnapshot } from "../managed-runtime-rebind.js";
import type { Pm2Process } from "../pm2.js";
import { check } from "./artifact.js";
import { finish, pending, type Pending } from "./journal.js";
import { settleFirstHopPath } from "./legacy-path.js";
import { currentId, ReleaseStore } from "./releases.js";
import { checkSavedProcesses, checkSavedTopology } from "./saved-processes.js";

export type FirstHopRepairDeps = {
  getProcesses: () => Pm2Process[];
  bunPath: string;
  dumpPath?: string;
  relinkPath?: Parameters<typeof settleFirstHopPath>[1];
  /** The supervisor's own identity check of B (managedRuntimeMatchesTarget); injectable for fixtures without real PIDs. */
  matchesTarget?: typeof managedRuntimeMatchesTarget;
};

/** The LIVE transaction (never a committed receipt) whose only missing step is the PATH move. */
export function pathRepairPending(stateDir: string): Pending | null {
  const tx = pending(stateDir);
  return tx && tx.pathPending === true && tx.phase === "promoting" && currentId(stateDir) === tx.pair.to ? tx : null;
}

/** Null when B is confirmed; otherwise why not (read-only). */
export function bNotConfirmed(
  stateDir: string,
  tx: Pending,
  live: Pm2Process[],
  deps: FirstHopRepairDeps,
): string | null {
  try {
    const target = ReleaseStore.historical(stateDir, tx.pair.to);
    const cwd = dirname(dirname(dirname(target.bundlePath)));
    if (
      !(deps.matchesTarget ?? managedRuntimeMatchesTarget)(
        tx.previous,
        live,
        { bundlePath: target.bundlePath, cwd, version: target.version },
        { stateDir },
      )
    )
      return "a versão nova não está no ar em todos os papéis que a migração gravou";
    checkSavedProcesses(stateDir, live, deps.bunPath, deps.dumpPath);
    checkSavedTopology(stateDir, live, true, deps.dumpPath);
    return null;
  } catch (cause) {
    // no-cause: any failure to prove B is reported as "not confirmed" with its reason; nothing is done with it.
    return (cause as Error).message;
  }
}

export type FirstHopRepairOutcome =
  | { ok: true; outcome: "relinked" | "absent" | "changed" }
  | { ok: false; kind: "b-lost" | "path" | "unconfirmed"; reason: string; pathMayHaveMoved?: true };

/** Finishes B, or says why it cannot. The caller holds the update lock. */
export function finishFirstHopRepair(stateDir: string, deps: FirstHopRepairDeps): FirstHopRepairOutcome {
  const tx = pathRepairPending(stateDir);
  check(tx, "no PATH repair is pending");
  // N40: an unreadable PM2 decides nothing (neither finish nor return): "unconfirmed".
  const read = (): Pm2Process[] | string => {
    try {
      return deps.getProcesses();
    } catch (cause) {
      // no-cause: reported to the operator as an unconfirmed B, with the reason.
      return (cause as Error).message;
    }
  };
  const live = read();
  if (typeof live === "string") return { ok: false, kind: "unconfirmed", reason: live };
  const lost = bNotConfirmed(stateDir, tx, live, deps);
  if (lost) return { ok: false, kind: "b-lost", reason: lost };
  const settled = settleFirstHopPath(stateDir, deps.relinkPath);
  if (!settled.ok) return { ok: false, kind: "path", reason: settled.reason };
  const again = pathRepairPending(stateDir);
  check(again && again.nonce === tx.nonce, "the transaction changed during the PATH repair");
  // N16 (security, 4th re-read): B is confirmed AGAIN right before the close, on a fresh read.
  const now = read();
  // The PATH move above may already have happened: the repair stays pending, and repeating it accepts that link.
  if (typeof now === "string") return { ok: false, kind: "unconfirmed", reason: now, pathMayHaveMoved: true };
  const lostNow = bNotConfirmed(stateDir, tx, now, deps);
  if (lostNow) return { ok: false, kind: "b-lost", reason: lostNow };
  finish(stateDir, tx.pair.to, managedRuntimeSnapshot(now));
  return { ok: true, outcome: settled.outcome };
}

/** What R says when PM2 could not be read again after the PATH move: pending, link possibly moved, safe to repeat. */
export function repairUnconfirmedAfterMoveMessage(reason: string, recoverCommand: string): string {
  return (
    `ravi: não consegui ler o PM2 para confirmar a versão nova antes de fechar a migração (${reason}). ` +
    'A migração continua pendente e o "ravi" do PATH pode já apontar para a versão nova; nada foi parado. ' +
    'Restabeleça o PM2 (rode "pm2 ping" e confira "pm2 jlist") e repita, é seguro: ' +
    `bun ravi-bootstrap.js --recover (prévia) e ${recoverCommand}`
  );
}
