/**
 * Keeps SQLite's query-planner statistics (`sqlite_stat1`) current, so a new index cannot hijack hot lookups.
 *
 * 04/12: `idx_session_events_permission_replay (event_type, timestamp)` was created after the last ANALYZE and had no
 * row in `sqlite_stat1`. SQLite then guessed ~10 rows per `event_type`, cheaper than the real per-session and per-turn
 * indexes (whose stats said hundreds of rows), and used the replay index for `WHERE session_key = ? AND event_type IN
 * (...)` and `WHERE turn_id = ? AND event_type = ?`. Each of those lookups walked every event of a type across the
 * whole table (60x to 300x more pages), synchronously on the daemon's main thread: 1 to 5 s per call on a 4 GB
 * database that no longer fits in memory, and the event loop stalled for seconds all day.
 *
 * `PRAGMA optimize` re-runs ANALYZE only on the tables whose statistics are missing or stale, and `analysis_limit`
 * bounds each index to a sample of rows, so it costs milliseconds to seconds, never a full scan. SQLite recommends
 * running it when a long-lived connection opens and periodically after that.
 */

import type { Database } from "bun:sqlite";

/** Rows sampled per index by ANALYZE: enough for row-count estimates, small enough to stay out of the hot path. */
export const PLANNER_ANALYSIS_LIMIT = 1_000;
/** How often the daemon refreshes the statistics while it runs. */
export const PLANNER_STATS_REFRESH_MS = 6 * 60 * 60 * 1000;
/**
 * `0x10002`: run ANALYZE where it is needed (`0x02`), checking every table and not only the ones this connection has
 * used (`0x10000`, per the SQLite documentation of `PRAGMA optimize`). The boot refresh runs before most tables are
 * touched.
 */
const OPTIMIZE_ALL_TABLES = "0x10002";

export interface PlannerStatsRefresh {
  ms: number;
}

/**
 * The sample size to use. Anything that is not a finite number of at least 1 falls back to the default: SQLite reads
 * `analysis_limit = 0` as "no limit", the full-table ANALYZE this module exists to avoid.
 */
export function plannerAnalysisLimit(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 1 ? Math.floor(value) : PLANNER_ANALYSIS_LIMIT;
}

/**
 * Refreshes the planner statistics of `db` that are missing or stale. The limit stays set on the connection, so any
 * later ANALYZE on it is sampled too; nothing else in the code runs ANALYZE.
 */
export function refreshPlannerStats(db: Pick<Database, "exec">, analysisLimit?: number): PlannerStatsRefresh {
  const limit = plannerAnalysisLimit(analysisLimit);
  const startedAt = performance.now();
  db.exec(`PRAGMA analysis_limit = ${limit}`);
  db.exec(`PRAGMA optimize = ${OPTIMIZE_ALL_TABLES}`);
  return { ms: Math.round(performance.now() - startedAt) };
}

/** Thrown inside `refreshPlannerStats` when another connection holds the write lock and the caller would not wait. */
export function isBusyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  return code === "SQLITE_BUSY" || /database is locked|SQLITE_BUSY/i.test(message);
}

/**
 * Refreshes without waiting for a lock: `busy_timeout` is 0 for these two statements only (set and restored in the
 * same synchronous call, so no other statement of the shared connection runs with it), and a busy database returns
 * `skipped` instead of holding the event loop. Used on the daemon's timer, while it serves traffic: on 04/12 a wait
 * on the regular 5 s busy timeout held the loop for 6.7 s under a concurrent writer.
 */
export function tryRefreshPlannerStats(
  db: Pick<Database, "exec" | "query">,
  analysisLimit?: number,
): PlannerStatsRefresh | { skipped: "busy"; ms: number } {
  const startedAt = performance.now();
  const row = db.query("PRAGMA busy_timeout").get() as { timeout?: number } | null;
  const previousTimeout = typeof row?.timeout === "number" ? row.timeout : 0;
  db.exec("PRAGMA busy_timeout = 0");
  try {
    return refreshPlannerStats(db, analysisLimit);
  } catch (error) {
    if (isBusyError(error)) return { skipped: "busy", ms: Math.round(performance.now() - startedAt) };
    throw error;
  } finally {
    db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(previousTimeout))}`);
  }
}

export interface PlannerStatsSchedulerOptions {
  getDb: () => Database;
  onRefreshed?: (refresh: PlannerStatsRefresh) => void;
  /** A tick found another connection writing and did not wait; the next tick tries again. */
  onSkipped?: (refresh: { skipped: "busy"; ms: number }) => void;
  onFailed?: (error: unknown) => void;
  intervalMs?: number;
  analysisLimit?: number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (timer: unknown) => void;
}

/**
 * Refreshes once now, at boot, before the daemon takes traffic (it may wait on the connection's regular busy timeout
 * there), then every `intervalMs` without ever waiting for a lock. A failure is reported and the next tick tries
 * again: stale statistics slow lookups down, they never make the daemon unable to run. Returns `stop`.
 */
export function startPlannerStatsRefresh(options: PlannerStatsSchedulerOptions): () => void {
  const intervalMs = options.intervalMs ?? PLANNER_STATS_REFRESH_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  try {
    // Not inside `onRefreshed?.(...)`: an optional call skips evaluating its arguments when the callback is absent.
    const refresh = refreshPlannerStats(options.getDb(), options.analysisLimit);
    options.onRefreshed?.(refresh);
  } catch (error) {
    options.onFailed?.(error);
  }
  const tick = () => {
    try {
      const refresh = tryRefreshPlannerStats(options.getDb(), options.analysisLimit);
      if ("skipped" in refresh) options.onSkipped?.(refresh);
      else options.onRefreshed?.(refresh);
    } catch (error) {
      options.onFailed?.(error);
    }
  };
  const timer = setTimer(tick, intervalMs);
  timer.unref?.();
  return () => clearTimer(timer);
}
