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

import { createHash, randomUUID } from "node:crypto";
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
  target: z
    .discriminatedUnion("kind", [
      z.object({ kind: z.literal("existing") }),
      z.object({
        kind: z.literal("create"),
        toolUseId: nonBlank.optional(),
        commandHash: z.string().regex(/^[a-f0-9]{64}$/),
        base: nonBlank.optional(),
        number: z.number().int().positive().optional(),
      }),
    ])
    .optional(),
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
      const current = read();
      const next = change(current);
      if (next === current) return current;
      validateQueue(next);
      write(next);
      return next;
    })
    .immediate();
}

export function addPendingGhFollow(entry: PendingGhFollow): PendingGhFollow[] {
  return updateQueue((current) => {
    // Two authorization layers can observe the same execution on opposite
    // sides of tool.started. Keep its pinned revision and original owner.
    const target = entry.target;
    if (entry.sessionKey && target?.kind === "create" && target.toolUseId) {
      const matches = matchingCreations(current, entry.sessionKey, target.toolUseId, target.commandHash);
      if (matches.some((item) => item.repo === entry.repo && item.cwd === entry.cwd)) return current;
    }
    return [
      ...current.filter((item) => item.repo !== entry.repo || (item.cwd ?? "") !== (entry.cwd ?? "")),
      { ...entry, revision: randomUUID() },
    ];
  });
}

export function creationCommandHash(command: string) {
  return createHash("sha256").update(command.trim()).digest("hex");
}

function matchingCreations(rows: PendingGhFollow[], sessionKey: string, toolUseId: string, commandHash: string) {
  return dropExpiredPendingGhFollows(rows).filter(
    (item) =>
      item.sessionKey === sessionKey &&
      item.target?.kind === "create" &&
      item.target.toolUseId === toolUseId &&
      item.target.commandHash === commandHash,
  );
}

// Some runtimes authorize before tool.started, others just after. Pin any
// already visible observation so a late result cannot claim its replacement.
export function startGhCreation(sessionKey: string, toolUseId: string, command: string) {
  const hash = creationCommandHash(command);
  const entries = matchingCreations(readPendingGhFollows(), sessionKey, toolUseId, hash);
  return { toolUseId, hash, revision: entries[0]?.revision, ambiguous: entries.length > 1 };
}

// A receipt can advance only a live observation. Never reconstruct an owner
// from tool output or put a superseded queue snapshot back on disk.
export function confirmPendingGhCreation(
  sessionKey: string,
  call: ReturnType<typeof startGhCreation>,
  repo: string,
  number: number,
) {
  updateQueue((current) => {
    const matches = matchingCreations(current, sessionKey, call.toolUseId, call.hash);
    const entry = matches[0];
    if (
      call.ambiguous ||
      matches.length !== 1 ||
      entry?.target?.kind !== "create" ||
      entry.target.number !== undefined ||
      (call.revision && entry.revision !== call.revision) ||
      entry.repo.toLowerCase() !== repo.toLowerCase()
    )
      return current;
    const confirmed = { ...entry, target: { ...entry.target, number }, revision: randomUUID() };
    return current.map((item) => (item === entry ? confirmed : item));
  });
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
