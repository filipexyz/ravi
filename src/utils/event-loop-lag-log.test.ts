import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { QUERY_PACKAGE_ROOT, createQueryTimeWindow, normalizeSql, routerQueryTime } from "../db/query-time-window.js";
import { startEventLoopLagMonitor, type EventLoopLagReport } from "./event-loop-lag.js";
import {
  TOP_SQL_FIELD_LIMIT,
  daemonEventLoopLagOptions,
  eventLoopLagLogFields,
  topSqlFields,
} from "./event-loop-lag-log.js";
import { CALL_SITE_LOG_LIMIT, TOP_SQL_OMITTED_AT_ERROR, callSiteForLog, logger } from "./logger.js";

describe("the daemon's lag line, through the real logger", () => {
  let stderrSpy: ReturnType<typeof spyOn>;

  beforeEach(() => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });

  afterEach(() => {
    stderrSpy.mockRestore();
  });

  it("carries every statement's time and call site, not an object cut at 80 characters", () => {
    let clock = 0;
    const window = createQueryTimeWindow(() => clock);
    window.setRecording(true);
    const stack = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:7:1)`;
    const lookup =
      "SELECT json_extract(payload_json, '$.turn_provenance.origin') AS origin FROM session_events WHERE turn_id = 't1' AND event_type = 'adapter.request' ORDER BY seq ASC, id ASC LIMIT 1";
    window.record(lookup, 900, stack("src/channels/slack/thread-parent-return.ts"));
    window.record(lookup, 900, stack("src/channels/slack/thread-parent-return.ts"));
    window.record("SELECT * FROM sessions ORDER BY updated_at DESC", 300, stack("src/router/sessions.ts"));
    clock = 5_000;

    const reports: EventLoopLagReport[] = [];
    let armed: (() => void) | null = null;
    let now = 0;
    startEventLoopLagMonitor({
      now: () => now,
      cpuUsage: () => ({ user: 0, system: 0 }),
      setTimer: (fn) => {
        armed = fn;
        return {};
      },
      report: (report) => reports.push(report),
      attribution: () => topSqlFields(window.report(3)),
    });
    now = 5_000;
    (armed as unknown as () => void)();
    logger.warn("Daemon event loop is running late", eventLoopLagLogFields(reports[0]!));

    const line = String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(line).toContain("maxLagMs=4000");
    expect(line).toContain("topSql=2.1 s in 5 s");
    expect(line).toContain("topSql1=1.8 s x2 max 900 ms SELECT json_extract(payload_json, ?) AS origin");
    expect(line).toContain("from src/channels/slack/thread-parent-return.ts:7 1.8 s");
    expect(line).toContain(
      "topSql2=300 ms x1 max 300 ms SELECT * FROM sessions ORDER BY updated_at DESC from src/router/sessions.ts:7 300 ms",
    );
    expect(line).not.toContain("attribution=");
  });

  it("says when the window had no database time", () => {
    expect(topSqlFields({ recording: true, windowMs: 10_000, totalMs: 0, top: [] })).toEqual({
      topSql: "0 ms in 10 s",
    });
    expect(topSqlFields({ recording: false, windowMs: 10_000, totalMs: 0, top: [] }).topSql).toContain("not measured");
  });
});

describe("slow-query fields on every level", () => {
  let stderrSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    logger.setLevel("info");
    stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });
  afterEach(() => {
    stderrSpy.mockRestore();
  });

  const fields = {
    ms: 6100,
    method: "get",
    sql: "SELECT * FROM session_events WHERE turn_id = ?",
    at: "src/threads/wait.ts:12",
  };

  it("prints time, method and call site at info, warn and error, and the SQL text below error level", () => {
    for (const level of ["info", "warn", "error"] as const) {
      logger[level]("very slow db query (possible lock contention)", fields);
      const line = String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");
      expect(line).toContain("ms=6100");
      expect(line).toContain("method=get");
      expect(line).toContain("at=src/threads/wait.ts:12");
      if (level === "error") expect(line).not.toContain("session_events");
      else expect(line).toContain("sql=SELECT * FROM session_events WHERE turn_id = ?");
    }
  });

  it("at error level, drops a call site or method that is not the instrumentation's own shape", () => {
    logger.error("very slow db query (possible lock contention)", { ...fields, at: "/etc/passwd", method: "drop" });
    const line = String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(line).toContain("ms=6100");
    expect(line).not.toContain("passwd");
    expect(line).not.toContain("method=drop");
  });
});

describe("the assembly the daemon runs", () => {
  let stderrSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });
  afterEach(() => {
    stderrSpy.mockRestore();
  });

  it("logs a late loop with the top three statements, flat, through the real logger", () => {
    const window = createQueryTimeWindow(() => 0);
    window.setRecording(true);
    const at = (file: string) => () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:5:1)`;
    window.record("SELECT * FROM a", 900, at("src/a.ts"));
    window.record("SELECT * FROM b", 700, at("src/b.ts"));
    window.record("SELECT * FROM c", 500, at("src/c.ts"));
    window.record("SELECT * FROM d", 300, at("src/d.ts"));
    let armed: (() => void) | null = null;
    let now = 0;
    startEventLoopLagMonitor({
      ...daemonEventLoopLagOptions(logger.child("daemon"), window),
      now: () => now,
      cpuUsage: () => ({ user: 0, system: 0 }),
      setTimer: (fn) => {
        armed = fn;
        return {};
      },
    });
    now = 4_000;
    (armed as unknown as () => void)();
    const line = String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(line).toContain("[ravi:daemon] Daemon event loop is running late");
    expect(line).toContain("SELECT * FROM a from src/a.ts:5 900 ms");
    expect(line).toContain("SELECT * FROM c from src/c.ts:5 500 ms");
    expect(line).not.toContain("SELECT * FROM d");
    expect(line).not.toContain("attribution=");
  });

  it("is what daemon.ts starts the monitor with", () => {
    const source = readFileSync(new URL("../daemon.ts", import.meta.url), "utf8");
    expect(source).toContain("startEventLoopLagMonitor(daemonEventLoopLagOptions(log))");
    expect(source.split("startEventLoopLagMonitor(").length - 1).toBe(1);
  });
});

describe("long reports and literal values, through the real logger", () => {
  let stderrSpy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    stderrSpy = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
  });
  afterEach(() => {
    stderrSpy.mockRestore();
  });

  const lastLine = () => String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");

  it("keeps three statements with five long call sites each, never dropping the report as oversize", () => {
    const window = createQueryTimeWindow(() => 0);
    window.setRecording(true);
    const deep = "channels/slack/real-sqlite-call-sites/a-rather-long-directory-name/another-level";
    for (const table of ["alpha", "beta", "gamma"]) {
      for (let i = 0; i < 5; i += 1) {
        const file = `src/${deep}/lookup-${table}-${i}.ts`;
        window.record(
          `SELECT * FROM ${table} WHERE id = ${i}`,
          60,
          () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:3:1)`,
        );
      }
    }
    logger.child("daemon").warn("lag", topSqlFields(window.report(3)));
    const line = lastLine();
    expect(line).not.toContain("[redacted:oversize]");
    for (const [index, table] of ["alpha", "beta", "gamma"].entries()) {
      expect(line).toContain(`topSql${index + 1}=300 ms x5 max 60 ms SELECT * FROM ${table} WHERE id = ?`);
      expect(line).toContain(`lookup-${table}-4.ts:3 60 ms`);
    }
  });

  it("cuts a field over the limit at a declared, fixed point instead of losing it", () => {
    const sql = `SELECT ${"column_name, ".repeat(200)}x FROM t`;
    const fields = topSqlFields({
      recording: true,
      windowMs: 60_000,
      totalMs: 1,
      top: [{ sql, calls: 1, totalMs: 1, maxMs: 1, callers: [] }],
    });
    expect(fields.topSql1!.length).toBe(TOP_SQL_FIELD_LIMIT);
    expect(fields.topSql1!.endsWith(`…(cut at ${TOP_SQL_FIELD_LIMIT} chars)`)).toBe(true);
    logger.warn("lag", fields);
    expect(lastLine()).toContain(`…(cut at ${TOP_SQL_FIELD_LIMIT} chars)`);
  });

  it("never prints a literal value, at info, warn and error and in the lag line", () => {
    const statements = [
      "SELECT * FROM t WHERE a = 'SECRET_SINGLE' AND b = \"SECRET_DOUBLE\"",
      "SELECT 'SECRET_UNCLOSED FROM t",
      "SELECT 1 -- SECRET_LINE_COMMENT 'q'\nFROM t /* SECRET_BLOCK */ WHERE c = x'5345435245' AND d = 1_024",
      "SELECT * FROM t /* SECRET_UNCLOSED_COMMENT",
    ];
    const window = createQueryTimeWindow(() => 0);
    window.setRecording(true);
    for (const sql of statements) {
      window.record(sql, 70, () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/src/threads/wait.ts:3:1)`);
      for (const level of ["info", "warn", "error"] as const) {
        logger[level]("slow db query", { ms: 70, method: "get", sql: normalizeSql(sql), at: "src/threads/wait.ts:3" });
        expect(lastLine()).not.toContain("SECRET");
        expect(lastLine()).not.toContain("5345435245");
      }
    }
    logger.warn("lag", topSqlFields(window.report(3)));
    expect(lastLine()).not.toContain("SECRET");
    expect(lastLine()).toContain("topSql1=");
  });
});

describe("a long call site on the slow-query line", () => {
  it("prints whole at info, warn and error, file and line included", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const at = "src/channels/slack/real-sqlite-call-sites/a-rather-long-directory-name/another-level/lookup-4.ts:3";
      for (const level of ["info", "warn", "error"] as const) {
        logger[level]("slow db query", { ms: 700, method: "get", sql: "SELECT ?", at });
        expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).toContain(`at=${at}`);
      }
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("comment markers inside strings, through the real logger (security review of a9135ca9, N1)", () => {
  it("never prints a literal next to a -- or /* that sits inside another string", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const statements = [
        "SELECT '--', 'b'\n, 'SECRET_A'",
        "SELECT '--x' AS a, col FROM t WHERE k = 'q'\nAND v = 'SECRET_B'",
        "SELECT [a'b] FROM t WHERE c = 'SECRET_D'",
        "SELECT \"x -- y\", 'SECRET_E'",
        "SELECT '/* not a comment', 'SECRET_F'",
        "SELECT 'it''s', 'SECRET_G'",
        "SELECT 'line1\nline2', 'SECRET_H'",
        "SELECT 1 /* never closes 'SECRET_I'",
        "SELECT $a$ AS p, 'q$a$' AS y, 'SECRET_J' AS w, 'c--' AS v",
        "SELECT $$ AS p, 'b$$' AS y, 'SECRET_K' AS w, 'c--' AS v",
        "SELECT $x AS p, 'q$x$' AS y, 'SECRET_L' AS w, '/*' AS v",
        `SELECT ${"a, ".repeat(13_000)} 'SECRET_BIG' FROM t`,
      ];
      const window = createQueryTimeWindow(() => 0);
      window.setRecording(true);
      for (const sql of statements) {
        window.record(sql, 70, () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/src/threads/wait.ts:3:1)`);
        for (const level of ["info", "warn", "error"] as const) {
          logger[level]("slow db query", {
            ms: 70,
            method: "get",
            sql: normalizeSql(sql),
            at: "src/threads/wait.ts:3",
          });
          expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).not.toContain("SECRET");
        }
      }
      logger.warn("lag", topSqlFields(window.report(3)));
      expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).not.toContain("SECRET");
    } finally {
      stderr.mockRestore();
    }
  });

  it("drops a call site that climbs out of the package", () => {
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      logger.error("slow db query", { ms: 6000, method: "get", at: "src/../../etc/passwd.ts:1" });
      expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).not.toContain("passwd");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("long call sites at error level (Codex review of a9135ca9, B2)", () => {
  it("print whole up to the limit and with a declared cut past it, never dropped", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const deep = `src/${"a-valid-directory-name/".repeat(19)}lookup.ts:3`;
      expect(deep.length).toBeGreaterThan(400);
      expect(deep.length).toBeLessThanOrEqual(CALL_SITE_LOG_LIMIT);
      logger.error("very slow db query", { ms: 6000, method: "get", at: deep });
      expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).toContain(`at=${deep}`);
      const deeper = `src/${"a-valid-directory-name/".repeat(40)}lookup.ts:3`;
      logger.error("very slow db query", { ms: 6000, method: "get", at: callSiteForLog(deeper) });
      const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
      expect(line).toContain("at=…");
      expect(line).toContain("lookup.ts:3");
      expect(callSiteForLog(deeper)?.length).toBe(CALL_SITE_LOG_LIMIT);
      logger.error("very slow db query", { ms: 6000, method: "get", at: "src/dir with space/x.ts:9" });
      expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).toContain("at=src/dir with space/x.ts:9");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("the largest report, through the real logger (correctness review of a9135ca9: per value or per line?)", () => {
  it("prints every field whole at info and warn even when the line passes 2,048; error keeps only its typed fields", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const window = createQueryTimeWindow(() => 0);
      window.setRecording(true);
      const deep = `${"a-rather-long-directory-name/".repeat(14)}`;
      for (const table of ["alpha", "beta", "gamma"]) {
        for (let i = 0; i < 5; i += 1) {
          const file = `src/${deep}lookup-${table}-${i}.ts`;
          window.record(
            `SELECT x FROM ${table} WHERE ${"col = 1 AND ".repeat(30)}y = 2`,
            60,
            () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/${file}:3:1)`,
          );
        }
      }
      const fields = topSqlFields(window.report(3));
      for (const key of ["topSql1", "topSql2", "topSql3"]) expect(fields[key]!.length).toBe(TOP_SQL_FIELD_LIMIT);
      const at = callSiteForLog(`src/${"a-valid-directory-name/".repeat(40)}lookup.ts:3`);
      for (const level of ["info", "warn"] as const) {
        logger[level]("Daemon event loop is running late", { maxLagMs: 4000, ...fields, at });
        const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
        expect(line.length).toBeGreaterThan(3 * TOP_SQL_FIELD_LIMIT);
        expect(line).not.toContain("[redacted:oversize]");
        for (const key of ["topSql1", "topSql2", "topSql3"]) expect(line).toContain(`${key}=${fields[key]}`);
        expect(line).toContain(`at=${at}`);
      }
      logger.error("Daemon event loop is running late", { maxLagMs: 4000, ...fields, at });
      const errorLine = String(stderr.mock.calls.at(-1)?.[0] ?? "");
      expect(errorLine).not.toContain("[redacted:oversize]");
      expect(errorLine).toContain(`at=${at}`);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("the daemon's default window", () => {
  it("is the router's: a router statement shows up in the daemon's lag fields", () => {
    routerQueryTime.reset();
    routerQueryTime.setRecording(true);
    routerQueryTime.record("SELECT * FROM daemon_default_probe", 80);
    const fields = daemonEventLoopLagOptions({ warn: () => {} }).attribution!();
    expect(JSON.stringify(fields)).toContain("SELECT * FROM daemon_default_probe");
    routerQueryTime.reset();
  });
});

describe("error level (Codex review of f68d5857)", () => {
  it("keeps accented and parenthesized call sites, and says the statements were left out of a lag line", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      for (const at of ["src/review-probe/área de dados/lookup.ts:1", "src/review-probe/dir (legacy)/lookup.ts:1"]) {
        logger.error("very slow db query", { ms: 6000, method: "exec", at });
        expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).toContain(`at=${at}`);
      }
      const window = createQueryTimeWindow(() => 0);
      window.setRecording(true);
      window.record("SELECT * FROM t", 900, () => `Error\n    at f (${QUERY_PACKAGE_ROOT}/src/a.ts:5:1)`);
      let armed: (() => void) | null = null;
      let now = 0;
      const reports: EventLoopLagReport[] = [];
      startEventLoopLagMonitor({
        ...daemonEventLoopLagOptions({ warn: () => {} }, window),
        report: (report) => reports.push(report),
        now: () => now,
        cpuUsage: () => ({ user: 0, system: 0 }),
        setTimer: (fn) => {
          armed = fn;
          return {};
        },
      });
      now = 5_000;
      (armed as unknown as () => void)();
      logger.error("Daemon event loop is running late", eventLoopLagLogFields(reports[0]!));
      const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
      expect(line).toContain("maxLagMs=4000");
      expect(line).toContain(`topSql=${TOP_SQL_OMITTED_AT_ERROR}`);
      expect(line).not.toContain("SELECT");
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("credential-shaped text in a call site (security review of f68d5857, N2)", () => {
  it("is redacted at info, warn and error level", () => {
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      const token = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789AB"}`;
      const anthropic = `sk-ant-${"api03-"}${"A".repeat(40)}`;
      for (const at of [`src/token ${token} x.ts:1`, `…anything goes here ${anthropic} x.ts:9`]) {
        for (const level of ["info", "warn", "error"] as const) {
          logger[level]("slow db query", { ms: 6000, method: "get", at });
          const line = String(stderr.mock.calls.at(-1)?.[0] ?? "");
          expect(line).toContain("at=");
          expect(line).not.toContain(token);
          expect(line).not.toContain(anthropic);
        }
      }
    } finally {
      stderr.mockRestore();
    }
  });
});

describe("what a call site may hold, one check for every level (reviews of 7664a3d8, N1 and N2)", () => {
  const kept = ["src/a/área.ts:1", "src/duas..partes/x.ts:2", "src/dir (legacy)/x y.ts:3", "…/tail/x.ts:4"];
  const dropped = [
    "src/a/tab\there.ts:1", // control
    "src/a/bell\u0007.ts:1", // control
    "src/a/zero​width.ts:1", // format
    "src/a/bom﻿.ts:1", // format
    "src/a/half\ud83d.ts:1", // lone surrogate
    "src/a/line sep.ts:1", // line separator
    "src/./x.ts:1", // `.` segment
    "src/a/../x.ts:1", // `..` segment
  ];

  it("keeps the valid ones and drops each class of invalid one, on the warning and the error line", () => {
    for (const at of kept) expect(callSiteForLog(at)).toBe(at);
    for (const at of dropped) expect(callSiteForLog(at)).toBeUndefined();
    logger.setLevel("info");
    logger.setTerminalStream("stderr");
    const stderr = spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      for (const at of dropped) {
        logger.error("slow db query", { ms: 6000, method: "get", at });
        expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).not.toContain(" at=");
      }
      for (const at of kept) {
        logger.error("slow db query", { ms: 6000, method: "get", at });
        expect(String(stderr.mock.calls.at(-1)?.[0] ?? "")).toContain(`at=${at}`);
      }
    } finally {
      stderr.mockRestore();
    }
  });
});
