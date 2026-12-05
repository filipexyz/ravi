import { afterAll, describe, expect, it, spyOn } from "bun:test";
import { normalizeSql, routerQueryTime } from "../db/query-time-window.js";
import { topSqlFields } from "../utils/event-loop-lag-log.js";
import { logger } from "../utils/logger.js";
import { closeRouterDb, getDb } from "./router-db.js";

afterAll(() => {
  closeRouterDb();
});

describe("router database statements", () => {
  it("land in the router window with their real call site when they are expensive", () => {
    routerQueryTime.reset();
    const slowSql =
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000000) SELECT count(*) AS c FROM n";
    getDb().prepare(slowSql).get();
    const entry = routerQueryTime.report(10).top.find((item) => item.sql === normalizeSql(slowSql));
    expect(entry?.calls).toBe(1);
    expect(entry?.totalMs).toBeGreaterThanOrEqual(50);
    expect(entry?.callers[0]?.at).toMatch(/^src\/router\/router-db\.query-time\.test\.ts:\d+$/);
  });

  it("count cheap statements without reading their stack", () => {
    routerQueryTime.reset();
    getDb().prepare("SELECT 1 AS one").get();
    getDb().prepare("SELECT 1 AS one").get();
    const entry = routerQueryTime.report(10).top.find((item) => item.sql === "SELECT ? AS one");
    expect(entry?.calls).toBe(2);
    expect(entry?.callers).toEqual([]);
  });
});
describe("slow statement lines", () => {
  it("keep the time, method and call site at warning and at error level (SQL text only below error)", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    const realNow = Date.now;
    try {
      for (const step of [400, 6_000]) {
        let reads = 0;
        const base = realNow();
        // Every clock read during the statement is `step` later than the one before: at least one step elapses.
        Date.now = () => base + step * reads++;
        getDb().prepare("SELECT 1 AS one WHERE 42 = 42").get();
        Date.now = realNow;
        const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
        const ms = Number(/ms=(\d+)/.exec(line)?.[1] ?? 0);
        expect(ms).toBeGreaterThanOrEqual(step);
        expect(line).toContain("method=get");
        expect(line).toMatch(/at=src\/router\/router-db\.query-time\.test\.ts:\d+/);
        if (ms >= 5_000) {
          expect(line).toContain("very slow db query");
          expect(line).not.toContain("AS one");
        } else {
          expect(line).toContain("sql=SELECT ? AS one WHERE ? = ?");
        }
      }
    } finally {
      Date.now = realNow;
      stderr.mockRestore();
    }
  });
});

describe("router statement timing", () => {
  it("marks the router window as recording once the database is open", () => {
    getDb();
    expect(routerQueryTime.report(1).recording).toBe(true);
  });
});

describe("a valid SQLite literal after a comment marker inside another string (Codex review of a9135ca9, B3)", () => {
  it("never reaches the warning line, the error line or the lag fields", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    const realNow = Date.now;
    try {
      routerQueryTime.reset();
      for (const step of [400, 6_000]) {
        let reads = 0;
        const base = realNow();
        Date.now = () => base + step * reads++;
        getDb().exec("SELECT 'a--b' AS x,\n'fixturecherry' AS y");
        Date.now = realNow;
        const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
        expect(line).toContain("slow db query");
        expect(line).not.toContain("fixturecherry");
      }
      const fields = topSqlFields(routerQueryTime.report(3));
      expect(JSON.stringify(fields)).not.toContain("fixturecherry");
      expect(JSON.stringify(fields)).toContain("SELECT ? AS x, ? AS y");
    } finally {
      Date.now = realNow;
      stderr.mockRestore();
    }
  });
});
