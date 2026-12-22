import { describe, expect, it } from "bun:test";
import { OpsHomeRefresher, type OpsHomeRefresherTimers } from "./ops-home-refresher.js";

function fakeTimers() {
  const armed: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const timers: OpsHomeRefresherTimers = {
    setInterval: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      armed.push(entry);
      return entry;
    },
    clearInterval: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  return {
    timers,
    armed,
    fire: () => {
      for (const entry of armed) if (!entry.cleared) entry.fn();
    },
  };
}

describe("owner Home refresher", () => {
  it("runs a tick at start and then on every interval, never below the minimum", async () => {
    const clock = fakeTimers();
    let runs = 0;
    const refresher = new OpsHomeRefresher({
      intervalMs: 1_000,
      minIntervalMs: 10_000,
      run: async () => {
        runs += 1;
      },
      timers: clock.timers,
    });
    expect(refresher.start()).toBe(true);
    expect(clock.armed).toHaveLength(1);
    expect(clock.armed[0]!.ms).toBe(10_000);
    await Promise.resolve();
    await Promise.resolve();
    expect(runs).toBe(1);
    clock.fire();
    await Promise.resolve();
    await Promise.resolve();
    expect(runs).toBe(2);
  });

  it("never overlaps: a tick while the previous one runs is skipped", async () => {
    const clock = fakeTimers();
    let release: () => void = () => {};
    let runs = 0;
    const refresher = new OpsHomeRefresher({
      intervalMs: 60_000,
      minIntervalMs: 10_000,
      run: () => {
        runs += 1;
        return new Promise<void>((resolve) => {
          release = resolve;
        });
      },
      timers: clock.timers,
    });
    refresher.start();
    expect(refresher.tick()).toBe(false);
    clock.fire();
    expect(runs).toBe(1);
    release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(refresher.tick()).toBe(true);
    expect(runs).toBe(2);
  });

  it("stops: the timer is cleared, a later tick does nothing, a second start arms it again once", () => {
    const clock = fakeTimers();
    let runs = 0;
    const refresher = new OpsHomeRefresher({
      intervalMs: 60_000,
      minIntervalMs: 10_000,
      run: async () => {
        runs += 1;
      },
      timers: clock.timers,
    });
    refresher.start();
    expect(refresher.start()).toBe(false);
    expect(clock.armed).toHaveLength(1);
    refresher.stop();
    expect(refresher.active).toBe(false);
    expect(clock.armed[0]!.cleared).toBe(true);
    const before = runs;
    expect(refresher.tick()).toBe(false);
    expect(runs).toBe(before);
    refresher.stop();
    expect(refresher.start()).toBe(true);
    expect(clock.armed).toHaveLength(2);
  });

  it("is off with an interval of 0", () => {
    const clock = fakeTimers();
    const refresher = new OpsHomeRefresher({
      intervalMs: 0,
      minIntervalMs: 10_000,
      run: async () => {},
      timers: clock.timers,
    });
    expect(refresher.start()).toBe(false);
    expect(clock.armed).toHaveLength(0);
  });
});
