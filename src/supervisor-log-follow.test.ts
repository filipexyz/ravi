import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  followSupervisorLog,
  MANAGED_RUNTIME_REBIND_TIMEOUT_MS,
  MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV,
  superviseManagedRuntimeRebind,
} from "./managed-runtime-rebind.js";
import {
  formatUpdateProgress,
  progressCodeOf,
  terminalProgressText,
  UPDATE_PROGRESS_CODES,
  updateSupervisorWaitMs,
} from "./update-budget.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function log(initial = "") {
  const dir = mkdtempSync(join(tmpdir(), "ravi-supervisor-log-"));
  dirs.push(dir);
  const path = join(dir, "supervisor.log");
  writeFileSync(path, initial);
  return path;
}

describe("followSupervisorLog (30/12/2026: a 7 minute rollback printed nothing to the terminal)", () => {
  /** Timers the test fires by hand: polls read the log, notices run on the CLI's own clock. */
  function manual() {
    const ticks: Array<{ tick: () => void; ms: number; cleared: boolean }> = [];
    let time = 0;
    return {
      now: () => time,
      advance: (ms: number) => {
        time += ms;
      },
      every: (tick: () => void, ms: number) => {
        const entry = { tick, ms, cleared: false };
        ticks.push(entry);
        return {
          clear: () => {
            entry.cleared = true;
          },
        };
      },
      fire: (ms: number) => {
        for (const entry of ticks) if (entry.ms === ms && !entry.cleared) entry.tick();
      },
    };
  }

  it("shows only the CLI's fixed text for a new step; nothing the supervisor wrote after the code passes", () => {
    const path = log("ravi update progress: boot-wait: an earlier run\n");
    const seen: string[] = [];
    const clock = manual();
    const stop = followSupervisorLog(path, (text) => seen.push(text), { pollMs: 1, noticeMs: 15_000, ...clock });
    appendFileSync(path, `${formatUpdateProgress("boot-wait", "MARCADOR_PRIVADO waiting 15 s")}\n`);
    // Multi-line subprocess output with a valid code at column zero, and paths of the private log.
    appendFileSync(
      path,
      "ravi update rollback: [PM2] Starting /home/u/.ravi/distribution/x\n" +
        "ravi update progress: restore: MARCADOR_PRIVADO from /tmp/Pasta Privada\n",
    );
    clock.fire(1);
    // A line split between reads, the last one without its newline: shown once, on stop, as fixed text.
    appendFileSync(path, "ravi update progress: rollback-daemon-");
    clock.fire(1);
    appendFileSync(path, "wait: MARCADOR_PRIVADO");
    stop();
    stop();
    const text = seen.join("");
    expect(text).toBe(
      [
        terminalProgressText("boot-wait"),
        terminalProgressText("restore"),
        terminalProgressText("rollback-daemon-wait"),
        "",
      ].join("\n"),
    );
    expect(text).not.toContain("MARCADOR_PRIVADO");
    expect(text).not.toContain("Privada");
    expect(text).not.toContain("an earlier run");
  });

  it("repeats the last step every 15 s on its own clock, even when the supervisor writes nothing (a slow PM2)", () => {
    const path = log();
    const seen: string[] = [];
    const clock = manual();
    const stop = followSupervisorLog(path, (text) => seen.push(text), { pollMs: 1, noticeMs: 15_000, ...clock });
    clock.advance(15_000);
    clock.fire(15_000);
    expect(seen).toEqual(["ravi update: waiting for the update supervisor (15 s)\n"]);
    appendFileSync(path, `${formatUpdateProgress("boot-wait", "x")}\n`);
    clock.fire(1);
    // The supervisor is blocked (no line for 45 s): the notices still come, every 15 s.
    for (let tick = 0; tick < 3; tick += 1) {
      clock.advance(15_000);
      clock.fire(15_000);
    }
    stop();
    expect(seen.slice(1)).toEqual([
      `${terminalProgressText("boot-wait")}\n`,
      `${terminalProgressText("boot-wait", 15_000)}\n`,
      `${terminalProgressText("boot-wait", 30_000)}\n`,
      `${terminalProgressText("boot-wait", 45_000)}\n`,
    ]);
    expect(terminalProgressText("boot-wait", 45_000)).toBe(
      "ravi update: waiting for the new daemon to report ready (still in progress, 45 s)",
    );
  });

  it("reads only the closed set of codes, and every code has fixed text", () => {
    expect(progressCodeOf("ravi update progress: secret: token=abc")).toBeNull();
    expect(progressCodeOf("ravi update: plain line")).toBeNull();
    expect(progressCodeOf("  ravi update progress: restore: shifted")).toBeNull();
    expect(progressCodeOf("ravi update progress: restor: partial")).toBeNull();
    expect(progressCodeOf(formatUpdateProgress("restore", "anything"))).toBe("restore");
    for (const code of UPDATE_PROGRESS_CODES) expect(terminalProgressText(code)).toMatch(/^ravi update: [a-z]/);
  });

  it("does nothing without a log path or with a log it cannot open", () => {
    const seen: string[] = [];
    followSupervisorLog(undefined, (text) => seen.push(text))();
    followSupervisorLog("/nonexistent/ravi/supervisor.log", (text) => seen.push(text))();
    expect(seen).toEqual([]);
  });

  it("stops at the first read error without recursing, and a second stop does nothing", async () => {
    const path = log();
    let calls = 0;
    const stop = followSupervisorLog(
      path,
      () => {
        calls += 1;
        throw new Error("terminal closed");
      },
      { pollMs: 5 },
    );
    appendFileSync(path, `${formatUpdateProgress("boot-wait", "one")}\n${formatUpdateProgress("boot-wait", "two")}\n`);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(() => stop()).not.toThrow();
    expect(() => stop()).not.toThrow();
    expect(calls).toBe(1);
  });
});

describe("superviseManagedRuntimeRebind (the CLI's wait for the detached supervisor)", () => {
  function fakeChild() {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    return {
      child: {
        once(event: string, handler: (...args: unknown[]) => void) {
          handlers[event] = handler;
          return this;
        },
        unref() {},
      } as never,
      close: (code: number) => handlers.close?.(code),
    };
  }
  function clock() {
    const armed: Array<{ fire: () => void; ms: number }> = [];
    return {
      armed,
      setTimer: (fire: () => void, ms: number) => {
        armed.push({ fire, ms });
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
    };
  }

  it("waits the whole declared budget, then reports timedOut and not convergence", async () => {
    const { child } = fakeChild();
    const time = clock();
    const budget = updateSupervisorWaitMs();
    const waiting = superviseManagedRuntimeRebind(
      { env: { [MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]: String(budget) } },
      undefined,
      undefined,
      { spawn: () => child, setTimer: time.setTimer },
    );
    expect(time.armed.map((timer) => timer.ms)).toEqual([budget]);
    time.armed[0]?.fire();
    expect(await waiting).toEqual({ converged: false, timedOut: true });
  });

  it("without a declared budget waits the default, which is the same budget", async () => {
    const { child } = fakeChild();
    const time = clock();
    const waiting = superviseManagedRuntimeRebind({ env: {} }, undefined, undefined, {
      spawn: () => child,
      setTimer: time.setTimer,
    });
    expect(time.armed.map((timer) => timer.ms)).toEqual([MANAGED_RUNTIME_REBIND_TIMEOUT_MS]);
    expect(MANAGED_RUNTIME_REBIND_TIMEOUT_MS).toBe(updateSupervisorWaitMs());
    time.armed[0]?.fire();
    expect((await waiting).timedOut).toBe(true);
  });

  it("a supervisor that exits before the budget reports its own outcome, never timedOut", async () => {
    const fake = fakeChild();
    const time = clock();
    const waiting = superviseManagedRuntimeRebind({ env: {} }, undefined, undefined, {
      spawn: () => fake.child,
      setTimer: time.setTimer,
    });
    fake.close(0);
    time.armed[0]?.fire();
    expect(await waiting).toEqual({ converged: true, timedOut: false });
  });
});
