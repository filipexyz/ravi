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
/** `0x10002`: analyze every table that needs it, including ones the connection has not used yet. */
const OPTIMIZE_ALL_TABLES = "0x10002";

export interface PlannerStatsRefresh {
  ms: number;
}

/** Refreshes the planner statistics of `db` that are missing or stale. */
export function refreshPlannerStats(db: Database, analysisLimit = PLANNER_ANALYSIS_LIMIT): PlannerStatsRefresh {
  const limit = Math.max(1, Math.floor(analysisLimit));
  const startedAt = performance.now();
  db.exec(`PRAGMA analysis_limit = ${limit}`);
  db.exec(`PRAGMA optimize = ${OPTIMIZE_ALL_TABLES}`);
  return { ms: Math.round(performance.now() - startedAt) };
}

export interface PlannerStatsSchedulerOptions {
  getDb: () => Database;
  onRefreshed?: (refresh: PlannerStatsRefresh) => void;
  onFailed?: (error: unknown) => void;
  intervalMs?: number;
  analysisLimit?: number;
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (timer: unknown) => void;
}

/**
 * Refreshes now and then every `intervalMs`. A failure is reported and the next tick tries again: stale statistics
 * slow lookups down, they never make the daemon unable to run. Returns `stop`.
 */
export function startPlannerStatsRefresh(options: PlannerStatsSchedulerOptions): () => void {
  const intervalMs = options.intervalMs ?? PLANNER_STATS_REFRESH_MS;
  const setTimer = options.setTimer ?? ((fn, ms) => setInterval(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
  const run = () => {
    try {
      // Not inside `onRefreshed?.(...)`: an optional call skips evaluating its arguments when the callback is absent.
      const refresh = refreshPlannerStats(options.getDb(), options.analysisLimit);
      options.onRefreshed?.(refresh);
    } catch (error) {
      options.onFailed?.(error);
    }
  };
  run();
  const timer = setTimer(run, intervalMs);
  timer.unref?.();
  return () => clearTimer(timer);
}
