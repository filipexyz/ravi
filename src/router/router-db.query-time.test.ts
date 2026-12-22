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

describe("a $ parameter next to a string holding the same text (security review of f68d5857, N1)", () => {
  it("never prints the literal after it, on the warning line, the error line or the lag fields", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    const realNow = Date.now;
    const cases: Array<[string, Record<string, number>]> = [
      ["SELECT $a$ AS p, 'q$a$' AS y, 'fixturecherry' AS w, 'c--' AS v", { $a$: 1 }],
      ["SELECT $$ AS p, 'b$$' AS y, 'fixturecherry' AS w, 'c--' AS v", { $$: 1 }],
      ["SELECT $x AS p, 'q$x$' AS y, 'fixturecherry' AS w, 'c/*' AS v", { $x: 1 }],
    ];
    try {
      routerQueryTime.reset();
      for (const [sql, params] of cases) {
        for (const step of [400, 6_000]) {
          let reads = 0;
          const base = realNow();
          Date.now = () => base + step * reads++;
          const row = getDb().prepare(sql).get(params) as { w: string };
          Date.now = realNow;
          // SQLite runs it: `$a$` and `$$` are parameters, not quotes.
          expect(row.w).toBe("fixturecherry");
          const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
          expect(line).toContain("slow db query");
          expect(line).not.toContain("fixturecherry");
        }
      }
      expect(normalizeSql(cases[0]![0])).toBe("SELECT $a$ AS p, ? AS y, ? AS w, ? AS v");
      const fields = topSqlFields(routerQueryTime.report(3));
      expect(JSON.stringify(fields)).not.toContain("fixturecherry");
    } finally {
      Date.now = realNow;
      stderr.mockRestore();
    }
  });
});

describe("call sites under valid names that look odd (Codex review of be47bc32, B2)", () => {
  it("are named on the warning and on the error line, by the real router and logger", async () => {
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { QUERY_PACKAGE_ROOT } = await import("../db/query-time-window.js");
    const base = join(QUERY_PACKAGE_ROOT, "src", "router", `.callsite-fixture-${process.pid}`);
    // a + U+0301 (combining acute, as macOS writes it), `..` inside a name, and a plain control.
    const dirs = ["normal", "área", "duas..partes"];
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    const realNow = Date.now;
    try {
      for (const dir of dirs) {
        mkdirSync(join(base, dir), { recursive: true });
        writeFileSync(
          join(base, dir, "lookup.ts"),
          // Not a tail call: JSC drops the frame of a function whose last act is the call.
          'import { getDb } from "../../router-db.js";\nexport function lookup() { getDb().exec("SELECT 1"); return 1; }\n',
        );
      }
      for (const dir of dirs) {
        const { lookup } = (await import(join(base, dir, "lookup.ts"))) as { lookup: () => void };
        const expected = `at=src/router/.callsite-fixture-${process.pid}/${dir}/lookup.ts:2`;
        for (const step of [400, 6_000]) {
          let reads = 0;
          const start = realNow();
          Date.now = () => start + step * reads++;
          lookup();
          Date.now = realNow;
          const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
          expect(line).toContain(step >= 5_000 ? "very slow db query" : "slow db query");
          expect(line.normalize("NFD")).toContain(expected.normalize("NFD"));
        }
      }
    } finally {
      Date.now = realNow;
      stderr.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("call sites past the cut and with invisible characters (Codex review of 7664a3d8, B2 and B5)", () => {
  it("keep file and line when the cut meets an emoji, and are left out at both levels with a tab or a zero-width space", async () => {
    const { mkdirSync, rmSync, writeFileSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { QUERY_PACKAGE_ROOT } = await import("../db/query-time-window.js");
    const fixture = `.callsite-cut-${process.pid}`;
    const base = join(QUERY_PACKAGE_ROOT, "src", "router", fixture);
    // From the first unit kept to the end, 598 units follow the emoji: a 600-unit cut (… + 599) would start on its
    // second half. `ab` has the same length in UTF-16 and is the control.
    const tail = ["a".repeat(200), "b".repeat(200), "c".repeat(184)].join("/");
    const cases: Array<{ dir: string; kept: boolean }> = [
      { dir: `\u{1F600}${tail}`, kept: true },
      { dir: `ab${tail}`, kept: true },
      { dir: "tab\there", kept: false },
      { dir: "zero​width", kept: false },
    ];
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    const realNow = Date.now;
    try {
      for (const { dir } of cases) {
        mkdirSync(join(base, dir), { recursive: true });
        writeFileSync(
          join(base, dir, "lookup.ts"),
          `import { getDb } from "${"../".repeat(dir.split("/").length + 1)}router-db.js";\nexport function lookup() { getDb().exec("SELECT 1"); return 1; }\n`,
        );
      }
      for (const { dir, kept } of cases) {
        const { lookup } = (await import(join(base, dir, "lookup.ts"))) as { lookup: () => void };
        expect(`src/router/${fixture}/${dir}/lookup.ts:2`.length).toBeGreaterThan(kept ? 600 : 0);
        for (const step of [400, 6_000]) {
          let reads = 0;
          const start = realNow();
          Date.now = () => start + step * reads++;
          lookup();
          Date.now = realNow;
          const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
          expect(line).toContain(step >= 5_000 ? "very slow db query" : "slow db query");
          if (kept) {
            expect(line).toMatch(/ at=….*\/lookup\.ts:2/);
            expect(line).not.toMatch(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/u);
          } else expect(line).not.toContain(" at=");
        }
      }
    } finally {
      Date.now = realNow;
      stderr.mockRestore();
      rmSync(base, { recursive: true, force: true });
    }
  });
});
