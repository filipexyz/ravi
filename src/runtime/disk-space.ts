/**
 * Disk headroom shared by the doctor, the owner notice and the heavy-work guard.
 *
 * The bands are absolute free space, not a percentage: on a 460 GiB disk, 15%
 * free is ~69 GiB, so a percentage threshold opened once (01/12) and never
 * closed, and the drop to 226 MiB free (02/12) warned nobody. A full disk stops
 * SQLite and JetStream writes, and every turn after that.
 */
import { statfsSync } from "node:fs";
import { dbGetSetting } from "../router/router-db.js";

export type DiskBand = "ok" | "warn" | "critical";

export const GIB = 1024 ** 3;
export const DISK_WARN_FREE_GIB_SETTING = "disk.warn_free_gib";
export const DISK_CRITICAL_FREE_GIB_SETTING = "disk.critical_free_gib";
export const DEFAULT_DISK_WARN_FREE_BYTES = 15 * GIB;
export const DEFAULT_DISK_CRITICAL_FREE_BYTES = 5 * GIB;

export interface DiskThresholds {
  warnFreeBytes: number;
  criticalFreeBytes: number;
}

export interface DiskSpace {
  path: string;
  freeBytes: number;
  totalBytes: number;
}

/** A positive GiB amount from a setting, or null when unset or not a positive number. */
export function parseFreeGib(value: string | null | undefined): number | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Throws when the value is not a positive number of GiB (used by `ravi settings set`). */
export function validateFreeGibSetting(value: string): void {
  if (parseFreeGib(value) === null) {
    throw new Error("Must be a positive number of GiB (for example 15 or 2.5).");
  }
}

/**
 * The configured bands. A critical band at or above the warn band would never
 * warn before it is critical, so that pair falls back to the defaults.
 */
export function resolveDiskThresholds(read: (key: string) => string | null = dbGetSetting): DiskThresholds {
  const warnGib = parseFreeGib(read(DISK_WARN_FREE_GIB_SETTING));
  const criticalGib = parseFreeGib(read(DISK_CRITICAL_FREE_GIB_SETTING));
  const warnFreeBytes = warnGib === null ? DEFAULT_DISK_WARN_FREE_BYTES : warnGib * GIB;
  const criticalFreeBytes = criticalGib === null ? DEFAULT_DISK_CRITICAL_FREE_BYTES : criticalGib * GIB;
  if (criticalFreeBytes >= warnFreeBytes) {
    return { warnFreeBytes: DEFAULT_DISK_WARN_FREE_BYTES, criticalFreeBytes: DEFAULT_DISK_CRITICAL_FREE_BYTES };
  }
  return { warnFreeBytes, criticalFreeBytes };
}

export function classifyDiskFree(freeBytes: number, thresholds: DiskThresholds): DiskBand {
  if (freeBytes < thresholds.criticalFreeBytes) return "critical";
  if (freeBytes < thresholds.warnFreeBytes) return "warn";
  return "ok";
}

/** How bad a band is, for "got worse" comparisons. */
export function diskBandRank(band: DiskBand): number {
  return band === "critical" ? 2 : band === "warn" ? 1 : 0;
}

export function readDiskSpace(path: string): DiskSpace {
  const info = statfsSync(path);
  return { path, freeBytes: info.bavail * info.bsize, totalBytes: info.blocks * info.bsize };
}

export function formatGib(bytes: number): string {
  const gib = bytes / GIB;
  return gib >= 10 ? `${gib.toFixed(0)} GiB` : `${gib.toFixed(1)} GiB`;
}

export interface DiskHeadroom extends DiskSpace {
  band: DiskBand;
  thresholds: DiskThresholds;
}

const HEADROOM_CACHE_MS = 30_000;
let headroomCache: { key: string; at: number; value: DiskHeadroom } | null = null;

/**
 * The band of the disk that holds `path`, cached for 30 s so a hook that runs
 * on every command costs one statfs at most twice a minute. Null when the disk
 * cannot be read: the guard then lets the command through rather than guess.
 */
export function readDiskHeadroom(
  path: string,
  deps: {
    now?: number;
    read?: (path: string) => DiskSpace;
    thresholds?: DiskThresholds;
    noCache?: boolean;
  } = {},
): DiskHeadroom | null {
  const now = deps.now ?? Date.now();
  if (!deps.noCache && headroomCache && headroomCache.key === path && now - headroomCache.at < HEADROOM_CACHE_MS) {
    return headroomCache.value;
  }
  let space: DiskSpace;
  try {
    space = (deps.read ?? readDiskSpace)(path);
  } catch {
    // no-cause: An unreadable disk is reported by the doctor's write probe; the guard does not invent a band.
    return null;
  }
  if (!Number.isFinite(space.freeBytes) || !Number.isFinite(space.totalBytes)) return null;
  const thresholds = deps.thresholds ?? resolveDiskThresholds();
  const value: DiskHeadroom = { ...space, band: classifyDiskFree(space.freeBytes, thresholds), thresholds };
  if (!deps.noCache) headroomCache = { key: path, at: now, value };
  return value;
}

/** Test hook: forget the cached band. */
export function resetDiskHeadroomCache(): void {
  headroomCache = null;
}
