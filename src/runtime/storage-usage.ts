/**
 * What is using the disk, by kind, for the owner notice and `ravi doctor`.
 *
 * Read-only: this module never deletes anything. Each area says what it is so
 * the reader does not mistake live state for a cache (31/10: removing
 * `~/.ravi/jetstream` to free space left Slack without answers):
 *   - `state`: live stores (databases, JetStream, credentials, backups). Never
 *     cleaned by hand; only a service's own retention may touch them.
 *   - `retention`: kept by a service that has, or should have, its own
 *     retention (update snapshots, task workspaces, artifacts, job logs).
 *   - `cache`: rebuilt on demand (package and build caches outside `~/.ravi`).
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type StorageAreaKind = "state" | "retention" | "cache";

export interface StorageArea {
  id: string;
  path: string;
  kind: StorageAreaKind;
  note?: string;
}

export interface MeasuredStorageArea extends StorageArea {
  bytes: number;
}

export interface RetentionCandidate {
  area: string;
  path: string;
  /** Entries older than `olderThanDays` (by modification time). */
  count: number;
  olderThanDays: number;
  oldest?: string;
  /** The scan hit its entry or time budget: `count` is a lower bound. */
  partial?: boolean;
}

/** Budget of the candidate scan, so `ravi doctor` stays fast on a huge directory. */
export const RETENTION_SCAN_MAX_ENTRIES = 20_000;
export const RETENTION_SCAN_BUDGET_MS = 5_000;

/** The areas worth naming when the disk is short; paths that do not exist are skipped. */
export function storageAreas(
  stateDir: string,
  home: string = homedir(),
  list: (path: string) => string[] = safeList,
): StorageArea[] {
  return [
    { id: "jetstream", path: join(stateDir, "jetstream"), kind: "state", note: "message queue; never delete" },
    { id: "ravi.db", path: join(stateDir, "ravi.db"), kind: "state" },
    { id: "chat.db", path: join(stateDir, "chat.db"), kind: "state" },
    { id: "knowledge.db", path: join(stateDir, "knowledge.db"), kind: "state" },
    { id: "backups", path: join(stateDir, "backups"), kind: "state", note: "kept until the owner sets a discard date" },
    ...discoverStateBackups(stateDir, list),
    {
      id: "updates",
      path: join(stateDir, "updates"),
      kind: "retention",
      note: "rollback snapshot of the last update; on APFS it shares blocks with the live stores, so removing it frees little",
    },
    { id: "tasks", path: join(stateDir, "tasks"), kind: "retention" },
    { id: "artifacts", path: join(stateDir, "artifacts"), kind: "retention" },
    { id: "jobs", path: join(stateDir, "jobs"), kind: "retention" },
    { id: "logs", path: join(stateDir, "logs"), kind: "retention" },
    { id: "bun-cache", path: join(home, ".bun", "install", "cache"), kind: "cache" },
    { id: "homebrew-cache", path: join(home, "Library", "Caches", "Homebrew"), kind: "cache" },
    { id: "go-build-cache", path: join(home, "Library", "Caches", "go-build"), kind: "cache" },
    { id: "go-mod-cache", path: join(home, "go", "pkg", "mod"), kind: "cache" },
  ];
}

function safeList(path: string): string[] {
  try {
    return readdirSync(path);
  } catch {
    // no-cause: A state dir that cannot be listed has no loose backups to name.
    return [];
  }
}

/**
 * Loose database backups at the top of the state dir (`backup-*.db`), such as
 * the copy taken before the fence adoption. They are state: kept until the
 * owner sets a discard date, never removed by a sweep.
 */
export function discoverStateBackups(stateDir: string, list: (path: string) => string[] = safeList): StorageArea[] {
  return list(stateDir)
    .filter((name) => /^backup-.*\.db$/.test(name))
    .sort()
    .map((name) => ({
      id: name,
      path: join(stateDir, name),
      kind: "state" as const,
      note: "database backup; kept until the owner sets a discard date",
    }));
}

/** Retention candidates counted by age, without deleting or sizing them (that walk would be slow). */
export const RETENTION_PROPOSAL: ReadonlyArray<{ area: string; relative: string; olderThanDays: number }> = [
  { area: "tasks", relative: "tasks", olderThanDays: 30 },
  { area: "jobs", relative: join("jobs", "runs"), olderThanDays: 14 },
  { area: "artifacts", relative: join("artifacts", "blobs"), olderThanDays: 90 },
];

export function countRetentionCandidates(
  stateDir: string,
  now: number = Date.now(),
  fs: {
    exists?: (path: string) => boolean;
    list?: (path: string) => string[];
    mtimeMs?: (path: string) => number;
    /** Monotonic clock for the time budget. */
    clock?: () => number;
    maxEntries?: number;
    budgetMs?: number;
  } = {},
): RetentionCandidate[] {
  const exists = fs.exists ?? existsSync;
  const list = fs.list ?? ((path: string) => readdirSync(path));
  const mtimeMs = fs.mtimeMs ?? ((path: string) => statSync(path).mtimeMs);
  const clock = fs.clock ?? (() => performance.now());
  const maxEntries = fs.maxEntries ?? RETENTION_SCAN_MAX_ENTRIES;
  const deadline = clock() + (fs.budgetMs ?? RETENTION_SCAN_BUDGET_MS);
  const out: RetentionCandidate[] = [];
  for (const rule of RETENTION_PROPOSAL) {
    const path = join(stateDir, rule.relative);
    if (!exists(path)) continue;
    const cutoff = now - rule.olderThanDays * 86_400_000;
    let count = 0;
    let oldest: number | null = null;
    let entries: string[];
    try {
      entries = list(path);
    } catch {
      // no-cause: An unreadable area is left out of the proposal; nothing is deleted either way.
      continue;
    }
    let partial = false;
    let scanned = 0;
    for (const entry of entries) {
      if (scanned >= maxEntries || clock() > deadline) {
        partial = true;
        break;
      }
      scanned += 1;
      let modified: number;
      try {
        modified = mtimeMs(join(path, entry));
      } catch {
        // no-cause: An entry that vanished between the listing and the stat is not a candidate.
        continue;
      }
      if (modified < cutoff) {
        count += 1;
        if (oldest === null || modified < oldest) oldest = modified;
      }
    }
    out.push({
      area: rule.area,
      path,
      count,
      olderThanDays: rule.olderThanDays,
      ...(oldest !== null ? { oldest: new Date(oldest).toISOString().slice(0, 10) } : {}),
      ...(partial ? { partial: true } : {}),
    });
  }
  return out;
}

/** `du -sk` output: one "<kib>\t<path>" per line. */
export function parseDuOutput(output: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^(\d+)\s+(.+)$/.exec(line.trim());
    if (match) sizes.set(match[2]!, Number(match[1]) * 1024);
  }
  return sizes;
}

export type DuRunner = (paths: string[], timeoutMs: number) => Promise<string>;

const defaultDu: DuRunner = (paths, timeoutMs) =>
  new Promise((resolve) => {
    // `nice` keeps the walk from competing with turns; partial output still counts on timeout.
    execFile(
      "nice",
      ["-n", "15", "du", "-sk", ...paths],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024 },
      (_error, stdout) => resolve(String(stdout ?? "")),
    );
  });

/**
 * Sizes of the existing areas, largest first. A walk that runs out of time
 * returns what it measured; areas it did not reach are left out.
 */
export async function measureStorageAreas(
  areas: StorageArea[],
  deps: { du?: DuRunner; exists?: (path: string) => boolean; timeoutMs?: number } = {},
): Promise<MeasuredStorageArea[]> {
  const exists = deps.exists ?? existsSync;
  const present = areas.filter((area) => exists(area.path));
  if (present.length === 0) return [];
  const output = await (deps.du ?? defaultDu)(
    present.map((area) => area.path),
    deps.timeoutMs ?? 20_000,
  );
  const sizes = parseDuOutput(output);
  return present
    .filter((area) => sizes.has(area.path))
    .map((area) => ({ ...area, bytes: sizes.get(area.path)! }))
    .sort((a, b) => b.bytes - a.bytes);
}
