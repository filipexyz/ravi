import { afterAll, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "../router/router-db.js";
import { refreshPlannerStats, startPlannerStatsRefresh } from "./planner-stats.js";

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

afterAll(() => {
  closeRouterDb();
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
  });
});

describe("startPlannerStatsRefresh", () => {
  it("refreshes at once and on every tick, and stops", () => {
    const refreshed: number[] = [];
    let tick: (() => void) | null = null;
    let cleared = false;
    const stop = startPlannerStatsRefresh({
      getDb,
      onRefreshed: (refresh) => refreshed.push(refresh.ms),
      setTimer: (fn) => {
        tick = fn;
        return {};
      },
      clearTimer: () => {
        cleared = true;
      },
    });
    expect(refreshed).toHaveLength(1);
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
