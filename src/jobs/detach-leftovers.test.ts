import { afterEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureDetachScript } from "./detach-script.js";

/**
 * The wrapper ends what a tool call leaves behind (05/12/2026: a `bun test`
 * started with `( ... ) &` in a Bash call spun at 83% CPU for 5h45 after the
 * runtime that started it was gone).
 *
 * - leftovers in the call's process group keep the call's deadline after the
 *   main command returns;
 * - when the runtime that owns the call ends (its mark under
 *   `<state>/runtime-trees/` is removed), the call's group is ended at once.
 *
 * Real shell, real setsid, real process groups. No job registration is needed:
 * every call here returns before the detach threshold.
 */

const stateDirs: string[] = [];
const pidsToClean: number[] = [];

function newState(): string {
  const dir = mkdtempSync(join(tmpdir(), "ravi-leftovers-"));
  stateDirs.push(dir);
  return dir;
}

function scriptFor(state: string): string {
  return ensureDetachScript({ env: { ...process.env, RAVI_STATE_DIR: state }, detachAfterMs: 20_000 });
}

function alive(pid: number): boolean {
  const out = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return out !== "" && !out.startsWith("Z");
}

async function waitUntil(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

function token(): string {
  return `rt_${"0123456789abcdef".repeat(2)}`;
}

function markRuntime(state: string, tree: string): string {
  const dir = join(state, "runtime-trees");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, tree);
  writeFileSync(file, "{}\n");
  return file;
}

function envFor(state: string, extra: Record<string, string> = {}): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string" && !key.startsWith("RAVI_")) base[key] = value;
  }
  return {
    ...base,
    RAVI_STATE_DIR: state,
    RAVI_JOBS_CLI: "false",
    RAVI_JOBS_DETACH_AFTER_MS: "20000",
    RAVI_SESSION_NAME: "leftover-test",
    ...extra,
  };
}

/** The record is written right after the TERM is delivered: wait for its line, not only for the death. */
function recorded(state: string, reason: string): boolean {
  const log = join(state, "jobs", "reaped.log");
  return existsSync(log) && readFileSync(log, "utf8").includes(`reason=${reason} `);
}

/** Runs a call that backgrounds `sleep 120` and prints its pid; returns that pid. */
function runLeavingSleep(script: string, env: Record<string, string>, pidFile: string): number {
  const result = spawnSync(script, ["--", `(sleep 120) >/dev/null 2>&1 & echo $! > '${pidFile}'; echo started`], {
    encoding: "utf8",
    timeout: 15_000,
    env,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("started");
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  expect(pid).toBeGreaterThan(0);
  pidsToClean.push(pid);
  return pid;
}

afterEach(() => {
  for (const pid of pidsToClean.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // no-cause: already gone, which is what the test wanted.
    }
  }
  for (const dir of stateDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("tool call leftovers", () => {
  it("a process left in the call's group by `( ... ) &` is ended at the call's deadline, not left running", async () => {
    const state = newState();
    const script = scriptFor(state);
    // Deadline 1 s counted after the 20 s detach threshold would be 21 s; the test uses a
    // short threshold budget instead: RAVI_JOBS_DETACH_ELAPSED_MS is what the front adds.
    const pid = runLeavingSleep(
      script,
      envFor(state, { RAVI_JOBS_DEADLINE_MS: "1500", RAVI_JOBS_DETACH_AFTER_MS: "500" }),
      join(state, "pid"),
    );
    expect(alive(pid)).toBe(true);
    expect(await waitUntil(() => !alive(pid) && recorded(state, "leftover_deadline"), 12_000)).toBe(true);
    const reaped = readFileSync(join(state, "jobs", "reaped.log"), "utf8");
    expect(reaped).toContain("reason=leftover_deadline");
    expect(reaped).toContain("session=leftover-test");
  }, 30_000);

  it("a leftover of a call whose runtime ended is ended at once, before its deadline", async () => {
    const state = newState();
    const script = scriptFor(state);
    const tree = token();
    const mark = markRuntime(state, tree);
    const pid = runLeavingSleep(
      script,
      envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000", RAVI_RUNTIME_TREE: tree }),
      join(state, "pid"),
    );
    // While the runtime lives, the leftover keeps running (the deadline is 10 min away).
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(alive(pid)).toBe(true);
    rmSync(mark);
    expect(await waitUntil(() => !alive(pid) && recorded(state, "leftover_runtime_ended"), 10_000)).toBe(true);
  }, 30_000);

  it("a call still running in the foreground when its runtime ends is ended with 143", async () => {
    const state = newState();
    const script = scriptFor(state);
    const tree = token();
    const mark = markRuntime(state, tree);
    const pidFile = join(state, "fg-pid");
    const child = spawn(script, ["--", `sh -c 'echo $$ > "${pidFile}"; exec sleep 120'`], {
      env: envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000", RAVI_RUNTIME_TREE: tree }),
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 10_000)).toBe(
      true,
    );
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    pidsToClean.push(pid);
    rmSync(mark);
    const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 15_000))]);
    expect(code).toBe(143);
    expect(alive(pid)).toBe(false);
    expect(readFileSync(join(state, "jobs", "reaped.log"), "utf8")).toContain("reason=runtime_ended");
  }, 30_000);

  it("without a runtime mark (no token, or a token outside the format) nothing is ended before the deadline", async () => {
    const state = newState();
    const script = scriptFor(state);
    const noToken = runLeavingSleep(script, envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000" }), join(state, "a"));
    const badToken = runLeavingSleep(
      script,
      envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000", RAVI_RUNTIME_TREE: "../../etc" }),
      join(state, "b"),
    );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(alive(noToken)).toBe(true);
    expect(alive(badToken)).toBe(true);
    expect(existsSync(join(state, "jobs", "reaped.log"))).toBe(false);
  }, 30_000);

  it("a leftover that ignores TERM is ended by KILL at the deadline, while the holder proves the group", async () => {
    const state = newState();
    const script = scriptFor(state);
    const pidFile = join(state, "stubborn");
    const result = spawnSync(
      script,
      ["--", `(trap "" TERM; while :; do sleep 1; done) >/dev/null 2>&1 & echo $! > '${pidFile}'; echo started`],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: envFor(state, { RAVI_JOBS_DEADLINE_MS: "1500", RAVI_JOBS_DETACH_AFTER_MS: "500" }),
      },
    );
    expect(result.status).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    pidsToClean.push(pid);
    expect(alive(pid)).toBe(true);
    // Deadline ~2 s, TERM ignored for 5 s, then KILL.
    expect(await waitUntil(() => !alive(pid), 15_000)).toBe(true);
    // The holder left with the group: nothing of this run remains.
    const ps = spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout;
    expect(ps.includes(`--__holder ${state}`)).toBe(false);
  }, 30_000);

  // Each signal needs the holder proved at that instant, not only at the last 2 s slice. A `ps` shim
  // hides the holder from the Nth holder query: 1 = the slice check, 2 = before TERM, 3 = before
  // KILL. The leftover ignores TERM but writes down that it got one, so a TERM that should not
  // have gone out is seen; it is still there for the KILL step.
  for (const [hideFrom, step] of [
    [2, "TERM"],
    [3, "KILL"],
  ] as const) {
    it(`a holder no longer proved right before the ${step} stops the watchdog there`, async () => {
      const state = newState();
      const script = scriptFor(state);
      const shims = join(state, "shims");
      mkdirSync(shims);
      const counter = join(state, "holder-queries");
      writeFileSync(
        join(shims, "ps"),
        `#!/bin/sh\ncase "$*" in "-A -ww -o pgid= -o stat= -o command=") n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; if [ "$n" -ge ${hideFrom} ]; then /bin/ps "$@" | grep -v -- '--__holder'; exit 0; fi ;; esac\nexec /bin/ps "$@"\n`,
        { mode: 0o755 },
      );
      const pidFile = join(state, "stubborn");
      const gotTerm = join(state, "got-term");
      const result = spawnSync(
        script,
        [
          "--",
          `(trap "echo got >> '${gotTerm}'" TERM; while :; do sleep 1; done) >/dev/null 2>&1 & echo $! > '${pidFile}'; echo started`,
        ],
        {
          encoding: "utf8",
          timeout: 15_000,
          // Deadline 1,5 s + threshold 0,5 s = one 2 s slice, then the end steps.
          env: envFor(state, {
            RAVI_JOBS_DEADLINE_MS: "1500",
            RAVI_JOBS_DETACH_AFTER_MS: "500",
            PATH: `${shims}:${process.env.PATH}`,
          }),
        },
      );
      expect(result.status).toBe(0);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      pidsToClean.push(pid);
      const group = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
      try {
        // Past the deadline, the TERM wait (5 s) and the KILL step.
        await new Promise((resolve) => setTimeout(resolve, 10_000));
        expect(Number(readFileSync(counter, "utf8").trim())).toBeGreaterThanOrEqual(hideFrom);
        expect(alive(pid)).toBe(true);
        const log = join(state, "jobs", "reaped.log");
        if (hideFrom === 2) {
          // Stopped before TERM: no TERM reached the group and nothing was recorded.
          expect(existsSync(gotTerm)).toBe(false);
          expect(existsSync(log)).toBe(false);
        } else {
          // TERM went out (from the holder, inside the group) and was recorded; the KILL did not.
          expect(existsSync(gotTerm)).toBe(true);
          expect(readFileSync(log, "utf8")).toContain("reason=leftover_deadline");
        }
      } finally {
        if (group > 0) {
          try {
            process.kill(-group, "SIGKILL");
          } catch {
            // no-cause: the group may already be gone.
          }
        }
      }
    }, 30_000);
  }

  it("when the main command exits while the watchdog holds the claim, the runner leaves the holder and the leftover still ends", async () => {
    const state = newState();
    const script = scriptFor(state);
    const shims = join(state, "shims");
    mkdirSync(shims);
    const counter = join(state, "cmd-queries");
    // The watchdog's second "is the command alive" query (right after it takes the claim) is slow
    // and then answers "gone": meanwhile the command exits and the runner finds the claim taken.
    writeFileSync(
      join(shims, "ps"),
      `#!/bin/sh\ncase "$*" in "-o stat= -o ppid= -o pgid= -p "*) n=$(cat '${counter}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${counter}'; if [ "$n" = 2 ]; then sleep 6; exit 1; fi ;; esac\nexec /bin/ps "$@"\n`,
      { mode: 0o755 },
    );
    const pidFile = join(state, "pid");
    const child = spawn(script, ["--", `(sleep 120) >/dev/null 2>&1 & echo $! > '${pidFile}'; sleep 4`], {
      env: envFor(state, {
        RAVI_JOBS_DEADLINE_MS: "1500",
        RAVI_JOBS_DETACH_AFTER_MS: "500",
        PATH: `${shims}:${process.env.PATH}`,
      }),
      stdio: "ignore",
    });
    child.unref();
    expect(await waitUntil(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", 10_000)).toBe(
      true,
    );
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    pidsToClean.push(pid);
    expect(await waitUntil(() => !alive(pid) && recorded(state, "leftover_deadline"), 25_000)).toBe(true);
    expect(Number(readFileSync(counter, "utf8").trim())).toBeGreaterThanOrEqual(2);
  }, 40_000);

  it("a runtime end seen while ps fails does not drop the call: the watchdog retries and ends it with 143", async () => {
    const state = newState();
    const script = scriptFor(state);
    const tree = token();
    const mark = markRuntime(state, tree);
    const shims = join(state, "shims");
    mkdirSync(shims);
    const flaky = join(state, "flaky");
    // While `flaky` exists, every identity query of the runner fails.
    writeFileSync(
      join(shims, "ps"),
      `#!/bin/sh\ncase "$*" in "-ww -o command= -p "*) [ -e '${flaky}' ] && exit 1 ;; esac\nexec /bin/ps "$@"\n`,
      { mode: 0o755 },
    );
    const child = spawn(script, ["--", "sleep 60"], {
      env: envFor(state, {
        RAVI_JOBS_DEADLINE_MS: "600000",
        RAVI_RUNTIME_TREE: tree,
        PATH: `${shims}:${process.env.PATH}`,
      }),
      stdio: "ignore",
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    writeFileSync(flaky, "1");
    rmSync(mark);
    await new Promise((resolve) => setTimeout(resolve, 6_000));
    rmSync(flaky);
    const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 20_000))]);
    expect(code).toBe(143);
  }, 45_000);

  it("the record names the reason and the executables, never the command text (no secret persists), mode 0600", async () => {
    const state = newState();
    const script = scriptFor(state);
    // A fixture secret assembled at run time; it is in the call's command text only.
    const secret = ["sk", "live", "f1xture", String(Date.now())].join("-");
    const pidFile = join(state, "pid");
    // A record that already exists with a looser mode (an older version, a hand edit) is made 0600
    // too, on the open descriptor, and keeps its lines.
    mkdirSync(join(state, "jobs"), { recursive: true });
    writeFileSync(join(state, "jobs", "reaped.log"), "older line\n", { mode: 0o644 });
    chmodSync(join(state, "jobs", "reaped.log"), 0o644);
    const result = spawnSync(
      script,
      // The leftover also rewrites its own argv[0] with the secret (`comm` on macOS would show it).
      ["--", `perl -e '$0 = shift; sleep 120' '/x/${secret}' >/dev/null 2>&1 & echo $! > '${pidFile}'; echo started`],
      {
        encoding: "utf8",
        timeout: 15_000,
        env: envFor(state, { RAVI_JOBS_DEADLINE_MS: "1500", RAVI_JOBS_DETACH_AFTER_MS: "500" }),
      },
    );
    expect(result.status).toBe(0);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    pidsToClean.push(pid);
    const log = join(state, "jobs", "reaped.log");
    expect(await waitUntil(() => readFileSync(log, "utf8").includes("reason=") && !alive(pid), 12_000)).toBe(true);
    const text = readFileSync(log, "utf8");
    expect(text.startsWith("older line\n")).toBe(true);
    expect(text).toContain("reason=leftover_deadline");
    expect(text).toMatch(/members=.*:perl/);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("sleep 120");
    expect(statSync(log).mode & 0o077).toBe(0);
  }, 30_000);

  it("a token outside hex (rt_ + 32 non-hex) or a missing marks directory is never read as an ended runtime", async () => {
    const state = newState();
    const script = scriptFor(state);
    mkdirSync(join(state, "runtime-trees"), { recursive: true });
    const nonHex = runLeavingSleep(
      script,
      envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000", RAVI_RUNTIME_TREE: `rt_${"g".repeat(32)}` }),
      join(state, "a"),
    );
    const otherState = newState();
    const otherScript = scriptFor(otherState);
    // A well-formed token whose marks directory does not exist.
    const noDir = runLeavingSleep(
      otherScript,
      envFor(otherState, { RAVI_JOBS_DEADLINE_MS: "600000", RAVI_RUNTIME_TREE: token() }),
      join(otherState, "b"),
    );
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    expect(alive(nonHex)).toBe(true);
    expect(alive(noDir)).toBe(true);
  }, 30_000);

  it("detach and runtime end race: when the watchdog decides first, the wrapper does not turn the call into a job", async () => {
    const state = newState();
    const script = scriptFor(state);
    const tree = token();
    const mark = markRuntime(state, tree);
    const barrier = join(state, "barrier");
    const child = spawn(script, ["--", "sleep 60"], {
      env: envFor(state, {
        RAVI_JOBS_DEADLINE_MS: "600000",
        RAVI_JOBS_DETACH_AFTER_MS: "500",
        RAVI_RUNTIME_TREE: tree,
        RAVI_JOBS_TEST_DETACH_BARRIER: barrier,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    // The wrapper reached the detach decision and waits at the barrier; the runtime ends now.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    rmSync(mark);
    const runs = join(state, "jobs", "runs");
    const fateTaken = await waitUntil(
      () => existsSync(runs) && readdirSync(runs).some((run) => existsSync(join(runs, run, "fate"))),
      8_000,
    );
    expect(fateTaken).toBe(true);
    writeFileSync(barrier, "go");
    const code = await Promise.race([exited, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 15_000))]);
    expect(code).toBe(143);
    expect(stdout).not.toContain("job_");
    expect(readFileSync(join(state, "jobs", "reaped.log"), "utf8")).toContain("reason=runtime_ended");
  }, 40_000);

  it("a call that leaves nothing behind keeps the fast path: no watchdog stays, nothing is recorded", async () => {
    const state = newState();
    const script = scriptFor(state);
    const result = spawnSync(script, ["--", "printf ok"], {
      encoding: "utf8",
      timeout: 15_000,
      env: envFor(state, { RAVI_JOBS_DEADLINE_MS: "600000" }),
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok");
    const watchdogs = await waitUntil(() => {
      const ps = spawnSync("ps", ["-A", "-ww", "-o", "command="], { encoding: "utf8" }).stdout;
      return !ps
        .split("\n")
        .some((line) => (line.includes("--__watchdog") || line.includes("--__signaler")) && line.includes(state));
    }, 1_000);
    expect(watchdogs).toBe(true);
    expect(existsSync(join(state, "jobs", "reaped.log"))).toBe(false);
  }, 30_000);

  // The watchdog never signals a group by its number: between its proof and the delivery the group
  // could end and the number go to another group. A live member of the run delivers instead (`kill 0`
  // from inside the group). Here the proofs are forged for a control group of our own whose leader
  // takes the runner's place, and no member of the run exists: nothing may reach the control group.
  for (const path of ["leftover (holder proof)", "deadline (runner proof)"] as const) {
    it(`a ${path} that holds for a group with no member of the run signals nothing`, async () => {
      const state = newState();
      const script = scriptFor(state);
      const run = join(state, "jobs", "runs", "forged");
      mkdirSync(run, { recursive: true });
      const exitFile = join(run, "exit");
      const got = join(state, "control-got");
      const cmdPidFile = join(state, "control-cmd");
      const control = spawn(
        "sh",
        ["-c", `trap "echo got >> '${got}'" TERM; sleep 600 & echo $! > '${cmdPidFile}'; while :; do wait; done`],
        { detached: true, stdio: "ignore" },
      );
      const leader = control.pid ?? 0;
      expect(leader).toBeGreaterThan(0);
      try {
        expect(
          await waitUntil(() => existsSync(cmdPidFile) && readFileSync(cmdPidFile, "utf8").trim() !== "", 3_000),
        ).toBe(true);
        const cmdPid = readFileSync(cmdPidFile, "utf8").trim();
        const holderPath = path.startsWith("leftover");
        if (holderPath) writeFileSync(exitFile, "0\n");
        else writeFileSync(`${exitFile}.cmdpid`, `${cmdPid}\n`);
        const shims = join(state, "shims");
        mkdirSync(shims);
        const forgeRunner = holderPath
          ? ""
          : `"-ww -o command= -p ${leader}") echo "sh x --__runner c /l ${exitFile} d j p"; exit 0 ;;\n`;
        const forgeHolder = holderPath
          ? `"-A -ww -o pgid= -o stat= -o command=") /bin/ps "$@"; echo "${leader} S sh x --__holder ${exitFile}"; exit 0 ;;\n`
          : "";
        writeFileSync(
          join(shims, "ps"),
          `#!/bin/sh\ncase "$*" in\n${forgeRunner}${forgeHolder}esac\nexec /bin/ps "$@"\n`,
          {
            mode: 0o755,
          },
        );
        const result = spawnSync(
          script,
          ["--__watchdog", String(leader), exitFile, join(run, "detach"), join(run, "job"), "500", "500"],
          { encoding: "utf8", timeout: 20_000, env: envFor(state, { PATH: `${shims}:${process.env.PATH}` }) },
        );
        expect(result.status).toBe(0);
        expect(existsSync(got)).toBe(false);
        expect(alive(leader)).toBe(true);
        expect(alive(Number(cmdPid))).toBe(true);
        // The request was withdrawn, no outcome was published, nothing was recorded.
        expect(existsSync(`${run}.sig`)).toBe(false);
        expect(existsSync(`${exitFile}.deadline`)).toBe(false);
        expect(existsSync(`${exitFile}.claim`)).toBe(false);
        expect(existsSync(join(state, "jobs", "reaped.log"))).toBe(false);
      } finally {
        try {
          process.kill(-leader, "SIGKILL");
        } catch {
          // no-cause: the control group may already be gone.
        }
      }
    }, 30_000);
  }
});
