import { describe, expect, it } from "bun:test";
import {
  DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS,
  DYNAMIC_TOOL_MAX_TIMEOUT_MS,
  DynamicToolTimeoutError,
  dynamicToolTimeoutMs,
  withDynamicToolTimeout,
  type DynamicToolTimers,
} from "./host-services.js";

/** A simulated clock: nothing waits for real time. */
function fakeClock() {
  const timers = new Map<number, { at: number; callback: () => void }>();
  let now = 0;
  let nextId = 1;
  const api: DynamicToolTimers = {
    set(callback, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, callback });
      return id;
    },
    clear(handle) {
      timers.delete(handle as number);
    },
  };
  return {
    api,
    pending: () => timers.size,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
  };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("native tool time limit", () => {
  it("gives apps_run 120 s and every other tool 60 s", () => {
    expect(dynamicToolTimeoutMs("apps_run")).toBe(120_000);
    expect(dynamicToolTimeoutMs("media_send")).toBe(60_000);
    expect(dynamicToolTimeoutMs("pages_ship")).toBe(60_000);
    expect(dynamicToolTimeoutMs("anything_else")).toBe(DYNAMIC_TOOL_DEFAULT_TIMEOUT_MS);
    expect(DYNAMIC_TOOL_MAX_TIMEOUT_MS).toBe(120_000);
  });

  it("lets an apps_run call that takes 90 s finish, and cuts it at 120 s", async () => {
    const clock = fakeClock();
    let finish!: (value: string) => void;
    const slow = new Promise<string>((resolve) => (finish = resolve));
    const call = withDynamicToolTimeout("apps_run", () => slow, clock.api);
    clock.advance(90_000);
    finish("done");
    expect(await call).toBe("done");
    expect(clock.pending()).toBe(0);

    const never = new Promise<string>(() => {});
    const cut = withDynamicToolTimeout("apps_run", () => never, clock.api);
    const outcome = cut.then(
      () => null,
      (error: unknown) => error,
    );
    clock.advance(119_999);
    await flush();
    expect(clock.pending()).toBe(1);
    clock.advance(1);
    const error = (await outcome) as DynamicToolTimeoutError;
    expect(error).toBeInstanceOf(DynamicToolTimeoutError);
    expect(error.timeoutMs).toBe(120_000);
  });

  it("still cuts media_send at 60 s", async () => {
    const clock = fakeClock();
    const outcome = withDynamicToolTimeout("media_send", () => new Promise<string>(() => {}), clock.api).then(
      () => null,
      (error: unknown) => error,
    );
    clock.advance(60_000);
    const error = (await outcome) as DynamicToolTimeoutError;
    expect(error.timeoutMs).toBe(60_000);
  });

  it("says the operation may have run and must be checked before a retry", async () => {
    const clock = fakeClock();
    const outcome = withDynamicToolTimeout("apps_run", () => new Promise<string>(() => {}), clock.api).then(
      () => null,
      (error: unknown) => error as Error,
    );
    clock.advance(120_000);
    const error = (await outcome) as Error;
    expect(error.message).toContain("timed out after 120000ms");
    expect(error.message).toContain("may have run");
    expect(error.message).toContain("check its effect before calling it again");
  });

  it("does not cancel the handler when the limit fires", async () => {
    const clock = fakeClock();
    let finished = false;
    const call = withDynamicToolTimeout(
      "apps_run",
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        finished = true;
        return "late";
      },
      clock.api,
    ).catch(() => "cut");
    clock.advance(120_000);
    expect(await call).toBe("cut");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(finished).toBe(true);
  });
});
