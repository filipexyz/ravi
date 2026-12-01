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
  const deps: RuntimeCredentialWaitDeps = {
    hasHeldMessages: () => held,
    isSessionBusy: () => busy,
    isCredentialAvailable: async () => available,
    resume: async (sessionName) => {
      resumed.push(sessionName);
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
  };
}

describe("RuntimeCredentialWaiter", () => {
  it("keeps waiting while the pool is empty and resumes the held session once a credential is usable", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION, { userPrompt: true });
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
    h.waiter.arm("s1", SELECTION, { userPrompt: true });
    h.setBusy(true);
    h.setAvailable(true);
    expect(await h.waiter.check("s1")).toBe("released");
    expect(h.resumed).toEqual([]);

    h.setBusy(false);
    h.waiter.arm("s2", SELECTION, { userPrompt: true });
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
    h.waiter.arm("s1", SELECTION, { userPrompt: true });
    h.waiter.arm("s1", { ...SELECTION, model: "opus" }, { userPrompt: true });
    expect(h.timers).toHaveLength(1);
    await h.waiter.check("s1");
    expect(seen).toEqual([{ ...SELECTION, model: "opus" }]);
  });

  it("tells the chat for every new message but only once per window for its own resumes", () => {
    const h = harness();
    expect(h.waiter.arm("s1", SELECTION, { userPrompt: false })).toBe(true);
    expect(h.waiter.arm("s1", SELECTION, { userPrompt: false })).toBe(false);
    expect(h.waiter.arm("s1", SELECTION, { userPrompt: true })).toBe(true);
    h.advance(29 * 60_000);
    expect(h.waiter.arm("s1", SELECTION, { userPrompt: false })).toBe(false);
    h.advance(2 * 60_000);
    expect(h.waiter.arm("s1", SELECTION, { userPrompt: false })).toBe(true);
  });

  it("survives a failing pool read and stops scheduling after stop()", async () => {
    let calls = 0;
    const h = harness({
      isCredentialAvailable: async () => {
        calls += 1;
        throw new Error("database is locked");
      },
    });
    h.waiter.arm("s1", SELECTION, { userPrompt: true });
    expect(await h.waiter.check("s1")).toBe("waiting");
    expect(calls).toBe(1);
    h.waiter.stop();
    expect(h.timers.at(-1)!.cleared).toBe(true);
    expect(h.waiter.has("s1")).toBe(false);
    h.waiter.arm("s3", SELECTION, { userPrompt: true });
    expect(h.waiter.has("s3")).toBe(false);
  });

  it("runs the recheck from its own timer", async () => {
    const h = harness();
    h.waiter.arm("s1", SELECTION, { userPrompt: true });
    h.setAvailable(true);
    h.timers[0]!.callback();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.resumed).toEqual(["s1"]);
  });
});
