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
import { z } from "zod";
import { getDb } from "../router/router-db.js";
import { getRaviStateDir } from "../utils/paths.js";

const nonBlank = z.string().regex(/\S/);
export const GH_REPO_SLUG = /^[\w.-]+\/[\w.-]+$/;
const headSchema = z.object({
  owner: z.string().regex(/^[\w.-]+$/),
  branch: nonBlank,
  // An explicit owner:branch may name a renamed fork.
  repository: nonBlank.optional(),
  base: nonBlank.optional(),
});
export type PendingPrHead = z.infer<typeof headSchema>;

const entrySchema = z.object({
  repo: z.string().regex(GH_REPO_SLUG),
  revision: nonBlank.optional(),
  // Existing observations may have neither a revision nor a verified head.
  head: headSchema.optional(),
  cwd: nonBlank.nullable(),
  agentId: z.string().optional(),
  sessionName: z.string().optional(),
  sessionKey: z.string().optional(),
  source: z
    .object({
      channel: z.string(),
      accountId: z.string(),
      chatId: z.string(),
      threadId: z.string().optional(),
    })
    .optional(),
  createdAt: z.number().int().nonnegative(),
});
export type PendingGhFollow = z.infer<typeof entrySchema>;

// Check the complete snapshot before acting on any row. Keep the original
// objects, including unknown context fields and legacy identity key order.
function validateQueue(rows: unknown): asserts rows is PendingGhFollow[] {
  if (!Array.isArray(rows)) throw new Error("Expected a pending GitHub follow queue");
  const revisions = new Set<string>();
  for (const [index, entry] of rows.entries()) {
    if (!entrySchema.safeParse(entry).success || (entry.revision && revisions.has(entry.revision))) {
      throw new Error("Invalid pending GitHub follow at index " + index);
    }
    if (entry.revision) revisions.add(entry.revision);
  }
}

/** Pendência mais velha que isso não é mais resolvível com confiança. */
export const PENDING_GH_FOLLOW_TTL_MS = 15 * 60_000;

export function pendingGhFollowPath(stateDir = getRaviStateDir()): string {
  return join(stateDir, "gh-follow", "pending.json");
}

export function readPendingGhFollows(): PendingGhFollow[] {
  let raw: string;
  try {
    raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(pendingGhFollowPath()));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const parsed = JSON.parse(raw);
  validateQueue(parsed);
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
      validateQueue(next);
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
) {
  // Old entries have no revision. A concurrent replacement always has one,
  // even when its timestamp and context are identical to the observation.
  const identity = (item: PendingGhFollow) => (item.revision ? "revision:" + item.revision : JSON.stringify(item));
  const selected = new Set(observed.map(identity));
  const consumed: PendingGhFollow[] = [];
  const remaining = updateQueue(
    (current) =>
      current.filter((item) => {
        if (!selected.has(identity(item))) return true;
        consumed.push(item);
        return false;
      }),
    read,
    write,
  );
  return { remaining, consumed };
}

export function dropExpiredPendingGhFollows(entries: PendingGhFollow[], now = Date.now()): PendingGhFollow[] {
  return entries.filter((entry) => now - entry.createdAt < PENDING_GH_FOLLOW_TTL_MS);
}
