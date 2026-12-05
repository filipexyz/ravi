import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import {
  type DiskBand,
  type DiskThresholds,
  classifyDiskFree,
  diskBandRank,
  formatGib,
  resolveDiskThresholds,
} from "../../runtime/disk-space.js";
import {
  type MeasuredStorageArea,
  type StorageAreaKind,
  measureStorageAreas,
  storageAreas,
} from "../../runtime/storage-usage.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { logger } from "../../utils/logger.js";
import { getRaviStateDir } from "../../utils/paths.js";
import type { SignalProbeResult } from "../probes.js";
import { probeSignal } from "../probes.js";

const log = logger.child("signals:disk-owner-alert");

/**
 * The last notice the owner got about disk space, plus what the disk did since:
 * `{"band","day","at","below","dips","minFreeBytes"}`. Never cleared: a recovery only
 * flips `below` to false, so a disk that bounces around the warn line cannot reopen an
 * episode on every dip (05/12: 14.77 <-> 20.57 GiB alerted every time). Durable across
 * restarts. A bare timestamp (the format before bands) reads as a warn notice.
 */
export const DISK_OWNER_ALERT_SETTING = "signals.disk.owner_alert_at";

export interface DiskOwnerNoticeState {
  band: Exclude<DiskBand, "ok">;
  /** UTC day (YYYY-MM-DD) of the notice. */
  day: string;
  at: number;
  /** True from the drop under the warn band until free space is back above the recovery edge. */
  below?: boolean;
  /** Times the disk fell under the warn band again since the last notice. */
  dips?: number;
  /** Lowest free space seen since the last notice. */
  minFreeBytes?: number;
}

/** Same band again needs this long since the last notice (and a new UTC day while still short). */
export const DISK_OWNER_SAME_BAND_MIN_GAP_MS = 6 * 3_600_000;

/**
 * Free space that ends an episode: a third above the warn band (15 -> 20 GiB). Between the
 * warn band and this edge the disk is "ok" for the bands but still the same episode.
 */
export function diskRecoveryEdgeBytes(thresholds: DiskThresholds): number {
  return Math.ceil((thresholds.warnFreeBytes * 4) / 3);
}

export interface DiskOwnerAlertResult {
  id: "signals.watch.disk.owner";
  notified: boolean;
  value?: number;
  band?: DiskBand;
  skipped?: "above_threshold" | "already_notified" | "no_owner_target" | "dry_run";
  error?: string;
}

export interface DiskOwnerAlertInput {
  now?: number;
  execute?: boolean;
  probe?: (probeId: string) => SignalProbeResult & { error?: string };
  thresholds?: DiskThresholds;
  /** What uses the disk, for the notice. Default: measures the areas of the state dir and the caches. */
  measureUsage?: () => Promise<MeasuredStorageArea[]>;
  /** Sends the text to the owner. True only when a delivery was confirmed. */
  notifyOwner?: (text: string) => Promise<boolean>;
  /** The owner's direct chats, best first. Default: `resolveOwnerDirectTargets`. */
  resolveTargets?: () => OwnerDirectTarget[];
  /** Delivers to one chat; resolves when the channel confirms. Default: `deliverToChat`. */
  deliver?: (target: OwnerDirectTarget, text: string) => Promise<void>;
}

export function utcDay(now: number): string {
  return new Date(now).toISOString().slice(0, 10);
}

export function readDiskOwnerNoticeState(raw: string | null | undefined): DiskOwnerNoticeState | null {
  if (!raw || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const at = Number(trimmed);
    return { band: "warn", day: utcDay(at), at };
  }
  try {
    const parsed = JSON.parse(trimmed) as Partial<DiskOwnerNoticeState>;
    if ((parsed.band === "warn" || parsed.band === "critical") && typeof parsed.day === "string") {
      const state: DiskOwnerNoticeState = { band: parsed.band, day: parsed.day, at: Number(parsed.at ?? 0) };
      if (typeof parsed.below === "boolean") state.below = parsed.below;
      if (typeof parsed.dips === "number" && Number.isFinite(parsed.dips)) state.dips = parsed.dips;
      if (typeof parsed.minFreeBytes === "number" && Number.isFinite(parsed.minFreeBytes)) {
        state.minFreeBytes = parsed.minFreeBytes;
      }
      return state;
    }
  } catch {
    // no-cause: An unreadable marker is treated as "never told", so the owner gets the notice again.
  }
  return null;
}

/**
 * Whether the owner hears about this band now:
 * - the first notice ever;
 * - a worse band than the last notice, at once (a warn notice is followed by at most one critical
 *   notice, and the critical notice is the one that must never wait);
 * - the same band again (or a better one) only after 6 h, and then only on a new UTC day,
 *   whatever the disk did in between: at most one notice per band per UTC day, recovery or not.
 */
export function shouldNotifyDiskBand(band: DiskBand, last: DiskOwnerNoticeState | null, now: number): boolean {
  if (band === "ok") return false;
  if (!last) return true;
  if (diskBandRank(band) > diskBandRank(last.band)) return true;
  // A sample older than the last notice (a clock that went back: NTP, a resumed VM) has a negative
  // gap, so it is silent: it can never release a second notice of the same band on the same UTC day.
  if (now - last.at < DISK_OWNER_SAME_BAND_MIN_GAP_MS) return false;
  return last.day !== utcDay(now);
}

/**
 * States the database refused to take (a full disk, a locked file), by state directory. While one
 * is here it is the truth for this process: without it the next sweep would read the old marker and
 * tell the owner the same thing every few minutes. Every sweep retries the write until it lands.
 */
const unsavedNoticeStates = new Map<string, DiskOwnerNoticeState>();

function loadNoticeState(): { last: DiskOwnerNoticeState | null; unsaved: boolean } {
  const persisted = readDiskOwnerNoticeState(dbGetSetting(DISK_OWNER_ALERT_SETTING));
  const key = getRaviStateDir();
  const pending = unsavedNoticeStates.get(key);
  if (pending && (!persisted || pending.at >= persisted.at)) return { last: pending, unsaved: true };
  unsavedNoticeStates.delete(key);
  return { last: persisted, unsaved: false };
}

function saveNoticeState(state: DiskOwnerNoticeState): void {
  const key = getRaviStateDir();
  try {
    dbSetSetting(DISK_OWNER_ALERT_SETTING, JSON.stringify(state));
    unsavedNoticeStates.delete(key);
  } catch (error) {
    // The owner must still hear about the disk, so a failed save is kept in memory and retried.
    unsavedNoticeStates.set(key, state);
    log.error("Could not record the disk notice state; keeping it in memory and retrying", {
      band: state.band,
      error: errorDiagnostic(error),
    });
  }
}

/**
 * What the disk did since the last notice, kept even while the owner is not told: a dip
 * after a confirmed recovery counts once, and the lowest free space is remembered, so the
 * next notice can say "fell N times, minimum Y" instead of N notices.
 */
export function trackDiskObservation(last: DiskOwnerNoticeState, freeBytes: number): DiskOwnerNoticeState {
  const next: DiskOwnerNoticeState = { ...last };
  if (last.below === false) {
    next.below = true;
    next.dips = (last.dips ?? 0) + 1;
    next.minFreeBytes = Math.min(last.minFreeBytes ?? freeBytes, freeBytes);
  } else if (last.minFreeBytes === undefined || freeBytes < last.minFreeBytes) {
    next.minFreeBytes = freeBytes;
  }
  return next;
}

function sameNoticeState(a: DiskOwnerNoticeState, b: DiskOwnerNoticeState): boolean {
  return a.below === b.below && a.dips === b.dips && a.minFreeBytes === b.minFreeBytes;
}

/** Ends the episode only above the recovery edge; between the warn band and the edge nothing changes. */
function recordRecovery(last: DiskOwnerNoticeState | null, freeBytes: number, thresholds: DiskThresholds): void {
  if (!last || last.below === false) return;
  // Strictly above the edge: exactly 20 GiB is still the same episode.
  if (freeBytes <= diskRecoveryEdgeBytes(thresholds)) return;
  saveNoticeState({ ...last, below: false });
}

const KIND_LABEL: Record<StorageAreaKind, string> = {
  state: "estado, não apagar",
  retention: "tem retenção própria",
  cache: "cache, pode limpar",
};

export function diskOwnerAlertText(
  fields: Record<string, unknown>,
  band: Exclude<DiskBand, "ok">,
  thresholds: DiskThresholds,
  usage: MeasuredStorageArea[] = [],
  since?: { dips: number; minFreeBytes: number },
): string {
  const freeBytes = Number(fields.free_bytes ?? 0);
  const totalBytes = Number(fields.total_bytes ?? 0);
  const where = String(fields.path ?? "disco do estado");
  const lines =
    band === "critical"
      ? [
          `Disco CRÍTICO: ${formatGib(freeBytes)} livres de ${formatGib(totalBytes)} em ${where} (crítico abaixo de ${formatGib(thresholds.criticalFreeBytes)}).`,
          "Com o disco cheio o banco e a fila de mensagens param de gravar, e o Ravi para de responder. Comandos que gravam muito (`bun install`, `bun test`, `git worktree add`) estão recusados até liberar espaço.",
        ]
      : [
          `Disco baixo: ${formatGib(freeBytes)} livres de ${formatGib(totalBytes)} em ${where} (aviso abaixo de ${formatGib(thresholds.warnFreeBytes)}, crítico abaixo de ${formatGib(thresholds.criticalFreeBytes)}).`,
          "Libere espaço antes que chegue ao crítico: com o disco cheio o Ravi para de responder.",
        ];
  if (since && since.dips >= 1) {
    const times = since.dips === 1 ? "uma vez" : `${since.dips} vezes`;
    lines.push(
      `Desde o último aviso o disco caiu abaixo de ${formatGib(thresholds.warnFreeBytes)} ${times}; o mínimo foi ${formatGib(since.minFreeBytes)}.${since.dips >= 2 ? " Isto é o aviso do dia, não um por queda." : ""}`,
    );
  }
  const top = usage.slice(0, 6);
  if (top.length > 0) {
    lines.push("O que mais ocupa:");
    for (const area of top) lines.push(`• ${area.id}: ${formatGib(area.bytes)} (${KIND_LABEL[area.kind]})`);
  }
  lines.push(
    "Nunca apague `~/.ravi/jetstream`, bancos `.db` nem backups para liberar espaço. Detalhes em `ravi doctor --domain runtime`.",
  );
  return lines.join("\n");
}

/**
 * Tries the owner's direct chats in order until one confirms. The first one can
 * be an instance that is offline for good (30/11: the WhatsApp `luis` line), so
 * stopping there would leave the owner unwarned. Only a confirmed delivery
 * counts: a timeout proves nothing, so the next sweep tries again (a rare
 * duplicate beats a silent full disk).
 */
async function notifyOwnerTargets(
  text: string,
  resolveTargets: () => OwnerDirectTarget[],
  deliver: (target: OwnerDirectTarget, text: string) => Promise<void>,
): Promise<{ sent: boolean; failures: string[] }> {
  const failures: string[] = [];
  for (const target of resolveTargets()) {
    try {
      await deliver(target, text);
      return { sent: true, failures };
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      log.warn("Disk notice did not reach this owner chat; trying the next", {
        channel: target.channel,
        accountId: target.accountId,
        error: diagnostic,
      });
      failures.push(`${target.channel}:${target.accountId}: ${diagnostic.cause}`);
    }
  }
  return { sent: false, failures };
}

async function defaultResolveTargets(): Promise<OwnerDirectTarget[]> {
  const { resolveOwnerDirectTargets } = await import("../../knowledge/owner.js");
  return resolveOwnerDirectTargets();
}

async function defaultDeliver(target: OwnerDirectTarget, text: string): Promise<void> {
  const { deliverToChat } = await import("../../cloud-agents/chat-target.js");
  await deliverToChat(target, { text });
}

async function defaultMeasureUsage(): Promise<MeasuredStorageArea[]> {
  try {
    return await measureStorageAreas(storageAreas(getRaviStateDir()), { timeoutMs: 15_000 });
  } catch (error) {
    log.warn("Could not measure what uses the disk; the notice goes without it", { error: errorDiagnostic(error) });
    return [];
  }
}

/**
 * Disk-full is the one condition that must reach a person even when the
 * signals system is off: a full disk stalls every turn and the owner hears
 * nothing. The bands are absolute free space (`disk.warn_free_gib`, default
 * 15; `disk.critical_free_gib`, default 5). The owner hears when it first drops
 * into a band, at once when it gets worse, and at most once per band per UTC day
 * (and never twice within 6 h) while it stays short or bounces around the warn
 * line, recovery or not: an episode ends only above the recovery edge (a third above the warn band),
 * and the dips in between are counted into the next notice. No model in the path.
 */
export async function runDiskOwnerAlert(input: DiskOwnerAlertInput = {}): Promise<DiskOwnerAlertResult> {
  const now = input.now ?? Date.now();
  const probe = input.probe ?? ((probeId: string) => probeSignal(probeId));
  const result = probe("host.disk");
  if (result.error) return { id: "signals.watch.disk.owner", notified: false, error: result.error };
  const freeBytes = Number(result.fields.free_bytes);
  const freePct = Number(result.fields.free_pct);
  if (!Number.isFinite(freeBytes)) {
    return { id: "signals.watch.disk.owner", notified: false, error: "disk probe missing free_bytes" };
  }
  const thresholds = input.thresholds ?? resolveDiskThresholds();
  const band = classifyDiskFree(freeBytes, thresholds);
  const value = Number.isFinite(freePct) ? freePct : undefined;
  const base = { id: "signals.watch.disk.owner" as const, ...(value !== undefined ? { value } : {}), band };
  const { last, unsaved } = loadNoticeState();
  if (last && unsaved && input.execute) saveNoticeState(last);
  if (band === "ok") {
    // The episode ends only above the recovery edge, not at the warn line.
    if (input.execute) recordRecovery(last, freeBytes, thresholds);
    return { ...base, notified: false, skipped: "above_threshold" };
  }
  const tracked = last ? trackDiskObservation(last, freeBytes) : null;
  if (last && tracked && input.execute && !sameNoticeState(last, tracked)) {
    saveNoticeState(tracked);
  }
  if (!shouldNotifyDiskBand(band, tracked, now)) {
    return { ...base, notified: false, skipped: "already_notified" };
  }
  if (!input.execute) {
    return { ...base, notified: false, skipped: "dry_run" };
  }
  const usage = await (input.measureUsage ?? defaultMeasureUsage)();
  const since =
    tracked && (tracked.dips ?? 0) >= 1 && tracked.minFreeBytes !== undefined
      ? { dips: tracked.dips ?? 0, minFreeBytes: tracked.minFreeBytes }
      : undefined;
  const text = diskOwnerAlertText(result.fields, band, thresholds, usage, since);
  let sent = false;
  let failures: string[] = [];
  if (input.notifyOwner) {
    try {
      sent = await input.notifyOwner(text);
    } catch (error) {
      const diagnostic = errorDiagnostic(error);
      log.warn("Disk notice to the owner failed", { freeBytes, band, error: diagnostic });
      failures = [diagnostic.cause];
    }
  } else {
    const targets = input.resolveTargets ? input.resolveTargets() : await defaultResolveTargets();
    ({ sent, failures } = await notifyOwnerTargets(text, () => targets, input.deliver ?? defaultDeliver));
  }
  if (!sent) {
    // No marker: the next sweep tries again. The band counts as told only
    // once a notice reached the owner.
    if (failures.length === 0) {
      log.warn("Disk is short and the owner has no direct chat to warn", { freeBytes, band });
      return { ...base, notified: false, skipped: "no_owner_target" };
    }
    log.error("Could not warn the owner that the disk is short", { freeBytes, band, failures });
    return { ...base, notified: false, error: failures.join("; ") };
  }
  const state: DiskOwnerNoticeState = {
    band,
    day: utcDay(now),
    at: now,
    below: true,
    dips: 0,
    // The next summary counts what happens after this notice, never the sample it just told.
  };
  saveNoticeState(state);
  return { ...base, notified: true };
}

/**
 * With signals on, the signal watcher owns the warning, but the owner-notice
 * episode must still end when free space recovers (above the recovery edge);
 * otherwise turning signals off later would read an old drop as the same episode.
 */
export function clearDiskOwnerAlertOnRecovery(
  input: Pick<DiskOwnerAlertInput, "execute" | "probe" | "thresholds"> = {},
): void {
  if (!input.execute) return;
  const { last } = loadNoticeState();
  if (!last || last.below === false) return;
  const probe = input.probe ?? ((probeId: string) => probeSignal(probeId));
  const result = probe("host.disk");
  if (result.error) return;
  const freeBytes = Number(result.fields.free_bytes);
  if (!Number.isFinite(freeBytes)) return;
  recordRecovery(last, freeBytes, input.thresholds ?? resolveDiskThresholds());
}
