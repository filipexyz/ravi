// Which legacy versions the first hop accepts, and why (design/first-migration-legacy.md, section
// "Where the first hop keeps what it still needs").
//
// The range starts at 3.261116.4, the first release with the thread schema fence (`thread_schema_fence`; 3.261113.3,
// the fence-adoption waypoint, and the five releases after it predate it and were never rehearsed, so they are
// refused and pointed to the floor), and ends at 3.261213.13, the last npm release. Inside it, every tag was
// read by scripts/legacy-cleanup-inventory.ts and falls in one of two cleanup classes, neither of which
// touches `<state>/distribution/` or the `-legacy` snapshot id:
// - bun-lock-only: no snapshot mechanism; the updater deletes only ~/.bun/install/global/bun.lock;
// - snapshot-prune: snapshots pruned by SNAPSHOT_ID_PATTERN, plus the candidate and restore staging names.
// A version is eligible only when the generated inventory lists it; nothing in the range is assumed.
import inventory from "./legacy-cleanup-inventory.json" with { type: "json" };

export const LEGACY_RANGE = Object.freeze({ from: "3.261116.4", to: "3.261213.13" });

/** The literals of the snapshot pruning, copied as written in src/update-snapshot.ts of every such tag. */
export const SNAPSHOT_PRUNE_CONSTANTS = Object.freeze({
  SNAPSHOT_ID_PATTERN: "/^\\d{8}T\\d{6}Z-[0-9a-f]{6}$/",
  CANDIDATE_PREFIX: '".ravi-update-candidate-"',
  STAGED_PREFIX: '".ravi-update-restore-"',
});

export type LegacyCleanupClass = "bun-lock-only" | "snapshot-prune";

export type LegacyCleanupInventory = {
  schemaVersion: 1;
  range: { from: string; to: string };
  generatedBy: string;
  versions: Array<{ version: string; commit: string; cleanup: LegacyCleanupClass }>;
};

export function compareLegacyVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

const VERSION = /^\d+\.\d+\.\d+$/;

/** True when `version` is older than the range: the fence-adoption waypoint must come first. */
export function belowLegacyRange(version: string): boolean {
  return VERSION.test(version) && compareLegacyVersions(version, LEGACY_RANGE.from) < 0;
}

export const LEGACY_CLEANUP_INVENTORY = inventory as LegacyCleanupInventory;

/** The versions the first hop accepts: exactly the inventory, in order. */
export const ELIGIBLE_LEGACY_VERSIONS: readonly string[] = Object.freeze(
  LEGACY_CLEANUP_INVENTORY.versions.map((v) => v.version),
);
