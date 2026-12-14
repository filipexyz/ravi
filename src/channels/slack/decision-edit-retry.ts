import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdirSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { isBusyError } from "../../db/planner-stats.js";
import { logger } from "../../utils/logger.js";
import { getRaviStateDir } from "../../utils/paths.js";

export type DecisionEditEvidence = { id: string; channel: string; ts: string };
type Scope = { accountId: string; connectionInstanceId?: string; instanceAliases: readonly string[] };
type Slot = { dir: string; slot: string; name: string };
type Reservation = Slot & { evidence: DecisionEditEvidence };
const capacity = 200;
const receipt = /^([a-f0-9-]{36})_(D[A-Z0-9]{1,31})_(\d{6,12}\.\d{1,9})$/;
const stored = /^([a-f0-9-]{36})_(D[A-Z0-9]{1,31})_(\d{6,12}\.\d{1,9})_([a-f0-9]{88})$/;
const block = /^ravi_decision_refresh_([a-f0-9-]{36})_(\d{1,3})_([a-f0-9]{128})$/;
const directory = (account: string, instance: string) =>
  join(
    getRaviStateDir(),
    "slack-decision-edits",
    createHash("sha256")
      .update(JSON.stringify([account, instance.trim()]))
      .digest("hex"),
  );
const address = (e: DecisionEditEvidence) => [e.id, e.channel, e.ts].join("_");
// Each upgrade signs exactly one receipt. Only the verifier survives issuance.
// Bind the signature to both the stored address and its connection and slot.
function signedReceipt(dir: string, slot: string, evidence: DecisionEditEvidence) {
  return Buffer.from(JSON.stringify(["slack-decision-edit", basename(dir), slot, address(evidence)]));
}
const path = (r: Slot) => join(r.dir, r.slot, r.name);
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

// A slot is allocated only on outbound work. Its random identifier is bound to the exact
// receipt by the directory name. A full scope skips optional upgrades, never confirmations.
type SlotState = "issued" | "pending" | "cleanup";
const cache = new Map<string, Map<string, { name: string; state: SlotState }>>();
function remember(r: Slot, state: SlotState) {
  let slots = cache.get(r.dir);
  if (!slots) {
    slots = new Map();
    cache.set(r.dir, slots);
  }
  slots.set(r.slot, { name: r.name, state });
}

export function reserveDecisionEdit(account: string, instance: string, evidence: DecisionEditEvidence) {
  if (!receipt.test(address(evidence))) return;
  const dir = directory(account, instance);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const used = new Set(readdirSync(dir));
    for (let i = 0; i < capacity; i++) {
      const slot = String(i);
      if (used.has(slot) || cache.get(dir)?.get(slot)?.state === "pending") continue;
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const verifier = publicKey.export({ type: "spki", format: "der" }).toString("hex");
      const signature = sign(null, signedReceipt(dir, slot, evidence), privateKey).toString("hex");
      const r = { dir, slot, evidence, name: address(evidence) + "_" + verifier };
      try {
        mkdirSync(join(dir, slot), { mode: 0o700 });
      } catch (error) {
        if (code(error) === "EEXIST") continue;
        throw error;
      }
      try {
        mkdirSync(path(r), { mode: 0o700 });
      } catch (error) {
        rmdirSync(join(dir, slot));
        throw error;
      }
      remember(r, "issued");
      return { reservation: r, blockId: `ravi_decision_refresh_${evidence.id}_${slot}_${signature}` };
    }
    logger.warn("Private decision upgrade skipped at reservation capacity", { occupied: capacity });
  } catch (error) {
    logger.warn("Cannot reserve a private decision upgrade", {
      cause: error instanceof Error ? error.name : "unknown",
    });
  }
}

// Read-only before admission, even with no cached bot identity or no router configuration.
export function issuedDecisionEdit(account: string, instance: string, marker: unknown, channel: string, ts: string) {
  if (typeof marker !== "string") return;
  const match = block.exec(marker);
  if (!match) return;
  const [, id, slot, signature] = match;
  const evidence = { id, channel, ts };
  if (Number(slot) >= capacity || String(Number(slot)) !== slot || !receipt.test(address(evidence))) return;
  const dir = directory(account, instance);
  const known = cache.get(dir)?.get(slot);
  let name: string | undefined;
  try {
    [name] = readdirSync(join(dir, slot));
  } catch (error) {
    if (!known || known.state === "cleanup") return;
    // A missing slot in a readable scope proves retirement. If the whole
    // store is unavailable, use only this process's previously issued key.
    if (code(error) === "ENOENT") {
      try {
        if (statSync(dir).isDirectory()) return;
      } catch (cause) {
        logger.warn("Using cached private decision reservation", {
          cause: cause instanceof Error ? cause.name : "unknown",
        });
      }
    }
    name = known.name;
  }
  if (!name || (known?.state === "cleanup" && known.name === name)) return;
  const record = stored.exec(name);
  if (!record || record[1] !== id || record[2] !== channel || record[3] !== ts) return;
  try {
    const key = { key: Buffer.from(record[4], "hex"), type: "spki", format: "der" } as const;
    if (!verify(null, signedReceipt(dir, slot, evidence), key, Buffer.from(signature, "hex"))) return;
  } catch (error) {
    logger.warn("Invalid private decision verifier", { cause: error instanceof Error ? error.name : "unknown" });
    return;
  }
  return { dir, slot, evidence, name };
}

export function deferAppliedDecisionEdit(r: Reservation) {
  // The signed event may have consumed this reservation while the request was in flight.
  const current = cache.get(r.dir)?.get(r.slot);
  if (current?.name === r.name && current.state === "issued") deferDecisionEdit(r);
}

export function deferDecisionEdit(r: Reservation) {
  try {
    // Never create the parent on intake. A concurrent settlement may have released it.
    mkdirSync(join(path(r), "pending"), { mode: 0o700 });
  } catch (error) {
    if (code(error) === "EEXIST") return;
    const current = cache.get(r.dir)?.get(r.slot);
    if (current?.state === "pending" && current.name === r.name) return;
    const warned = Array.from(cache.get(r.dir)?.values() ?? []).some((entry) => entry.state === "pending");
    remember(r, "pending");
    if (!warned)
      logger.warn("Private decision edit retry is memory-only", {
        cause: error instanceof Error ? error.name : "unknown",
      });
  }
}

function removeEmpty(dir: string) {
  try {
    rmdirSync(dir);
  } catch (error) {
    if (code(error) !== "ENOENT") throw error;
  }
}

export function releaseDecisionEdit(r: Slot) {
  const slots = cache.get(r.dir);
  const current = slots?.get(r.slot);
  // Another process may have reused this slot. Remove only the exact
  // generation on disk and never evict a different cached reservation.
  const ownsCache = !current || current.name === r.name;
  try {
    removeEmpty(join(path(r), "pending"));
    removeEmpty(path(r));
    // Removing an empty slot cannot remove a newer receipt. Never recurse here.
    const parent = join(r.dir, r.slot);
    if (readdirSync(parent).length === 0) removeEmpty(parent);
  } catch (error) {
    if (code(error) !== "ENOENT") {
      // The observation is already committed. Retry only cleanup, even if the
      // pending marker was removed before the directory operation failed.
      if (ownsCache) remember(r, "cleanup");
      logger.warn("Cannot release a private decision upgrade", {
        cause: error instanceof Error ? error.name : "unknown",
      });
      return;
    }
  }
  if (ownsCache) slots?.delete(r.slot);
  if (slots?.size === 0) cache.delete(r.dir);
}

function pendingEdits(dir: string) {
  const pending = new Map<string, string>();
  for (const [slot, entry] of cache.get(dir) ?? []) {
    if (entry.state === "cleanup") releaseDecisionEdit({ dir, slot, name: entry.name });
    if (entry.state === "pending") pending.set(slot, entry.name);
  }
  try {
    for (const slot of readdirSync(dir)) {
      if (!/^(0|[1-9]\d{0,2})$/.test(slot) || Number(slot) >= capacity) continue;
      try {
        const [name] = readdirSync(join(dir, slot));
        // A crash before writing the verifier can leave an empty slot. rmdir
        // can only reclaim it while empty, never a concurrent issued reservation.
        if (!name) {
          removeEmpty(join(dir, slot));
          continue;
        }
        const known = cache.get(dir)?.get(slot);
        if (known?.state === "cleanup" && known.name === name) continue;
        if (statSync(join(dir, slot, name, "pending")).isDirectory()) pending.set(slot, name);
      } catch (error) {
        if (code(error) !== "ENOENT")
          logger.warn("Cannot inspect private decision slot", {
            cause: error instanceof Error ? error.name : "unknown",
          });
      }
    }
  } catch (error) {
    if (code(error) !== "ENOENT")
      logger.warn("Cannot list private decision edits", { cause: error instanceof Error ? error.name : "unknown" });
  }
  return pending;
}

// Rotate by slot, not array index. Completed reservations disappear between ticks.
// Only the position is process-local. All outstanding evidence stays in its reservation.
const resumeAt = new Map<string, { dir: string; slot: string }>();

export function retryDecisionEdits(
  scope: Scope,
  accepting: () => boolean,
  observe: (e: DecisionEditEvidence, scope: Scope) => void,
) {
  if (!accepting() || !scope.instanceAliases.length) return false;
  const key = directory(scope.accountId, scope.connectionInstanceId ?? scope.instanceAliases[0]!);
  const pending: Slot[] = [];
  const dirs = new Set(scope.instanceAliases.map((instance) => directory(scope.accountId, instance)));
  for (const dir of dirs) {
    for (const [slot, name] of pendingEdits(dir)) {
      if (stored.test(name)) pending.push({ dir, slot, name });
    }
  }
  const cursor = resumeAt.get(key);
  const start = cursor
    ? Math.max(
        0,
        pending.findIndex((r) => r.dir === cursor.dir && r.slot === cursor.slot),
      )
    : 0;
  resumeAt.delete(key);
  const count = Math.min(20, pending.length);
  for (let i = 0; i < count; i++) {
    const index = (start + i) % pending.length;
    const r = pending[index]!;
    const [, id, channel, ts] = stored.exec(r.name)!;
    if (!accepting()) return false;
    try {
      observe({ id, channel, ts }, scope);
      releaseDecisionEdit(r);
    } catch (error) {
      if (isBusyError(error)) {
        resumeAt.set(key, { dir: r.dir, slot: r.slot });
        return false;
      }
      logger.warn("Private decision edit retry deferred", { cause: error instanceof Error ? error.name : "unknown" });
    }
  }
  if (pending.length > count) {
    const next = pending[(start + count) % pending.length]!;
    resumeAt.set(key, { dir: next.dir, slot: next.slot });
  }
  return true;
}
