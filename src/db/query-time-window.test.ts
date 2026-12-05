import { describe, expect, it } from "bun:test";
import {
  QUERY_PACKAGE_ROOT,
  QUERY_WINDOW_MS,
  callSiteFromStack,
  createQueryTimeWindow,
  normalizeSql,
  UNSHOWN_SQL,
  SQL_INPUT_LIMIT,
  normalizeSqlCounted,
  sqlPastInputLimit,
} from "./query-time-window.js";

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
    expect(callSiteFromStack(stack, "/opt/ravi")).toBe("src/channels/slack/thread-parent-return.ts:300");
    expect(callSiteFromStack(undefined, "/opt/ravi")).toBeNull();
    expect(callSiteFromStack("Error\n    at x (/opt/ravi/src/router/router-db.ts:1:1)", "/opt/ravi")).toBeNull();
  });
});

describe("createQueryTimeWindow", () => {
  it("ranks statements by total time and keeps call sites only for expensive calls", () => {
    const now = 1_000;
    const window = createQueryTimeWindow(() => now);
    const stackAt = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:7:1)`;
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

describe("query time window, each bound and merge", () => {
  const at = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:3:1)`;

  it("returns at most `limit` statements", () => {
    const window = createQueryTimeWindow(() => 0);
    for (const table of ["a", "b", "c", "d"]) window.record(`SELECT * FROM ${table}`, 10);
    expect(window.report(3).top).toHaveLength(3);
  });

  it("keeps at most five call sites per statement, and keeps adding to the ones it has", () => {
    const window = createQueryTimeWindow(() => 0);
    for (let i = 0; i < 7; i += 1) window.record("SELECT * FROM t", 60, at(`src/c${i}.ts`));
    window.record("SELECT * FROM t", 60, at("src/c0.ts"));
    const callers = window.report(1).top[0]!.callers;
    expect(callers).toHaveLength(5);
    expect(callers[0]).toEqual({ at: "src/c0.ts:3", ms: 120 });
  });

  it("reads the call site from 50 ms on, the most expensive first, and names an unreadable one", () => {
    const window = createQueryTimeWindow(() => 0);
    window.record("SELECT * FROM t", 49, at("src/below.ts"));
    window.record("SELECT * FROM t", 50, at("src/cheap.ts"));
    window.record("SELECT * FROM t", 200, at("src/costly.ts"));
    window.record("SELECT * FROM t", 70, () => "Error\n    at native code");
    expect(window.report(1).top[0]!.callers).toEqual([
      { at: "src/costly.ts:3", ms: 200 },
      { at: "(unknown caller)", ms: 70 },
      { at: "src/cheap.ts:3", ms: 50 },
    ]);
  });

  it("skips its own frames when naming the caller", () => {
    expect(
      callSiteFromStack(
        "Error\n    at record (/opt/ravi/src/db/query-time-window.ts:99:1)\n    at tick (/opt/ravi/src/threads/wait.ts:4:2)",
        "/opt/ravi",
      ),
    ).toBe("src/threads/wait.ts:4");
  });

  it("adds up one statement across the previous and the current window and says how long it covers", () => {
    let now = 1_000;
    const window = createQueryTimeWindow(() => now);
    window.record("SELECT * FROM t", 100, at("src/a.ts"));
    now = 1_000 + QUERY_WINDOW_MS + 1;
    window.record("SELECT * FROM t", 50, at("src/a.ts"));
    now += 500;
    const report = window.report(5);
    expect(report.windowMs).toBe(QUERY_WINDOW_MS + 1_501);
    expect(report.top[0]).toMatchObject({ calls: 2, totalMs: 150, callers: [{ at: "src/a.ts:3", ms: 150 }] });
  });

  it("drops old windows when it is read, even with no statement since", () => {
    let now = 0;
    const window = createQueryTimeWindow(() => now);
    window.record("SELECT * FROM t", 100);
    now = 3 * QUERY_WINDOW_MS;
    expect(window.report(5).top).toEqual([]);
  });
});

describe("query time window, review of f0c1bd83 (N2-N4)", () => {
  const at = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:3:1)`;

  it("never covers more than the current and the previous minute", () => {
    let now = 0;
    const window = createQueryTimeWindow(() => now);
    window.record("SELECT old", 99);
    now = 119_000;
    window.record("SELECT recent", 11);
    now = 178_000;
    const report = window.report(5);
    expect(report.top.map((entry) => entry.sql)).toEqual(["SELECT recent"]);
    expect(report.windowMs).toBe(118_000);
  });

  it("keeps five call sites per statement after adding both windows up", () => {
    let now = 0;
    const window = createQueryTimeWindow(() => now);
    for (let i = 0; i < 5; i += 1) window.record("SELECT * FROM t", 51, at(`src/first${i}.ts`));
    now = QUERY_WINDOW_MS + 1;
    for (let i = 0; i < 5; i += 1) window.record("SELECT * FROM t", 52, at(`src/second${i}.ts`));
    expect(window.report(1).top[0]!.callers).toHaveLength(5);
  });

  it("makes one entry of every numeric literal form, and leaves identifiers alone", () => {
    for (const [a, b] of [
      ["SELECT 0x2a", "SELECT 0xff"],
      ["SELECT 1e10", "SELECT 2E-3"],
      ["SELECT .25", "SELECT .5"],
      ["SELECT 3.14", "SELECT 10"],
    ]) {
      expect(normalizeSql(a!)).toBe(normalizeSql(b!));
      expect(normalizeSql(a!)).toBe("SELECT ?");
    }
    expect(normalizeSql("SELECT t5.col_2, x1e5 FROM t5")).toBe("SELECT t5.col_2, x1e5 FROM t5");
  });
});

describe("call sites are this package's own files, wherever it is installed", () => {
  it("names the file under the installed package, which lives inside node_modules", () => {
    const root = "/Users/u/.bun/install/global/node_modules/ravi.bot";
    const stack = `Error\n    at a (${root}/src/router/router-db.ts:1221:1)\n    at b (${root}/src/threads/wait.ts:12:3)`;
    expect(callSiteFromStack(stack, root)).toBe("src/threads/wait.ts:12");
  });

  it("names the file of a checkout under a directory called src, not the first src/ in the path", () => {
    const root = "/home/u/src/ravi";
    const stack = `Error\n    at a (${root}/src/router/router-db.ts:1221:1)\n    at b (${root}/src/threads/wait.ts:12:3)`;
    expect(callSiteFromStack(stack, root)).toBe("src/threads/wait.ts:12");
  });

  it("skips dependencies and other packages", () => {
    const root = "/opt/ravi";
    const stack =
      "Error\n    at a (/opt/ravi/node_modules/zod/src/parse.ts:9:1)\n    at b (/opt/other/src/x.ts:1:1)\n    at c (/opt/ravi/src/threads/wait.ts:7:1)";
    expect(callSiteFromStack(stack, root)).toBe("src/threads/wait.ts:7");
  });

  it("says when statements are not timed instead of reporting no time", () => {
    const window = createQueryTimeWindow(() => 0);
    expect(window.report(3).recording).toBe(false);
    window.setRecording(true);
    expect(window.report(3).recording).toBe(true);
  });
});

describe("query time window, review of 859379e8", () => {
  const at = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:3:1)`;

  it("admits at most five call sites into a window, even an expensive sixth", () => {
    const window = createQueryTimeWindow(() => 0);
    for (let i = 0; i < 5; i += 1) window.record("SELECT * FROM t", 51, at(`src/first${i}.ts`));
    window.record("SELECT * FROM t", 500, at("src/sixth.ts"));
    const callers = window.report(1).top[0]!.callers.map((caller) => caller.at);
    expect(callers).toHaveLength(5);
    expect(callers).not.toContain("src/sixth.ts:3");
  });

  it("normalizes digit separators and fails closed on any quote it cannot place", () => {
    expect(normalizeSql("SELECT 1_024, 0x2_a")).toBe("SELECT ?, ?");
    expect(normalizeSql("SELECT * FROM t WHERE a = 'x' AND b = \"y\"")).toBe("SELECT * FROM t WHERE a = ? AND b = ?");
    expect(normalizeSql("SELECT 'never closes")).toBe(UNSHOWN_SQL);
    expect(normalizeSql("SELECT 1 -- it's here\nFROM t")).toBe("SELECT ? FROM t");
    expect(normalizeSql("SELECT 1 /* it's here */ FROM t /* and 'here")).toBe(UNSHOWN_SQL);
    // A quoted name may be an alias carrying a value: it becomes ? like a literal.
    expect(normalizeSql("SELECT `a'b` FROM secret_table")).toBe("SELECT ? FROM secret_table");
    expect(normalizeSql("SELECT 1 AS `fixture_alias`, 2 AS [other alias] FROM t")).toBe("SELECT ? AS ?, ? AS ? FROM t");
    expect(normalizeSql("SELECT \"a\" || 'b'")).not.toMatch(/['"]/);
    expect(UNSHOWN_SQL).toBe("(statement not shown)");
  });
});

describe("call sites that climb out of the package", () => {
  it("are skipped", () => {
    const stack =
      "Error\n    at a (/opt/ravi/src/../../etc/passwd.ts:1:1)\n    at b (/opt/ravi/src/threads/wait.ts:7:1)";
    expect(callSiteFromStack(stack, "/opt/ravi")).toBe("src/threads/wait.ts:7");
  });
});

describe("escaped quotes inside a string", () => {
  it("are part of the string, so it is one literal", () => {
    expect(normalizeSql("SELECT 'it''s' FROM t")).toBe("SELECT ? FROM t");
    expect(normalizeSql('SELECT "a""b" FROM t')).toBe("SELECT ? FROM t");
  });
});

describe("call sites with spaces and odd function names", () => {
  it("reads a path with spaces and a function named (anonymous)", () => {
    const stack =
      "Error\n    at a (/opt/ravi/src/router/router-db.ts:1:1)\n    at async (anonymous) (/opt/ravi/src/dir with space/x.ts:7:2)";
    expect(callSiteFromStack(stack, "/opt/ravi")).toBe("src/dir with space/x.ts:7");
    expect(callSiteFromStack("Error\n    at /opt/ravi/src/top level.ts:4:1", "/opt/ravi")).toBe("src/top level.ts:4");
  });
});

describe("call sites under any valid directory name (Codex review of f68d5857, B2)", () => {
  it("names files under accented names, parentheses, the installed package and a ~/src checkout", () => {
    const frames = (root: string, path: string) =>
      `Error\n    at a (${root}/src/router/router-db.ts:1:1)\n    at async (anonymous) (${root}/${path}:7:2)`;
    expect(callSiteFromStack(frames("/opt/ravi", "src/review-probe/área de dados/lookup.ts"), "/opt/ravi")).toBe(
      "src/review-probe/área de dados/lookup.ts:7",
    );
    expect(callSiteFromStack(frames("/opt/ravi", "src/review-probe/dir (legacy)/lookup.ts"), "/opt/ravi")).toBe(
      "src/review-probe/dir (legacy)/lookup.ts:7",
    );
    const installed = "/Users/u/.bun/install/global/node_modules/ravi.bot";
    expect(callSiteFromStack(frames(installed, "src/threads/wait.ts"), installed)).toBe("src/threads/wait.ts:7");
    expect(callSiteFromStack(frames("/home/u/src/ravi", "src/threads/wait.ts"), "/home/u/src/ravi")).toBe(
      "src/threads/wait.ts:7",
    );
  });
});

describe("normalizeSql always ends (Codex review of be47bc32, B4: counted work, not a clock)", () => {
  it("takes at most one turn per unit plus one per token, and gives the expected text, for every hostile shape", () => {
    const n = 20_000;
    const cases: Array<[string, string]> = [
      ["'".repeat(n + 1), UNSHOWN_SQL],
      ["'".repeat(n), "?"],
      ["''".repeat(n / 2), "?"],
      ['"'.repeat(n + 1), UNSHOWN_SQL],
      ["`".repeat(n + 1), UNSHOWN_SQL],
      ["[".repeat(n), UNSHOWN_SQL],
      ["$".repeat(n), `${"$".repeat(160)}…`],
      ["-".repeat(n), ""],
      ["/*".repeat(n / 2), UNSHOWN_SQL],
      ["/**/".repeat(n / 4), ""],
      ["'x".repeat(n / 2), `${"?x".repeat(80)}…`],
      [`'x${"'x".repeat(n / 2)}`, UNSHOWN_SQL],
      [
        `SELECT ${"'a''b',".repeat(Math.floor(n / 7))} 1`,
        `${`SELECT ${"?,".repeat(Math.floor(n / 7))}`.slice(0, 160)}…`,
      ],
      [`SELECT 1 ${"-- c\n".repeat(n / 5)}`, "SELECT ?"],
    ];
    for (const [sql, expected] of cases) {
      const { sql: out, steps } = normalizeSqlCounted(sql);
      expect(out).toBe(expected);
      expect(steps).toBeLessThanOrEqual(sql.length + 1);
    }
    // A plain statement takes one turn per unit outside its literals.
    expect(normalizeSqlCounted("SELECT 'abc' FROM t").steps).toBe("SELECT ' FROM t".length + "abc'".length);
  });
});

describe("the input limit is in UTF-8 bytes (Codex review of be47bc32, B1)", () => {
  // `SELECT 1 /*<pad>*/`: the comment is dropped, so a statement the tokenizer reads prints as `SELECT ?`.
  const statement = (bytes: number, unit: string) => {
    const fixed = "SELECT 1 /**/";
    const unitBytes = Buffer.byteLength(unit, "utf8");
    const padBytes = bytes - fixed.length;
    const pad = unit.repeat(Math.floor(padBytes / unitBytes)) + "a".repeat(padBytes % unitBytes);
    const sql = `SELECT 1 /*${pad}*/`;
    expect(Buffer.byteLength(sql, "utf8")).toBe(bytes);
    return sql;
  };

  for (const unit of ["a", "é", "€", "😀"]) {
    it(`reads ${SQL_INPUT_LIMIT} bytes and withholds ${SQL_INPUT_LIMIT + 1}, padded with ${unit}`, () => {
      expect(SQL_INPUT_LIMIT).toBe(65_536);
      expect(sqlPastInputLimit(statement(65_536, unit))).toBe(false);
      expect(normalizeSql(statement(65_536, unit))).toBe("SELECT ?");
      expect(sqlPastInputLimit(statement(65_537, unit))).toBe(true);
      expect(normalizeSql(statement(65_537, unit))).toBe(UNSHOWN_SQL);
    });
  }
});
