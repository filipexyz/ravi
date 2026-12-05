import { beforeEach, describe, expect, it } from "bun:test";
import {
  oldestInFlightWork,
  resetInFlightWorkForTests,
  startEventLoopLagMonitor,
  trackInFlightWork,
  type EventLoopLagReport,
} from "./event-loop-lag.js";

/** A fake clock and timer: `advance(ms)` moves time; `fire()` runs the armed tick at the current time. */
function fakeLoop() {
  let clock = 0;
  let cpuMicros = 0;
  let armed: (() => void) | null = null;
  return {
    now: () => clock,
    cpuUsage: () => ({ user: cpuMicros, system: 0 }),
    setTimer: (fn: () => void) => {
      armed = fn;
      return {};
    },
    clearTimer: () => {
      armed = null;
    },
    /** The loop was busy for `busyMs` beyond the interval, burning `cpuMs` of CPU, then the timer fires. */
    tick(intervalMs: number, busyMs: number, cpuMs = 0) {
      clock += intervalMs + busyMs;
      cpuMicros += cpuMs * 1000;
      const fn = armed;
      armed = null;
      fn?.();
    },
    get armed() {
      return armed !== null;
    },
  };
}

beforeEach(() => resetInFlightWorkForTests());

describe("daemon event-loop lag", () => {
  it("stays quiet while the loop keeps its schedule", () => {
    const loop = fakeLoop();
    const reports: EventLoopLagReport[] = [];
    startEventLoopLagMonitor({ ...loop, intervalMs: 1_000, thresholdMs: 500, report: (r) => reports.push(r) });
    for (let i = 0; i < 20; i++) loop.tick(1_000, 100);
    expect(reports).toEqual([]);
  });

  it("reports a late loop with its CPU share and the oldest work still in flight", () => {
    const loop = fakeLoop();
    const reports: EventLoopLagReport[] = [];
    startEventLoopLagMonitor({ ...loop, intervalMs: 1_000, thresholdMs: 500, report: (r) => reports.push(r) });
    const releaseSend = trackInFlightWork("gateway:sessions thread-send", loop.now);
    loop.tick(1_000, 0);
    const releaseThreads = trackInFlightWork("gateway:sessions threads", loop.now);
    // The loop ran 4 s late; since the monitor started, 4.5 s of CPU over 6 s of wall time.
    loop.tick(1_000, 4_000, 4_500);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.maxLagMs).toBe(4_000);
    expect(reports[0]!.lateTicks).toBe(1);
    expect(reports[0]!.cpuShare).toBe(0.75);
    expect(reports[0]!.inFlightCount).toBe(2);
    expect(reports[0]!.oldestInFlight.map((work) => work.label)).toEqual([
      "gateway:sessions thread-send",
      "gateway:sessions threads",
    ]);
    expect(reports[0]!.oldestInFlight[0]!.elapsedMs).toBe(6_000);
    releaseSend();
    releaseThreads();
    expect(oldestInFlightWork(5)).toEqual([]);
  });

  it("rate-limits the log and carries the worst lag and the count of late ticks to the next line", () => {
    const loop = fakeLoop();
    const reports: EventLoopLagReport[] = [];
    startEventLoopLagMonitor({
      ...loop,
      intervalMs: 1_000,
      thresholdMs: 500,
      reportEveryMs: 10_000,
      report: (r) => reports.push(r),
    });
    loop.tick(1_000, 10_000); // first report
    loop.tick(1_000, 900);
    loop.tick(1_000, 2_500);
    loop.tick(1_000, 700); // still inside the 10 s window: held
    expect(reports).toHaveLength(1);
    loop.tick(1_000, 6_000); // window passed: one line for the four late ticks
    expect(reports).toHaveLength(2);
    expect(reports[1]!.lateTicks).toBe(4);
    expect(reports[1]!.maxLagMs).toBe(6_000);
  });

  it("stops re-arming once stopped", () => {
    const loop = fakeLoop();
    const stop = startEventLoopLagMonitor({ ...loop, report: () => {} });
    expect(loop.armed).toBe(true);
    stop();
    expect(loop.armed).toBe(false);
  });
});

describe("daemon event-loop lag attribution", () => {
  it("carries what the caller names about the window, read only when a report is due", () => {
    const loop = fakeLoop();
    const reports: EventLoopLagReport[] = [];
    let reads = 0;
    startEventLoopLagMonitor({
      ...loop,
      intervalMs: 1_000,
      thresholdMs: 500,
      report: (r) => reports.push(r),
      attribution: () => {
        reads += 1;
        return { topSql: [{ sql: "SELECT * FROM session_events", totalMs: 3_900 }] };
      },
    });
    for (let i = 0; i < 5; i++) loop.tick(1_000, 100);
    expect(reads).toBe(0);
    loop.tick(1_000, 4_000);
    expect(reads).toBe(1);
    expect(reports[0]!.attribution).toEqual({ topSql: [{ sql: "SELECT * FROM session_events", totalMs: 3_900 }] });
  });

  it("still reports the lag when the attribution throws", () => {
    const loop = fakeLoop();
    const reports: EventLoopLagReport[] = [];
    startEventLoopLagMonitor({
      ...loop,
      intervalMs: 1_000,
      thresholdMs: 500,
      report: (r) => reports.push(r),
      attribution: () => {
        throw new Error("database is closed");
      },
    });
    loop.tick(1_000, 2_000);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.maxLagMs).toBe(2_000);
    expect(reports[0]!.attribution).toEqual({ unavailable: "database is closed" });
  });
});
