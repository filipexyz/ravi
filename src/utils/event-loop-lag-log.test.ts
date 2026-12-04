import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { QUERY_PACKAGE_ROOT, createQueryTimeWindow } from "../db/query-time-window.js";
import { startEventLoopLagMonitor, type EventLoopLagReport } from "./event-loop-lag.js";
import { daemonEventLoopLagOptions, eventLoopLagLogFields, formatTopSql } from "./event-loop-lag-log.js";
import { logger } from "./logger.js";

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
      attribution: () => ({ topSql: formatTopSql(window.report(3)) }),
    });
    now = 5_000;
    (armed as unknown as () => void)();
    logger.warn("Daemon event loop is running late", eventLoopLagLogFields(reports[0]!));

    const line = String(stderrSpy.mock.calls.at(-1)?.[0] ?? "");
    expect(line).toContain("maxLagMs=4000");
    expect(line).toContain("topSql=2.1 s in 5 s: 1.8 s x2 max 900 ms SELECT json_extract(payload_json, ?) AS origin");
    expect(line).toContain("from src/channels/slack/thread-parent-return.ts:7 1.8 s");
    expect(line).toContain(
      "| 300 ms x1 max 300 ms SELECT * FROM sessions ORDER BY updated_at DESC from src/router/sessions.ts:7 300 ms",
    );
    expect(line).not.toContain("attribution=");
  });

  it("says when the window had no database time", () => {
    expect(formatTopSql({ recording: true, windowMs: 10_000, totalMs: 0, top: [] })).toBe("0 ms in 10 s");
    expect(formatTopSql({ recording: false, windowMs: 10_000, totalMs: 0, top: [] })).toContain("not measured");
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
