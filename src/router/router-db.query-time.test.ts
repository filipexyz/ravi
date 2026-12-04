import { afterAll, describe, expect, it } from "bun:test";
import { normalizeSql, routerQueryTime } from "../db/query-time-window.js";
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
