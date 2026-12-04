import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeRouterDb, getDb } from "../router/router-db.js";
import {
  PLANNER_ANALYSIS_LIMIT,
  PLANNER_STATS_REFRESH_MS,
  plannerAnalysisLimit,
  refreshPlannerStats,
  startPlannerStatsRefresh,
  tryRefreshPlannerStats,
} from "./planner-stats.js";

// The hot lookups measured in production on 04/12 (thread-lifecycle, thread-parent-return, thread-turn-health).
const BY_SESSION = `SELECT MAX(timestamp) AS last FROM session_events WHERE session_key = 'agent:main:s1'
  AND event_type IN ('adapter.request','tool.start','tool.end','assistant.message','runtime.status',
    'response.emitted','delivery.delivered')`;
const BY_TURN = `SELECT json_extract(payload_json, '$.turn_provenance.origin') AS origin FROM session_events
  WHERE turn_id = 'turn-50' AND event_type = 'adapter.request' ORDER BY seq ASC, id ASC LIMIT 1`;
const REPLAY_INDEX = "idx_session_events_permission_replay";

const TYPES = [
  "adapter.request",
  "tool.start",
  "tool.end",
  "assistant.message",
  "runtime.status",
  "response.emitted",
  "delivery.delivered",
  "turn.complete",
  "permissions.decision",
  "prompt.published",
];

function plan(sql: string): string {
  return (getDb().query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
    .map((row) => row.detail)
    .join(" | ");
}

/** Production on 04/12: statistics from an old ANALYZE, then the replay index created with none of its own. */
function seedProductionState(): void {
  const db = getDb();
  const insert = db.prepare(
    `INSERT INTO session_events (session_key, turn_id, seq, event_type, event_group, timestamp, payload_json, created_at)
     VALUES (?, ?, ?, ?, 'runtime', ?, '{}', ?)`,
  );
  db.transaction(() => {
    for (let i = 0; i < 30_000; i += 1) {
      insert.run(`agent:main:s${i % 30}`, `turn-${Math.floor(i / 300)}`, i % 300, TYPES[i % TYPES.length], i, i);
    }
  })();
  db.exec("ANALYZE");
  db.exec(`DELETE FROM sqlite_stat1 WHERE idx = '${REPLAY_INDEX}'`);
  db.exec("ANALYZE sqlite_schema");
}

// This file seeds and analyzes session_events: its own state directory, so no other test file inherits that database.
const previousStateDir = process.env.RAVI_STATE_DIR;
let stateDir = "";

beforeAll(() => {
  closeRouterDb();
  stateDir = mkdtempSync(join(tmpdir(), "ravi-planner-stats-"));
  process.env.RAVI_STATE_DIR = stateDir;
});

afterAll(() => {
  closeRouterDb();
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

describe("refreshPlannerStats", () => {
  it("gives the hot session and turn lookups back their own indexes after a new index arrived without statistics", () => {
    seedProductionState();
    // The defect, reproduced: with no statistics the replay index looks cheapest and walks every event of a type.
    expect(plan(BY_SESSION)).toContain(REPLAY_INDEX);
    expect(plan(BY_TURN)).toContain(REPLAY_INDEX);

    const refresh = refreshPlannerStats(getDb());

    expect(refresh.ms).toBeGreaterThanOrEqual(0);
    const statRow = getDb().query("SELECT stat FROM sqlite_stat1 WHERE idx = ?").get(REPLAY_INDEX) as {
      stat: string;
    } | null;
    expect(statRow?.stat).toBeTruthy();
    expect(plan(BY_SESSION)).not.toContain(REPLAY_INDEX);
    expect(plan(BY_SESSION)).toMatch(/idx_session_events_key_/);
    expect(plan(BY_TURN)).not.toContain(REPLAY_INDEX);
    expect(plan(BY_TURN)).toContain("idx_session_events_turn_seq");
    // Sampled, never a full ANALYZE: the limit stays on the connection.
    expect(getDb().query("PRAGMA analysis_limit").get()).toEqual({ analysis_limit: PLANNER_ANALYSIS_LIMIT });
  });

  it("issues exactly the sampled analysis and the all-tables optimize", () => {
    const issued: string[] = [];
    refreshPlannerStats({ exec: (sql: string) => void issued.push(sql) } as never);
    expect(issued).toEqual([`PRAGMA analysis_limit = ${PLANNER_ANALYSIS_LIMIT}`, "PRAGMA optimize = 0x10002"]);
  });

  it("never turns a bad limit into an unlimited ANALYZE", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 0.5]) {
      expect(plannerAnalysisLimit(bad)).toBe(PLANNER_ANALYSIS_LIMIT);
    }
    expect(plannerAnalysisLimit(undefined)).toBe(PLANNER_ANALYSIS_LIMIT);
    expect(plannerAnalysisLimit(250.7)).toBe(250);
  });
});

describe("startPlannerStatsRefresh", () => {
  it("refreshes at once and on every tick, and stops", () => {
    const refreshed: number[] = [];
    let tick: (() => void) | null = null;
    let everyMs = 0;
    let unrefed = false;
    let cleared = false;
    const stop = startPlannerStatsRefresh({
      getDb,
      onRefreshed: (refresh) => refreshed.push(refresh.ms),
      setTimer: (fn, ms) => {
        tick = fn;
        everyMs = ms;
        return {
          unref: () => {
            unrefed = true;
          },
        };
      },
      clearTimer: () => {
        cleared = true;
      },
    });
    expect(refreshed).toHaveLength(1);
    expect(everyMs).toBe(PLANNER_STATS_REFRESH_MS);
    // Never keeps the daemon process alive by itself.
    expect(unrefed).toBe(true);
    (tick as unknown as () => void)();
    expect(refreshed).toHaveLength(2);
    stop();
    expect(cleared).toBe(true);
  });

  it("reports a failure and keeps the schedule instead of throwing", () => {
    const failures: unknown[] = [];
    let tick: (() => void) | null = null;
    startPlannerStatsRefresh({
      getDb: () => {
        throw new Error("database is locked");
      },
      onFailed: (error) => failures.push(error),
      setTimer: (fn) => {
        tick = fn;
        return {};
      },
    });
    (tick as unknown as () => void)();
    expect(failures).toHaveLength(2);
    expect((failures[0] as Error).message).toBe("database is locked");
  });
});

describe("the daemon", () => {
  const daemonSource = readFileSync(new URL("../daemon.ts", import.meta.url), "utf8");
  const startDaemonAt = daemonSource.indexOf("export async function startDaemon()");
  const shutdownAt = daemonSource.indexOf("async function shutdown(");

  it("starts the refresh once at boot, after the runtime state is ready and before it connects to NATS", () => {
    const body = daemonSource.slice(startDaemonAt);
    const callAt = body.indexOf("stopPlannerStatsRefresh = startPlannerStatsRefresh({");
    expect(startDaemonAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(-1);
    expect(daemonSource.split("startPlannerStatsRefresh({").length - 1).toBe(1);
    expect(body.indexOf("initializeRuntimeState()")).toBeGreaterThan(-1);
    expect(body.indexOf("initializeRuntimeState()")).toBeLessThan(callAt);
    expect(body.indexOf("await connectNats(")).toBeGreaterThan(callAt);
  });

  it("stops the refresh on shutdown", () => {
    expect(shutdownAt).toBeGreaterThan(-1);
    const shutdown = daemonSource.slice(shutdownAt, daemonSource.indexOf("\n}\n", shutdownAt));
    expect(shutdown).toContain("stopPlannerStatsRefresh?.();");
  });
});

describe("refresh under a concurrent writer", () => {
  function holdWriteLock(): { release: () => void } {
    const writer = new Database(getDb().filename);
    writer.exec("PRAGMA busy_timeout = 0");
    writer.exec("BEGIN IMMEDIATE");
    writer.exec("CREATE TABLE IF NOT EXISTS planner_stats_lock_probe (id INTEGER)");
    return {
      release: () => {
        writer.exec("COMMIT");
        writer.close();
      },
    };
  }

  /** A new index created after the last ANALYZE: it has no statistics, so `PRAGMA optimize` wants to write. */
  function freshIndexWithoutStats(name: string): void {
    getDb().exec("ANALYZE");
    getDb().exec(`CREATE INDEX IF NOT EXISTS ${name} ON session_events(event_group, timestamp)`);
  }

  // A fresh router connection: a read snapshot left open by an earlier test would make every write here SQLITE_BUSY_SNAPSHOT.
  beforeAll(() => {
    closeRouterDb();
  });

  it("skips at once instead of holding the loop, restores the connection's timeout, and refreshes once the writer is gone", () => {
    freshIndexWithoutStats("idx_planner_probe_a");
    const before = getDb().query("PRAGMA busy_timeout").get() as { timeout: number };
    const lock = holdWriteLock();
    try {
      const startedAt = performance.now();
      const result = tryRefreshPlannerStats(getDb());
      const blockedMs = performance.now() - startedAt;
      expect(result).toMatchObject({ skipped: "busy" });
      // The connection's regular wait is 5 s; this must not wait on it.
      expect(blockedMs).toBeLessThan(500);
    } finally {
      lock.release();
    }
    expect(getDb().query("PRAGMA busy_timeout").get()).toEqual(before);
    const after = tryRefreshPlannerStats(getDb());
    expect("skipped" in after).toBe(false);
    expect(getDb().query("SELECT stat FROM sqlite_stat1 WHERE idx = 'idx_planner_probe_a'").get()).toBeTruthy();
  });

  it("the daemon's timer tick reports the skip instead of waiting", () => {
    freshIndexWithoutStats("idx_planner_probe_b");
    let tick: (() => void) | null = null;
    const skipped: number[] = [];
    const refreshed: number[] = [];
    const stop = startPlannerStatsRefresh({
      getDb,
      onRefreshed: (refresh) => refreshed.push(refresh.ms),
      onSkipped: (skip) => skipped.push(skip.ms),
      setTimer: (fn) => {
        tick = fn;
        return {};
      },
    });
    expect(refreshed).toHaveLength(1);
    freshIndexWithoutStats("idx_planner_probe_c");
    const lock = holdWriteLock();
    try {
      const startedAt = performance.now();
      (tick as unknown as () => void)();
      expect(performance.now() - startedAt).toBeLessThan(500);
      expect(skipped).toHaveLength(1);
    } finally {
      lock.release();
      stop();
    }
  });
});
