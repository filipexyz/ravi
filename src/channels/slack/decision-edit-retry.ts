import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isBusyError } from "../../db/planner-stats.js";
import { logger } from "../../utils/logger.js";
import { getRaviStateDir } from "../../utils/paths.js";

export type DecisionEditEvidence = { id: string; channel: string; ts: string };
type Scope = { accountId: string; instanceAliases: readonly string[] };
type Slot = { dir: string; slot: string; name: string };
type Reservation = Slot & { evidence: DecisionEditEvidence };
const capacity = 200;
const receipt = /^([a-f0-9-]{36})_(D[A-Z0-9]{1,31})_(\d{6,12}\.\d{1,9})$/;
const stored = /^([a-f0-9-]{36})_(D[A-Z0-9]{1,31})_(\d{6,12}\.\d{1,9})_[a-f0-9]{64}$/;
const block = /^ravi_decision_refresh_([a-f0-9-]{36})_(\d{1,3})_([a-f0-9]{32})$/;
const directory = (account: string, instance: string) =>
  join(
    getRaviStateDir(),
    "slack-decision-edits",
    createHash("sha256")
      .update(JSON.stringify([account, instance.trim()]))
      .digest("hex"),
  );
const address = (e: DecisionEditEvidence) => [e.id, e.channel, e.ts].join("_");
// Only the sender chooses the random per-edit key. Commit to this exact receipt and
// slot before delivery. The on-disk record contains no reusable block identifier.
function reservationName(
  account: string,
  instance: string,
  slot: string,
  evidence: DecisionEditEvidence,
  nonce: string,
) {
  const message = JSON.stringify([
    "slack-decision-edit",
    account,
    instance.trim(),
    slot,
    evidence.id,
    evidence.channel,
    evidence.ts,
  ]);
  const tag = createHmac("sha256", Buffer.from(nonce, "hex")).update(message).digest("hex");
  return address(evidence) + "_" + tag;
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
      const nonce = randomBytes(16).toString("hex");
      const r = { dir, slot, evidence, name: reservationName(account, instance, slot, evidence, nonce) };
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
      return { reservation: r, blockId: `ravi_decision_refresh_${evidence.id}_${slot}_${nonce}` };
    }
    logger.warn("Private decision upgrade skipped at reservation capacity");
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
  const [, id, slot, nonce] = match;
  const evidence = { id, channel, ts };
  if (Number(slot) >= capacity || String(Number(slot)) !== slot || !receipt.test(address(evidence))) return;
  const dir = directory(account, instance);
  const r = { dir, slot, evidence, name: reservationName(account, instance, slot, evidence, nonce) };
  const known = cache.get(dir)?.get(slot);
  if (known?.state === "cleanup" && known.name === r.name) return;
  try {
    if (!statSync(path(r)).isDirectory()) return;
  } catch (error) {
    // A readable scope without this grant proves retirement. Otherwise a disk failure
    // can use only the exact grant already known in this process.
    if (cache.get(dir)?.get(slot)?.name !== r.name) return;
    if (code(error) === "ENOENT") {
      try {
        if (statSync(dir).isDirectory()) return;
      } catch (cause) {
        logger.warn("Using cached private decision reservation", {
          cause: cause instanceof Error ? cause.name : "unknown",
        });
      }
    }
  }
  return r;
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
  if (current && current.name !== r.name) return;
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
      remember(r, "cleanup");
      logger.warn("Cannot release a private decision upgrade", {
        cause: error instanceof Error ? error.name : "unknown",
      });
      return;
    }
  }
  slots?.delete(r.slot);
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
        const known = cache.get(dir)?.get(slot);
        if (known?.state === "cleanup" && known.name === name) continue;
        if (name && statSync(join(dir, slot, name, "pending")).isDirectory()) pending.set(slot, name);
      } catch (error) {
        if (code(error) !== "ENOENT") throw error;
      }
    }
  } catch (error) {
    if (code(error) !== "ENOENT")
      logger.warn("Cannot list private decision edits", { cause: error instanceof Error ? error.name : "unknown" });
  }
  return pending;
}

export function retryDecisionEdits(
  scope: Scope,
  accepting: () => boolean,
  observe: (e: DecisionEditEvidence, scope: Scope) => void,
) {
  let remaining = 20;
  for (const instance of scope.instanceAliases) {
    const dir = directory(scope.accountId, instance);
    for (const [slot, name] of pendingEdits(dir)) {
      const match = stored.exec(name);
      if (!match) continue;
      if (!accepting()) return false;
      const [, id, channel, ts] = match;
      const evidence = { id, channel, ts };
      try {
        observe(evidence, scope);
        releaseDecisionEdit({ dir, slot, name });
      } catch (error) {
        if (isBusyError(error)) return false;
        logger.warn("Private decision edit retry deferred", { cause: error instanceof Error ? error.name : "unknown" });
      }
      if (--remaining === 0) return true;
    }
  }
  return true;
}
