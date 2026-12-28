import { describe, expect, it } from "bun:test";
import { RuntimeCredentialWaiter, type RuntimeCredentialWaitDeps } from "./credential-wait.js";

const SELECTION = { runtimeProvider: "claude" as const, model: "sonnet", agentId: "main" };

function harness(overrides: Partial<RuntimeCredentialWaitDeps> = {}) {
  const timers: Array<{ callback: () => void; ms: number; cleared: boolean }> = [];
  const resumed: string[] = [];
  let available = false;
  let held = true;
  let busy = false;
  let now = 1_000_000;
  // Queue times of the held messages; undefined = the default single message, never expired.
  let heldAt: number[] | undefined;
  const expiries: Array<{ cutoff: number; holdSince: number }> = [];
  const deps: RuntimeCredentialWaitDeps = {
    hasHeldMessages: () => (heldAt ? heldAt.length > 0 : held),
    expireHeldMessages: (_sessionName, input) => {
      expiries.push(input);
      if (heldAt) heldAt = heldAt.filter((at) => at >= input.cutoff);
      return undefined;
    },
    isSessionBusy: () => busy,
    isCredentialAvailable: async () => available,
    resume: async (sessionName) => {
      resumed.push(sessionName);
      return "started";
    },
    now: () => now,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { cleared: boolean }).cleared = true;
    },
    ...overrides,
  };
  const waiter = new RuntimeCredentialWaiter(deps);
  return {
    waiter,
    timers,
    resumed,
    setAvailable: (value: boolean) => (available = value),
    setHeld: (value: boolean) => (held = value),
    setBusy: (value: boolean) => (busy = value),
    advance: (ms: number) => (now += ms),
    holdAt: (times: number[]) => (heldAt = times),
    heldAt: () => heldAt,
    expiries,
    now: () => now,
  };
}

describe("RuntimeCredentialWaiter", () => {
  it("keeps waiting while the pool is empty and resumes the held session once a credential is usable", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION);
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0]!.ms).toBe(60_000);

    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.resumed).toEqual([]);
    expect(h.timers).toHaveLength(2);

    h.setAvailable(true);
    expect(await h.waiter.check("s1")).toBe("resumed");
    expect(h.resumed).toEqual(["s1"]);
    expect(h.waiter.has("s1")).toBe(false);
  });

  it("releases the wait when nothing is held any more or another start owns the session", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION);
    h.setBusy(true);
    h.setAvailable(true);
    expect(await h.waiter.check("s1")).toBe("released");
    expect(h.resumed).toEqual([]);

    h.setBusy(false);
    h.waiter.arm("s2", SELECTION);
    h.setHeld(false);
    expect(await h.waiter.check("s2")).toBe("released");
    expect(h.resumed).toEqual([]);
  });

  it("asks the pool with the selection of the latest failed start", async () => {
    const seen: unknown[] = [];
    const h = harness({
      isCredentialAvailable: async (selection) => {
        seen.push(selection);
        return false;
      },
    });
    h.waiter.arm("s1", SELECTION);
    h.waiter.arm("s1", { ...SELECTION, model: "opus" });
    expect(h.timers).toHaveLength(1);
    await h.waiter.check("s1");
    expect(seen).toEqual([{ ...SELECTION, model: "opus" }]);
  });

  it("keeps the wait and schedules the next recheck when reconciling the held inputs throws", async () => {
    let fail = true;
    let reconciles = 0;
    const h = harness({
      reconcileTargets: () => {
        reconciles += 1;
        if (fail) throw new Error("database is locked");
      },
    });
    h.waiter.arm("s1", SELECTION);
    expect(h.timers).toHaveLength(1);
    // The timer fires the check: the reconciliation throws before anything else runs.
    const fired = h.timers[0]!;
    fired.callback();
    await Promise.resolve();
    expect(reconciles).toBe(1);
    expect(h.waiter.has("s1")).toBe(true);
    // A fresh timer replaces the one that fired, so the wait is never left without a recheck.
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1]!.cleared).toBe(false);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.waiter.has("s1")).toBe(true);
    // Once the store reads again, the next recheck proceeds and resumes.
    fail = false;
    h.setAvailable(true);
    expect(await h.waiter.check("s1")).toBe("resumed");
    expect(h.resumed).toEqual(["s1"]);
  });

  it("survives a failing pool read and stops scheduling after stop()", async () => {
    let calls = 0;
    const h = harness({
      isCredentialAvailable: async () => {
        calls += 1;
        throw new Error("database is locked");
      },
    });
    h.waiter.arm("s1", SELECTION);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(calls).toBe(1);
    h.waiter.stop();
    expect(h.timers.at(-1)!.cleared).toBe(true);
    expect(h.waiter.has("s1")).toBe(false);
    h.waiter.arm("s3", SELECTION);
    expect(h.waiter.has("s3")).toBe(false);
  });

  it("keeps a held message up to the 4 h deadline", async () => {
    const h = harness();
    h.holdAt([h.now()]);
    h.waiter.arm("s1", SELECTION);
    h.advance(4 * 60 * 60_000 - 1);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.heldAt()).toEqual([1_000_000]);
  });

  it("drops held messages past the 4 h deadline before asking the pool, instead of running them days later", async () => {
    const asked: unknown[] = [];
    const h = harness({
      isCredentialAvailable: async (selection) => {
        asked.push(selection);
        return true;
      },
    });
    const armedAt = h.now();
    h.holdAt([armedAt]);
    h.waiter.arm("s1", SELECTION);
    h.advance(4 * 60 * 60_000 + 1);
    expect(await h.waiter.check("s1")).toBe("released");
    expect(h.heldAt()).toEqual([]);
    expect(h.expiries.at(-1)).toEqual({ cutoff: armedAt + 1, holdSince: armedAt });
    expect(asked).toEqual([]);
    expect(h.resumed).toEqual([]);
  });

  it("keeps the fresh messages and drops only the expired ones", async () => {
    const h = harness();
    const start = h.now();
    h.holdAt([start, start + 3 * 60 * 60_000]);
    h.waiter.arm("s1", SELECTION);
    h.advance(4 * 60 * 60_000 + 60_000);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.heldAt()).toEqual([start + 3 * 60 * 60_000]);
  });

  it("does not resume when a new message started the session during the pool read", async () => {
    let busy = false;
    const resumed: string[] = [];
    const h = harness({
      isSessionBusy: () => busy,
      isCredentialAvailable: async () => {
        busy = true; // a new prompt started the session while the pool was read
        return true;
      },
      resume: async (sessionName) => {
        resumed.push(sessionName);
        return "started";
      },
    });
    h.waiter.arm("s1", SELECTION);
    expect(await h.waiter.check("s1")).toBe("released");
    expect(resumed).toEqual([]);
    expect(h.waiter.has("s1")).toBe(false);
  });

  it("keeps holding when the runtime pool has no slot for the resume", async () => {
    let attempts = 0;
    const h = harness({
      resume: async () => {
        attempts += 1;
        return attempts === 1 ? "capacity_full" : "started";
      },
    });
    h.setAvailable(true);
    h.waiter.arm("s1", SELECTION);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.waiter.has("s1")).toBe(true);
    expect(h.timers.filter((timer) => !timer.cleared).length).toBeGreaterThan(0);
    expect(await h.waiter.check("s1")).toBe("resumed");
    expect(attempts).toBe(2);
    expect(h.waiter.has("s1")).toBe(false);
  });

  for (const outcome of ["capacity_full", "review_deferred"] as const) {
    it(`does not keep a ${outcome} wait for a new owner who took the name during the resume`, async () => {
      let owner = "A";
      const h = harness({
        ownerKey: () => owner,
        resume: async () => {
          owner = "B";
          return outcome;
        },
      });
      h.setAvailable(true);
      h.waiter.arm("s1", SELECTION);
      const scheduled = h.timers.length;
      expect(await h.waiter.check("s1")).toBe("resumed");
      expect(h.waiter.has("s1")).toBe(false);
      // No new recheck is scheduled for the old owner's wait.
      expect(h.timers).toHaveLength(scheduled);
    });

    it(`keeps a ${outcome} wait with its start time while the same owner holds the name`, async () => {
      const h = harness({ ownerKey: () => "A", resume: async () => outcome });
      h.setAvailable(true);
      h.waiter.arm("s1", SELECTION);
      const since = h.waiter.snapshot()[0]?.since;
      h.advance(60_000);
      const scheduled = h.timers.length;
      expect(await h.waiter.check("s1")).toBe("waiting");
      expect(h.waiter.has("s1")).toBe(true);
      expect(h.waiter.snapshot()[0]?.since).toBe(since);
      expect(h.timers).toHaveLength(scheduled + 1);
    });
  }

  it("COR-B1 schedules another timer when the busy owner takes nothing", async () => {
    const h = harness({ transferToBusySession: () => {} });
    h.setAvailable(true);
    h.setBusy(true);
    h.waiter.arm("s1", SELECTION);
    h.timers[0]!.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.timers.filter((t) => !t.cleared)).toHaveLength(1);
    expect(h.timers[0]!.cleared).toBeTrue();
    expect(h.resumed).toEqual([]);
    h.setBusy(false);
    h.timers[1]!.callback();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.resumed).toEqual(["s1"]);
    expect(h.waiter.has("s1")).toBeFalse();
  });

  it("keeps the original deadline after a pre-handoff target refusal", async () => {
    let attempts = 0;
    const h = harness({ resume: async () => (++attempts === 1 ? "target_changed" : "started") });
    h.setAvailable(true);
    h.waiter.arm("s1", SELECTION);
    const since = h.now();
    h.advance(65_000);
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(h.waiter.snapshot()).toEqual([{ sessionName: "s1", since, selection: SELECTION }]);
    expect(await h.waiter.check("s1")).toBe("resumed");
    expect(await h.waiter.check("s1")).toBe("released");
    expect(attempts).toBe(2);
  });

  it("expires held messages past the deadline even when another start owns the session", async () => {
    const h = harness();
    h.holdAt([h.now()]);
    h.waiter.arm("s1", SELECTION);
    h.setBusy(true);
    h.advance(4 * 60 * 60_000 + 1);
    expect(await h.waiter.check("s1")).toBe("released");
    expect(h.heldAt()).toEqual([]);
  });

  it("ignores both a replaced timer and a cancelled hold's timer", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION);
    await h.waiter.check("s1");
    h.setAvailable(true);
    h.timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.resumed).toEqual([]);
    h.waiter.cancel("s1");
    h.waiter.arm("s1", SELECTION);
    h.timers[1]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.resumed).toEqual([]);
    h.timers[2]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.resumed).toEqual(["s1"]);
  });
  it("runs the recheck from its own timer", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION);
    h.setAvailable(true);
    h.timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.resumed).toEqual(["s1"]);
  });
});

it("rechecks message expiry and selection after a slow account read", async () => {
  const h = harness({
    ttlMs: 100,
    isCredentialAvailable: async () => {
      h.advance(101);
      return true;
    },
  });
  h.holdAt([h.now()]);
  h.waiter.arm("s", SELECTION);
  expect(await h.waiter.check("s")).toBe("released");
  expect(h.resumed).toEqual([]);
  const later = harness({
    isCredentialAvailable: async () => {
      later.waiter.arm("s", { ...SELECTION, model: "other" });
      return true;
    },
  });
  later.waiter.arm("s", SELECTION);
  expect(await later.waiter.check("s")).toBe("waiting");
  expect(later.resumed).toEqual([]);
});

it("expires a sibling that reaches its deadline during the first expiry notice", async () => {
  const deadlines = [1000001, 1000002];
  const sent: number[] = [];
  const h = harness({
    hasHeldMessages: () => deadlines.length > 0,
    isCredentialAvailable: async () => {
      h.advance(1);
      return true;
    },
    expireHeldMessages: (): Promise<void> | undefined => {
      if (!deadlines.length || deadlines[0] > h.now()) return;
      sent.push(deadlines.shift()!);
      return Promise.resolve().then(() => {
        h.advance(1);
      });
    },
  });
  h.waiter.arm("s", SELECTION);
  expect(await h.waiter.check("s")).toBe("released");
  expect(sent).toEqual([1000001, 1000002]);
  expect(h.resumed).toEqual([]);
});
