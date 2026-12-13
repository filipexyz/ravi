/**
 * Fila de acompanhamentos pendentes.
 *
 * `gh pr create` é o comando que expressa intenção de acompanhar, mas o número da
 * PR **não existe** no comando: ele nasce durante a execução. Então a intenção é
 * registrada aqui e resolvida no tick seguinte, quando a PR já existe.
 *
 * Sem isso, o único jeito de acompanhar seria reagir à visualização da PR criada —
 * que é justamente a regra errada.
 */

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getDb } from "../router/router-db.js";
import type { TriggerReplySource } from "../triggers/types.js";
import { getRaviStateDir } from "../utils/paths.js";

export interface PendingPrHead {
  owner: string;
  branch: string;
  /** An explicit owner:branch may name a renamed fork. */
  repository?: string;
  base?: string;
}

export interface PendingGhFollow {
  repo: string;
  /** Pre-existing entries have no revision. Every new observation gets its own. */
  revision?: string;
  /** Captured before creation. Never infer a missing head from a later checkout. */
  head?: PendingPrHead;
  /** Effective working directory, also part of the queue key. */
  cwd: string | null;
  agentId?: string;
  sessionName?: string;
  sessionKey?: string;
  source?: TriggerReplySource;
  createdAt: number;
}

/** Pendência mais velha que isso não é mais resolvível com confiança. */
export const PENDING_GH_FOLLOW_TTL_MS = 15 * 60_000;

export function pendingGhFollowPath(stateDir = getRaviStateDir()): string {
  return join(stateDir, "gh-follow", "pending.json");
}

export function readPendingGhFollows(): PendingGhFollow[] {
  let raw: string;
  try {
    raw = readFileSync(pendingGhFollowPath(), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("Expected a pending GitHub follow queue");
  return parsed;
}

function writePendingGhFollows(entries: PendingGhFollow[]): void {
  const file = pendingGhFollowPath();
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(entries, null, 2)}\n`);
  renameSync(temp, file);
}

// The DB writer is also the orphan retirement lock. The queue remains a
// single atomic rename. Never await GitHub or trigger registration here.
function updateQueue(
  change: (current: PendingGhFollow[]) => PendingGhFollow[],
  read = readPendingGhFollows,
  write = writePendingGhFollows,
): PendingGhFollow[] {
  return getDb()
    .transaction(() => {
      const next = change(read());
      write(next);
      return next;
    })
    .immediate();
}

export function addPendingGhFollow(entry: PendingGhFollow): PendingGhFollow[] {
  return updateQueue((current) => [
    ...current.filter((item) => item.repo !== entry.repo || (item.cwd ?? "") !== (entry.cwd ?? "")),
    { ...entry, revision: randomUUID() },
  ]);
}

export function consumePendingGhFollows(
  observed: PendingGhFollow[],
  read = readPendingGhFollows,
  write = writePendingGhFollows,
): PendingGhFollow[] {
  // Old entries have no revision. A concurrent replacement always has one,
  // even when its timestamp and context are identical to the observation.
  const identity = (item: PendingGhFollow) => item.revision ?? JSON.stringify(item);
  const consumed = new Set(observed.map(identity));
  return updateQueue((current) => current.filter((item) => !consumed.has(identity(item))), read, write);
}

export function dropExpiredPendingGhFollows(entries: PendingGhFollow[], now = Date.now()): PendingGhFollow[] {
  return entries.filter((entry) => now - entry.createdAt < PENDING_GH_FOLLOW_TTL_MS);
}
