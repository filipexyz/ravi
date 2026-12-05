import { dbGetSetting, dbSetSetting } from "../../router/router-db.js";
import type { OwnerDirectTarget } from "../../knowledge/owner.js";
import {
  type DiskBand,
  type DiskThresholds,
  classifyDiskFree,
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
 * What the owner was told about disk space and what the disk did since:
 * `{"notified":{"warn","critical"},"seenAt","rev","below","dips","minFreeBytes"}`. Never cleared:
 * a recovery only flips `below` to false, so a disk that bounces around the warn line cannot
 * reopen an episode on every dip (05/12: 14.77 <-> 20.57 GiB alerted every time). Durable across
 * restarts. The markers before this one (`{"band","day","at"}` and a bare timestamp, a warn notice)
 * still read. There is no calendar day anywhere: a band speaks again only after an elapsed interval.
 */
export const DISK_OWNER_ALERT_SETTING = "signals.disk.owner_alert_at";

export type DiskNoticeBand = Exclude<DiskBand, "ok">;

export interface DiskOwnerNoticeState {
  /** When each band was last told to the owner (the highest clock the sweep trusted at that moment). */
  notified: Partial<Record<DiskNoticeBand, number>>;
  /** The highest clock any sweep trusted: a later sample with an older clock is read as this one. */
  seenAt?: number;
  /** Bumped on every save; a state kept in memory is valid only while the database still holds the rev it came from. */
  rev?: number;
  /** True from the drop under the warn band until free space is back above the recovery edge. */
  below?: boolean;
  /** Times the disk fell under the warn band again since the last notice. */
  dips?: number;
  /** Lowest free space seen since the last notice. */
  minFreeBytes?: number;
}

/** The same band speaks again only after this much elapsed time since it last spoke. */
export const DISK_OWNER_SAME_BAND_MIN_GAP_MS = 24 * 3_600_000;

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

export function readDiskOwnerNoticeState(raw: string | null | undefined): DiskOwnerNoticeState | null {
  if (!raw || raw.trim() === "") return null;
  const trimmed = raw.trim();
  if (/^\d+$/.test(trimmed)) {
    const at = Number(trimmed);
    return { notified: { warn: at }, seenAt: at };
  }
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const state: DiskOwnerNoticeState = { notified: {} };
    const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
    const told = parsed.notified as Record<string, unknown> | undefined;
    if (told && typeof told === "object") {
      if (finite(told.warn)) state.notified.warn = told.warn;
      if (finite(told.critical)) state.notified.critical = told.critical;
    } else if ((parsed.band === "warn" || parsed.band === "critical") && finite(Number(parsed.at))) {
      // The marker before `notified`: one band and one time.
      state.notified[parsed.band] = Number(parsed.at);
    } else {
      return null;
    }
    if (finite(parsed.seenAt)) state.seenAt = parsed.seenAt;
    if (finite(parsed.rev)) state.rev = parsed.rev;
    if (typeof parsed.below === "boolean") state.below = parsed.below;
    if (finite(parsed.dips)) state.dips = parsed.dips;
    if (finite(parsed.minFreeBytes)) state.minFreeBytes = parsed.minFreeBytes;
    return state;
  } catch {
    // no-cause: An unreadable marker is treated as "never told", so the owner gets the notice again.
  }
  return null;
}

/** The latest time this band, or a worse one, was told: a critical notice also covers the warn band. */
function lastToldAt(band: DiskNoticeBand, last: DiskOwnerNoticeState): number | undefined {
  const times = [last.notified[band]];
  if (band === "warn") times.push(last.notified.critical);
  const told = times.filter((value): value is number => value !== undefined);
  return told.length > 0 ? Math.max(...told) : undefined;
}

/** A recorded time this far ahead of the sample is a clock error, not a notice told in the future. */
export const DISK_OWNER_FUTURE_TOLERANCE_MS = 10 * 60_000;

/**
 * Drops the recorded times that lie in the future of the sample by more than the tolerance (a clock
 * that jumped ahead once and was fixed). A stamp from the future says nothing about when the owner
 * was really told, and it stays in the database across restarts, so any reading of it as "told at
 * the sample" would restart the 24 h on every reboot and push the reminder further each time. A band
 * left without a record counts as never told: it speaks now and is stamped with the real time. If the
 * database keeps refusing the save, each daemon restart can speak once more (the base spoke on every
 * cycle). A clock that merely went back a few minutes (inside the tolerance, 10 min) is kept as it is;
 * a stamp that is only a few minutes behind (or ahead) at a restart whose earlier save was refused is
 * kept and reads as "told then". Known ceiling: with a refused save until a restart and a clock that
 * had been ahead by between 10 min and 24 h 30 min, the next reminder can wait up to 48 h 10 min from the last
 * delivery; and with a clock that steps back about 20 min, one refused save and a restart, up to 24 h 20 min
 * (all pinned by tests); the base repeated the notice on every cycle in those situations.
 */
export function dropFutureStamps(last: DiskOwnerNoticeState | null, sampleNow: number): DiskOwnerNoticeState | null {
  if (!last) return null;
  const limit = sampleNow + DISK_OWNER_FUTURE_TOLERANCE_MS;
  const next: DiskOwnerNoticeState = { ...last, notified: { ...last.notified } };
  for (const band of ["warn", "critical"] as const) {
    const at = next.notified[band];
    if (at !== undefined && at > limit) delete next.notified[band];
  }
  if (next.seenAt !== undefined && next.seenAt > limit) delete next.seenAt;
  return next;
}

/** The highest clock this state ever trusted. */
function stateClock(last: DiskOwnerNoticeState | null): number {
  if (!last) return 0;
  return Math.max(last.seenAt ?? 0, last.notified.warn ?? 0, last.notified.critical ?? 0);
}

/**
 * Whether the owner hears about this band now, by elapsed time and never by calendar day:
 * - a band nobody told yet speaks at once, so a worse band (warn -> critical) is never held;
 * - a band that spoke speaks again only after 24 h, whatever the disk did in between (a disk that
 *   bounces around the line is one notice a day), and a critical notice also covers the warn band.
 * `now` must already be the trusted clock (`trustedNow`): it never goes back.
 */
export function shouldNotifyDiskBand(band: DiskBand, last: DiskOwnerNoticeState | null, now: number): boolean {
  if (band === "ok") return false;
  if (!last) return true;
  const toldAt = lastToldAt(band, last);
  if (toldAt === undefined) return true;
  return now - toldAt >= DISK_OWNER_SAME_BAND_MIN_GAP_MS;
}

/** Test hook: forget a state the database refused to take, as a new process would. */
export function resetDiskOwnerAlertProcessState(): void {
  unsavedNoticeStates.clear();
}

/**
 * The clock a sweep may trust: the highest of the sample's own clock and the one the state recorded
 * (every notice and every save records the clock it trusted; a state kept in memory after a failed
 * save counts too). A sample older than that (NTP, a resumed VM, a time fix) is read as taken at the
 * recorded one, so it cannot release a notice that already went out.
 */
export function trustedNow(now: number, last: DiskOwnerNoticeState | null): number {
  return Math.max(now, stateClock(last));
}

/**
 * A state the database refused to take (a full disk, a locked file), by state directory, with the
 * rev the database held when it was made. While the database still holds that rev this is the truth
 * for the process: without it the next sweep would read the old marker and tell the owner the same
 * thing every few minutes. A different rev means another process saved since: the database wins.
 */
const unsavedNoticeStates = new Map<string, { state: DiskOwnerNoticeState; dbRev: number }>();

interface LoadedNoticeState {
  last: DiskOwnerNoticeState | null;
  unsaved: boolean;
  /** The rev the database holds now (0 when there is no marker). */
  dbRev: number;
}

function loadNoticeState(): LoadedNoticeState {
  const persisted = readDiskOwnerNoticeState(dbGetSetting(DISK_OWNER_ALERT_SETTING));
  const key = getRaviStateDir();
  const pending = unsavedNoticeStates.get(key);
  const dbRev = persisted?.rev ?? 0;
  if (pending && pending.dbRev === dbRev) return { last: pending.state, unsaved: true, dbRev };
  unsavedNoticeStates.delete(key);
  return { last: persisted, unsaved: false, dbRev };
}

interface SavedNoticeState {
  /** The state as saved (its rev bumped); keep building on this one, never on the older object. */
  state: DiskOwnerNoticeState;
  /** The rev the database holds after the save: the new one on success, the old one when the save failed. */
  dbRev: number;
}

function saveNoticeState(state: DiskOwnerNoticeState, dbRev: number, clock: number): SavedNoticeState {
  const key = getRaviStateDir();
  const next: DiskOwnerNoticeState = {
    ...state,
    rev: (state.rev ?? 0) + 1,
    seenAt: Math.max(clock, state.seenAt ?? 0),
  };
  try {
    dbSetSetting(DISK_OWNER_ALERT_SETTING, JSON.stringify(next));
    unsavedNoticeStates.delete(key);
    return { state: next, dbRev: next.rev ?? 0 };
  } catch (error) {
    // The owner must still hear about the disk, so a failed save is kept in memory and retried.
    unsavedNoticeStates.set(key, { state: next, dbRev });
    log.error("Could not record the disk notice state; keeping it in memory and retrying", {
      error: errorDiagnostic(error),
    });
    return { state: next, dbRev };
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
function recordRecovery(
  last: DiskOwnerNoticeState | null,
  dbRev: number,
  clock: number,
  freeBytes: number,
  thresholds: DiskThresholds,
): void {
  if (!last || last.below === false) return;
  // Strictly above the edge: exactly 20 GiB is still the same episode.
  if (freeBytes <= diskRecoveryEdgeBytes(thresholds)) return;
  saveNoticeState({ ...last, below: false }, dbRev, clock);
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
 * 15; `disk.critical_free_gib`, default 5). The owner hears when a band first
 * speaks (a worse band at once) and then at most once per band every 24 h of
 * trusted clock, while it stays short or bounces around the warn line, recovery
 * or not: an episode ends only above the recovery edge (a third above the warn
 * band), and the dips in between are counted into the next notice. No calendar
 * day, no model in the path.
 */
export async function runDiskOwnerAlert(input: DiskOwnerAlertInput = {}): Promise<DiskOwnerAlertResult> {
  const sampleNow = input.now ?? Date.now();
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
  const loaded = loadNoticeState();
  let last = dropFutureStamps(loaded.last, sampleNow);
  let dbRev = loaded.dbRev;
  const now = trustedNow(sampleNow, last);
  // A dropped stamp is only worth anything once it is saved: left in the database it would come back
  // to life when the real clock got within the tolerance of it, and hold the band quiet for 24 h from a
  // date nobody was told on. So a sweep that dropped one saves at once, whatever the band and even when
  // nothing else changed (disk back above the warn line, exactly at the recovery edge).
  const stamps = (state: DiskOwnerNoticeState | null) => JSON.stringify([state?.notified, state?.seenAt]);
  const dropped = stamps(last) !== stamps(loaded.last);
  if (last && (loaded.unsaved || dropped) && input.execute) {
    // The write the last sweep could not do, or the drop of a stamp from the future: save it now and
    // build on what was saved.
    ({ state: last, dbRev } = saveNoticeState(last, dbRev, now));
  }
  if (band === "ok") {
    // The episode ends only above the recovery edge, not at the warn line.
    if (input.execute) recordRecovery(last, dbRev, now, freeBytes, thresholds);
    return { ...base, notified: false, skipped: "above_threshold" };
  }
  const tracked = last ? trackDiskObservation(last, freeBytes) : null;
  let current = tracked;
  if (last && tracked && input.execute && !sameNoticeState(last, tracked)) {
    ({ state: current, dbRev } = saveNoticeState(tracked, dbRev, now));
  }
  if (!shouldNotifyDiskBand(band, current, now)) {
    return { ...base, notified: false, skipped: "already_notified" };
  }
  if (!input.execute) {
    return { ...base, notified: false, skipped: "dry_run" };
  }
  const usage = await (input.measureUsage ?? defaultMeasureUsage)();
  const since =
    current && (current.dips ?? 0) >= 1 && current.minFreeBytes !== undefined
      ? { dips: current.dips ?? 0, minFreeBytes: current.minFreeBytes }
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
    ...(current ?? { notified: {} }),
    notified: { ...(current?.notified ?? {}), [band]: now },
    below: true,
    dips: 0,
    // The next summary counts what happens after this notice, never the sample it just told.
  };
  delete state.minFreeBytes;
  saveNoticeState(state, dbRev, now);
  return { ...base, notified: true };
}

/**
 * With signals on, the signal watcher owns the warning, but the owner-notice
 * episode must still end when free space recovers (above the recovery edge);
 * otherwise turning signals off later would read an old drop as the same episode.
 */
export function clearDiskOwnerAlertOnRecovery(
  input: Pick<DiskOwnerAlertInput, "now" | "execute" | "probe" | "thresholds"> = {},
): void {
  if (!input.execute) return;
  const loaded = loadNoticeState();
  const sampleNow = input.now ?? Date.now();
  // Future stamps are dropped by the next sweep of `runDiskOwnerAlert`; here they only travel.
  const last = loaded.last;
  const dbRev = loaded.dbRev;
  if (!last || last.below === false) return;
  const probe = input.probe ?? ((probeId: string) => probeSignal(probeId));
  const result = probe("host.disk");
  if (result.error) return;
  const freeBytes = Number(result.fields.free_bytes);
  if (!Number.isFinite(freeBytes)) return;
  recordRecovery(last, dbRev, trustedNow(sampleNow, last), freeBytes, input.thresholds ?? resolveDiskThresholds());
}
