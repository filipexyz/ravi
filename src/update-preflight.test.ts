import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { spawn } from "bun";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { supervisorRefusalCode } from "./cli/commands/update.js";
import { resolveManagedRuntimeTargetFromPackageRoot } from "./managed-runtime.js";
import {
  boundedStabilityWindowMs,
  buildManagedRuntimeRebindSupervisorInvocation,
  configuredStabilityWindowMs,
  decodeManagedRuntimeRebindRequest,
  MANAGED_RUNTIME_REBIND_TIMEOUT_MS,
  MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV,
  maybeRunManagedRuntimeRebindFromEnv,
  observeStableManagedRuntime,
  readSupervisorRefusal,
  rebindManagedRuntimeProcesses,
  recordSupervisorRefusal,
  SUPERVISOR_EXIT_MARGIN_MS,
  type SupervisorStabilityPlan,
  supervisorStabilityPlan,
  UPDATE_IN_PROGRESS,
} from "./managed-runtime-rebind.js";
import type { Pm2Process } from "./pm2.js";
import { updateRollbackReserveMs } from "./update-budget.js";
import { observeRuntimeBoot, retireManagedRuntimeBoot, writeRuntimeBootReceipt } from "./runtime-process-identity.js";
import {
  assertFenceAdoptionWaypoint,
  compareRaviVersions,
  FENCE_ADOPTION_MINIMUM_RELEASE,
  readPreparedStateRelease,
  UPDATE_WAYPOINT_REQUIRED,
  UpdateWaypointRequiredError,
} from "./update-preflight.js";

const REBIND_ENV = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";

function writeStateDb(stateDir: string, markers: string[] | null): void {
  const db = new Database(join(stateDir, "ravi.db"));
  try {
    db.exec("CREATE TABLE sessions (id TEXT PRIMARY KEY)");
    if (markers) {
      db.exec("CREATE TABLE state_schema_versions (component TEXT PRIMARY KEY, version TEXT NOT NULL)");
      const insert = db.query("INSERT INTO state_schema_versions (component, version) VALUES (?, ?)");
      for (const [index, version] of markers.entries()) insert.run(`c${index}`, version);
    }
  } finally {
    db.close();
  }
}

function pm2(name: string, pid: number, startedAt = 1_000, status = "online"): Pm2Process {
  return { name, pm_id: name === "ravi" ? 0 : 1, pid, status, cpu: 0, memory: 0, createdAt: 1_000, startedAt };
}

describe("release order", () => {
  it("compares releases numerically and ignores a prerelease suffix or a v prefix", () => {
    expect(compareRaviVersions("3.261113.2", "3.261019.1")).toBe(1);
    expect(compareRaviVersions("3.261019.1", "3.261113.2")).toBe(-1);
    expect(compareRaviVersions("v3.261113.2", "3.261113.2-rc.1")).toBe(0);
    expect(compareRaviVersions("3.261113.10", "3.261113.9")).toBe(1);
  });
});

describe("release that last prepared the state", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ravi-update-preflight-"));
  });
  afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

  it("is null without a database or without readiness markers", () => {
    expect(readPreparedStateRelease(stateDir)).toBeNull();
    writeStateDb(stateDir, null);
    expect(readPreparedStateRelease(stateDir)).toBeNull();
  });

  it("is the newest release among the markers, ignoring malformed ones", () => {
    writeStateDb(stateDir, ["1:3.261019.1", "1:3.261113.2", "garbage", "2:9.9.9"]);
    expect(readPreparedStateRelease(stateDir)).toBe("3.261113.2");
  });
});

describe("fence adoption waypoint", () => {
  it("lets a fenced state or a state prepared by 3.261113.2 or later through", () => {
    for (const preparedRelease of [null, "3.261019.1"]) {
      expect(() =>
        assertFenceAdoptionWaypoint({ readiness: "ready", preparedRelease, targetVersion: "3.261119.9" }),
      ).not.toThrow();
    }
    for (const preparedRelease of [FENCE_ADOPTION_MINIMUM_RELEASE, "3.261117.4"]) {
      expect(() =>
        assertFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease, targetVersion: "3.261119.9" }),
      ).not.toThrow();
    }
  });

  it("refuses a pre-fence state from an older release, or one without markers, with the exact commands", () => {
    for (const preparedRelease of ["3.261019.1", null]) {
      let refusal: unknown;
      try {
        assertFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease, targetVersion: "3.261119.9" });
      } catch (error) {
        refusal = error;
      }
      expect(refusal).toBeInstanceOf(UpdateWaypointRequiredError);
      const message = (refusal as Error).message;
      expect((refusal as UpdateWaypointRequiredError).code).toBe(UPDATE_WAYPOINT_REQUIRED);
      expect(message).toContain("Nothing was stopped");
      // 3.261113.2 appears only as the oldest accepted state, never as the release to install.
      expect(message).toContain(
        "only once Ravi 3.261113.2 or later prepared it; this state goes through Ravi 3.261113.3",
      );
      expect(message).not.toContain("ravi update --version 3.261113.2");
      expect(message).not.toContain("ravi update --version");
      expect(message).toContain("ravi update --next");
      expect(message).toContain("installed package is already Ravi 3.261119.9");
    }
  });
});

describe("waypoint for a daemon with no boot record", () => {
  it("says why the update could not tell its release, and asks for --running-release only when that settles it", () => {
    const asks = new UpdateWaypointRequiredError(null, "3.261120.1", null, {
      reason: "PM2 recorded no version for the daemon",
      askOperator: true,
    }).message;
    expect(asks).toContain(
      "That daemon wrote no boot record (releases before 3.261104.2), and PM2 recorded no version for the daemon.",
    );
    expect(asks).toContain("run the same `ravi update` from a terminal with `--running-release <release>`");
    expect(asks).not.toContain("ravi update --version");

    const refuses = new UpdateWaypointRequiredError(null, "3.261120.1", null, {
      reason: "PM2 recorded Ravi 3.261105.0 for the daemon, a release that writes a boot record",
      askOperator: false,
    }).message;
    expect(refuses).toContain("a release that writes a boot record.");
    expect(refuses).not.toContain("--running-release <release>");
    expect(refuses).not.toContain("ravi update --version");

    expect(new UpdateWaypointRequiredError(null, "3.261120.1").message).not.toContain("boot record");
  });
});

describe("waypoint for a source checkout", () => {
  it("gives checkout steps, since a source install does not accept --version", () => {
    let refusal: unknown;
    try {
      assertFenceAdoptionWaypoint({
        readiness: "adopt-on-start",
        preparedRelease: null,
        targetVersion: "3.261119.9",
        sourceCheckout: "/src/my $proj's ravi",
      });
    } catch (error) {
      refusal = error;
    }
    const message = (refusal as Error).message;
    // Exact commands: the path in POSIX single quotes (`$` and quotes included), the tag fetched first, and the
    // restart flag the command requires.
    expect(message).toContain("git -C '/src/my $proj'\\''s ravi' fetch --tags");
    expect(message).toContain(`git -C '/src/my $proj'\\''s ravi' switch --detach v3.261113.3`);
    expect(message).toContain('ravi daemon restart -m "waypoint"');
    expect(message).toContain("ravi channels restart");
    expect(message).toContain("checkout is already Ravi 3.261119.9");
    expect(message).not.toContain("ravi update --version");
  });
});

describe("stability window", () => {
  const converged = () => true;

  function clock() {
    let now = 0;
    return { now: () => now, wait: async (ms: number) => void (now += ms) };
  }

  it("reports success after the window when the same processes stay online", async () => {
    const time = clock();
    const processes = [pm2("ravi", 10), pm2("ravi-channels", 11)];
    let reads = 0;
    const stable = await observeStableManagedRuntime({
      getProcesses: () => {
        reads += 1;
        return processes;
      },
      isConverged: converged,
      windowMs: 30_000,
      pollMs: 1_000,
      ...time,
    });
    expect(stable).toBe(true);
    expect(time.now()).toBe(30_000);
    expect(reads).toBe(31);
  });

  it("fails on a restart inside the window: a new pid or start time", async () => {
    for (const restarted of [pm2("ravi", 99), pm2("ravi", 10, 5_000)]) {
      const time = clock();
      const stable = await observeStableManagedRuntime({
        getProcesses: () =>
          time.now() < 5_000 ? [pm2("ravi", 10), pm2("ravi-channels", 11)] : [restarted, pm2("ravi-channels", 11)],
        isConverged: converged,
        windowMs: 30_000,
        pollMs: 1_000,
        ...time,
      });
      expect(stable).toBe(false);
      expect(time.now()).toBe(5_000);
    }
  });

  it("fails when the runtime stops being converged", async () => {
    const time = clock();
    const processes = [pm2("ravi", 10), pm2("ravi-channels", 11)];
    const stable = await observeStableManagedRuntime({
      getProcesses: () => processes,
      isConverged: () => time.now() < 3_000,
      windowMs: 30_000,
      pollMs: 1_000,
      ...time,
    });
    expect(stable).toBe(false);
  });

  it("counts slow PM2 reads inside the window, so it ends by its deadline", async () => {
    const time = clock();
    const processes = [pm2("ravi", 10), pm2("ravi-channels", 11)];
    const stable = await observeStableManagedRuntime({
      // Every read takes 4 s: without accounting for it, the window overran by two reads.
      getProcesses: () => {
        void time.wait(4_000);
        return processes;
      },
      isConverged: converged,
      windowMs: 10_000,
      pollMs: 1_000,
      ...time,
    });
    expect(stable).toBe(true);
    expect(time.now()).toBeLessThanOrEqual(10_000);
  });

  it("ends by the deadline of the CLI that waits for the supervisor", () => {
    expect(boundedStabilityWindowMs({ windowMs: 30_000, now: 0 })).toBe(30_000);
    expect(boundedStabilityWindowMs({ windowMs: 30_000, deadlineMs: 50_000, now: 40_000 })).toBe(10_000);
    expect(boundedStabilityWindowMs({ windowMs: 30_000, deadlineMs: 50_000, now: 60_000 })).toBe(0);
  });

  it("gives no window to a CLI that declares no budget, and ends a declared one before that wait runs out", () => {
    // 3.261113.2 and older declare nothing and wait 30 s; 3.261113.3 to this change wait 90 s.
    expect(supervisorStabilityPlan(undefined, 1_000)).toEqual({ stabilityWindowMs: 0 });
    expect(supervisorStabilityPlan("soon", 1_000)).toEqual({ stabilityWindowMs: 0 });
    // This CLI's whole budget: the cutover (window included) ends early enough to leave the rollback its reserve.
    const cutover = 1_000 + MANAGED_RUNTIME_REBIND_TIMEOUT_MS - updateRollbackReserveMs(30_000);
    expect(supervisorStabilityPlan(String(MANAGED_RUNTIME_REBIND_TIMEOUT_MS), 1_000, 30_000)).toEqual({
      stabilityDeadlineMs: cutover,
      cutoverDeadlineMs: cutover,
    });
    // A declared budget is capped at five times the CLI's own wait.
    const capped = 1_000 + MANAGED_RUNTIME_REBIND_TIMEOUT_MS * 5 - updateRollbackReserveMs(30_000);
    expect(supervisorStabilityPlan("99999999", 1_000, 30_000)).toEqual({
      stabilityDeadlineMs: capped,
      cutoverDeadlineMs: capped,
    });
    // The previous CLI declared 900 s, below this release's budget: no cutover deadline, the window ends by its wait.
    expect(supervisorStabilityPlan("900000", 1_000, 30_000)).toEqual({ stabilityDeadlineMs: 1_000 + 900_000 - 10_000 });
    expect(SUPERVISOR_EXIT_MARGIN_MS).toBe(10_000);
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      { bundlePath: "/opt/ravi/dist/bundle/index.js", cwd: "/opt/ravi", version: "3.261119.9" },
      [pm2("ravi", 10)],
      { PATH: "/usr/bin" },
    );
    expect(invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]).toBe(String(MANAGED_RUNTIME_REBIND_TIMEOUT_MS));
  });
});

it("the update supervisor keeps the caller's environment; only its own pm2 calls get the PM2 list", () => {
  const invocation = buildManagedRuntimeRebindSupervisorInvocation(
    { bundlePath: "/opt/ravi/dist/bundle/index.js", cwd: "/opt/ravi", version: "3.261119.9" },
    [pm2("ravi", 10)],
    { PATH: "/usr/bin", RAVI_TEST_SUPERVISOR_ONLY: "kept", RAVI_CONTEXT_KEY: "stale" },
  );
  // Not on the PM2 list: the supervisor is a Ravi CLI and must still receive it.
  expect(invocation.env.RAVI_TEST_SUPERVISOR_ONLY).toBe("kept");
  expect(invocation.env.RAVI_CONTEXT_KEY).toBe("");
});

describe("GitHub release supervisor launch", () => {
  let state: string;
  beforeEach(() => {
    state = realpathSync(mkdtempSync(join(tmpdir(), "ravi-supervisor-")));
  });
  afterEach(() => rmSync(state, { recursive: true, force: true }));

  function release() {
    return runtimePackageAt(join(state, "distribution", "releases", "a".repeat(64), "package"), "3.261201.1").target;
  }

  for (const recoveryId of [undefined, "b".repeat(64)]) {
    it(`pins the offline environment for ${recoveryId ? "recovery" : "update"} and keeps the new request`, () => {
      const target = release();
      const stale = join(state, "old bun");
      mkdirSync(stale);
      const discarded = {
        RAVI_DAEMON_CMD: "other",
        RAVI_REPO: stale,
        BUN_OPTIONS: "old",
        BUN_CONFIG_PRELOAD: "old",
        NODE_OPTIONS: "old",
        NODE_PATH: stale,
      };
      const caller = {
        ...discarded,
        PATH: "/usr/bin",
        RAVI_STATE_DIR: relative(process.cwd(), state),
        RAVI_PM2_EXECUTABLE: join(stale, "bun"),
        RAVI_CONTEXT_KEY: "old",
        [REBIND_ENV]: "old",
        BUN_CONFIG_INSTALL_AUTO: "auto",
      };
      const { command, args, cwd, env } = buildManagedRuntimeRebindSupervisorInvocation(target, [], caller, {
        recoveryId,
      });
      expect(command).toBe(process.execPath);
      expect(cwd).toBe(target.cwd);
      expect(args).toEqual(["--no-install", "--no-env-file", "--config=/dev/null", target.bundlePath]);
      expect(env.RAVI_PM2_EXECUTABLE).toBe(command);
      expect(env.PATH.split(delimiter)).not.toContain(stale);
      expect(env.RAVI_STATE_DIR).toBe(state);
      expect(env.RAVI_BUNDLE).toBe(target.bundlePath);
      expect(env.RAVI_DAEMON_CWD).toBe(cwd);
      expect(env.RAVI_CONTEXT_KEY).toBe("");
      expect(env.BUN_CONFIG_INSTALL_AUTO).toBe("disable");
      for (const key of Object.keys(discarded)) expect(env[key]).toBeUndefined();
      const request = decodeManagedRuntimeRebindRequest(env[REBIND_ENV]);
      expect(request.schemaVersion).toBe(recoveryId ? 3 : 1);
      expect(request.recoveryId).toBe(recoveryId);
      expect(request.target).toEqual(target);
      expect(env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]).toBe(String(MANAGED_RUNTIME_REBIND_TIMEOUT_MS));
    });
  }

  it("refuses conflicting release routing in the selected state before launch", () => {
    const target = release();
    writeFileSync(join(state, ".env"), "RAVI_DAEMON_CMD=other\n");
    expect(() => buildManagedRuntimeRebindSupervisorInvocation(target, [], { RAVI_STATE_DIR: state })).toThrow(
      "state file overrides release routing",
    );
  });

  it("leaves a source supervisor on the checkout launch path", () => {
    const { target } = runtimePackageAt(join(state, "checkout"), "3.261201.1");
    mkdirSync(join(target.cwd, ".git"));
    const { args, env } = buildManagedRuntimeRebindSupervisorInvocation(target, [], {
      RAVI_STATE_DIR: state,
      BUN_CONFIG_INSTALL_AUTO: "auto",
    });
    expect(args).toEqual([target.bundlePath]);
    expect(env.RAVI_REPO).toBe(target.cwd);
    expect(env.BUN_CONFIG_INSTALL_AUTO).toBe("auto");
  });
});

describe("supervisor refusal reaches the CLI", () => {
  let stateDir: string;
  let inheritedStateDir: string | undefined;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ravi-update-refusal-"));
    inheritedStateDir = process.env.RAVI_STATE_DIR;
    process.env.RAVI_STATE_DIR = stateDir;
  });

  afterEach(() => {
    delete process.env[REBIND_ENV];
    delete process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
    if (inheritedStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = inheritedStateDir;
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("passes the starting CLI's window plan to the rebind, and none to a CLI that declares no budget", async () => {
    const packageRoot = join(stateDir, "package");
    mkdirSync(join(packageRoot, "dist", "bundle"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "3.261119.9" }));
    writeFileSync(join(packageRoot, "dist", "bundle", "index.js"), "");
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      {
        bundlePath: realpathSync(join(packageRoot, "dist", "bundle", "index.js")),
        cwd: realpathSync(packageRoot),
        version: "3.261119.9",
      },
      [pm2("ravi", 10), pm2("ravi-channels", 11)],
      { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir },
    );
    type RebindOptions = NonNullable<Parameters<typeof rebindManagedRuntimeProcesses>[2]>;
    const plans: RebindOptions[] = [];
    const rebind = async (_previous: unknown, _target: unknown, plan?: RebindOptions) => {
      plans.push({ ...plan });
      return true;
    };
    // A CLI from 3.261113.2 sends the request and no budget (it gives up after 30 s).
    process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
    expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).toBe(true);
    // This CLI also declares how long it waits.
    process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
    process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
    // The supervisor anchors the deadline when the CLI spawned it (its own start), not when it reads its budget.
    const uptime = spyOn(process, "uptime").mockReturnValue(12);
    const spawnedAt = Date.now() - 12_000;
    try {
      expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).toBe(true);
    } finally {
      uptime.mockRestore();
    }
    expect(plans[0]).toEqual({ stabilityWindowMs: 0, plannedUpdate: true });
    const expectedDeadline =
      spawnedAt +
      Number(invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]) -
      updateRollbackReserveMs(configuredStabilityWindowMs(process.env));
    expect(plans[1]).toMatchObject({ plannedUpdate: true });
    expect(plans[1]?.stabilityWindowMs).toBeUndefined();
    expect(Math.abs((plans[1]?.stabilityDeadlineMs ?? 0) - expectedDeadline)).toBeLessThan(1_000);
    expect(plans[1]?.cutoverDeadlineMs).toBe(plans[1]?.stabilityDeadlineMs);
  });

  it("carries --running-release from the CLI to the rebind, and refuses a request with anything else", async () => {
    const packageRoot = join(stateDir, "package");
    mkdirSync(join(packageRoot, "dist", "bundle"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "3.261119.9" }));
    writeFileSync(join(packageRoot, "dist", "bundle", "index.js"), "");
    const target = {
      bundlePath: realpathSync(join(packageRoot, "dist", "bundle", "index.js")),
      cwd: realpathSync(packageRoot),
      version: "3.261119.9",
    };
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      target,
      [pm2("ravi", 10)],
      { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir },
      { declaredRunningRelease: "3.261101.3" },
    );
    const plans: unknown[] = [];
    const rebind = async (_previous: unknown, _target: unknown, plan?: unknown) => {
      plans.push(plan);
      return true;
    };
    process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
    expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).toBe(true);
    expect(plans).toEqual([{ stabilityWindowMs: 0, plannedUpdate: true, declaredRunningRelease: "3.261101.3" }]);

    // Without the flag, the request and the plan are what they were.
    const plain = buildManagedRuntimeRebindSupervisorInvocation(target, [pm2("ravi", 10)], { PATH: "/usr/bin" });
    process.env[REBIND_ENV] = plain.env[REBIND_ENV];
    expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).toBe(true);
    expect(plans[1]).toEqual({ stabilityWindowMs: 0, plannedUpdate: true });

    const malformed = JSON.parse(Buffer.from(invocation.env[REBIND_ENV]!, "base64url").toString("utf8"));
    malformed.declaredRunningRelease = "latest";
    process.env[REBIND_ENV] = Buffer.from(JSON.stringify(malformed)).toString("base64url");
    await expect(maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).rejects.toThrow(
      "Invalid managed runtime rebind request",
    );
    expect(plans).toHaveLength(2);
  });

  it("refuses a second supervisor while another one holds the update lock, before any stop", async () => {
    const packageRoot = join(stateDir, "package");
    mkdirSync(join(packageRoot, "dist", "bundle"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "3.261119.9" }));
    writeFileSync(join(packageRoot, "dist", "bundle", "index.js"), "");
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      {
        bundlePath: realpathSync(join(packageRoot, "dist", "bundle", "index.js")),
        cwd: realpathSync(packageRoot),
        version: "3.261119.9",
      },
      [pm2("ravi", 10), pm2("ravi-channels", 11)],
      { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir },
    );
    let rebinds = 0;
    const rebind = async () => {
      rebinds += 1;
      return true;
    };
    // Another supervisor, in another process, holds the lock for its whole life.
    const holder = join(stateDir, "holder.ts");
    writeFileSync(
      holder,
      `import { acquireSchemaFileLock } from ${JSON.stringify(join(process.cwd(), "src/db/schema-lock.ts"))};\n` +
        `acquireSchemaFileLock(${JSON.stringify(join(stateDir, "updates", "update.lock"))}, 0);\n` +
        'console.log("held");\nsetInterval(() => {}, 1_000);\n',
    );
    const other = spawn([process.execPath, holder], { stdout: "pipe", stderr: "inherit" });
    try {
      const { value } = await other.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toContain("held");
      const since = Date.now();
      process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
      await expect(maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).rejects.toThrow(UPDATE_IN_PROGRESS);
      expect(rebinds).toBe(0);
      expect(readSupervisorRefusal(since, stateDir)?.code).toBe(UPDATE_IN_PROGRESS);
    } finally {
      other.kill();
      await other.exited;
    }
    // The lock goes with its process: the next supervisor runs.
    process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
    expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, rebind)).toBe(true);
    expect(rebinds).toBe(1);
  });

  it("reads back only a refusal recorded since the supervisor started", () => {
    const before = Date.now();
    recordSupervisorRefusal(UPDATE_WAYPOINT_REQUIRED, "waypoint first", stateDir);
    expect(readSupervisorRefusal(before, stateDir)).toMatchObject({
      code: UPDATE_WAYPOINT_REQUIRED,
      message: "waypoint first",
    });
    expect(readSupervisorRefusal(Date.now() + 60_000, stateDir)).toBeNull();
    rmSync(join(stateDir, "updates"), { recursive: true, force: true });
    expect(readSupervisorRefusal(before, stateDir)).toBeNull();
  });

  it("keeps a recorded code that looks like one", () => {
    expect(supervisorRefusalCode(UPDATE_WAYPOINT_REQUIRED)).toBe(UPDATE_WAYPOINT_REQUIRED);
    expect(supervisorRefusalCode("not a code; rm -rf")).toBe("UPDATE_FAILED");
  });

  it("refuses a pre-fence state without the waypoint before any stop, and records why", async () => {
    // No readiness markers and no fence: the state of a host still on 3.261019.1.
    writeStateDb(stateDir, null);
    const packageRoot = join(stateDir, "package");
    mkdirSync(join(packageRoot, "dist", "bundle"), { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "3.261119.9" }));
    writeFileSync(join(packageRoot, "dist", "bundle", "index.js"), "");
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      {
        bundlePath: realpathSync(join(packageRoot, "dist", "bundle", "index.js")),
        cwd: realpathSync(packageRoot),
        version: "3.261119.9",
      },
      [pm2("ravi", 10), pm2("ravi-channels", 11)],
      { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir },
    );
    process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
    process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
    const since = Date.now();
    await expect(maybeRunManagedRuntimeRebindFromEnv(() => false)).rejects.toThrow(UPDATE_WAYPOINT_REQUIRED);
    expect(process.env[REBIND_ENV]).toBeUndefined();
    expect(process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]).toBeUndefined();
    const refusal = readSupervisorRefusal(since, stateDir);
    expect(refusal?.code).toBe(UPDATE_WAYPOINT_REQUIRED);
    expect(refusal?.message).not.toContain("ravi update --version");
    expect(existsSync(join(stateDir, "ravi.db"))).toBe(true);
  });
});

/** `under`: a bun home, so the package sits where `bun add -g` puts it (`<under>/install/global/node_modules/ravi.bot`). */
function runtimePackage(version: string, under?: string) {
  const root = under
    ? join(under, "install", "global", "node_modules", "ravi.bot")
    : realpathSync(mkdtempSync(join(tmpdir(), "ravi-window-runtime-")));
  return runtimePackageAt(root, version);
}

function runtimePackageAt(root: string, version: string) {
  const bundlePath = join(root, "dist", "bundle", "index.js");
  mkdirSync(join(root, "dist", "bundle"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ravi.bot", version }), "utf8");
  writeFileSync(bundlePath, "", "utf8");
  const target = resolveManagedRuntimeTargetFromPackageRoot(root);
  if (!target) throw new Error(`fixture package ${root} has no runtime target`);
  return { root, bundlePath: realpathSync(bundlePath), target };
}

function managedProcess(
  name: "ravi" | "ravi-channels",
  bundlePath: string,
  cwd: string,
  overrides: Partial<Pm2Process> = {},
): Pm2Process {
  return {
    name,
    pm_id: name === "ravi" ? 1 : 2,
    pid: name === "ravi" ? 101 : 202,
    status: "online",
    cpu: 0,
    memory: 0,
    execPath: name === "ravi" ? bundlePath : "/usr/local/bin/bun",
    cwd,
    args: name === "ravi" ? ["daemon", "run"] : [bundlePath, "channels", "run"],
    createdAt: 2,
    ...overrides,
  };
}

type WindowScenario = {
  plan: SupervisorStabilityPlan;
  /** A deadline this long after the window starts (the CLI's wait). */
  deadlineAfterMs?: number;
  daemonRestartAfterMs?: number;
  runnerRestartAfterMs?: number;
  /** The runner stays online with the same PID, and is refused by the state guard: it takes its boot receipt back. */
  runnerRefusedAfterMs?: number;
  daemonLeavesReadyAfterMs?: number;
  channelsOnline?: boolean;
  /** The PATH PM2 recorded for each predecessor (`pm2_env.PATH`). */
  predecessorPaths?: { ravi?: string; "ravi-channels"?: string };
  /** A bun home to install the target package under (the test creates and removes it). */
  targetUnder?: string;
  /** The PATH of the shell that ran the update, as the supervisor inherits it. */
  callerPath?: string;
  installationCa?: string;
  relativeSupervisorState?: boolean;
  /** Each `pm2 start`: the process, PATH and additional trust bundle its environment carried. */
  onStart?: (name: "ravi" | "ravi-channels", path: string | undefined, ca: string | undefined) => void;
};

/**
 * The real rebind, from a release on 3.261019.1 to 3.261119.9, against a fake PM2 and a fake clock. The window
 * starts at the first clock read after the final `pm2 save`; the scenario's events are relative to it.
 */
async function rebindWithWindow(scenario: WindowScenario): Promise<{ ok: boolean; windowElapsedMs: number }> {
  const inherited = process.env.RAVI_STATE_DIR;
  const originalCwd = process.cwd();
  const caller = realpathSync(mkdtempSync(join(tmpdir(), "ravi-window-state-")));
  const stateDir = scenario.relativeSupervisorState ? join(caller, "state") : caller;
  if (scenario.relativeSupervisorState) mkdirSync(stateDir);
  process.env.RAVI_STATE_DIR = stateDir;
  const inheritedPath = process.env.PATH;
  if (scenario.callerPath !== undefined) process.env.PATH = scenario.callerPath;
  const next = runtimePackage("3.261119.9", scenario.targetUnder);
  const old = runtimePackage("3.261019.1");
  try {
    const envFile = join(stateDir, ".env");
    const bundleTime = statSync(next.bundlePath).mtimeMs;
    if (scenario.installationCa) {
      writeFileSync(envFile, `NODE_EXTRA_CA_CERTS=${scenario.installationCa}\n`);
      // Force a later write even on a fast filesystem. A bundle-only clock would mark this boot stale.
      const later = new Date(bundleTime + 2_000);
      utimesSync(envFile, later, later);
    }
    const recordedPath = (name: "ravi" | "ravi-channels") => {
      const path = scenario.predecessorPaths?.[name];
      return path === undefined ? {} : { pathEnv: path };
    };
    let processes: Pm2Process[] = [
      managedProcess("ravi", old.bundlePath, old.root, { pid: 10, createdAt: 1, ...recordedPath("ravi") }),
      ...(scenario.channelsOnline === false
        ? []
        : [
            managedProcess("ravi-channels", old.bundlePath, old.root, {
              pid: 20,
              createdAt: 1,
              ...recordedPath("ravi-channels"),
            }),
          ]),
    ];
    const previous = processes.map(({ name, status, pid, createdAt }) => ({
      name,
      status,
      pid,
      createdAt: createdAt ?? null,
    }));
    let t = 1_000_000;
    let saved = false;
    let windowStart: number | null = null;
    const after = (ms: number | undefined) => ms !== undefined && windowStart !== null && t - windowStart >= ms;
    const deps: NonNullable<Parameters<typeof rebindManagedRuntimeProcesses>[2]> = {
      bunPath: process.execPath,
      assertPrepared: () => "ready",
      runnerEnv: () => ({}),
      pidAlive: () => true,
      now: () => {
        if (saved && windowStart === null) windowStart = t;
        return t;
      },
      wait: async (ms: number) => {
        t += ms;
      },
      schemaPhase: (process) =>
        process.pid !== 11 ? null : after(scenario.daemonLeavesReadyAfterMs) ? "waiting" : "ready",
      getProcesses: () => {
        if (after(scenario.runnerRefusedAfterMs)) retireManagedRuntimeBoot("ravi-channels", 21, stateDir);
        return processes.map((process) => {
          if (process.name === "ravi" && after(scenario.daemonRestartAfterMs))
            return { ...process, pid: 99, startedAt: (process.startedAt ?? 0) + 5_000 };
          if (process.name === "ravi-channels" && after(scenario.runnerRestartAfterMs))
            return { ...process, pid: 98, startedAt: (process.startedAt ?? 0) + 5_000 };
          return process;
        });
      },
      run: async (_command: string, args: string[], options?: { env?: NodeJS.ProcessEnv }) => {
        if (args[0] === "delete") {
          processes = processes.filter((process) => String(process.pm_id) !== args[1]);
        } else if (args[0] === "start") {
          const name = args[args.indexOf("--name") + 1] as "ravi" | "ravi-channels";
          if (name === "ravi" && scenario.relativeSupervisorState) expect(options?.env?.RAVI_STATE_DIR).toBe(stateDir);
          scenario.onStart?.(name, options?.env?.PATH, options?.env?.NODE_EXTRA_CA_CERTS);
          const envTime = existsSync(envFile) ? statSync(envFile).mtimeMs : 0;
          const startedAt = Math.ceil(Math.max(bundleTime, envTime)) + 1;
          const pid = name === "ravi" ? 11 : 21;
          processes.push(managedProcess(name, next.bundlePath, next.root, { pid, createdAt: 2, startedAt }));
          writeRuntimeBootReceipt({
            ...observeRuntimeBoot({
              bundlePath: next.bundlePath,
              runningVersion: next.target.version,
              envFile,
              now: startedAt,
            }),
            schemaVersion: 1,
            name,
            pid,
            startedAt,
          });
        } else if (args[0] === "save") {
          saved = true;
        }
        return { success: true, output: "" };
      },
      ...scenario.plan,
    };
    if (scenario.deadlineAfterMs !== undefined) {
      const deadlineAfterMs = scenario.deadlineAfterMs;
      // Read when the window is sized, right after convergence.
      Object.defineProperty(deps, "stabilityDeadlineMs", { get: () => (windowStart ?? t) + deadlineAfterMs });
    }
    if (scenario.relativeSupervisorState) {
      mkdirSync(join(next.root, "state"));
      writeFileSync(join(next.root, "state", ".env"), "NODE_EXTRA_CA_CERTS=/target.pem\n");
      process.chdir(caller);
      process.env.RAVI_STATE_DIR = "state";
      const invocation = buildManagedRuntimeRebindSupervisorInvocation(next.target, processes);
      expect(invocation.env.RAVI_STATE_DIR).toBe(stateDir);
      expect(invocation.cwd).toBe(next.root);
      process.chdir(invocation.cwd);
      process.env.RAVI_STATE_DIR = invocation.env.RAVI_STATE_DIR;
      const inheritedRequest = process.env[REBIND_ENV];
      const inheritedBudget = process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
      try {
        process.env[REBIND_ENV] = invocation.env[REBIND_ENV];
        process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
        const ok = await maybeRunManagedRuntimeRebindFromEnv(
          () => false,
          (snapshot, target) => rebindManagedRuntimeProcesses(snapshot, target, deps),
        );
        return { ok, windowElapsedMs: windowStart === null ? 0 : t - windowStart };
      } finally {
        if (inheritedRequest === undefined) delete process.env[REBIND_ENV];
        else process.env[REBIND_ENV] = inheritedRequest;
        if (inheritedBudget === undefined) delete process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
        else process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = inheritedBudget;
      }
    }
    const ok = await rebindManagedRuntimeProcesses(previous, next.target, deps);
    return { ok, windowElapsedMs: windowStart === null ? 0 : t - windowStart };
  } finally {
    if (scenario.relativeSupervisorState) process.chdir(originalCwd);
    if (inheritedPath === undefined) delete process.env.PATH;
    else process.env.PATH = inheritedPath;
    rmSync(next.root, { recursive: true, force: true });
    rmSync(old.root, { recursive: true, force: true });
    if (inherited === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = inherited;
    rmSync(caller, { recursive: true, force: true });
  }
}

it("the update supervisor keeps the caller's relative state and CA after changing to the target directory", async () => {
  const starts: Array<[string, string | undefined]> = [];
  const result = await rebindWithWindow({
    plan: { stabilityWindowMs: 0 },
    relativeSupervisorState: true,
    installationCa: "/caller.pem",
    onStart: (name, _path, ca) => starts.push([name, ca]),
  });
  expect(result.ok).toBe(true);
  expect(starts).toEqual([
    ["ravi", "/caller.pem"],
    ["ravi-channels", undefined],
  ]);
});

it("the update passes the installation CA only to the daemon registration", async () => {
  const starts: Array<[string, string | undefined]> = [];
  const result = await rebindWithWindow({
    plan: { stabilityWindowMs: 0 },
    installationCa: "/installation.pem",
    onStart: (name, _path, ca) => starts.push([name, ca]),
  });
  expect(result.ok).toBe(true);
  expect(starts).toEqual([
    ["ravi", "/installation.pem"],
    ["ravi-channels", undefined],
  ]);
});

describe("the update's successors keep the PATH of the processes they replace", () => {
  // `ravi update` run over a non-interactive SSH command: no ~/.bun/bin, where `omni` and the other global tools live.
  const SSH_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const LOGIN_PATH = `/root/.bun/bin:${SSH_PATH}`;

  async function startedPaths(scenario: Partial<WindowScenario>) {
    const started: Record<string, string | undefined> = {};
    const result = await rebindWithWindow({
      plan: { stabilityWindowMs: 0 },
      onStart: (name, path) => {
        started[name] = path;
      },
      ...scenario,
    });
    expect(result.ok).toBe(true);
    return started;
  }

  it("starts the daemon and the runner with the bun bin the old ones had, after the caller's own entries", async () => {
    const started = await startedPaths({
      callerPath: SSH_PATH,
      predecessorPaths: { ravi: LOGIN_PATH, "ravi-channels": LOGIN_PATH },
    });
    expect(started.ravi?.startsWith(`${SSH_PATH}:/root/.bun/bin`)).toBe(true);
    // The runner's own environment puts its bun directory in front; the inherited entry still arrives, last.
    expect(started["ravi-channels"]?.endsWith(`${SSH_PATH}:/root/.bun/bin`)).toBe(true);
  });

  it("gives each successor the PATH of its own predecessor", async () => {
    const started = await startedPaths({
      callerPath: "/usr/bin:/bin",
      predecessorPaths: { ravi: "/opt/daemon/bin:/usr/bin", "ravi-channels": "/opt/runner/bin:/usr/bin" },
    });
    expect(started.ravi?.startsWith("/usr/bin:/bin:/opt/daemon/bin")).toBe(true);
    expect(started["ravi-channels"]?.split(":")).toContain("/opt/runner/bin");
  });

  it("leaves the environment as it was when PM2 recorded no PATH for the old process", async () => {
    const started = await startedPaths({ callerPath: SSH_PATH });
    expect(started.ravi?.startsWith(SSH_PATH)).toBe(true);
    expect(started.ravi?.split(":")).not.toContain("/root/.bun/bin");
    expect(started["ravi-channels"]?.split(":")).not.toContain("/root/.bun/bin");
  });

  it("cures a host that already lost the bun bin: the install's own bin is appended even with nothing to inherit", async () => {
    // The NBA after the 3.261130.3 update: no recorded PATH carries ~/.bun/bin any more, and the bun the daemon runs
    // on lives elsewhere (/usr/local/bin), so only the package's location says where its tools are.
    const home = realpathSync(mkdtempSync(join(tmpdir(), "ravi-bun-home-")));
    mkdirSync(join(home, "bin"), { recursive: true });
    try {
      const started = await startedPaths({
        callerPath: SSH_PATH,
        predecessorPaths: { ravi: SSH_PATH, "ravi-channels": SSH_PATH },
        targetUnder: home,
      });
      expect(started.ravi?.split(":")).toContain(join(home, "bin"));
      expect(started["ravi-channels"]?.split(":")).toContain(join(home, "bin"));
      // After the caller's own entries, never before.
      expect(started.ravi?.startsWith(SSH_PATH)).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("stability window wired into the rebind", () => {
  it("holds a stable runtime for the window", async () => {
    const result = await rebindWithWindow({ plan: { stabilityWindowMs: 5_000 } });
    expect(result.ok).toBe(true);
    expect(result.windowElapsedMs).toBeGreaterThanOrEqual(4_000);
  });

  it("fails when the daemon restarts inside the window", async () => {
    expect((await rebindWithWindow({ plan: { stabilityWindowMs: 5_000 }, daemonRestartAfterMs: 2_000 })).ok).toBe(
      false,
    );
  });

  it("fails when the runner restarts inside the window", async () => {
    expect((await rebindWithWindow({ plan: { stabilityWindowMs: 5_000 }, runnerRestartAfterMs: 2_000 })).ok).toBe(
      false,
    );
  });

  it("fails when the runner is refused by the state guard and stays online with the same PID", async () => {
    // PM2 lists it online with the PID that converged for as long as it pauses (30 s), the length of the window.
    const refused = await rebindWithWindow({ plan: { stabilityWindowMs: 30_000 }, runnerRefusedAfterMs: 5_000 });
    expect(refused.ok).toBe(false);
    expect(refused.windowElapsedMs).toBeLessThan(10_000);
    // Without the refusal the same window holds.
    expect((await rebindWithWindow({ plan: { stabilityWindowMs: 30_000 } })).ok).toBe(true);
  });

  it("fails when the daemon leaves ready with the same PID", async () => {
    expect((await rebindWithWindow({ plan: { stabilityWindowMs: 5_000 }, daemonLeavesReadyAfterMs: 2_000 })).ok).toBe(
      false,
    );
  });

  it("ends the window by the CLI's deadline", async () => {
    const result = await rebindWithWindow({
      plan: { stabilityWindowMs: 30_000 },
      deadlineAfterMs: 3_000,
      daemonRestartAfterMs: 4_000,
    });
    expect(result.ok).toBe(true);
    expect(result.windowElapsedMs).toBeLessThanOrEqual(3_500);
  });

  it("watches only what was online before", async () => {
    expect((await rebindWithWindow({ plan: { stabilityWindowMs: 5_000 }, channelsOnline: false })).ok).toBe(true);
  });

  it("answers right after convergence for a CLI that declares no budget (3.261113.2 waits 30 s)", async () => {
    const result = await rebindWithWindow({
      plan: supervisorStabilityPlan(undefined, 0),
      // A restart the default 30 s window would have caught: with no window it is not watched.
      daemonRestartAfterMs: 20_000,
    });
    expect(result.ok).toBe(true);
    expect(result.windowElapsedMs).toBe(0);
  });
});
