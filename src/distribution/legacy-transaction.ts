// B21 (Codex, 3rd re-read): whether an interrupted transaction is the first hop from a legacy global install is
// read from ITS JOURNAL (`legacy: true`, written at begin) by every consumer (R, `ravi update`, the recovery),
// never from the local legacy record alone. A legacy journal whose local record is gone is refused here, in
// Portuguese and before any catalog is read, naming the local evidence to put back.
import { join } from "node:path";
import { check } from "./artifact.js";
import type { Pending } from "./journal.js";
import { distributionRoot, ReleaseStore } from "./releases.js";

export const UPDATE_INTERRUPTED = "UPDATE_INTERRUPTED";

/** True for a legacy first hop; throws (Portuguese) when the journal says legacy and the local record is missing. */
export function legacyTransaction(stateDir: string, tx: Pick<Pending, "pair" | "legacy">): boolean {
  const offline = ReleaseStore.recovery(stateDir);
  if (tx.legacy === true) {
    const record = join(distributionRoot(stateDir), "legacy", `${tx.pair.from}.json`);
    check(
      offline.legacy(tx.pair.from),
      `ravi: a atualização interrompida é a primeira a partir da instalação global, mas o registro local dela ` +
        `(${record}) não está aqui. Nada foi mudado e o catálogo não foi lido. Reponha esse arquivo (de uma cópia do ` +
        `diretório de estado) e rode de novo: bun ravi-bootstrap.js --recover`,
    );
    return true;
  }
  // Journals without the mark: a managed predecessor is never legacy; a null predecessor is decided by the record.
  return tx.pair.active === null && offline.isLegacyHop(tx.pair);
}

/** `ravi update` (both entries): the first hop is returned or finished only by R, never by this command. */
export function legacyHopRollbackRefusal(stateDir: string, tx: Pick<Pending, "pair" | "legacy">): string | null {
  let legacy: boolean;
  try {
    legacy = legacyTransaction(stateDir, tx);
  } catch (cause) {
    return `${UPDATE_INTERRUPTED}: ${(cause as Error).message.replace(/^ravi: /, "")}`;
  }
  if (!legacy) return null;
  return (
    `${UPDATE_INTERRUPTED}: esta é a primeira atualização a partir da instalação global (interrompida, ou a desfazer). ` +
    "Este comando não parou, restaurou nem descartou nada. Só a recuperação dela resolve: " +
    "`bun ravi-bootstrap.js --recover` (prévia), depois `bun ravi-bootstrap.js --recover --execute` " +
    "(no diretório do ravi-bootstrap.js)."
  );
}
