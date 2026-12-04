import { afterAll, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "../router/router-db.js";
import {
  QUERY_WINDOW_MS,
  callSiteFromStack,
  createQueryTimeWindow,
  normalizeSql,
  routerQueryTime,
} from "./query-time-window.js";

afterAll(() => {
  closeRouterDb();
});

describe("normalizeSql", () => {
  it("makes one entry of the same statement with other values and spacing", () => {
    expect(normalizeSql("SELECT * FROM t WHERE a = 'x''y'  AND b = 42\n LIMIT 10")).toBe(
      "SELECT * FROM t WHERE a = ? AND b = ? LIMIT ?",
    );
    expect(normalizeSql(`SELECT ${"c, ".repeat(100)} FROM t`).length).toBeLessThanOrEqual(161);
  });
});

describe("callSiteFromStack", () => {
  it("skips the database layer and dependencies and returns the application frame", () => {
    const stack = [
      "Error",
      "    at reportSlowQuery (/opt/ravi/src/router/router-db.ts:1221:17)",
      "    at <anonymous> (/opt/ravi/node_modules/pkg/src/wrap.ts:10:2)",
      "    at readThreadTurnOrigin (/opt/ravi/src/channels/slack/thread-parent-return.ts:300:5)",
      "    at tick (/opt/ravi/src/threads/wait.ts:12:1)",
    ].join("\n");
    expect(callSiteFromStack(stack)).toBe("src/channels/slack/thread-parent-return.ts:300");
    expect(callSiteFromStack(undefined)).toBeNull();
    expect(callSiteFromStack("Error\n    at x (/opt/ravi/src/router/router-db.ts:1:1)")).toBeNull();
  });
});

describe("createQueryTimeWindow", () => {
  it("ranks statements by total time and keeps call sites only for expensive calls", () => {
    const now = 1_000;
    const window = createQueryTimeWindow(() => now);
    const stackAt = (file: string) => () => `Error\n    at f (/opt/ravi/${file}:7:1)`;
    window.record("SELECT 1 FROM a WHERE id = 1", 10, stackAt("src/cheap.ts"));
    window.record("SELECT 1 FROM a WHERE id = 2", 10, stackAt("src/cheap.ts"));
    window.record("SELECT * FROM b", 300, stackAt("src/hot.ts"));
    window.record("SELECT * FROM b", 200, stackAt("src/other.ts"));

    const report = window.report(5);

    expect(report.totalMs).toBe(520);
    expect(report.top[0]).toEqual({
      sql: "SELECT * FROM b",
      calls: 2,
      totalMs: 500,
      maxMs: 300,
      callers: [
        { at: "src/hot.ts:7", ms: 300 },
        { at: "src/other.ts:7", ms: 200 },
      ],
    });
    expect(report.top[1]).toMatchObject({ sql: "SELECT ? FROM a WHERE id = ?", calls: 2, totalMs: 20, callers: [] });
  });

  it("reports the previous window with the current one and drops anything older", () => {
    let now = 0;
    const window = createQueryTimeWindow(() => now);
    window.record("SELECT old", 100);
    now = QUERY_WINDOW_MS + 1;
    window.record("SELECT recent", 50);
    expect(window.report(5).top.map((entry) => entry.sql)).toEqual(["SELECT old", "SELECT recent"]);
    now = 3 * QUERY_WINDOW_MS + 5;
    window.record("SELECT now", 5);
    expect(window.report(5).top.map((entry) => entry.sql)).toEqual(["SELECT now"]);
  });

  it("stays bounded: statements past the limit are counted together", () => {
    const window = createQueryTimeWindow(() => 0);
    for (let i = 0; i < 400; i += 1) window.record(`SELECT * FROM t${i}x`, 1);
    const report = window.report(1_000);
    expect(report.top.length).toBe(301);
    expect(report.top.find((entry) => entry.sql === "(other statements)")?.calls).toBe(100);
  });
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
    expect(entry?.callers[0]?.at).toMatch(/^src\/db\/query-time-window\.test\.ts:\d+$/);
  });
});
