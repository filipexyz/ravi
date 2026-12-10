import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { join, relative } from "node:path";
import {
  acquireUpdateSupervisorLock,
  buildManagedRuntimeRebindSupervisorInvocation,
  changedManagedProcesses,
  decodeManagedRuntimeRebindRequest,
  leaveReplaceableWorkingDirectory,
  type ManagedRuntimeSupervisorOutcome,
  MANAGED_RUNTIME_REBIND_ENV,
  maybeRunManagedRuntimeRebindFromEnv,
  readSupervisorRefusal,
  rebindManagedRuntimeProcesses,
  runUpdateSupervisorEntry,
  UpdateRuntimeChangedError,
  UPDATE_IN_PROGRESS,
  updateSupervisorRunning,
} from "./managed-runtime-rebind.js";
import { resolveManagedRuntimeTargetFromPackageRoot } from "./managed-runtime.js";
import { type Pm2Process, stableWorkingDirectory } from "./pm2.js";
import { observeRuntimeBoot, writeRuntimeBootReceipt } from "./runtime-process-identity.js";
import { runUpdate, supervisorOutcomeFailure } from "./cli/commands/update.js";
import { redactDiagnosticText } from "./utils/error-diagnostic.js";
import { requiredFenceAdoptionWaypoint, UPDATE_WAYPOINT_REQUIRED } from "./update-preflight.js";
import { hopThroughWaypoint, type WaypointHopDependencies, waypointPreparedState } from "./update-waypoint.js";
import { pendingUpdateResultNotice } from "./update-result-notice.js";
import {
  globalInstallMethodOf,
  previousReleaseCliEnv,
  haltRunbook,
  readHaltedUpdate,
  readUpdateSupervisorResult,
  recordHaltedUpdate,
  recordUpdateSupervisorResult,
  resolveHaltedUpdate,
  resolveUnreceiptedRollbackPlan,
  resolveUpdateRollbackPlan,
  planOperatorRollback,
  rollBackUpdate,
  superviseOperatorRollback,
  displayedRegistry,
  installerRegistry,
  releaseInRegistry,
  UpdatePreviousReleaseUnavailableError,
  UpdateRollbackUnavailableError,
  UPDATE_ROLLBACK_UNAVAILABLE,
  type UpdateRollbackDependencies,
  type UpdateRollbackPlan,
} from "./update-rollback.js";
import {
  planUpdateSnapshot,
  readUpdateSnapshot,
  takeUpdateSnapshot,
  UPDATE_SNAPSHOT_SPACE,
  UpdateSnapshotRestoreError,
  updateSnapshotManualRestoreCommands,
  updateSnapshotsDir,
  type UpdateSnapshotManifest,
} from "./update-snapshot.js";

const roots: string[] = [];
const inheritedStateDir = process.env.RAVI_STATE_DIR;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  if (inheritedStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = inheritedStateDir;
});

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

/** A global bun install of ravi.bot at `version`, the way `bun install -g` lays it out. */
function globalInstall(version: string) {
  const home = tempDir("ravi-rollback-home-");
  const root = join(home, ".bun", "install", "global", "node_modules", "ravi.bot");
  mkdirSync(join(root, "dist", "bundle"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ravi.bot", version }));
  writeFileSync(join(root, "dist", "bundle", "index.js"), "// bundle\n");
  const target = resolveManagedRuntimeTargetFromPackageRoot(root)!;
  return {
    root: target.cwd,
    target,
    setVersion: (next: string) =>
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ravi.bot", version: next })),
  };
}

function pm2Process(
  name: "ravi" | "ravi-channels",
  bundlePath: string,
  cwd: string,
  overrides: Partial<Pm2Process>,
): Pm2Process {
  return {
    name,
    pm_id: name === "ravi" ? 1 : 2,
    pid: name === "ravi" ? 10 : 20,
    status: "online",
    cpu: 0,
    memory: 0,
    execPath: name === "ravi" ? bundlePath : "/usr/local/bin/bun",
    cwd,
    args: name === "ravi" ? ["daemon", "run"] : [bundlePath, "channels", "run"],
    createdAt: 1,
    ...overrides,
  };
}

function boot(stateDir: string, process: Pm2Process, bundlePath: string, runningVersion: string): void {
  writeRuntimeBootReceipt(
    {
      ...observeRuntimeBoot({
        bundlePath,
        runningVersion,
        envFile: join(stateDir, ".env"),
        now: process.startedAt!,
      }),
      schemaVersion: 1,
      name: process.name as "ravi" | "ravi-channels",
      pid: process.pid,
      startedAt: process.startedAt!,
    },
    stateDir,
  );
}

describe("update rollback plan", () => {
  it("rolls back to the release the daemon proved it was running, in the same global install", () => {
    const stateDir = tempDir("ravi-rollback-state-");
    const install = globalInstall("3.2.0");
    const startedAt = Math.ceil(statSync(install.target.bundlePath).mtimeMs) + 1;
    const daemon = pm2Process("ravi", install.target.bundlePath, install.root, { startedAt });
    const channels = pm2Process("ravi-channels", install.target.bundlePath, install.root, { startedAt });
    boot(stateDir, daemon, install.target.bundlePath, "3.1.0");

    expect(resolveUpdateRollbackPlan({ target: install.target, processes: [daemon, channels], stateDir })).toEqual({
      previousRelease: "3.1.0",
      method: "bun",
      packageRoot: install.root,
      channelsOnline: true,
      evidence: "receipt",
    });
  });

  it("does not roll back without a proven previous release, to the same release, or from a checkout", () => {
    const stateDir = tempDir("ravi-rollback-state-");
    const install = globalInstall("3.2.0");
    const startedAt = Math.ceil(statSync(install.target.bundlePath).mtimeMs) + 1;
    const daemon = pm2Process("ravi", install.target.bundlePath, install.root, { startedAt });

    // No boot receipt: the running release is unproven.
    expect(resolveUpdateRollbackPlan({ target: install.target, processes: [daemon], stateDir })).toBeNull();
    boot(stateDir, daemon, install.target.bundlePath, "3.2.0");
    expect(resolveUpdateRollbackPlan({ target: install.target, processes: [daemon], stateDir })).toBeNull();

    expect(globalInstallMethodOf("/home/u/.bun/install/global/node_modules/ravi.bot")).toBe("bun");
    expect(globalInstallMethodOf("/usr/lib/node_modules/ravi.bot")).toBe("npm");
    expect(globalInstallMethodOf("/home/u/dev/ravi.bot")).toBeNull();
  });

  it("gives the previous release's CLI no target routing and no runtime context", () => {
    const env = previousReleaseCliEnv({
      PATH: "/bin",
      HOME: "/home/u",
      RAVI_STATE_DIR: "/home/u/.ravi",
      RAVI_BUNDLE: "/target/dist/bundle/index.js",
      RAVI_DAEMON_CWD: "/target",
      RAVI_CONTEXT_KEY: "",
      RAVI_SESSION_KEY: "",
      RAVI_UPDATE_SUPERVISOR_BUDGET_MS: "900000",
    });
    expect(env).toEqual({ PATH: "/bin", HOME: "/home/u", RAVI_STATE_DIR: "/home/u/.ravi" });
  });
});

describe("the release of a daemon that wrote no boot record", () => {
  const LAUNCHER = "/usr/local/bin/ravi-launcher";

  /** A daemon of a release before the boot records (3.261101.3), as PM2 records it, under the target's install. */
  function unreceipted(overrides: Partial<Pm2Process> = {}, input: { declared?: string; receipt?: boolean } = {}) {
    const stateDir = tempDir("ravi-rollback-state-");
    const install = globalInstall("3.261120.1");
    const startedAt = Math.ceil(statSync(install.target.bundlePath).mtimeMs) + 1;
    const daemon = pm2Process("ravi", install.target.bundlePath, install.root, {
      startedAt,
      version: "3.261101.3",
      ...overrides,
    });
    // The runner runs through bun: PM2 records bun's version for it.
    const channels = pm2Process("ravi-channels", install.target.bundlePath, install.root, {
      startedAt,
      version: "1.3.3",
    });
    if (input.receipt) boot(stateDir, daemon, install.target.bundlePath, "3.261105.0");
    const resolve = () =>
      resolveUnreceiptedRollbackPlan({
        target: install.target,
        processes: [daemon, channels],
        stateDir,
        declaredRelease: input.declared ?? null,
      });
    return { install, resolve };
  }

  it("takes the version PM2 recorded when it launched the daemon from this install's package", () => {
    const { install, resolve } = unreceipted();
    expect(resolve()).toEqual({
      plan: {
        previousRelease: "3.261101.3",
        method: "bun",
        packageRoot: install.root,
        channelsOnline: true,
        evidence: "pm2",
      },
    });
    // The last release before the boot records counts; the first release that writes them would have left one.
    expect(unreceipted({ version: "3.261104.1" }).resolve()).toMatchObject({ plan: { previousRelease: "3.261104.1" } });
    expect(unreceipted({ version: "3.261104.2" }).resolve()).toEqual({
      reason: "PM2 recorded Ravi 3.261104.2 for the daemon, a release that writes a boot record",
      askOperator: false,
    });
  });

  it("asks the operator when PM2's record is not the daemon's: a launcher, no version, or not a Ravi release", () => {
    for (const [overrides, reason] of [
      [{ execPath: LAUNCHER }, "PM2 launches the daemon from a script outside this install's package"],
      [{ execPath: null }, "PM2 launches the daemon from a script outside this install's package"],
      [{ version: null }, "PM2 recorded no version for the daemon"],
      [{ version: "N/A" }, "PM2 recorded no version for the daemon"],
      [{ version: "1.3.3" }, "PM2 recorded 1.3.3 for the daemon, which is not a Ravi release"],
    ] as const) {
      const result = unreceipted(overrides).resolve();
      expect(result).toMatchObject({ askOperator: true });
      expect(result && "reason" in result ? result.reason : "").toContain(reason);
    }
  });

  it("takes --running-release where PM2's record is not usable, and refuses one that PM2 or the state contradict", () => {
    expect(unreceipted({ execPath: LAUNCHER }, { declared: "3.261101.2" }).resolve()).toMatchObject({
      plan: { previousRelease: "3.261101.2", evidence: "declared" },
    });
    expect(unreceipted({}, { declared: "3.261101.3" }).resolve()).toMatchObject({
      plan: { previousRelease: "3.261101.3", evidence: "declared" },
    });
    expect(unreceipted({}, { declared: "3.261101.2" }).resolve()).toEqual({
      reason: "PM2 recorded Ravi 3.261101.3 for the daemon, not the 3.261101.2 given with --running-release",
      askOperator: false,
    });
    expect(unreceipted({ version: null }, { declared: "3.261104.2" }).resolve()).toEqual({
      reason: "--running-release says Ravi 3.261104.2, a release that writes a boot record",
      askOperator: false,
    });
    expect(unreceipted({ version: null }, { declared: "v3.261101.3" }).resolve()).toEqual({
      reason: "--running-release v3.261101.3 is not a Ravi release",
      askOperator: false,
    });
  });

  it("leaves a daemon with a boot record, a daemon that is not online, and a checkout to the receipt rule", () => {
    expect(unreceipted({}, { receipt: true }).resolve()).toBeNull();
    expect(unreceipted({}, { receipt: true, declared: "3.261101.2" }).resolve()).toBeNull();
    expect(unreceipted({ status: "stopped" }).resolve()).toBeNull();
    expect(unreceipted({ pid: 0 }).resolve()).toBeNull();

    const checkout = tempDir("ravi-rollback-checkout-");
    mkdirSync(join(checkout, "dist", "bundle"), { recursive: true });
    writeFileSync(join(checkout, "package.json"), JSON.stringify({ name: "ravi.bot", version: "3.261120.1" }));
    writeFileSync(join(checkout, "dist", "bundle", "index.js"), "// bundle\n");
    const target = resolveManagedRuntimeTargetFromPackageRoot(checkout)!;
    const daemon = pm2Process("ravi", target.bundlePath, target.cwd, { startedAt: 5, version: "3.261101.3" });
    expect(
      resolveUnreceiptedRollbackPlan({ target, processes: [daemon], stateDir: tempDir("ravi-rollback-state-") }),
    ).toBeNull();
  });
});

function rollbackFixture(
  input: {
    failInstall?: boolean;
    stuckPid?: boolean;
    phase?: "waiting" | "owned" | "ready" | null;
    restartAfterSave?: boolean;
    throwAfterRestore?: boolean;
    /** The release rolled back to; 3.1.0 predates the schema phase records. */
    previousRelease?: string;
    /**
     * A release known by PM2's record, which writes no boot receipt: what PM2 records for the daemon the release's
     * CLI starts (by default that release, launched from the install's bundle).
     */
    unreceipted?: { pm2Version?: string; launcher?: boolean; pidZero?: boolean; runnerOutside?: boolean };
    /** No snapshot: the update already stopped both processes (pids 300 and 301), and the state is untouched. */
    untouched?: boolean;
    /** PM2 lists a daemon again (pid 310) that the rollback removes and that never exits. */
    reRegistered?: boolean;
    /** PM2 lists a runner again too (pid 311). */
    reRegisteredRunner?: boolean;
    /** `pm2 delete` throws. */
    deleteThrows?: boolean;
    /** PM2 cannot be read until the state is restored (the rollback's stop step sees no list). */
    unreadableUntilRestored?: boolean;
  } = {},
) {
  const previousRelease = input.previousRelease ?? "3.1.0";
  const stateDir = tempDir("ravi-rollback-state-");
  const install = globalInstall("3.2.0");
  const bundle = install.target.bundlePath;
  const epoch = Math.ceil(statSync(bundle).mtimeMs) + 1;
  let processes: Pm2Process[] = input.untouched
    ? [
        ...(input.reRegisteredRunner
          ? [pm2Process("ravi-channels", bundle, install.root, { pm_id: 8, pid: 311, startedAt: epoch })]
          : []),
        ...(input.reRegistered
          ? [pm2Process("ravi", bundle, install.root, { pm_id: 7, pid: 310, startedAt: epoch })]
          : []),
      ]
    : [
        pm2Process("ravi", bundle, install.root, { pm_id: 5, pid: 300, startedAt: epoch }),
        pm2Process("ravi-channels", bundle, install.root, { pm_id: 6, pid: 301, startedAt: epoch }),
      ];
  const calls: Array<{ command: string; args: string[]; env?: NodeJS.ProcessEnv }> = [];
  const order: string[] = [];
  let nextPid = 400;
  const start = (name: "ravi" | "ravi-channels") => {
    const recorded = input.unreceipted
      ? name === "ravi"
        ? {
            version: input.unreceipted.pm2Version ?? previousRelease,
            ...(input.unreceipted.launcher ? { execPath: "/usr/local/bin/ravi-launcher" } : {}),
            ...(input.unreceipted.pidZero ? { pid: 0 } : {}),
          }
        : {
            version: "1.3.3",
            // A runner of another install: neither its script nor its bundle argument is in this package.
            ...(input.unreceipted.runnerOutside
              ? {
                  execPath: "/usr/local/bin/bun",
                  args: ["/elsewhere/ravi.bot/dist/bundle/index.js", "channels", "run"],
                }
              : {}),
          }
      : {};
    const process = pm2Process(name, bundle, install.root, {
      pm_id: nextPid,
      pid: nextPid,
      startedAt: epoch + nextPid,
      ...recorded,
    });
    nextPid += 1;
    processes.push(process);
    if (!input.unreceipted) boot(stateDir, process, bundle, previousRelease);
  };
  const plan: UpdateRollbackPlan = {
    previousRelease,
    method: "bun",
    packageRoot: install.root,
    channelsOnline: true,
    ...(input.unreceipted ? { evidence: "pm2" as const } : {}),
  };
  const manifest = {
    id: "20261119T200000Z-abcdef",
    stores: [join(stateDir, "ravi.db")],
    files: [{ source: join(stateDir, "ravi.db"), name: "0-ravi.db", bytes: 8192 }],
    createdAt: "2026-11-19T20:00:00.000Z",
    targetRelease: "3.2.0",
  } as UpdateSnapshotManifest;
  if (!input.untouched) {
    const files = join(updateSnapshotsDir(stateDir), manifest.id, "files");
    mkdirSync(files, { recursive: true });
    writeFileSync(join(files, "0-ravi.db"), Buffer.alloc(8192));
  }
  let saved = false;
  let readsAfterSave = 0;
  let restoredState = false;
  const deps: UpdateRollbackDependencies = {
    stateDir,
    plan,
    manifest: input.untouched ? null : manifest,
    ...(input.untouched ? { stoppedPids: [300, 301] } : {}),
    previousProcesses: [
      { name: "ravi", status: "online", pid: 10, createdAt: 1 },
      { name: "ravi-channels", status: "online", pid: 20, createdAt: 1 },
    ],
    bunPath: "/usr/local/bin/bun",
    env: { PATH: "/bin", RAVI_BUNDLE: bundle, RAVI_CONTEXT_KEY: "" },
    getProcesses: () => {
      if (input.throwAfterRestore && restoredState) throw new Error("Unable to read the managed PM2 processes");
      if (input.unreadableUntilRestored && !restoredState)
        throw new Error("Unable to read the managed PM2 processes (pm2 jlist exited with status 1)");
      // A restored daemon that restarts once the window began (the save check and the window's first read pass):
      // a new PID and start time.
      if (saved) readsAfterSave += 1;
      if (input.restartAfterSave && readsAfterSave > 2)
        return processes.map((process) =>
          process.name === "ravi" ? { ...process, pid: 999, startedAt: (process.startedAt ?? 0) + 5_000 } : process,
        );
      return processes;
    },
    pidAlive: (pid) => (input.stuckPid === true && pid === 300) || (input.reRegistered === true && pid === 310),
    schemaPhase: () => (input.phase === undefined ? "ready" : input.phase),
    stabilityWindowMs: 1_000,
    startTimeoutMs: 2_000,
    now: (() => {
      let time = 0;
      return () => (time += 100);
    })(),
    wait: async () => {},
    acquireOwnership: () => {
      order.push("lock");
      return { release: () => order.push("unlock") };
    },
    restore: () => {
      order.push("restore");
      restoredState = true;
      return { candidateDir: join(stateDir, "candidate"), restoredAt: "2026-11-19T20:01:00.000Z" };
    },
    settleLeftovers: () => "none",
    log: () => {},
    run: async (command, args, options) => {
      calls.push({ command, args, env: options?.env });
      if (command === "pm2" && args[0] === "delete" && input.deleteThrows) throw new Error("pm2 is not answering");
      if (command === "pm2" && args[0] === "delete") {
        // By pm_id, or by name when the rollback could not read the list.
        processes = processes.filter((process) => String(process.pm_id) !== args[1] && process.name !== args[1]);
      } else if (command === "bun" && args[0] === "install") {
        if (input.failInstall) return { success: false, output: "registry unreachable" };
        install.setVersion(previousRelease);
      } else if (args[1] === "daemon" && args[2] === "start") start("ravi");
      else if (args[1] === "channels" && args[2] === "start") start("ravi-channels");
      else if (command === "pm2" && args[0] === "save") saved = true;
      return { success: true, output: "" };
    },
  };
  return { deps, calls, order, install };
}

describe("update supervisor working directory", () => {
  it("leaves for a directory no update replaces, and goes on when it cannot", () => {
    const moved: string[] = [];
    leaveReplaceableWorkingDirectory((directory) => moved.push(directory));
    expect(moved).toEqual([stableWorkingDirectory()]);
    expect(() =>
      leaveReplaceableWorkingDirectory(() => {
        throw new Error("ENOENT");
      }),
    ).not.toThrow();
  });

  it("is left by the supervisor's entry before the supervisor runs, and only for a supervisor", async () => {
    const order: string[] = [];
    const leave = () => order.push("leave");
    const run = async () => {
      order.push("run");
      return true;
    };
    expect(await runUpdateSupervisorEntry({ [MANAGED_RUNTIME_REBIND_ENV]: "request" }, leave, run)).toBe(true);
    expect(order).toEqual(["leave", "run"]);
    order.length = 0;
    // The empty value the supervisor gives its children is not a supervisor.
    for (const env of [{}, { [MANAGED_RUNTIME_REBIND_ENV]: "" }]) {
      expect(await runUpdateSupervisorEntry(env, leave, async () => false)).toBe(false);
    }
    expect(order).toEqual([]);
  });

  it("is the CLI entry that shows an update waiting for its operator, outside agents and PM2's processes", () => {
    const entry = readFileSync(join(import.meta.dir, "cli", "index.ts"), "utf8");
    expect(entry).toContain("const notice = pendingUpdateResultNotice(getRaviStateDir());");
    expect(entry).toContain("!process.env.RAVI_CONTEXT_KEY &&");
    expect(entry).toMatch(/\.option\("--status", /);
  });

  it("is left from the CLI entry, which runs the supervisor only through that entry", () => {
    const entry = readFileSync(join(import.meta.dir, "cli", "index.ts"), "utf8");
    expect(entry).toMatch(/if \(await runUpdateSupervisorEntry\(\)\) return;/);
    expect(entry).not.toContain("maybeRunManagedRuntimeRebindFromEnv");
  });
});

describe("update rollback", () => {
  it("stops nothing when a copy of the snapshot is missing, not the size it was copied with, or unreadable", async () => {
    // Root reads any file: the unreadable copy is only one where permissions hold.
    const damages =
      process.getuid?.() === 0
        ? (["missing", "truncated"] as const)
        : (["missing", "truncated", "unreadable"] as const);
    for (const damage of damages) {
      const { deps, calls, order } = rollbackFixture();
      const copy = join(updateSnapshotsDir(deps.stateDir), deps.manifest!.id, "files", "0-ravi.db");
      if (damage === "missing") rmSync(copy);
      else if (damage === "truncated") writeFileSync(copy, Buffer.alloc(100));
      else chmodSync(copy, 0o000);
      const outcome = await rollBackUpdate(deps);
      expect(outcome).toMatchObject({ ok: false, step: "snapshot", commands: ["ravi daemon status"] });
      expect((outcome as { message: string }).message).toContain(
        damage === "missing"
          ? "is missing 0-ravi.db"
          : damage === "truncated"
            ? "has 100 bytes in 0-ravi.db, not the 8192"
            : "has 0-ravi.db unreadable (EACCES)",
      );
      expect((outcome as { message: string }).message).toContain("stopped nothing");
      // Not one `pm2 delete`, nothing installed, nothing locked or moved.
      expect(calls).toEqual([]);
      expect(order).toEqual([]);
    }
  });

  it("stops the target, restores the state under the locks, reinstalls and starts the previous release", async () => {
    const { deps, calls, order, install } = rollbackFixture();
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: true, restoredAt: "2026-11-19T20:01:00.000Z" });
    expect(order).toEqual(["lock", "restore", "unlock"]);
    expect(calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "pm2 delete 6",
      "pm2 delete 5",
      "bun install -g --force ravi.bot@3.1.0",
      `/usr/local/bin/bun ${install.target.bundlePath} daemon start`,
      `/usr/local/bin/bun ${install.target.bundlePath} channels start`,
      "pm2 save --force",
    ]);
    // The previous CLI picks its own bundle and runs outside any runtime context.
    expect(calls[3]!.env).toEqual({ PATH: "/bin" });
  });

  it("proves a release that writes no receipt by PM2's record of the daemon it launched from the install", async () => {
    const { deps, calls } = rollbackFixture({ previousRelease: "3.261101.3", unreceipted: {} });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: true, restoredAt: "2026-11-19T20:01:00.000Z" });
    expect(calls.map((call) => [call.command, ...call.args].join(" "))).toContain(
      "bun install -g --force ravi.bot@3.261101.3",
    );
  });

  it("does not count a restored daemon that PM2 records as another release or launches from outside", async () => {
    // PID 0: PM2 kept an online registration after its launcher failed.
    for (const unreceipted of [
      { pm2Version: "3.261101.2" },
      { launcher: true },
      { pidZero: true },
      { runnerOutside: true },
    ]) {
      const { deps } = rollbackFixture({ previousRelease: "3.261101.3", unreceipted });
      expect(await rollBackUpdate(deps)).toMatchObject({ ok: false, step: "start" });
    }
  });

  it("brings the release back on its untouched state without a snapshot, once the stopped processes exited", async () => {
    const { deps, calls, order, install } = rollbackFixture({ untouched: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: true, restoredAt: null, candidateDir: null });
    // Nothing to restore: no store lock, no restore.
    expect(order).toEqual([]);
    expect(calls.map((call) => [call.command, ...call.args].join(" "))).toEqual([
      "bun install -g --force ravi.bot@3.1.0",
      `/usr/local/bin/bun ${install.target.bundlePath} daemon start`,
      `/usr/local/bin/bun ${install.target.bundlePath} channels start`,
      "pm2 save --force",
    ]);

    // A stopped process that never exits: nothing starts beside it.
    const stuck = rollbackFixture({ untouched: true, stuckPid: true });
    const refused = await rollBackUpdate(stuck.deps);
    expect(refused).toMatchObject({ ok: false, step: "stop", restoredAt: null });
    if (refused.ok) throw new Error("unreachable");
    expect(refused.message).toContain("The state is untouched");
    expect(refused.message).toContain("`ps -p 300,301` lists none");
    expect(refused.commands).toEqual([
      "pm2 delete ravi-channels",
      "pm2 delete ravi",
      "bun install -g ravi.bot@3.1.0",
      "ravi daemon start",
      "ravi channels start",
      "ravi daemon status",
    ]);
    expect(stuck.calls).toEqual([]);

    // A process PM2 lists again is removed and waited for too, and named with the others; also when the removal throws.
    for (const deleteThrows of [false, true]) {
      const again = rollbackFixture({ untouched: true, reRegistered: true, deleteThrows });
      const outcome = await rollBackUpdate(again.deps);
      expect(outcome).toMatchObject({ ok: false, step: "stop" });
      if (outcome.ok) throw new Error("unreachable");
      expect(outcome.message).toContain("`ps -p 300,301,310` lists none");
      // Remove first, then wait for the exit, on both paths (the guidance and the unexpected error).
      const removeAt = outcome.message.indexOf("emove what PM2 still lists");
      expect(removeAt).toBeGreaterThanOrEqual(0);
      expect(removeAt).toBeLessThan(outcome.message.indexOf("`ps -p"));
    }
    // Every pid PM2 lists is named before the first removal: the runner's removal throws, the daemon is still named.
    const both = rollbackFixture({ untouched: true, reRegistered: true, reRegisteredRunner: true, deleteThrows: true });
    const cut = await rollBackUpdate(both.deps);
    if (cut.ok) throw new Error("unreachable");
    expect(cut.message).toContain("`ps -p 300,301,311,310` lists none");
    // Remove first, then wait for the exit: a process PM2 still lists only exits once removed.
    expect(cut.message.indexOf("emove what PM2 still lists")).toBeGreaterThanOrEqual(0);
    expect(cut.message.indexOf("emove what PM2 still lists")).toBeLessThan(cut.message.indexOf("`ps -p"));
  });

  it("leaves the restored state and the exact commands when the previous release cannot be installed", async () => {
    const { deps, calls } = rollbackFixture({ failInstall: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "reinstall", restoredAt: "2026-11-19T20:01:00.000Z" });
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.commands).toEqual([
      "bun install -g ravi.bot@3.1.0",
      "ravi daemon start",
      "ravi channels start",
      "ravi daemon status",
    ]);
    expect(calls.some((call) => call.args.includes("start"))).toBe(false);
  });

  it("restores nothing while a stopped process is still alive, and gives the exact restore by hand", async () => {
    const { deps, order } = rollbackFixture({ stuckPid: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "stop", restoredAt: null });
    expect(order).toEqual([]);
    if (outcome.ok) throw new Error("unreachable");
    const live = join(deps.stateDir, "ravi.db");
    const snapshotDir = join(updateSnapshotsDir(deps.stateDir), deps.manifest!.id);
    // The target's WAL and shared memory go aside with the database, before the snapshot file comes back.
    const aside = outcome.commands.findIndex((command) => command.includes(`'${live}-wal'`));
    const back = outcome.commands.indexOf(`mv -n '${join(snapshotDir, "files", "0-ravi.db")}' '${live}'`);
    expect(outcome.commands.slice(0, 2)).toEqual(["pm2 delete ravi-channels", "pm2 delete ravi"]);
    expect(outcome.commands[aside]).toBe(
      `if test -e '${live}-wal'; then mkdir -p '${join(snapshotDir, "candidate")}' && mv -n '${live}-wal' '${join(snapshotDir, "candidate", "0-ravi.db-wal")}'; fi`,
    );
    expect(outcome.commands.some((command) => command.includes(`'${live}-shm'`))).toBe(true);
    expect(back).toBeGreaterThan(aside);
    expect(outcome.commands.slice(-4)).toEqual([
      "bun install -g ravi.bot@3.1.0",
      "ravi daemon start",
      "ravi channels start",
      "ravi daemon status",
    ]);
  });

  it("does not count a restored daemon that never reaches ready, even with its boot receipt", async () => {
    const { deps, calls } = rollbackFixture({ phase: "waiting", previousRelease: "3.261115.1" });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "start", restoredAt: "2026-11-19T20:01:00.000Z" });
    expect(calls.some((call) => call.args.includes("channels"))).toBe(false);
    expect(calls.some((call) => call.args[0] === "save")).toBe(false);
  });

  it("draws the schema phase line at 3.261109.1, compared as versions", async () => {
    // At the line the phase is required; just below it, and a later patch of an older day, it is not.
    expect(await rollBackUpdate(rollbackFixture({ phase: null, previousRelease: "3.261109.1" }).deps)).toMatchObject({
      ok: false,
      step: "start",
    });
    for (const previousRelease of ["3.261107.7", "3.261104.10"])
      expect(await rollBackUpdate(rollbackFixture({ phase: null, previousRelease }).deps)).toMatchObject({ ok: true });
  });

  it("proves a release older than the schema phase records by its receipt and the window", async () => {
    // 3.1.0 writes no schema phase: an absent phase does not hold the rollback, a restart in the window still would.
    const { deps } = rollbackFixture({ phase: null });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: true, restoredAt: "2026-11-19T20:01:00.000Z" });
  });

  it("fails the rollback when the restored daemon restarts inside the stability window", async () => {
    const { deps } = rollbackFixture({ restartAfterSave: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "verify", restoredAt: "2026-11-19T20:01:00.000Z" });
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.message).toContain("did not stay up for the stability window");
  });

  it("turns an error thrown inside a step into a failure of that step, with its commands", async () => {
    const { deps } = rollbackFixture({ throwAfterRestore: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "start", restoredAt: "2026-11-19T20:01:00.000Z" });
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.message).toContain("Unable to read the managed PM2 processes");
    // The previous release's CLI is not run while PM2 cannot be read: it could find something to remove or reuse.
    expect(outcome.message).toContain("the state is restored, but its daemon was not started");
    expect(outcome.commands).toEqual(["pm2 jlist", "ravi daemon start", "ravi channels start", "ravi daemon status"]);
  });

  it("removes nothing when PM2 cannot be read at the stop, with a snapshot too: no name is ever a target", async () => {
    const { deps, calls, order } = rollbackFixture({ unreadableUntilRestored: true });
    const outcome = await rollBackUpdate(deps);
    expect(outcome).toMatchObject({ ok: false, step: "stop", restoredAt: null });
    expect(calls.filter((call) => call.command === "pm2" && call.args[0] === "delete")).toEqual([]);
    expect(order).not.toContain("restore");
  });

  it("does not run the previous release's CLI while PM2 lists something it could remove or reuse", async () => {
    const arrival = (fields: Partial<Pm2Process>) =>
      ({ pm_id: 9, pid: 90, status: "stopped", cpu: 0, memory: 0, ...fields }) as Pm2Process;
    for (const [label, extra, step] of [
      ["a ravi registration", arrival({ name: "ravi" }), "daemon"],
      ["an app named bun", arrival({ name: "bun" }), "channels"],
      ["a namespace named bun", arrival({ name: "web", namespace: "bun" }), "channels"],
    ] as const) {
      const { deps, calls } = rollbackFixture();
      const outcome = await rollBackUpdate({
        ...deps,
        // It appears once the rollback removed the target's processes.
        getProcesses: () =>
          calls.some((call) => call.args[0] === "delete") ? [...deps.getProcesses(), extra] : deps.getProcesses(),
      });
      expect(outcome, label).toMatchObject({ ok: false, step: "start" });
      const starts = calls.filter((call) => call.args[2] === "start").map((call) => call.args[1]);
      expect(starts, label).toEqual(step === "daemon" ? [] : ["daemon"]);
    }
  });

  it("does not remove anything by name when there is no snapshot and PM2 cannot be read", async () => {
    const { deps, calls } = rollbackFixture({ unreadableUntilRestored: true, untouched: true });
    const outcome = await rollBackUpdate(deps);

    expect(outcome).toMatchObject({ ok: false, step: "stop" });
    expect(calls.filter((call) => call.command === "pm2" && call.args[0] === "delete")).toEqual([]);
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.commands).toContain("ravi channels start");
  });

  it("hands over the commands that finish a restore that stopped, then the previous release", async () => {
    const { deps } = rollbackFixture();
    const pending = { from: "/state/human-bridge/bridge.db", to: "/snap/candidate/6-bridge.db", done: false };
    const outcome = await rollBackUpdate({
      ...deps,
      restore: () => {
        throw new UpdateSnapshotRestoreError("rename failed", [
          { from: "/state/ravi.db", to: "/snap/candidate/0-ravi.db", done: true },
          pending,
        ]);
      },
    });

    expect(outcome).toMatchObject({ ok: false, step: "restore", restoredAt: null });
    if (outcome.ok) throw new Error("unreachable");
    expect(outcome.commands).toEqual([
      `mkdir -p '/snap/candidate' && mv -n '${pending.from}' '${pending.to}'`,
      "bun install -g ravi.bot@3.1.0",
      "ravi daemon start",
      "ravi channels start",
      "ravi daemon status",
    ]);
  });
});

describe("update supervisor with a rollback plan", () => {
  function supervisorFixture(input: {
    targetNeverReady: boolean;
    channelsStopped?: boolean;
    /** What PM2 recorded for the running daemon (`pm2_env.version`). */
    daemonVersion?: string;
  }) {
    const stateDir = tempDir("ravi-rollback-state-");
    // Convergence reads boot receipts from the process state directory.
    process.env.RAVI_STATE_DIR = stateDir;
    const install = globalInstall("3.2.0");
    const bundle = install.target.bundlePath;
    const epoch = Math.ceil(statSync(bundle).mtimeMs) + 1;
    const ravi = join(stateDir, "ravi.db");
    const database = new Database(ravi, { create: true });
    database.run("CREATE TABLE t (v TEXT)");
    database.run("INSERT INTO t (v) VALUES ('previous')");
    database.close();
    let processes: Pm2Process[] = [
      pm2Process("ravi", bundle, install.root, {
        pm_id: 1,
        pid: 10,
        startedAt: epoch,
        ...(input.daemonVersion ? { version: input.daemonVersion } : {}),
      }),
      pm2Process(
        "ravi-channels",
        bundle,
        install.root,
        input.channelsStopped ? { pm_id: 2, pid: 0, status: "stopped" } : { pm_id: 2, pid: 20, startedAt: epoch },
      ),
    ];
    const events: string[] = [];
    let time = 0;
    let nextPmId = 3;
    // The release the daemon's boot record names, as production's plan reads it: the waypoint once it ran.
    let daemonRelease = "3.1.0";
    const run = async (_command: string, args: string[]) => {
      if (args[0] === "delete") {
        const current = processes.find((process) => String(process.pm_id) === args[1]);
        events.push(`delete:${current?.name}`);
        processes = processes.filter((process) => String(process.pm_id) !== args[1]);
      } else if (args[0] === "start") {
        const name = args[args.indexOf("--name") + 1] as "ravi" | "ravi-channels";
        events.push(`start:${name}`);
        const pmId = nextPmId++;
        const process = pm2Process(name, bundle, install.root, {
          pm_id: pmId,
          pid: 100 + pmId,
          startedAt: epoch + 10 + time,
          createdAt: epoch + 10 + time,
        });
        processes.push(process);
        boot(stateDir, process, bundle, "3.2.0");
      } else if (args[0] === "save") events.push("save");
      return { success: true, output: "" };
    };
    const rebind = (overrides: Parameters<typeof rebindManagedRuntimeProcesses>[2] = {}) =>
      rebindManagedRuntimeProcesses(
        [
          { name: "ravi", status: "online", pid: 10, createdAt: 1 },
          input.channelsStopped
            ? { name: "ravi-channels", status: "stopped", pid: 0, createdAt: 1 }
            : { name: "ravi-channels", status: "online", pid: 20, createdAt: 1 },
        ],
        install.target,
        {
          stateDir,
          assertPrepared: () => "ready" as const,
          runnerEnv: () => ({}),
          // Each read is a new list of new entries, as PM2's is.
          getProcesses: () => processes.map((process) => ({ ...process })),
          pidAlive: (pid) => processes.some((process) => process.pid === pid),
          now: () => time,
          wait: async (ms) => {
            time += ms;
          },
          readyTimeoutMs: 1_000,
          stabilityWindowMs: 0,
          // The predecessor would coordinate if this update could not roll back.
          schemaPhase: (process) => (process.pid === 10 ? "ready" : input.targetNeverReady ? null : "ready"),
          releaseAvailable: async () => ({ ok: true as const }),
          rollbackPlan: () => ({
            previousRelease: daemonRelease,
            method: "bun",
            packageRoot: install.root,
            channelsOnline: true,
          }),
          storePaths: () => [ravi],
          planSnapshot: (plan) => planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1e12 }),
          run,
          ...overrides,
        },
      );
    /** Both processes running `version`, as the waypoint's own CLI leaves them. */
    const bringUp = (version: string, names: Array<"ravi" | "ravi-channels"> = ["ravi", "ravi-channels"]) => {
      for (const name of names) {
        const pmId = nextPmId++;
        const process = pm2Process(name, bundle, install.root, {
          pm_id: pmId,
          pid: 100 + pmId,
          startedAt: epoch + 10 + time,
          createdAt: epoch + 10 + time,
        });
        processes.push(process);
        boot(stateDir, process, bundle, version);
        if (name === "ravi") daemonRelease = version;
      }
    };
    return {
      stateDir,
      events,
      rebind,
      run,
      bringUp,
      processes: () => processes,
    };
  }

  it("stops both before the target starts, snapshots, and halts when the target never gets ready: no rollback by itself", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    const since = Date.now() - 1_000;

    expect(await fixture.rebind()).toBe(false);
    expect(fixture.events.slice(0, 3)).toEqual(["delete:ravi-channels", "delete:ravi", "start:ravi"]);
    const manifest = readUpdateSnapshot(fixture.stateDir, readdirSync(updateSnapshotsDir(fixture.stateDir))[0]!);
    expect(manifest.files.map((file) => file.name)).toEqual(["0-ravi.db"]);
    expect(existsSync(join(updateSnapshotsDir(fixture.stateDir), manifest.id, "manifest.json"))).toBe(true);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({
      outcome: "failed",
      previousRelease: "3.1.0",
      targetRelease: "3.2.0",
      snapshotId: manifest.id,
      candidateDir: null,
      restoredAt: null,
    });
    expect(result?.message).toContain("does not roll back by itself");
    // The guide: the steps by hand, printed by `ravi update --status` and kept in plain text.
    expect(result?.commands).toEqual([
      "ravi update --status",
      `cat ${join(fixture.stateDir, "updates", "RECOVERY.txt")}`,
    ]);
    expect(readHaltedUpdate(fixture.stateDir)?.recovery.snapshotId).toBe(manifest.id);
    // Nothing was listed when it halted (its own successor was removed by the restart that started it): the steps go
    // straight to the restore and the start of the previous release.
    const steps = readFileSync(join(fixture.stateDir, "updates", "RECOVERY.txt"), "utf8");
    expect(steps).toContain("When it halted, PM2 listed: no Ravi process.");
    expect(steps).toContain("bun install -g ravi.bot@3.1.0");
    // What the recovery plans from: the snapshot, the release and the processes from before the update, what this
    // update removed and what PM2 listed when it stopped.
    expect(result?.recovery).toMatchObject({
      phase: "target",
      previousRelease: "3.1.0",
      method: "bun",
      channelsOnline: true,
      snapshotId: manifest.id,
      // The restart's own successor, which never got ready, is removed by it too (it arrived after its start).
      removed: ["ravi-channels (pm_id 2)", "ravi (pm_id 1)", "ravi (pm_id 3)"],
      listedAtHalt: [],
    });
    expect(result?.recovery?.inventory.map((entry) => [entry.name, entry.pmId, entry.pid])).toEqual([
      ["ravi", 1, 10],
      ["ravi-channels", 2, 20],
    ]);
  });

  it("keeps the snapshot of a halted update through a later attempt", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    // An earlier update halted with snapshot A of the state.
    const earlier = takeUpdateSnapshot({
      stateDir: fixture.stateDir,
      stores: [join(fixture.stateDir, "ravi.db")],
      method: "copy",
      previousRelease: "3.0.0",
      targetRelease: "3.1.0",
    });
    recordHaltedUpdate(fixture.stateDir, {
      at: "2026-12-10T09:00:00.000Z",
      targetRelease: "3.1.0",
      message: "halted",
      recovery: {
        phase: "target",
        previousRelease: "3.0.0",
        method: "bun",
        packageRoot: "/srv/ravi",
        channelsOnline: true,
        snapshotId: earlier.id,
        startedAt: 1,
        preparedRelease: null,
        inventory: [],
        removed: [],
        listedAtHalt: [],
      },
    });
    expect(await fixture.rebind()).toBe(false);
    // This attempt took its own snapshot and halted too; the first one is still there, and still the way back.
    expect(readdirSync(updateSnapshotsDir(fixture.stateDir))).toContain(earlier.id);
    expect(readdirSync(updateSnapshotsDir(fixture.stateDir)).length).toBe(2);
    const halted = readHaltedUpdate(fixture.stateDir)!;
    expect(halted.recovery.snapshotId).toBe(earlier.id);
    expect(halted.attempts.map((attempt) => attempt.targetRelease)).toEqual(["3.2.0"]);
  });

  it("records a converged update and keeps its snapshot", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(await fixture.rebind()).toBe(true);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "converged", previousRelease: "3.1.0" });
    expect(existsSync(join(updateSnapshotsDir(fixture.stateDir), result!.snapshotId!, "files", "0-ravi.db"))).toBe(
      true,
    );
  });

  it("takes the waypoint by itself, then updates from it to the target", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    const hops: string[] = [];
    const kept: (string | readonly string[] | null | undefined)[] = [];
    let firstSnapshot: string | undefined;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        planSnapshot: (plan) => {
          kept.push(plan.keep);
          return planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1e12 });
        },
        hopThroughWaypoint: async (dependencies) => {
          hops.push(dependencies.waypoint);
          // Only the snapshot taken before the waypoint exists yet (ids in one second sort by their random suffix).
          firstSnapshot = readdirSync(updateSnapshotsDir(fixture.stateDir))[0];
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          // The fence adoption belongs to the target's daemon; the update's own flow is what this test follows.
          readiness = "ready";
          return { ok: true };
        },
      }),
    ).toBe(true);
    expect(hops).toEqual(["3.261113.3"]);
    // The release that wrote the state stops first; then the waypoint's processes, before the target starts.
    expect(fixture.events.slice(0, 4)).toEqual([
      "delete:ravi-channels",
      "delete:ravi",
      "delete:ravi-channels",
      "delete:ravi",
    ]);
    expect(fixture.events).toContain("start:ravi");
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "converged" });
    // The snapshot taken before the waypoint survives the one taken before the target, whose space check does not
    // count it as room.
    const snapshots = readdirSync(updateSnapshotsDir(fixture.stateDir));
    expect(snapshots).toHaveLength(2);
    expect(firstSnapshot).toBeDefined();
    expect(snapshots).toContain(firstSnapshot!);
    expect(kept).toEqual([[], [firstSnapshot!]]);
    expect(result?.message).toContain("So is the one taken before the waypoint, of Ravi 3.1.0's state");
  });

  it("halts when the target fails after the waypoint, recording the way back to the release and snapshot from before the update", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let firstSnapshot: string | undefined;
    const plans: string[] = [];

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        // As the boot records say: the first pass reads the release that wrote the state, the second the waypoint.
        rollbackPlan: ({ target }) => {
          const previousRelease = prepared ?? "3.1.0";
          plans.push(previousRelease);
          return { previousRelease, method: "bun", packageRoot: target.cwd, channelsOnline: true };
        },
        hopThroughWaypoint: async (dependencies) => {
          firstSnapshot = readdirSync(updateSnapshotsDir(fixture.stateDir))[0];
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          return { ok: true };
        },
      }),
    ).toBe(false);
    // The first pass, the handoff check after the waypoint, and the second pass.
    expect(plans).toEqual(["3.1.0", "3.261113.3", "3.261113.3"]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0", snapshotId: firstSnapshot });
    expect(result?.message).toContain("does not roll back by itself");
  });

  it("refuses a waypoint before any stop while a pre-PM2 service is there", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    await expect(
      fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        legacyServices: () => ["/etc/systemd/system/ravi.service"],
        hopThroughWaypoint: async () => {
          throw new Error("the waypoint must not run");
        },
      }),
    ).rejects.toThrow("UPDATE_LEGACY_SERVICE");
    expect(fixture.events).toEqual([]);
  });

  it("stops nothing on the second pass when PM2 no longer runs the waypoint's daemon, and says what runs", async () => {
    // PM2 started the daemon again from the target just installed (its boot record names the target), or the daemon's
    // release cannot be verified: either way there is no plan back to the waypoint.
    for (const secondPlan of [null, "3.2.0"] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const since = Date.now() - 1_000;
      let passes = 0;
      let eventsAtHandoff = 0;

      expect(
        await fixture.rebind({
          assertPrepared: () => (passes > 0 ? "ready" : "adopt-on-start"),
          preparedStateRelease: () => null,
          rollbackPlan: ({ target }) => {
            const first = passes++ === 0;
            const previousRelease = first ? "3.1.0" : secondPlan;
            return previousRelease
              ? { previousRelease, method: "bun", packageRoot: target.cwd, channelsOnline: true }
              : null;
          },
          hopThroughWaypoint: async (dependencies) => {
            fixture.bringUp(dependencies.waypoint);
            eventsAtHandoff = fixture.events.length;
            return { ok: true };
          },
        }),
      ).toBe(false);
      // Nothing after the waypoint stopped, removed or started a process; nothing rolled back.
      expect(fixture.events.slice(eventsAtHandoff)).toEqual([]);
      expect(fixture.processes().map((process) => process.name)).toEqual(["ravi", "ravi-channels"]);
      const result = readUpdateSupervisorResult(since, fixture.stateDir);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(result?.message).toContain("PM2 no longer ran the waypoint's processes");
      expect(result?.message).toContain(secondPlan ? "names Ravi 3.2.0, not the waypoint" : "names no release");
      expect(result?.message).toContain("Nothing was stopped by that update");
    }
  });

  it("checks the daemon again when the second pass starts, and stops nothing if it changed since", async () => {
    // The handoff check after the waypoint passes; the second pass reads a daemon with no plan back to the waypoint.
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    const plans = ["3.1.0", "3.261113.3", null];
    let eventsAtHandoff = 0;
    expect(
      await fixture.rebind({
        assertPrepared: () => (plans.length < 3 ? "ready" : "adopt-on-start"),
        preparedStateRelease: () => null,
        rollbackPlan: ({ target }) => {
          const previousRelease = plans.shift() ?? null;
          return previousRelease
            ? { previousRelease, method: "bun", packageRoot: target.cwd, channelsOnline: true }
            : null;
        },
        hopThroughWaypoint: async (dependencies) => {
          fixture.bringUp(dependencies.waypoint);
          eventsAtHandoff = fixture.events.length;
          return { ok: true };
        },
      }),
    ).toBe(false);
    expect(fixture.events.slice(eventsAtHandoff)).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain("Nothing was stopped by that update");
  });

  it("leaves a runner that was stopped alone when the daemon after the waypoint is not the waypoint's", async () => {
    for (const secondPlan of [null, "3.2.0"] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
      const since = Date.now() - 1_000;
      let passes = 0;
      let eventsAtHandoff = 0;
      expect(
        await fixture.rebind({
          assertPrepared: () => (passes > 0 ? "ready" : "adopt-on-start"),
          preparedStateRelease: () => null,
          rollbackPlan: ({ target }) => {
            const previousRelease = passes++ === 0 ? "3.1.0" : secondPlan;
            return previousRelease
              ? { previousRelease, method: "bun", packageRoot: target.cwd, channelsOnline: false }
              : null;
          },
          hopThroughWaypoint: async (dependencies) => {
            fixture.bringUp(dependencies.waypoint);
            eventsAtHandoff = fixture.events.length;
            return { ok: true };
          },
        }),
      ).toBe(false);
      // The waypoint's runner is still there: nothing was removed after the waypoint.
      expect(fixture.events.slice(eventsAtHandoff)).toEqual([]);
      expect(fixture.processes().filter((process) => process.name === "ravi-channels")).toHaveLength(1);
      const result = readUpdateSupervisorResult(since, fixture.stateDir);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(result?.message).toContain("the daemon's boot record names");
      expect(result?.message).toContain("Nothing was stopped by that update");
    }
  });

  it("removes only the waypoint's own runner after the waypoint, and says so when it cannot", async () => {
    // A runner whose boot record is not the waypoint's (PM2 started another one, or none can be verified).
    for (const runnerRelease of [null, "3.2.0"] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
      const since = Date.now() - 1_000;
      let eventsAtHandoff = 0;
      expect(
        await fixture.rebind({
          assertPrepared: () => (eventsAtHandoff ? "ready" : "adopt-on-start"),
          preparedStateRelease: () => null,
          runnerBootRelease: () => runnerRelease,
          hopThroughWaypoint: async (dependencies) => {
            fixture.bringUp(dependencies.waypoint);
            eventsAtHandoff = fixture.events.length;
            return { ok: true };
          },
        }),
      ).toBe(false);
      expect(fixture.events.slice(eventsAtHandoff)).toEqual([]);
      const result = readUpdateSupervisorResult(since, fixture.stateDir);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(result?.message).toContain("the channel runner's boot record names");
      expect(result?.message).toContain("Nothing was stopped by that update");
    }

    // The waypoint's runner, which PM2 refuses to remove: the result says it may still run, never "nothing changed".
    const refused = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
    const since = Date.now() - 1_000;
    let runnerPmId: string | undefined;
    expect(
      await refused.rebind({
        assertPrepared: () => (runnerPmId ? "ready" : "adopt-on-start"),
        preparedStateRelease: () => null,
        hopThroughWaypoint: async (dependencies) => {
          refused.bringUp(dependencies.waypoint);
          runnerPmId = String(refused.processes().find((process) => process.name === "ravi-channels")?.pm_id);
          return { ok: true };
        },
        run: async (command, args) =>
          args[0] === "delete" && args[1] === runnerPmId
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : refused.run(command, args),
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, refused.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain(
      `could not be removed (PM2 could not remove ravi-channels (pm_id ${runnerPmId}): connect EACCES)`,
    );
    expect(result?.message?.toLowerCase()).not.toContain("nothing else changed");
  });

  it("stops nothing a check did not see: a runner PM2 started again before the stop is left alone", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    expect(
      await fixture.rebind({
        // After every check and before the stop, PM2 starts the runner again with a new pid.
        planSnapshot: (plan) => {
          const runner = fixture.processes().find((process) => process.name === "ravi-channels");
          if (runner) runner.pid = 777;
          // (The fixture's reads are copies: the update's earlier reads keep pid 20.)
          return planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1e12 });
        },
      }),
    ).toBe(false);
    expect(fixture.events).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain("PM2 lists ravi-channels pm_id 2 pid 777, not a process this update checked");
    expect(result?.message).toContain("Nothing was stopped");
  });

  it("halts, saying an unknown part stopped, when a delete may have run but PM2 cannot say so", async () => {
    // The runner's delete throws, and PM2 cannot be read to tell whether it went.
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let thrown = false;
    expect(
      await fixture.rebind({
        getProcesses: () => {
          if (thrown) throw new Error("Unable to read the managed PM2 processes");
          return fixture.processes().map((process) => ({ ...process }));
        },
        run: async (command, args) => {
          if (args[0] === "delete" && args[1] === "2") {
            thrown = true;
            throw new Error("pm2 is not answering");
          }
          return fixture.run(command, args);
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0" });
    expect(result?.message).toContain("after it had stopped an unknown part of them");
  });

  it("records a coordinated restart with no rollback that lost the runner, with PM2's answer and what runs", async () => {
    // No rollback plan and a ready predecessor: the successor starts first, the runner goes, then the predecessor.
    const refused = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    expect(
      await refused.rebind({
        rollbackPlan: () => null,
        run: async (command, args) =>
          args[0] === "delete" && args[1] === "1"
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : refused.run(command, args),
      }),
    ).toBe(false);
    expect(refused.events).toContain("delete:ravi-channels");
    const result = readUpdateSupervisorResult(since, refused.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: null });
    expect(result?.message).toContain("the previous daemon could not be stopped");
    expect(result?.message).toContain("PM2 could not remove ravi (pm_id 1): connect EACCES");
    expect(result?.message).toContain("PM2 lists ravi pm_id 1 pid 10 online, ravi pm_id 3");
    expect(result?.message).toContain("This update cannot roll back");

    // The predecessor PM2 started again (same pm_id, new pid) is left alone.
    const restarted = supervisorFixture({ targetNeverReady: false });
    const at = Date.now() - 1_000;
    expect(
      await restarted.rebind({
        rollbackPlan: () => null,
        run: async (command, args) => {
          const answer = await restarted.run(command, args);
          if (args[0] === "delete" && args[1] === "2") {
            const daemon = restarted.processes().find((process) => process.pm_id === 1);
            if (daemon) daemon.pid = 999;
          }
          return answer;
        },
      }),
    ).toBe(false);
    expect(restarted.events).not.toContain("delete:ravi");
    const left = readUpdateSupervisorResult(at, restarted.stateDir);
    expect(left).toMatchObject({ outcome: "failed" });
    expect(left?.message).toContain(
      "PM2 lists ravi (pm_id 1, pid 999) under that pm_id, not the ravi (pm_id 1, pid 10) measured",
    );
  });

  it("stops nothing when PM2 would read a Ravi pm_id as another app: no race needed", async () => {
    // PM2 6 reads `pm2 delete 2` as the app or namespace named "2" first.
    for (const homonym of [{ name: "2" }, { name: "web", namespace: "2" }]) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const since = Date.now() - 1_000;
      const other = { ...fixture.processes()[0]!, pm_id: 30, pid: 300, ...homonym };
      expect(
        await fixture.rebind({
          getProcesses: () => [...fixture.processes().map((process) => ({ ...process })), other],
        }),
      ).toBe(false);
      expect(fixture.events).toEqual([]);
      const result = readUpdateSupervisorResult(since, fixture.stateDir);
      expect(result).toMatchObject({ outcome: "failed" });
      expect(result?.message).toContain("PM2 would read 2 as");
      expect(result?.message).toContain("Nothing was stopped");
    }
  });

  it("leaves a daemon another operation registered during a coordinated restart", async () => {
    // A ravi entry the update never measured appears before the restart's own start: the restart lists it as a
    // predecessor, and the update refuses to remove it.
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let reads = 0;
    const stranger = { ...fixture.processes()[0]!, pm_id: 50, pid: 500 };
    expect(
      await fixture.rebind({
        rollbackPlan: () => null,
        getProcesses: () => {
          reads += 1;
          const listed = fixture.processes().map((process) => ({ ...process }));
          return reads > 1 && !fixture.events.includes("delete:stranger") ? [...listed, stranger] : listed;
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain(
      "PM2 lists pm_id 50, which neither this update measured nor its own start registered",
    );
  });

  it("removes nothing but the entry its own start registered: another arrival after the start is left alone", async () => {
    // Right after the restart's own start, a second ravi entry arrives: which one is the update's is ambiguous, so no
    // arrival is removed.
    const fixture = supervisorFixture({ targetNeverReady: true });
    const stranger = { ...fixture.processes()[0]!, pm_id: 60, pid: 600 };
    let started = false;
    expect(
      await fixture.rebind({
        rollbackPlan: () => null,
        getProcesses: () => {
          const listed = fixture.processes().map((process) => ({ ...process }));
          return started ? [...listed, stranger] : listed;
        },
        run: async (command, args) => {
          const answer = await fixture.run(command, args);
          if (args[0] === "start") started = true;
          return answer;
        },
      }),
    ).toBe(false);
    // Neither its own successor (ambiguous now) nor the stranger was removed.
    expect(fixture.events.filter((event) => event === "delete:ravi")).toEqual([]);
  });

  it("does not let a runner that is not the waypoint's become one the second pass may remove", async () => {
    // The runner was online before the update; after the waypoint, PM2 lists a runner whose boot record is another
    // release's: nothing is removed.
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let eventsAtHandoff = 0;
    expect(
      await fixture.rebind({
        assertPrepared: () => (eventsAtHandoff ? "ready" : "adopt-on-start"),
        preparedStateRelease: () => null,
        runnerBootRelease: () => "3.2.0",
        hopThroughWaypoint: async (dependencies) => {
          fixture.bringUp(dependencies.waypoint);
          eventsAtHandoff = fixture.events.length;
          return { ok: true };
        },
      }),
    ).toBe(false);
    expect(fixture.events.slice(eventsAtHandoff)).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result?.message).toContain("the channel runner's boot record names Ravi 3.2.0");
  });

  it("records a first removal refused with nothing stopped when the update cannot roll back", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    expect(
      await fixture.rebind({
        rollbackPlan: () => null,
        schemaPhase: () => null,
        run: async (command, args) =>
          args[0] === "delete" && args[1] === "2"
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : fixture.run(command, args),
      }),
    ).toBe(false);
    expect(fixture.events).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: null });
    expect(result?.message).toContain("nothing was stopped and the running release keeps serving");
    expect(result?.message).toContain("connect EACCES");
  });

  it("halts, never 'nothing changed', when the stop fails after the runner was removed", async () => {
    // Each way the daemon's removal can fail once the runner is gone: PM2 refuses it, the delete throws, PM2 cannot be
    // read for it.
    const failures = {
      refused: { delete: "refuse", reason: "PM2 could not remove ravi (pm_id 1): connect EACCES" },
      thrown: { delete: "throw", reason: "PM2 could not remove ravi (pm_id 1): pm2 is not answering" },
      // The runner's delete ran, but PM2 cannot be read to confirm it: an unknown part stopped.
      unread: {
        delete: "unread",
        reason: "PM2 could not be read after `pm2 delete 2` (Unable to read the managed PM2 processes",
      },
    } as const;
    for (const [kind, failure] of Object.entries(failures)) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const since = Date.now() - 1_000;
      let runnerGone = false;
      expect(
        await fixture.rebind({
          getProcesses: () => {
            if (failure.delete === "unread" && runnerGone) throw new Error("Unable to read the managed PM2 processes");
            return fixture.processes();
          },
          run: async (command, args) => {
            if (args[0] === "delete" && args[1] === "1") {
              if (failure.delete === "refuse") return { success: false, output: "[PM2][ERROR] connect EACCES\n" };
              if (failure.delete === "throw") throw new Error("pm2 is not answering");
            }
            const result = await fixture.run(command, args);
            if (args[0] === "delete" && args[1] === "2") runnerGone = true;
            return result;
          },
        }),
      ).toBe(false);
      expect(fixture.events, kind).toEqual(["delete:ravi-channels"]);
      // The release that wrote the state comes back on it untouched (no snapshot was taken), once both stopped
      // processes are gone.
      expect(readdirSync(updateSnapshotsDir(fixture.stateDir))).toEqual([]);
      const result = readUpdateSupervisorResult(since, fixture.stateDir);
      expect(result, kind).toMatchObject({ outcome: "failed", previousRelease: "3.1.0" });
      expect(result?.message).toContain(`could not stop the running processes (${failure.reason}`);
      expect(result?.message).toContain(
        failure.delete === "unread"
          ? "after it had stopped an unknown part of them"
          : "after it had stopped ravi-channels (pm_id 2)",
      );
      expect(result?.message).toContain("so Ravi 3.2.0 was not started");
      expect(result?.message?.toLowerCase()).not.toContain("nothing else changed");
      expect(result?.message).not.toContain("once the snapshot can be taken");
    }
  });

  it("takes a registration gone between the read and the delete as removed, and goes on", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    expect(
      await fixture.rebind({
        run: async (command, args) => {
          const result = await fixture.run(command, args);
          // PM2 removed the daemon, but answers as if it had been gone already.
          return args[0] === "delete" && args[1] === "1"
            ? { success: false, output: "[PM2][ERROR] Process 1 not found" }
            : result;
        },
      }),
    ).toBe(true);
    expect(fixture.events.slice(0, 2)).toEqual(["delete:ravi-channels", "delete:ravi"]);
  });

  it("says nothing was stopped, with PM2's answer, when the first removal fails", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    expect(
      await fixture.rebind({
        run: async (command, args) =>
          args[0] === "delete" && args[1] === "2"
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : fixture.run(command, args),
      }),
    ).toBe(false);
    expect(fixture.events).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0" });
    expect(result?.message).toContain("PM2 could not remove ravi-channels (pm_id 2): connect EACCES");
    expect(result?.message).toContain("Nothing was stopped: Ravi 3.1.0 still runs on its state");
    expect(result?.message).toContain("the installed package is already Ravi 3.2.0");
    // No snapshot was tried while the processes run: no snapshot, no warning from one.
    expect(readdirSync(updateSnapshotsDir(fixture.stateDir))).toEqual([]);
    expect(result?.warnings).toEqual([]);
  });

  it("halts when the second pass stops part way, recording the snapshot from before the update", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let firstSnapshot: string | undefined;
    let waypointDaemon: string | undefined;
    expect(
      await fixture.rebind({
        assertPrepared: () => (firstSnapshot ? "ready" : "adopt-on-start"),
        preparedStateRelease: () => null,
        hopThroughWaypoint: async (dependencies) => {
          firstSnapshot = readdirSync(updateSnapshotsDir(fixture.stateDir))[0];
          fixture.bringUp(dependencies.waypoint);
          waypointDaemon = String(fixture.processes().find((process) => process.name === "ravi")?.pm_id);
          return { ok: true };
        },
        run: async (command, args) =>
          args[0] === "delete" && waypointDaemon && args[1] === waypointDaemon
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : fixture.run(command, args),
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0", snapshotId: firstSnapshot });
    expect(result?.message).toContain("after it had stopped ravi-channels");
    expect(result?.message?.toLowerCase()).not.toContain("nothing else changed");
  });

  it("records what a stop that failed part way stopped, when the update cannot roll back", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    expect(
      await fixture.rebind({
        rollbackPlan: () => null,
        // A predecessor not ready: no coordinated overlap, both are stopped first.
        schemaPhase: () => null,
        run: async (command, args) =>
          args[0] === "delete" && args[1] === "1"
            ? { success: false, output: "[PM2][ERROR] connect EACCES" }
            : fixture.run(command, args),
      }),
    ).toBe(false);
    expect(fixture.events).toEqual(["delete:ravi-channels"]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: null });
    expect(result?.message).toContain("after it had stopped ravi-channels (pm_id 2)");
    expect(result?.message).toContain("This update cannot roll back");
    expect(result?.commands).toContain("pm2 jlist");
  });

  it("does not take a second waypoint when the first left the state unprepared", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    const hops: string[] = [];

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        hopThroughWaypoint: async (dependencies) => {
          hops.push(dependencies.waypoint);
          fixture.bringUp(dependencies.waypoint);
          return { ok: true };
        },
      }),
    ).toBe(false);
    expect(hops).toHaveLength(1);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain(UPDATE_WAYPOINT_REQUIRED);
  });

  it("halts when the waypoint fails, recording the way back to the release that wrote the state", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        hopThroughWaypoint: async () => ({ ok: false, step: "start", message: "ravi did not come up" }),
      }),
    ).toBe(false);
    expect(fixture.events).not.toContain("start:ravi");
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0" });
    expect(result?.message).toContain("The waypoint Ravi 3.261113.3 failed at start: ravi did not come up");
  });

  it("does not take the waypoint without a snapshot, and halts with nothing started", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        takeSnapshot: () => {
          throw new Error("copy failed");
        },
        hopThroughWaypoint: async () => {
          throw new Error("the waypoint must not run without a snapshot");
        },
      }),
    ).toBe(false);
    // Not left stopped: the release that wrote the state comes back on it, with nothing to restore, and only once
    // the processes it stopped (pids 10 and 20) have exited.
    expect(fixture.events).toEqual(["delete:ravi-channels", "delete:ravi"]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0", snapshotId: null });
    expect(result?.message).toContain("so neither the waypoint nor Ravi 3.2.0 was started");
    expect(result?.message).toContain("does not roll back by itself");
    expect(result?.warnings).toEqual(["the snapshot failed (copy failed)"]);
  });

  it("halts when the waypoint throws, and records a second pass that stops before it began", async () => {
    const thrown = supervisorFixture({ targetNeverReady: false });
    expect(
      await thrown.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        hopThroughWaypoint: async () => {
          throw new Error("Unable to read the managed PM2 processes");
        },
      }),
    ).toBe(false);

    const second = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let plans = 0;
    let prepared: string | null = null;
    expect(
      await second.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => prepared,
        planSnapshot: (plan) => {
          plans += 1;
          if (plans > 1) throw new Error("no room for the second snapshot");
          return planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1e12 });
        },
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          second.bringUp(dependencies.waypoint);
          return { ok: true };
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, second.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain("stopped before it began (no room for the second snapshot)");
  });

  it("keeps a runner that was stopped stopped: the waypoint's runner goes before the update to the target", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          return { ok: true };
        },
      }),
    ).toBe(true);
    expect(fixture.processes().some((process) => process.name === "ravi-channels")).toBe(false);
    expect(fixture.events.filter((event) => event === "start:ravi-channels")).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "converged" });
    // The runner ran meanwhile, and the result says so.
    expect(result?.warnings).toEqual([
      "the channel runner was stopped; the waypoint Ravi 3.261113.3 ran it for its boot record, and while it ran " +
        "it could process queued inbound and outbound messages",
    ]);
  });

  it("records a second pass that returns before it could roll back", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let hopped = false;
    let reads = 0;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          hopped = true;
          return { ok: true };
        },
        // After the waypoint, the update to the target reads another daemon than the one the waypoint handed over:
        // that pass returns at once, before it records anything.
        getProcesses: () => {
          const list = fixture.processes();
          if (!hopped || (reads += 1) !== 2) return list;
          return list.map((process) => (process.name === "ravi" ? { ...process, pid: process.pid + 500 } : process));
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain(
      "stopped before it began (PM2 changed before it could stop the waypoint's processes)",
    );
  });

  it("does not start the target without the snapshot, on any pass: the update halts", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        takeSnapshot: () => {
          throw new Error("copy failed");
        },
      }),
    ).toBe(false);
    // Stopped, not replaced: no start of the target, and the rollback with nothing to restore.
    expect(fixture.events).toEqual(["delete:ravi-channels", "delete:ravi"]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", previousRelease: "3.1.0" });
    expect(result?.message).toContain(
      "could be taken (the snapshot failed (copy failed)), so Ravi 3.2.0 was not started",
    );
  });

  it("keeps the result a second pass recorded before it threw", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let hopped = false;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          hopped = true;
          return { ok: true };
        },
        // The target's start throws on the second pass, after its snapshot: that pass rolls back and records it.
        run: async (command, args) => {
          if (hopped && args[0] === "start") throw new Error("pm2 crashed while starting the target");
          return fixture.run(command, args);
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed", recovery: { phase: "second-pass" } });
    expect(result?.message).not.toContain("stopped before it began");
  });

  it("warns about a stopped runner only once the waypoint could have started it", async () => {
    for (const [step, expected] of [
      ["install", []],
      ["start", ["may have run it for its boot record"]],
      ["prepare", ["ran it for its boot record"]],
    ] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
      const since = Date.now() - 1_000;
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        hopThroughWaypoint: async () => ({ ok: false, step, message: "it failed" }),
      });
      const warnings = readUpdateSupervisorResult(since, fixture.stateDir)?.warnings ?? [];
      expect(warnings.length).toBe(expected.length);
      for (const [index, text] of expected.entries()) expect(warnings[index]).toContain(text);
    }
  });

  it("refuses before any stop when the release a rollback would install again is not in the registry", async () => {
    for (const [overrides, declared] of [
      // An update that can roll back by its receipt.
      [{}, false],
      // A waypoint taken from --running-release, with a release that does not exist.
      [
        {
          assertPrepared: () => "adopt-on-start" as const,
          preparedStateRelease: () => null,
          rollbackPlan: () => null,
          declaredRunningRelease: "3.261101.9",
        },
        true,
      ],
    ] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const mutations: string[][] = [];
      const refusal = await fixture
        .rebind({
          ...overrides,
          releaseAvailable: async (release) => ({
            ok: false,
            reason: `ravi.bot@${release} is not in the npm registry`,
          }),
          run: async (command, args) => {
            mutations.push(args);
            return fixture.run(command, args);
          },
        })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(refusal?.message).toContain("UPDATE_PREVIOUS_RELEASE_UNAVAILABLE");
      expect(refusal?.message).toContain("is not in the npm registry");
      expect(refusal?.message.includes("came from --running-release")).toBe(declared);
      expect(mutations).toEqual([]);
    }
  });

  it("refuses before the snapshot when PM2 starts the daemon again while the registry is asked", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const mutations: string[][] = [];
    let restarted = false;
    const refusal = await fixture
      .rebind({
        // PM2 starts the daemon again during the probe: same name, new pid and start time, on the installed target.
        releaseAvailable: async () => {
          restarted = true;
          return { ok: true as const };
        },
        getProcesses: () =>
          fixture
            .processes()
            .map((process) =>
              restarted && process.name === "ravi"
                ? { ...process, pid: 99, startedAt: (process.startedAt ?? 0) + 5_000, createdAt: 2 }
                : process,
            ),
        run: async (command, args) => {
          mutations.push(args);
          return fixture.run(command, args);
        },
      })
      .then(
        () => null,
        (error: Error & { code?: string }) => error,
      );
    expect(restarted).toBe(true);
    expect(refusal?.code).toBe("UPDATE_RUNTIME_CHANGED");
    expect(refusal?.message).toContain("(ravi pid 10 -> 99)");
    expect(refusal?.message).toContain("Nothing was stopped and no snapshot was taken.");
    // Not one PM2 mutation, and no snapshot.
    expect(mutations).toEqual([]);
    expect(existsSync(updateSnapshotsDir(fixture.stateDir))).toBe(false);
    // Unchanged processes: the update goes on past the probe as before.
    const control = supervisorFixture({ targetNeverReady: false });
    expect(await control.rebind()).toBe(true);
    expect(control.events.slice(0, 2)).toEqual(["delete:ravi-channels", "delete:ravi"]);
  });

  it("tries a failed PM2 read after the probe once more before giving up", async () => {
    for (const failures of [1, 2]) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const mutations: string[][] = [];
      let probed = false;
      let failed = 0;
      const outcome = await fixture
        .rebind({
          releaseAvailable: async () => {
            probed = true;
            return { ok: true as const };
          },
          getProcesses: () => {
            if (probed && failed < failures) {
              failed += 1;
              throw new Error("pm2 jlist: connect ECONNREFUSED");
            }
            return fixture.processes();
          },
          run: async (command, args) => {
            mutations.push(args);
            return fixture.run(command, args);
          },
        })
        .then(
          (converged) => ({ converged, error: null }),
          (error: Error) => ({ converged: false, error }),
        );
      if (failures === 1) {
        // One transient failure: the second read decides, and the update goes on.
        expect(outcome).toEqual({ converged: true, error: null });
        expect(mutations[0]?.[0]).toBe("delete");
      } else {
        expect(outcome.error?.message).toContain("ECONNREFUSED");
        expect(mutations).toEqual([]);
      }
    }
  });

  it("does not repeat that --running-release is not used once the waypoint took it", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let passes = 0;
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        declaredRunningRelease: "3.261101.3",
        // No receipt on the first pass (the flag decides); the waypoint's receipt on the second.
        rollbackPlan: () =>
          (passes += 1) === 1
            ? null
            : { previousRelease: "3.261113.2", method: "bun", packageRoot: "/unused", channelsOnline: true },
        unreceiptedRollbackPlan: () => ({
          plan: {
            previousRelease: "3.261101.3",
            method: "bun",
            packageRoot: "/unused",
            channelsOnline: true,
            evidence: "declared",
          },
        }),
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          return { ok: true };
        },
      });
    } finally {
      errors.mockRestore();
    }
    expect(passes).toBe(2);
    expect(lines.some((line) => line.includes("is not used"))).toBe(false);
  });

  it("says when --running-release is not used because the daemon has a boot record", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const lines: string[] = [];
    const errors = spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      await fixture.rebind({ declaredRunningRelease: "3.261101.3" });
    } finally {
      errors.mockRestore();
    }
    expect(
      lines.some((line) =>
        line.includes("--running-release 3.261101.3 is not used: the daemon has a boot record for Ravi 3.1.0"),
      ),
    ).toBe(true);
  });

  it("does not start the target without the snapshot on the second pass either: it halts with the snapshot from before", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let snapshots = 0;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          readiness = "ready";
          return { ok: true };
        },
        // The first pass's snapshot is taken; the second pass's fails after the waypoint's processes stopped.
        takeSnapshot: (input) => {
          if ((snapshots += 1) > 1) throw new Error("copy failed");
          return takeUpdateSnapshot(input);
        },
      }),
    ).toBe(false);
    expect(fixture.events.filter((event) => event.startsWith("start:"))).toEqual([]);
    // Not the waypoint on its state: the release from before the update, from the snapshot taken before the
    // waypoint, once the waypoint's own processes have exited.
    const first = readdirSync(updateSnapshotsDir(fixture.stateDir)).sort()[0];
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({
      outcome: "failed",
      snapshotId: first,
      recovery: { snapshotId: first, previousRelease: "3.1.0" },
    });
    expect(result?.message).toContain("so Ravi 3.2.0 was not started");
  });

  it("says only that no daemon is online when the waypoint's runner is still up", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        // The runner was online before the update and stays up; the waypoint's daemon is gone.
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint, ["ravi-channels"]);
          readiness = "ready";
          return { ok: true };
        },
      }),
    ).toBe(false);
    expect(fixture.processes().some((process) => process.name === "ravi-channels" && process.status === "online")).toBe(
      true,
    );
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result?.message).toContain("PM2 shows no daemon online");
    expect(result?.message).not.toContain("nothing runs");
    expect(result?.commands[0]).toBe("ravi daemon start");
  });

  it("does not report a second pass as done when PM2 shows no daemon of the waypoint", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        // The waypoint prepared the state, then its registration is gone: PM2 lists nothing.
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          readiness = "ready";
          return { ok: true };
        },
      }),
    ).toBe(false);
    expect(fixture.events.filter((event) => event.startsWith("start:"))).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    // No daemon: the message says only that, and the first command starts the daemon.
    expect(result?.message).toContain("PM2 shows no daemon online, so the update to Ravi 3.2.0 did not begin");
    expect(result?.message).not.toContain("runs on it");
    expect(result?.message).not.toContain("nothing runs");
    expect(result?.commands[0]).toBe("ravi daemon start");
    // The CLI prints these through its redactor: they come out whole.
    for (const text of [result!.message, ...result!.commands]) expect(redactDiagnosticText(text)).toBe(text);
  });

  it("waits for the waypoint's runner to exit before the update to the target", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
    const since = Date.now() - 1_000;
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let runnerPid = 0;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          runnerPid = fixture.processes().find((process) => process.name === "ravi-channels")!.pid;
          readiness = "ready";
          return { ok: true };
        },
        // PM2 removed the runner, but its process does not exit.
        pidAlive: (pid) => pid === runnerPid || fixture.processes().some((process) => process.pid === pid),
      }),
    ).toBe(false);
    expect(fixture.events.filter((event) => event.startsWith("start:"))).toEqual([]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    expect(result?.message).toContain(`channel runner (pid ${runnerPid}) did not exit`);
    // A process PM2 no longer lists: the operator confirms it is gone before the next update.
    expect(result?.message).toContain("confirm it is gone");
    expect(result?.commands[0]).toBe(`ps -p ${runnerPid}`);
    for (const text of [result!.message, ...result!.commands]) expect(redactDiagnosticText(text)).toBe(text);
  });

  it("waits for the waypoint's runner that exits a moment after its removal, then updates to the target", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false, channelsStopped: true });
    let prepared: string | null = null;
    let readiness: "ready" | "adopt-on-start" = "adopt-on-start";
    let runnerPid = 0;
    let checks = 0;

    expect(
      await fixture.rebind({
        assertPrepared: () => readiness,
        preparedStateRelease: () => prepared,
        hopThroughWaypoint: async (dependencies) => {
          prepared = dependencies.waypoint;
          fixture.bringUp(dependencies.waypoint);
          runnerPid = fixture.processes().find((process) => process.name === "ravi-channels")!.pid;
          readiness = "ready";
          return { ok: true };
        },
        // The removed runner is still there for its first three checks, then gone.
        pidAlive: (pid) =>
          (pid === runnerPid && (checks += 1) <= 3) || fixture.processes().some((process) => process.pid === pid),
      }),
    ).toBe(true);
    expect(checks).toBeGreaterThan(3);
    expect(fixture.events).toContain("start:ravi");
  });

  it("leaves the waypoint running and says so when the target cannot be installed again", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        hopThroughWaypoint: async () => ({ ok: false, step: "reinstall-target", message: "registry unreachable" }),
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "failed" });
    // The install may hold anything after a failed install: the commands begin by installing the target.
    expect(result?.message).toContain("could not be installed again (registry unreachable)");
    expect(result?.commands).toEqual([
      "bun install -g ravi.bot@3.2.0",
      "ravi daemon status",
      "ravi update --version 3.2.0",
    ]);
  });

  it("takes the waypoint for a daemon with no boot record by PM2's record, and records that release as the way back", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false, daemonVersion: "3.261101.3" });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        rollbackPlan: () => null,
        hopThroughWaypoint: async () => ({ ok: false, step: "start", message: "ravi did not come up" }),
      }),
    ).toBe(false);
    expect(readUpdateSupervisorResult(since, fixture.stateDir)).toMatchObject({
      outcome: "failed",
      previousRelease: "3.261101.3",
    });
  });

  it("takes the operator's --running-release when PM2's record is not the daemon's", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });

    expect(
      await fixture.rebind({
        assertPrepared: () => "adopt-on-start",
        preparedStateRelease: () => null,
        rollbackPlan: () => null,
        declaredRunningRelease: "3.261101.2",
        hopThroughWaypoint: async () => ({ ok: false, step: "start", message: "ravi did not come up" }),
      }),
    ).toBe(false);
    expect(readUpdateSupervisorResult(0, fixture.stateDir)?.recovery).toMatchObject({ previousRelease: "3.261101.2" });
  });

  it("refuses the waypoint before any stop with the reason when the daemon's release is unknown", async () => {
    for (const [input, declared, reason, asks] of [
      [{}, undefined, "PM2 recorded no version for the daemon", true],
      [
        { daemonVersion: "3.261101.3" },
        "3.261101.2",
        "PM2 recorded Ravi 3.261101.3 for the daemon, not the 3.261101.2 given with --running-release",
        false,
      ],
    ] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false, ...input });
      const mutations: string[][] = [];
      const refusal = await fixture
        .rebind({
          assertPrepared: () => "adopt-on-start",
          preparedStateRelease: () => null,
          rollbackPlan: () => null,
          declaredRunningRelease: declared,
          hopThroughWaypoint: async () => {
            throw new Error("the waypoint must not run");
          },
          run: async (command, args) => {
            mutations.push(args);
            return fixture.run(command, args);
          },
        })
        .then(
          () => null,
          (error: Error) => error,
        );
      expect(refusal?.message).toContain(UPDATE_WAYPOINT_REQUIRED);
      expect(refusal?.message).toContain(
        `That daemon wrote no boot record (releases before 3.261104.2), and ${reason}.`,
      );
      expect(refusal?.message.includes("with `--running-release <release>`")).toBe(asks);
      expect(mutations).toEqual([]);
    }
  });

  it("refuses the waypoint before any stop without a rollback, or as a downgrade", async () => {
    for (const plan of [null, { previousRelease: "3.261115.1" }]) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      const mutations: string[][] = [];
      await expect(
        fixture.rebind({
          assertPrepared: () => "adopt-on-start",
          preparedStateRelease: () => null,
          rollbackPlan: () =>
            plan && {
              previousRelease: plan.previousRelease,
              method: "bun" as const,
              packageRoot: "/unused",
              channelsOnline: true,
            },
          hopThroughWaypoint: async () => {
            throw new Error("the waypoint must not run");
          },
          run: async (command, args) => {
            mutations.push(args);
            return fixture.run(command, args);
          },
        }),
      ).rejects.toThrow(UPDATE_WAYPOINT_REQUIRED);
      expect(mutations).toEqual([]);
    }
  });

  it("refuses before any stop when the snapshot does not fit", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const mutations: string[][] = [];

    await expect(
      fixture.rebind({
        planSnapshot: (plan) => planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1 }),
        run: async (command, args) => {
          mutations.push(args);
          return fixture.run(command, args);
        },
      }),
    ).rejects.toThrow(UPDATE_SNAPSHOT_SPACE);
    expect(mutations).toEqual([]);
    expect(readFileSync(join(fixture.stateDir, "ravi.db")).length).toBeGreaterThan(0);
  });
});

describe("the waypoint rule", () => {
  // The waypoint is 3.261113.3, not 3.261113.2: 3.261113.2 registers its daemon through a launcher that PM2 runs in its
  // own Bun container, and that release refuses its own process (a crash loop). A state 3.261113.2 prepared stays
  // adoptable as it is.
  it("asks for 3.261113.3 only for a pre-fence state prepared by an older release or none", () => {
    expect(requiredFenceAdoptionWaypoint({ readiness: "ready", preparedRelease: null })).toBeNull();
    expect(requiredFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease: null })).toBe("3.261113.3");
    expect(requiredFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease: "3.261104.2" })).toBe(
      "3.261113.3",
    );
    expect(requiredFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease: "3.261113.2" })).toBeNull();
    expect(requiredFenceAdoptionWaypoint({ readiness: "adopt-on-start", preparedRelease: "3.261113.3" })).toBeNull();
  });
});

function waypointFixture(
  input: {
    failInstall?: "waypoint" | "target";
    neverUp?: boolean;
    neverPrepared?: boolean;
    phase?: "waiting" | "owned" | "ready" | null;
    unreadableAfterInstall?: boolean;
  } = {},
) {
  const stateDir = tempDir("ravi-waypoint-state-");
  // The CLI installed the target; both processes of the release that wrote the state are stopped.
  const install = globalInstall("3.2.0");
  const bundle = install.target.bundlePath;
  const epoch = Math.ceil(statSync(bundle).mtimeMs) + 1;
  const processes: Pm2Process[] = [];
  let installed = "3.2.0";
  let prepared: string | null = null;
  let nextPid = 500;
  const calls: string[] = [];
  const installCwds: Array<string | undefined> = [];
  let installedOnce = false;
  const deps: WaypointHopDependencies = {
    stateDir,
    waypoint: "3.261113.2",
    target: install.target,
    method: "bun",
    packageRoot: install.root,
    bunPath: "/usr/local/bin/bun",
    env: { PATH: "/bin", RAVI_CONTEXT_KEY: "ctx" },
    getProcesses: () => {
      if (input.unreadableAfterInstall && installedOnce) throw new Error("Unable to read the managed PM2 processes");
      return processes;
    },
    now: (() => {
      let time = 0;
      return () => (time += 100);
    })(),
    wait: async () => {},
    log: () => {},
    preparedRelease: () => prepared,
    schemaPhase: () => (input.phase === undefined ? "ready" : input.phase),
    startTimeoutMs: 2_000,
    prepareTimeoutMs: 2_000,
    stabilityWindowMs: 1_000,
    run: async (command, args, options) => {
      calls.push([command, ...args].join(" "));
      if (options?.env?.RAVI_CONTEXT_KEY) throw new Error("a runtime context reached the waypoint's CLI");
      if (command === "bun" && args[0] === "install") {
        installCwds.push(options?.cwd);
        installedOnce = true;
        const release = args.at(-1)!.split("@")[1]!;
        if (input.failInstall === "waypoint" && release === "3.261113.2")
          return { success: false, output: "registry unreachable" };
        if (input.failInstall === "target" && release === "3.2.0")
          return { success: false, output: "registry unreachable" };
        install.setVersion(release);
        installed = release;
      } else if (args[2] === "start" && !input.neverUp) {
        const name = args[1] === "daemon" ? "ravi" : "ravi-channels";
        const process = pm2Process(name, bundle, install.root, {
          pm_id: nextPid,
          pid: nextPid,
          startedAt: epoch + nextPid,
        });
        nextPid += 1;
        processes.push(process);
        boot(stateDir, process, bundle, installed);
        // The waypoint's daemon writes its readiness markers when it prepares the state.
        if (name === "ravi" && !input.neverPrepared) prepared = "3.261113.2";
      }
      return { success: true, output: "" };
    },
  };
  return { deps, calls, install, bundle, installCwds };
}

describe("update waypoint", () => {
  it("installs the waypoint, starts both processes through its CLI, waits for the prepared state, reinstalls the target", async () => {
    const { deps, calls, install, bundle } = waypointFixture();
    const outcome = await hopThroughWaypoint(deps);

    expect(outcome).toEqual({ ok: true });
    expect(calls).toEqual([
      "bun install -g --force ravi.bot@3.261113.2",
      `/usr/local/bin/bun ${bundle} daemon start`,
      `/usr/local/bin/bun ${bundle} channels start`,
      "bun install -g --force ravi.bot@3.2.0",
    ]);
    expect(resolveManagedRuntimeTargetFromPackageRoot(install.root)?.version).toBe("3.2.0");
  });

  it("does not run the waypoint's CLI while PM2 lists something under the name it starts", async () => {
    // The waypoint's own `channels start` removes a "stale" runner by name: it must find none, nor a daemon entry.
    for (const name of ["ravi", "ravi-channels"] as const) {
      const { deps, calls } = waypointFixture();
      const leftover = { name, pm_id: 40, pid: 0, status: "stopped", cpu: 0, memory: 0 } as Pm2Process;
      const outcome = await hopThroughWaypoint({
        ...deps,
        getProcesses: () => {
          const listed = deps.getProcesses();
          // Present from the start for the daemon; for the runner, once the daemon is up.
          return name === "ravi" || listed.some((process) => process.name === "ravi") ? [...listed, leftover] : listed;
        },
      });
      expect(outcome, name).toMatchObject({ ok: false, step: "start" });
      if (outcome.ok) throw new Error("unreachable");
      expect(outcome.message).toContain(`${name} was not started with Ravi ${deps.waypoint}`);
      expect(
        calls.some((call) => call.endsWith(name === "ravi" ? "daemon start" : "channels start")),
        name,
      ).toBe(false);
    }
  });

  it("waits for the waypoint's daemon to be ready before the runner, and installs outside the package", async () => {
    const waiting = waypointFixture({ phase: "waiting" });
    expect(await hopThroughWaypoint(waiting.deps)).toMatchObject({ ok: false, step: "start" });
    expect(waiting.calls.some((call) => call.endsWith("channels start"))).toBe(false);

    const { deps, installCwds } = waypointFixture();
    expect(await hopThroughWaypoint(deps)).toEqual({ ok: true });
    expect(installCwds).toEqual([homedir(), homedir()]);

    // A home directory that is gone: the installs run from the root, never from a directory that does not exist.
    const gone = join(tempDir("ravi-gone-home-"), "gone");
    const workingDirectory = () => stableWorkingDirectory(() => gone);
    const missing = waypointFixture();
    expect(await hopThroughWaypoint({ ...missing.deps, workingDirectory })).toEqual({ ok: true });
    expect(missing.installCwds).toEqual(["/", "/"]);
    const rollback = rollbackFixture();
    const cwds: (string | undefined)[] = [];
    expect(
      await rollBackUpdate({
        ...rollback.deps,
        workingDirectory,
        run: async (command, args, options) => {
          if (command === "bun" && args[0] === "install") cwds.push(options?.cwd);
          return rollback.deps.run(command, args, options);
        },
      }),
    ).toMatchObject({ ok: true });
    expect(cwds).toEqual(["/"]);
  });

  it("turns an error inside a step into a failure of that step", async () => {
    const outcome = await hopThroughWaypoint(waypointFixture({ unreadableAfterInstall: true }).deps);
    expect(outcome).toMatchObject({ ok: false, step: "start" });
    expect(outcome.ok ? "" : outcome.message).toContain("Unable to read the managed PM2 processes");
  });

  it("counts the daemon in the read that passed the readiness check, not one PM2 put in its place", async () => {
    const { deps, bundle } = waypointFixture();
    const inner = deps.getProcesses;
    let reads = 0;
    deps.getProcesses = () => {
      const list = inner();
      const daemon = list.find((process) => process.name === "ravi");
      if (daemon && daemon.pid < 900 && (reads += 1) === 2) {
        // PM2 replaced the daemon right after the check passed; the new one has its own boot record.
        const replacement = { ...daemon, pid: 900, startedAt: (daemon.startedAt ?? 0) + 1 };
        boot(deps.stateDir, replacement, bundle, "3.261113.2");
        list.splice(list.indexOf(daemon), 1, replacement);
      }
      return list;
    };
    // Caught before the runner starts beside it.
    expect(await hopThroughWaypoint(deps)).toMatchObject({ ok: false, step: "start" });
  });

  it("checks both processes are up before a window of 0", async () => {
    const { deps } = waypointFixture();
    deps.stabilityWindowMs = 0;
    const inner = deps.getProcesses;
    let channelsSeen = 0;
    deps.getProcesses = () => {
      const list = inner();
      // The daemon wrote its records, then exited, once the runner was up.
      if (list.some((process) => process.name === "ravi-channels") && (channelsSeen += 1) > 1) {
        const daemon = list.findIndex((process) => process.name === "ravi");
        if (daemon >= 0) list.splice(daemon, 1);
      }
      return list;
    };
    expect(await hopThroughWaypoint(deps)).toMatchObject({
      ok: false,
      step: "prepare",
      message: expect.stringContaining("not both up"),
    });
  });

  it("stops at the step that failed", async () => {
    expect(await hopThroughWaypoint(waypointFixture({ failInstall: "waypoint" }).deps)).toMatchObject({
      ok: false,
      step: "install",
    });
    expect(await hopThroughWaypoint(waypointFixture({ neverUp: true }).deps)).toMatchObject({
      ok: false,
      step: "start",
    });
    const unprepared = await hopThroughWaypoint(waypointFixture({ neverPrepared: true }).deps);
    expect(unprepared).toMatchObject({ ok: false, step: "prepare" });
    expect(unprepared.ok ? "" : unprepared.message).toContain("readiness markers of Ravi 3.261113.2");
    expect(await hopThroughWaypoint(waypointFixture({ failInstall: "target" }).deps)).toMatchObject({
      ok: false,
      step: "reinstall-target",
    });
  });

  it("counts the state prepared only with the markers and a boot record of both processes from the waypoint", () => {
    const stateDir = tempDir("ravi-waypoint-prepared-");
    expect(waypointPreparedState(stateDir, "3.261113.2", "3.261113.2")).toMatchObject({ prepared: false });
    const install = globalInstall("3.261113.2");
    const epoch = Math.ceil(statSync(install.target.bundlePath).mtimeMs) + 1;
    for (const name of ["ravi", "ravi-channels"] as const)
      boot(
        stateDir,
        pm2Process(name, install.target.bundlePath, install.root, { startedAt: epoch }),
        install.target.bundlePath,
        "3.261113.2",
      );
    expect(waypointPreparedState(stateDir, "3.261113.2", "3.261113.2")).toEqual({ prepared: true, missing: [] });
    expect(waypointPreparedState(stateDir, "3.261113.2", "3.261104.2").prepared).toBe(false);
  });
});

/** A host on 3.2.0 after an update from 3.1.0 that kept its snapshot. */
function operatorRollbackFixture(input: { running?: string; restored?: boolean; noSnapshot?: boolean } = {}) {
  const stateDir = tempDir("ravi-operator-rollback-");
  const install = globalInstall("3.2.0");
  const bundle = install.target.bundlePath;
  const epoch = Math.ceil(statSync(bundle).mtimeMs) + 1;
  const ravi = join(stateDir, "ravi.db");
  const database = new Database(ravi, { create: true });
  database.run("CREATE TABLE t (v TEXT)");
  database.close();
  const manifest = input.noSnapshot
    ? null
    : takeUpdateSnapshot({
        stateDir,
        stores: [ravi],
        method: "copy",
        previousRelease: "3.1.0",
        targetRelease: "3.2.0",
      });
  if (manifest && input.restored)
    writeFileSync(join(updateSnapshotsDir(stateDir), manifest.id, "restore.json"), '{"phase":"restored"}\n');
  const processes = [
    pm2Process("ravi", bundle, install.root, { pm_id: 1, pid: 10, startedAt: epoch }),
    pm2Process("ravi-channels", bundle, install.root, { pm_id: 2, pid: 20, startedAt: epoch }),
  ];
  for (const process of processes) boot(stateDir, process, bundle, input.running ?? "3.2.0");
  return { stateDir, install, processes, manifest };
}

/** An update that stopped after a waypoint: snapshot A (of 3.1.0) and the newer one of the waypoint's state. */
function haltedUpdateFixture(input: { noSnapshot?: boolean } = {}) {
  const base = operatorRollbackFixture();
  const { stateDir, processes, manifest } = base;
  const identity = (process: Pm2Process) => ({
    name: process.name,
    pmId: process.pm_id,
    pid: process.pid,
    namespace: process.namespace ?? null,
    createdAt: process.createdAt ?? null,
    status: process.status,
  });
  const recovery = {
    phase: "second-pass",
    previousRelease: "3.1.0",
    method: "bun" as const,
    packageRoot: base.install.root,
    channelsOnline: true,
    snapshotId: input.noSnapshot ? null : manifest!.id,
    startedAt: 1,
    preparedRelease: null,
    inventory: processes.map(identity),
    removed: ["ravi-channels (pm_id 2)", "ravi (pm_id 1)"],
    listedAtHalt: processes.map(identity),
  };
  const message = "Ravi 3.2.0 did not converge. The update stopped there and changed nothing more.";
  recordUpdateSupervisorResult(stateDir, {
    outcome: "failed",
    targetRelease: "3.2.0",
    previousRelease: "3.1.0",
    snapshotId: recovery.snapshotId,
    snapshotAt: null,
    restoredAt: null,
    candidateDir: null,
    message,
    commands: ["ravi update --status"],
    warnings: [],
    recovery,
  });
  recordHaltedUpdate(stateDir, { at: "2026-12-10T10:00:00.000Z", targetRelease: "3.2.0", message, recovery });
  return { ...base, recovery };
}

describe("an update that halted part way", () => {
  it("hands the steps by hand through the state: `ravi update --status` prints them, and every command says so until then", async () => {
    const { stateDir, manifest } = haltedUpdateFixture();
    expect(pendingUpdateResultNotice(stateDir)).toContain("an update halted part way and was not recovered yet");
    const logs: string[] = [];
    const log = spyOn(console, "log").mockImplementation((line: unknown) => {
      logs.push(String(line));
    });
    try {
      // PM2 cannot be read at all: the status reads only the state.
      const status = await runUpdate(
        { status: true },
        {
          env: { RAVI_STATE_DIR: stateDir },
          insideDaemonTree: () => {
            throw new Error("Unable to read the managed PM2 processes");
          },
        },
      );
      expect(status).toMatchObject({
        mode: "status",
        result: { outcome: "failed" },
        halted: { targetRelease: "3.2.0" },
      });
    } finally {
      log.mockRestore();
    }
    const text = logs.join("\n");
    expect(text).toContain('halted at "second-pass"');
    expect(text).toContain("It did not roll back and will not: recover by hand");
    expect(text).toContain("   pm2 delete 2   # ravi-channels, pid 20");
    expect(text).toContain("   pm2 delete 1   # ravi, pid 10");
    expect(text).toContain(join(updateSnapshotsDir(stateDir), manifest!.id));
    expect(text).toContain("   bun install -g ravi.bot@3.1.0");
    // The same steps in plain text, for an installed `ravi` that predates `--status`.
    expect(readFileSync(join(stateDir, "updates", "RECOVERY.txt"), "utf8")).toContain(
      "   bun install -g ravi.bot@3.1.0",
    );
    // Read: the next commands stop pointing to it, until another attempt halts.
    expect(pendingUpdateResultNotice(stateDir)).toBeNull();
    // Another attempt halts on the same host: the notice shows again.
    const { recovery } = readHaltedUpdate(stateDir)!;
    recordHaltedUpdate(stateDir, {
      at: "2026-12-10T11:00:00.000Z",
      targetRelease: "3.3.0",
      message: "again",
      recovery: { ...recovery, phase: "target" },
    });
    expect(pendingUpdateResultNotice(stateDir)).toContain("an update halted part way");
    // An update that converges sets the halted record aside: nothing waits.
    resolveHaltedUpdate(stateDir);
    recordUpdateSupervisorResult(stateDir, {
      outcome: "converged",
      targetRelease: "3.2.0",
      previousRelease: "3.1.0",
      snapshotId: null,
      snapshotAt: null,
      restoredAt: null,
      candidateDir: null,
      message: "converged",
      commands: [],
      warnings: [],
    });
    expect(readHaltedUpdate(stateDir)).toBeNull();
    expect(pendingUpdateResultNotice(stateDir)).toBeNull();
  });

  it("keeps the first halt's way back for good: a later attempt is only appended", () => {
    const { stateDir, manifest, recovery } = haltedUpdateFixture();
    recordHaltedUpdate(stateDir, {
      at: "2026-12-10T11:00:00.000Z",
      targetRelease: "3.3.0",
      message: "the next attempt halted too",
      recovery: { ...recovery, previousRelease: "3.2.0", snapshotId: null, phase: "stop" },
    });
    const halted = readHaltedUpdate(stateDir)!;
    expect(halted.recovery).toMatchObject({ previousRelease: "3.1.0", snapshotId: manifest!.id, phase: "second-pass" });
    expect(halted.attempts).toEqual([
      { at: "2026-12-10T11:00:00.000Z", targetRelease: "3.3.0", phase: "stop", message: "the next attempt halted too" },
    ]);
    expect(readFileSync(join(stateDir, "updates", "RECOVERY.txt"), "utf8")).toContain("ravi.bot@3.1.0");
  });

  it("starts no older release on a state without a snapshot: it says to keep the state and escalate", () => {
    const { stateDir } = haltedUpdateFixture({ noSnapshot: true });
    const runbook = haltRunbook(stateDir, readHaltedUpdate(stateDir)!).join("\n");
    expect(runbook).toContain("No snapshot was taken. Do not start an older release on this state");
    expect(runbook).not.toContain("install -g");
    expect(runbook).not.toContain("ravi daemon start");
  });

  it("is not recovered by `ravi update --rollback`, which would pick a destination the record does not", () => {
    const { stateDir, processes } = haltedUpdateFixture();
    expect(() => planOperatorRollback({ stateDir, processes, legacyServices: () => [] })).toThrow(
      "halted part way (2026-12-10T10:00:00.000Z); it is recovered by hand",
    );
  });
});

describe("ravi update --rollback", () => {
  it("refuses before any stop while a pre-PM2 service is present", () => {
    const { stateDir, processes } = operatorRollbackFixture();
    expect(() =>
      planOperatorRollback({ stateDir, processes, legacyServices: () => ["/etc/systemd/system/ravi.service"] }),
    ).toThrow("pre-PM2 service (/etc/systemd/system/ravi.service)");
  });

  it("plans the way back to the release before the last update, from its target", () => {
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    const planned = planOperatorRollback({ stateDir, processes });

    expect(planned.manifest.id).toBe(manifest!.id);
    expect(planned.runningRelease).toBe("3.2.0");
    expect(planned.plan).toEqual({
      previousRelease: "3.1.0",
      method: "bun",
      packageRoot: install.root,
      channelsOnline: true,
    });
    expect(planned.previousProcesses.map((process) => process.name)).toEqual(["ravi", "ravi-channels"]);
  });

  it("refuses before any stop when a copy of the snapshot is gone, in the preview and under the lock", async () => {
    const { stateDir, processes, manifest } = operatorRollbackFixture();
    rmSync(join(updateSnapshotsDir(stateDir), manifest!.id, "files", "0-ravi.db"));
    expect(() => planOperatorRollback({ stateDir, processes })).toThrow(
      `${UPDATE_ROLLBACK_UNAVAILABLE}: the snapshot of ${manifest!.createdAt} cannot be put back: it is missing 0-ravi.db`,
    );
    const runs: string[] = [];
    const refused = await superviseOperatorRollback({
      stateDir,
      snapshotId: manifest!.id,
      getProcesses: () => processes,
      run: async (command, args) => {
        runs.push([command, ...args].join(" "));
        return { success: true, output: "" };
      },
      bunPath: "/usr/local/bin/bun",
      pidAlive: () => false,
    }).then(
      () => null,
      (error: Error & { code?: string }) => error,
    );
    expect(refused?.code).toBe(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(refused?.message).toContain("This run stopped nothing.");
    expect(runs).toEqual([]);
    // PM2 empty (a rollback cut after its stops): no command moves a file; the release that wrote the state starts.
    const cut = (() => {
      try {
        planOperatorRollback({ stateDir, processes: [] });
        return null;
      } catch (error) {
        return error as Error;
      }
    })();
    expect(cut?.message).toContain("cannot be put back (it is missing 0-ravi.db)");
    expect(cut?.message).toContain("\nravi daemon start\nravi channels start\nravi daemon status\n");
    expect(cut?.message).not.toContain("mv -n");
    expect(cut?.message).not.toContain("install -g");
  });

  it("refuses with nothing stopped when it cannot go back from here", () => {
    const none = operatorRollbackFixture({ noSnapshot: true });
    expect(() => planOperatorRollback({ stateDir: none.stateDir, processes: none.processes })).toThrow(
      "there is no update snapshot",
    );
    const used = operatorRollbackFixture({ restored: true });
    expect(() => planOperatorRollback({ stateDir: used.stateDir, processes: used.processes })).toThrow(
      "was already restored",
    );
    const other = operatorRollbackFixture({ running: "3.3.0" });
    expect(() => planOperatorRollback({ stateDir: other.stateDir, processes: other.processes })).toThrow(
      "the daemon runs Ravi 3.3.0",
    );
    expect(() => planOperatorRollback({ stateDir: other.stateDir, processes: other.processes })).toThrow(
      UPDATE_ROLLBACK_UNAVAILABLE,
    );
  });

  it("refuses with the commands to finish by hand when nothing runs next to an unused snapshot", () => {
    const { stateDir, manifest } = operatorRollbackFixture();
    const keptFile = join(updateSnapshotsDir(stateDir), manifest!.id, "finish-by-hand.txt");
    // The preview writes nothing.
    let preview = "";
    try {
      planOperatorRollback({ stateDir, processes: [], installMethod: "bun" });
    } catch (error) {
      preview = (error as Error).message;
    }
    expect(preview).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start");
    expect(preview).not.toContain("finish-by-hand.txt");
    expect(existsSync(keptFile)).toBe(false);
    let message = "";
    try {
      planOperatorRollback({ stateDir, processes: [], installMethod: "bun", keepCommands: true });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(message).toContain(`the snapshot of ${manifest!.createdAt}`);
    expect(message).toContain("was not restored: a rollback may have stopped both processes and been cut");
    expect(message).toContain(join(updateSnapshotsDir(stateDir), manifest!.id, "files"));
    // One command per line (a line past 2048 characters would not reach the operator), also kept in a file.
    expect(message).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start\nravi channels start");
    expect(message.split("\n").every((line) => line.length < 2048)).toBe(true);
    const kept = readFileSync(keptFile, "utf8");
    expect(kept).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start\n");
    expect(message).toContain("This run stopped nothing.");

    writeFileSync(join(updateSnapshotsDir(stateDir), manifest!.id, "restore.json"), '{"phase":"moving"}\n');
    expect(() => planOperatorRollback({ stateDir, processes: [] })).toThrow("restore.json lists every move");
  });

  it("rolls back in the supervisor only the snapshot the preview named, and records the outcome", async () => {
    const { stateDir, processes, manifest } = operatorRollbackFixture();
    const since = Date.now() - 1_000;
    const calls: UpdateRollbackDependencies[] = [];
    const supervise = (snapshotId: string, ok: boolean) =>
      superviseOperatorRollback({
        stateDir,
        snapshotId,
        releaseAvailable: async () => ({ ok: true }),
        getProcesses: () => processes,
        run: async () => ({ success: true, output: "" }),
        bunPath: "/usr/local/bin/bun",
        pidAlive: () => false,
        stabilityWindowMs: 7_000,
        rollBack: async (dependencies) => {
          calls.push(dependencies);
          return ok
            ? {
                ok: true,
                target: dependencies.manifest as never,
                restoredAt: "2026-11-20T03:00:00.000Z",
                candidateDir: join(stateDir, "candidate"),
              }
            : {
                ok: false,
                step: "reinstall",
                message: "registry unreachable",
                commands: ["bun install -g ravi.bot@3.1.0"],
                restoredAt: "2026-11-20T03:00:00.000Z",
                candidateDir: join(stateDir, "candidate"),
              };
        },
      });

    // The release it would install again is not in the registry: refused under the lock, before any stop.
    await expect(
      superviseOperatorRollback({
        stateDir,
        snapshotId: manifest!.id,
        getProcesses: () => processes,
        run: async () => ({ success: true, output: "" }),
        bunPath: "/usr/local/bin/bun",
        pidAlive: () => false,
        releaseAvailable: async () => ({ ok: false, reason: "ravi.bot@3.1.0 is not in the npm registry" }),
        rollBack: async () => {
          throw new Error("must not roll back");
        },
      }),
    ).rejects.toThrow("ravi.bot@3.1.0 is not in the npm registry");

    // Another snapshot than the one previewed: refused under the lock, before any stop.
    await expect(supervise("20261120T000000Z-abcdef", true)).rejects.toThrow(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(calls).toHaveLength(0);

    expect(await supervise(manifest!.id, true)).toBe(true);
    expect(calls[0]).toMatchObject({ stateDir, stabilityWindowMs: 7_000, plan: { previousRelease: "3.1.0" } });
    expect(readUpdateSupervisorResult(since, stateDir)).toMatchObject({
      outcome: "rolled-back",
      targetRelease: "3.2.0",
      previousRelease: "3.1.0",
      snapshotId: manifest!.id,
      restoredAt: "2026-11-20T03:00:00.000Z",
    });

    // A result that cannot be written does not turn a rollback that ran into a failure.
    expect(
      await superviseOperatorRollback({
        stateDir,
        snapshotId: manifest!.id,
        releaseAvailable: async () => ({ ok: true }),
        getProcesses: () => processes,
        run: async () => ({ success: true, output: "" }),
        bunPath: "/usr/local/bin/bun",
        pidAlive: () => false,
        rollBack: async (dependencies) => ({
          ok: true,
          target: dependencies.manifest as never,
          restoredAt: "2026-11-20T03:00:00.000Z",
          candidateDir: join(stateDir, "candidate"),
        }),
        recordResult: () => {
          throw new Error("ENOSPC: no space left on device");
        },
      }),
    ).toBe(true);

    expect(await supervise(manifest!.id, false)).toBe(false);
    expect(readUpdateSupervisorResult(since, stateDir)).toMatchObject({
      outcome: "rollback-failed",
      message: "ravi update --rollback stopped at reinstall: registry unreachable",
      commands: ["bun install -g ravi.bot@3.1.0"],
    });
  });

  it("answers UPDATE_IN_PROGRESS while a supervisor runs, not the commands for a cut rollback", async () => {
    const { stateDir } = operatorRollbackFixture();
    const env = { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir };
    // Both processes are out of PM2 while the supervisor restores and reinstalls.
    const rollbackRuntime = {
      getProcesses: () => [] as Pm2Process[],
      supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => {
        throw new Error("a second supervisor must not start");
      },
    };
    const holder = join(stateDir, "holder.ts");
    writeFileSync(
      holder,
      `import { acquireSchemaFileLock } from ${JSON.stringify(join(process.cwd(), "src/db/schema-lock.ts"))};\n` +
        `acquireSchemaFileLock(${JSON.stringify(join(stateDir, "updates", "update.lock"))}, 0);\n` +
        'console.log("held");\nsetInterval(() => {}, 1_000);\n',
    );
    const other = spawn(process.execPath, [holder], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      await new Promise<void>((resolve) => other.stdout!.once("data", () => resolve()));
      for (const execute of [false, true]) {
        const refusal = await runUpdate(
          { rollback: true, execute, json: true },
          { env, insideDaemonTree: () => false, rollbackRuntime },
        ).then(
          () => null,
          (error: Error & { code?: string }) => error,
        );
        expect(refusal?.code).toBe(UPDATE_IN_PROGRESS);
        expect(refusal?.message).toContain(join(stateDir, "updates", "supervisor-result.json"));
        expect(refusal?.message).toContain(join(stateDir, "updates", "supervisor.log"));
        expect(refusal?.message).not.toContain("not running under PM2");
      }
    } finally {
      other.kill("SIGKILL");
      await new Promise((resolve) => other.once("exit", resolve));
    }
    // With no supervisor left, an empty PM2 next to the unused snapshot is a cut rollback.
    const cut = await runUpdate(
      { rollback: true, json: true },
      { env, insideDaemonTree: () => false, rollbackRuntime },
    ).then(
      () => null,
      (error: Error & { code?: string }) => error,
    );
    expect(cut?.code).toBe(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(cut?.message).toContain("not running under PM2");
  });

  it("prints commands that survive the CLI's redactor, and writes them only with --execute", async () => {
    const { stateDir, manifest } = operatorRollbackFixture();
    const env = { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir };
    const snapshotDir = join(updateSnapshotsDir(stateDir), manifest!.id);
    const rollbackRuntime = {
      getProcesses: () => [] as Pm2Process[],
      supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => {
        throw new Error("a cut-short rollback is refused before any supervisor");
      },
    };
    const refusal = async (execute: boolean) =>
      runUpdate({ rollback: true, execute, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }).then(
        () => null,
        (error: Error & { code?: string }) => error,
      );
    // The preview: what the operator reads went through the redactor, nothing left redacted, nothing written.
    const before = readdirSync(snapshotDir).sort();
    const preview = await refusal(false);
    expect(preview?.code).toBe(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(preview?.message).toContain("if test -e '");
    expect(preview?.message).not.toContain("[redacted");
    expect(readdirSync(snapshotDir).sort()).toEqual(before);
    // --execute keeps them in the file, and its message names it.
    const executed = await refusal(true);
    expect(executed?.message).not.toContain("[redacted");
    expect(executed?.message).toContain("finish-by-hand.txt");
    expect(existsSync(join(snapshotDir, "finish-by-hand.txt"))).toBe(true);
  });

  it("hands an update the supervisor ended itself to the CLI with its message and commands", () => {
    const stateDir = tempDir("ravi-update-result-");
    const result = {
      ...rolledBackOutcome(stateDir).result!,
      outcome: "failed" as const,
      message: "The update to Ravi 3.2.0 could not stop the running processes (PM2 could not remove ravi).",
      commands: ["pm2 jlist", "ravi daemon status"],
    };
    const failed = supervisorOutcomeFailure({ converged: false, result, logPath: "/tmp/supervisor.log" }, stateDir);
    expect(failed?.code).toBe("UPDATE_FAILED");
    expect(failed?.message).toContain("could not stop the running processes (PM2 could not remove ravi)");
    expect(failed?.message).toContain("Supervisor log: /tmp/supervisor.log.");
    expect(failed?.message).toContain("pm2 jlist");
    expect(
      supervisorOutcomeFailure(
        { converged: false, result: { ...result, outcome: "rolled-back" }, logPath: null },
        stateDir,
      ),
    ).toEqual({ message: result.message, code: "UPDATE_ROLLED_BACK" });
    expect(
      supervisorOutcomeFailure(
        { converged: false, result: { ...result, outcome: "rollback-failed" }, logPath: null },
        stateDir,
      )?.code,
    ).toBe("UPDATE_ROLLBACK_FAILED");
    expect(supervisorOutcomeFailure({ converged: true, result, logPath: null }, stateDir)).toBeNull();
    expect(supervisorOutcomeFailure({ converged: false, result: null, logPath: null }, stateDir)).toBeNull();
  });

  it("names the commands of a failed rollback in a form the redactor leaves whole", async () => {
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    const env = { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir };
    const commands = [...updateSnapshotManualRestoreCommands(stateDir, manifest!), "bun install -g ravi.bot@3.1.0"];
    for (const command of commands) expect(redactDiagnosticText(command)).toBe(command);
    const failed = await runUpdate(
      { rollback: true, execute: true, json: true },
      {
        env,
        insideDaemonTree: () => false,
        rollbackRuntime: {
          getProcesses: () => processes,
          ownPackageRoot: install.root,
          supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => ({
            converged: false,
            refusal: null,
            result: {
              ...rolledBackOutcome(stateDir).result!,
              outcome: "rollback-failed",
              message: "stopped at restore",
              commands,
            },
            logPath: null,
          }),
        },
      },
    ).then(
      () => null,
      (error: Error & { code?: string }) => error,
    );
    expect(failed?.code).toBe("UPDATE_ROLLBACK_FAILED");
    expect(failed?.message).toContain("if test -e '");
    expect(failed?.message).not.toContain("[redacted");
  });

  it("sends a rollback as schema 2, which a supervisor from before --rollback refuses instead of rebinding", () => {
    const { install, processes, manifest } = operatorRollbackFixture();
    const raw = (options: { rollback?: { snapshotId: string } }) =>
      JSON.parse(
        Buffer.from(
          buildManagedRuntimeRebindSupervisorInvocation(install.target, processes, { PATH: "/usr/bin" }, options).env
            .RAVI_INTERNAL_UPDATE_RUNTIME_REBIND!,
          "base64url",
        ).toString("utf8"),
      ) as Record<string, unknown>;
    const rollback = raw({ rollback: { snapshotId: manifest!.id } });
    const update = raw({});
    // A supervisor from before `ravi update --rollback` accepts `schemaVersion === 1` alone: it throws on anything
    // else before any stop, where it would keep `target` and `previousProcesses` and drop `rollback` (a rebind).
    expect(rollback.schemaVersion).toBe(2);
    expect(update.schemaVersion).toBe(1);
    expect(update.rollback).toBeUndefined();
    // Here, a rollback is never read as a rebind, nor a rebind as a rollback.
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    expect(decodeManagedRuntimeRebindRequest(encode(rollback)).rollback).toEqual({ snapshotId: manifest!.id });
    expect(decodeManagedRuntimeRebindRequest(encode(update)).rollback).toBeUndefined();
    expect(() => decodeManagedRuntimeRebindRequest(encode({ ...rollback, schemaVersion: 1 }))).toThrow(
      "Invalid managed runtime rebind request",
    );
    expect(() => decodeManagedRuntimeRebindRequest(encode({ ...update, schemaVersion: 2 }))).toThrow(
      "Invalid managed runtime rebind request",
    );
  });

  it("rolls back only with the ravi of the daemon's release: another one refuses in the preview, before any supervisor", async () => {
    const { stateDir, install, processes } = operatorRollbackFixture();
    const env = { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir };
    let supervised = 0;
    const attempt = (ownPackageRoot: string | null, execute: boolean) =>
      runUpdate(
        { rollback: true, execute, json: true },
        {
          env,
          insideDaemonTree: () => false,
          rollbackRuntime: {
            getProcesses: () => processes,
            ownPackageRoot,
            supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => {
              supervised += 1;
              return rolledBackOutcome(stateDir);
            },
          },
        },
      ).then(
        () => ({ code: "ok", message: "" }),
        (error: Error & { code?: string }) => ({ code: error.code, message: error.message }),
      );
    // A checkout or another install of another release: that release's supervisor would get the rollback.
    const other = globalInstall("3.3.0");
    for (const execute of [false, true]) {
      const refused = await attempt(other.root, execute);
      expect(refused.code).toBe(UPDATE_ROLLBACK_UNAVAILABLE);
      expect(refused.message).toContain(`the daemon runs from ${install.root}, which holds Ravi 3.2.0`);
      expect(refused.message).toContain(`this ravi is Ravi 3.3.0 from ${other.root}`);
      expect(refused.message).toContain("This run stopped nothing.");
      expect((await attempt(null, execute)).message).toContain("this ravi is not an installed Ravi");
    }
    expect(supervised).toBe(0);
    // The same release from another install runs the same rollback; the daemon's own install is the usual case.
    expect((await attempt(globalInstall("3.2.0").root, true)).code).toBe("ok");
    expect((await attempt(install.root, true)).code).toBe("ok");
    expect(supervised).toBe(2);
  });

  it("probes the update lock without creating anything where no update ever ran", () => {
    const stateDir = tempDir("ravi-probe-state-");
    expect(updateSupervisorRunning(stateDir)).toBe(false);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it("holds the update lock for the rollback: refused while another supervisor holds it, free after", async () => {
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    process.env.RAVI_STATE_DIR = stateDir;
    const env = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      install.target,
      processes,
      { PATH: "/usr/bin" },
      {
        rollback: { snapshotId: manifest!.id },
      },
    );
    expect(decodeManagedRuntimeRebindRequest(invocation.env[env]!).rollback).toEqual({ snapshotId: manifest!.id });
    const rolledBack: string[] = [];
    const overrides = {
      releaseAvailable: async () => ({ ok: true as const }),
      getProcesses: () => processes,
      rollBack: async (dependencies: UpdateRollbackDependencies) => {
        rolledBack.push(dependencies.manifest!.id);
        return {
          ok: true as const,
          target: install.target,
          restoredAt: "2026-11-20T03:00:00.000Z",
          candidateDir: join(stateDir, "candidate"),
        };
      },
    };
    // Another supervisor, in another process, holds the lock (the lock is per process).
    const holder = join(stateDir, "holder.ts");
    writeFileSync(
      holder,
      `import { acquireSchemaFileLock } from ${JSON.stringify(join(process.cwd(), "src/db/schema-lock.ts"))};\n` +
        `acquireSchemaFileLock(${JSON.stringify(join(stateDir, "updates", "update.lock"))}, 0);\n` +
        'console.log("held");\nsetInterval(() => {}, 1_000);\n',
    );
    try {
      const other = spawn(process.execPath, [holder], { stdio: ["ignore", "pipe", "inherit"] });
      try {
        await new Promise<void>((resolve) => other.stdout!.once("data", () => resolve()));
        process.env[env] = invocation.env[env];
        await expect(maybeRunManagedRuntimeRebindFromEnv(() => false, undefined, overrides)).rejects.toThrow(
          UPDATE_IN_PROGRESS,
        );
        expect(rolledBack).toEqual([]);
      } finally {
        other.kill("SIGKILL");
        await new Promise((resolve) => other.once("exit", resolve));
      }
      process.env[env] = invocation.env[env];
      expect(await maybeRunManagedRuntimeRebindFromEnv(() => false, undefined, overrides)).toBe(true);
      expect(rolledBack).toEqual([manifest!.id]);
      // Released at the end: the next supervisor gets it.
      acquireUpdateSupervisorLock(stateDir).release();
    } finally {
      delete process.env[env];
    }
  });

  it("hands the supervisor one absolute state directory, the environment and the previewed snapshot", async () => {
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    const seen: Array<{ stateDir: string; envStateDir?: string; window?: string; snapshotId?: string }> = [];
    const supervise = async (
      _target: unknown,
      _processes: unknown,
      supervisorStateDir?: string,
      options?: { rollback?: { snapshotId: string }; env?: NodeJS.ProcessEnv },
    ): Promise<ManagedRuntimeSupervisorOutcome> => {
      seen.push({
        stateDir: supervisorStateDir!,
        envStateDir: options?.env?.RAVI_STATE_DIR,
        window: options?.env?.RAVI_UPDATE_STABILITY_WINDOW_MS,
        snapshotId: options?.rollback?.snapshotId,
      });
      return rolledBackOutcome(stateDir);
    };
    // The operator names the state directory relative to their cwd; the supervisor starts elsewhere.
    const relativeStateDir = relative(process.cwd(), stateDir);
    await runUpdate(
      { rollback: true, execute: true, json: true },
      {
        env: { PATH: "/usr/bin", RAVI_STATE_DIR: relativeStateDir, RAVI_UPDATE_STABILITY_WINDOW_MS: "120000" },
        insideDaemonTree: () => false,
        rollbackRuntime: { getProcesses: () => processes, supervise, ownPackageRoot: install.root },
      },
    );
    expect(seen).toEqual([{ stateDir, envStateDir: stateDir, window: "120000", snapshotId: manifest!.id }]);
  });

  it("previews by default, rolls back with --execute, and runs only from a terminal", async () => {
    const { stateDir, install, processes } = operatorRollbackFixture();
    const env = { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir };
    let outcome = rolledBackOutcome(stateDir);
    let supervised = 0;
    const rollbackRuntime = {
      getProcesses: () => processes,
      ownPackageRoot: install.root,
      supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => {
        supervised += 1;
        return outcome;
      },
    };

    await expect(
      runUpdate({ rollback: true, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }),
    ).rejects.toMatchObject({ code: "WRITE_REQUIRES_EXECUTE" });
    expect(supervised).toBe(0);

    expect(
      await runUpdate(
        { rollback: true, execute: true, json: true },
        { env, insideDaemonTree: () => false, rollbackRuntime },
      ),
    ).toMatchObject({
      success: true,
      mode: "rollback",
      from: "3.2.0",
      to: "3.1.0",
      restoredAt: "2026-11-20T03:00:00.000Z",
    });
    expect(supervised).toBe(1);

    // What the supervisor recorded is the result: a refusal under the lock, or a failed rollback with its commands.
    outcome = {
      converged: false,
      refusal: { code: UPDATE_IN_PROGRESS, message: "held" } as never,
      result: null,
      logPath: null,
    };
    await expect(
      runUpdate({ rollback: true, execute: true, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }),
    ).rejects.toMatchObject({ code: UPDATE_IN_PROGRESS });
    outcome = {
      converged: false,
      refusal: null,
      result: {
        ...rolledBackOutcome(stateDir).result!,
        outcome: "rollback-failed",
        message: "stopped at start",
        commands: ["ravi daemon start"],
      },
      logPath: null,
    };
    await expect(
      runUpdate({ rollback: true, execute: true, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }),
    ).rejects.toMatchObject({
      code: "UPDATE_ROLLBACK_FAILED",
      message: expect.stringContaining("\nravi daemon start"),
    });

    await expect(
      runUpdate({ rollback: true, execute: true, json: true }, { env, insideDaemonTree: () => true, rollbackRuntime }),
    ).rejects.toMatchObject({ code: UPDATE_ROLLBACK_UNAVAILABLE });
    await expect(
      runUpdate({ rollback: true, next: true, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }),
    ).rejects.toMatchObject({ code: "USAGE_ERROR" });
    await expect(
      runUpdate({ execute: true, json: true }, { env, insideDaemonTree: () => false, rollbackRuntime }),
    ).rejects.toMatchObject({ code: "USAGE_ERROR" });
    expect(supervised).toBe(3);
  });

  it("goes on when the terminal closes after the first stop: the rollback runs in the detached supervisor", async () => {
    const scene = tempDir("ravi-rollback-scene-");
    const stateDir = join(scene, "state");
    mkdirSync(stateDir);
    const install = globalInstall("3.2.0");
    const repo = process.cwd();
    const deleted = join(scene, "deleted");
    const go = join(scene, "go");
    const started = join(scene, "started");
    // Stands for the first `pm2 delete`, then waits until the terminal is gone.
    const fakeRollBack = `async () => {
      writeFileSync(${JSON.stringify(deleted)}, "");
      while (!existsSync(${JSON.stringify(go)})) await Bun.sleep(50);
      writeFileSync(${JSON.stringify(started)}, "");
      return { ok: true, target: null, restoredAt: "2026-11-20T03:00:00.000Z", candidateDir: ${JSON.stringify(join(scene, "candidate"))} };
    }`;
    const processesFile = join(scene, "processes.json");
    // The installed bundle: the supervisor this command starts, with PM2 and the rollback faked.
    writeFileSync(
      install.target.bundlePath,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { maybeRunManagedRuntimeRebindFromEnv } from ${JSON.stringify(join(repo, "src/managed-runtime-rebind.ts"))};
const processes = JSON.parse(readFileSync(${JSON.stringify(processesFile)}, "utf8"));
await maybeRunManagedRuntimeRebindFromEnv(() => false, undefined, { releaseAvailable: async () => ({ ok: true }), getProcesses: () => processes, rollBack: ${fakeRollBack} });
`,
    );
    const ravi = join(stateDir, "ravi.db");
    new Database(ravi, { create: true }).close();
    takeUpdateSnapshot({ stateDir, stores: [ravi], method: "copy", previousRelease: "3.1.0", targetRelease: "3.2.0" });
    const epoch = Math.ceil(statSync(install.target.bundlePath).mtimeMs) + 1;
    const processes = [
      pm2Process("ravi", install.target.bundlePath, install.root, { pm_id: 1, pid: 10, startedAt: epoch }),
      pm2Process("ravi-channels", install.target.bundlePath, install.root, { pm_id: 2, pid: 20, startedAt: epoch }),
    ];
    for (const process of processes) boot(stateDir, process, install.target.bundlePath, "3.2.0");
    writeFileSync(processesFile, JSON.stringify(processes));
    // The operator's command. A CLI that rolled back in its own process would run the same fake there.
    const cliScript = join(scene, "cli.ts");
    writeFileSync(
      cliScript,
      `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { runUpdate } from ${JSON.stringify(join(repo, "src/cli/commands/update.ts"))};
const processes = JSON.parse(readFileSync(${JSON.stringify(processesFile)}, "utf8"));
await runUpdate(
  { rollback: true, execute: true, json: true },
  {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, RAVI_STATE_DIR: ${JSON.stringify(stateDir)}, RAVI_UPDATE_STABILITY_WINDOW_MS: "0" },
    insideDaemonTree: () => false,
    rollbackRuntime: { getProcesses: () => processes, rollBack: ${fakeRollBack}, ownPackageRoot: ${JSON.stringify(install.root)} },
  },
);
`,
    );
    const since = Date.now() - 1_000;
    const until = async (check: () => boolean, ms: number) => {
      const deadline = Date.now() + ms;
      while (!check()) {
        if (Date.now() > deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      return true;
    };
    // Its own process group, as a terminal session's foreground job.
    const cli = spawn(process.execPath, [cliScript], { detached: true, stdio: "ignore", cwd: scene });
    try {
      expect(await until(() => existsSync(deleted), 20_000)).toBe(true);
      // The terminal closes: its process group gets SIGHUP.
      process.kill(-cli.pid!, "SIGHUP");
      expect(await until(() => cli.exitCode !== null || cli.signalCode !== null, 10_000)).toBe(true);
      writeFileSync(go, "");
      expect(await until(() => readUpdateSupervisorResult(since, stateDir)?.outcome === "rolled-back", 20_000)).toBe(
        true,
      );
      expect(existsSync(started)).toBe(true);
    } finally {
      writeFileSync(go, "");
      try {
        process.kill(-cli.pid!, "SIGKILL");
      } catch {
        // no-cause: The command already ended.
      }
    }
  }, 60_000);
});

function rolledBackOutcome(stateDir: string): ManagedRuntimeSupervisorOutcome {
  return {
    converged: true,
    refusal: null,
    result: {
      protocol: "ravi.update-supervisor-result/v1",
      pid: 1,
      at: new Date().toISOString(),
      outcome: "rolled-back",
      targetRelease: "3.2.0",
      previousRelease: "3.1.0",
      snapshotId: null,
      snapshotAt: null,
      restoredAt: "2026-11-20T03:00:00.000Z",
      candidateDir: join(stateDir, "candidate"),
      message: "Ravi 3.1.0 runs again on its state.",
      commands: [],
      warnings: [],
    },
    logPath: null,
  };
}

describe("the registry probe before any stop", () => {
  const answering = (status: number | Error) => {
    const urls: Array<{ url: string; authorization?: string }> = [];
    const fetchRelease = (async (url: string, init?: RequestInit) => {
      urls.push({ url, authorization: (init?.headers as Record<string, string> | undefined)?.authorization });
      if (status instanceof Error) throw status;
      return new Response("{}", { status });
    }) as typeof fetch;
    return { urls, fetchRelease };
  };

  it("refuses unless the registry has the release: 404, any other status, no answer", async () => {
    const env = {};
    const home = tempDir("ravi-registry-home-");
    const ok = answering(200);
    expect(await releaseInRegistry("3.1.0", "bun", { env, home, fetchRelease: ok.fetchRelease })).toEqual({ ok: true });
    expect(ok.urls[0]!.url).toBe("https://registry.npmjs.org/ravi.bot/3.1.0");
    for (const [status, reason] of [
      [404, "ravi.bot@3.1.0 is not in the registry at https://registry.npmjs.org"],
      [503, "the registry at https://registry.npmjs.org answered 503 for ravi.bot@3.1.0"],
      [429, "answered 429"],
      [new Error("getaddrinfo ENOTFOUND"), "did not answer for ravi.bot@3.1.0 (getaddrinfo ENOTFOUND)"],
      [new DOMException("The operation timed out.", "TimeoutError"), "did not answer for ravi.bot@3.1.0"],
    ] as const) {
      const probe = answering(status);
      const result = await releaseInRegistry("3.1.0", "bun", { env, home, fetchRelease: probe.fetchRelease });
      expect(result.ok).toBe(false);
      expect(result.ok ? "" : result.reason).toContain(reason);
      // The error goes on cleaned: its name and message, never the raw error of the request.
      if (status instanceof Error)
        expect(result.ok ? undefined : result.cause).toMatchObject({ name: status.name, message: status.message });
    }
  });

  it("asks the registry the installer uses: its environment, bun's config, .npmrc with its token", () => {
    const home = tempDir("ravi-registry-home-");
    expect(installerRegistry("npm", {}, home)).toEqual({ url: "https://registry.npmjs.org", headers: {} });
    expect(installerRegistry("npm", { npm_config_registry: "https://mirror.example/npm/" }, home).url).toBe(
      "https://mirror.example/npm",
    );
    expect(
      installerRegistry(
        "bun",
        { BUN_CONFIG_REGISTRY: "https://bun.example", npm_config_registry: "https://npm.example" },
        home,
      ).url,
    ).toBe("https://bun.example");
    // npm does not read BUN_CONFIG_REGISTRY.
    expect(installerRegistry("npm", { BUN_CONFIG_REGISTRY: "https://bun.example" }, home).url).toBe(
      "https://registry.npmjs.org",
    );
    writeFileSync(join(home, ".bunfig.toml"), '[install]\nregistry = "https://bunfig.example/"\n');
    expect(installerRegistry("bun", { XDG_CONFIG_HOME: join(home, "none") }, home).url).toBe("https://bunfig.example");
    writeFileSync(
      join(home, ".npmrc"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: `${NPM_TOKEN}` is .npmrc's own syntax, read as text.
      "registry=https://private.example/npm/\n//private.example/npm/:_authToken=${NPM_TOKEN}\n",
    );
    expect(installerRegistry("npm", { NPM_TOKEN: "t0ken" }, home)).toEqual({
      url: "https://private.example/npm",
      headers: { authorization: "Bearer t0ken" },
    });
  });

  it("follows the installers' order: bun reads .npmrc over bunfig, and the last registry= line wins", () => {
    const home = tempDir("ravi-registry-home-");
    const env = { XDG_CONFIG_HOME: join(home, "none") };
    writeFileSync(join(home, ".bunfig.toml"), '[install]\nregistry = "https://bunfig.example/"\n');
    expect(installerRegistry("bun", env, home).url).toBe("https://bunfig.example");
    writeFileSync(join(home, ".npmrc"), "registry=https://first.example/\nregistry=https://last.example/\n");
    expect(installerRegistry("bun", env, home).url).toBe("https://last.example");
    expect(installerRegistry("npm", env, home).url).toBe("https://last.example");
    // The environment still comes first.
    expect(installerRegistry("bun", { ...env, BUN_CONFIG_REGISTRY: "https://bun.example" }, home).url).toBe(
      "https://bun.example",
    );
  });

  it("sends the .npmrc token only to its own host", async () => {
    const home = tempDir("ravi-registry-home-");
    writeFileSync(
      join(home, ".npmrc"),
      "registry=https://mirror.example/npm/\n//other.example/:_authToken=OTHER_HOST_TOKEN\n",
    );
    expect(installerRegistry("npm", {}, home)).toEqual({ url: "https://mirror.example/npm", headers: {} });
    const probe = answering(200);
    expect(await releaseInRegistry("3.1.0", "npm", { env: {}, home, fetchRelease: probe.fetchRelease })).toEqual({
      ok: true,
    });
    expect(probe.urls).toEqual([{ url: "https://mirror.example/npm/ravi.bot/3.1.0", authorization: undefined }]);
    writeFileSync(join(home, ".npmrc"), "registry=https://mirror.example/npm/\n//mirror.example/:_authToken=MINE\n");
    expect(installerRegistry("npm", {}, home).headers).toEqual({ authorization: "Bearer MINE" });
  });

  it("never shows a credential of the registry address: messages, cause and the recorded refusal", async () => {
    const home = tempDir("ravi-registry-home-");
    const env = { npm_config_registry: "https://alice:S3CR3T%40pass@mirror.example/npm/?token=QSECRET#FRAGSECRET" };
    const secrets = ["S3CR3T", "alice", "QSECRET", "FRAGSECRET", "S3CR3T@pass"];
    const clean = (text: string) => {
      for (const secret of secrets) expect(text).not.toContain(secret);
    };
    const refusals: Array<{ reason: string; cause?: unknown }> = [];
    for (const status of [404, 503] as const) {
      const result = await releaseInRegistry("3.1.0", "npm", {
        env,
        home,
        fetchRelease: answering(status).fetchRelease,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) refusals.push(result);
    }
    expect(refusals[0]!.reason).toBe("ravi.bot@3.1.0 is not in the registry at https://mirror.example/npm");
    // The raw error of `fetch` can carry the address it was given, password included.
    const raw = Object.assign(
      new Error(
        "Unable to connect: https://alice:S3CR3T%40pass@mirror.example/npm/?token=QSECRET#FRAGSECRET/ravi.bot/3.1.0 " +
          "(alice:S3CR3T@pass)",
      ),
      { code: "ConnectionRefused", path: "https://alice:S3CR3T%40pass@mirror.example/npm/" },
    );
    const unanswered = await releaseInRegistry("3.1.0", "npm", {
      env,
      home,
      fetchRelease: answering(raw).fetchRelease,
    });
    expect(unanswered.ok).toBe(false);
    if (!unanswered.ok) refusals.push(unanswered);
    expect((unanswered as { cause: Error & { code?: string } }).cause).toMatchObject({ code: "ConnectionRefused" });
    for (const refusal of refusals) {
      clean(refusal.reason);
      clean(JSON.stringify(refusal.cause ?? null));
      clean(String((refusal.cause as Error | undefined)?.message ?? ""));
      for (const error of [
        new UpdatePreviousReleaseUnavailableError(
          { reason: refusal.reason, previousRelease: "3.1.0", targetVersion: "3.2.0", declared: false },
          { cause: refusal.cause },
        ),
        new UpdateRollbackUnavailableError(refusal.reason, { cause: refusal.cause }),
      ])
        clean(`${error.message} ${String((error.cause as Error | undefined)?.message ?? "")}`);
    }
    // What the supervisor records for the command.
    const stateDir = tempDir("ravi-registry-state-");
    const install = globalInstall("3.2.0");
    process.env.RAVI_STATE_DIR = stateDir;
    const variable = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
    process.env[variable] = buildManagedRuntimeRebindSupervisorInvocation(install.target, [], { PATH: "/usr/bin" }).env[
      variable
    ];
    try {
      await expect(
        maybeRunManagedRuntimeRebindFromEnv(
          () => false,
          async () => {
            throw new UpdatePreviousReleaseUnavailableError(
              { reason: refusals[2]!.reason, previousRelease: "3.1.0", targetVersion: "3.2.0", declared: false },
              { cause: refusals[2]!.cause },
            );
          },
        ),
      ).rejects.toThrow("UPDATE_PREVIOUS_RELEASE_UNAVAILABLE");
    } finally {
      delete process.env[variable];
    }
    const recorded = readFileSync(join(stateDir, "updates", "supervisor-refused.json"), "utf8");
    expect(recorded).toContain("https://mirror.example/npm");
    clean(recorded);
  });

  it("shows and asks only an http or https registry: any other value is refused without being echoed", async () => {
    const home = tempDir("ravi-registry-home-");
    const placeholder = "the configured registry (not an http(s) URL)";
    // `alice:SECRETPW@mirror.example/npm` parses as the scheme `alice:` with the password in its path.
    for (const configured of [
      "alice:SECRETPW@mirror.example/npm",
      "ftp://bob:FTPSECRET@mirror.example/",
      "file:///home/carol/FILESECRET",
      "not a url SPACESECRET",
    ]) {
      const probe = answering(200);
      const result = await releaseInRegistry("3.1.0", "npm", {
        env: { npm_config_registry: configured },
        home,
        fetchRelease: probe.fetchRelease,
      });
      expect(probe.urls).toEqual([]);
      expect(result).toEqual({ ok: false, reason: `${placeholder} cannot be asked for ravi.bot@3.1.0` });
      expect(displayedRegistry(configured)).toBe(placeholder);
    }
    expect(displayedRegistry("https://dave:PW@mirror.example/npm/?token=Q#F")).toBe("https://mirror.example/npm");
    expect(displayedRegistry("http://127.0.0.1:4873/")).toBe("http://127.0.0.1:4873");
  });

  it("sends the credential the installer would, to the registry's host only", async () => {
    const home = tempDir("ravi-registry-home-");
    const env = { XDG_CONFIG_HOME: join(home, "none"), BUN_TOKEN: "bun-T0KEN" };
    const basic = (pair: string) => `Basic ${Buffer.from(pair).toString("base64")}`;
    const asked = async (method: "bun" | "npm", environment: NodeJS.ProcessEnv) => {
      const probe = answering(200);
      expect(
        await releaseInRegistry("3.1.0", method, { env: environment, home, fetchRelease: probe.fetchRelease }),
      ).toEqual({ ok: true });
      return probe.urls[0]!;
    };
    // bun's install registry with a token (`${VAR}` expanded), then with a user and password.
    writeFileSync(
      join(home, ".bunfig.toml"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: `${BUN_TOKEN}` is bunfig's own syntax, read as text.
      '[install]\nregistry = { url = "https://bun.example/npm/", token = "${BUN_TOKEN}" }\n',
    );
    expect(await asked("bun", env)).toEqual({
      url: "https://bun.example/npm/ravi.bot/3.1.0",
      authorization: "Bearer bun-T0KEN",
    });
    writeFileSync(
      join(home, ".bunfig.toml"),
      '[install]\nregistry = { url = "https://bun.example/npm/", username = "ann", password = "pw" }\n',
    );
    expect((await asked("bun", env)).authorization).toBe(basic("ann:pw"));
    // bun's documented `$NAME`, a TOML literal string, and a basic string with an escape.
    for (const [token, sent] of [
      ['"$BUN_TOKEN"', "bun-T0KEN"],
      ["'LIT-T0KEN'", "LIT-T0KEN"],
      ['"q\\"t0ken"', 'q"t0ken'],
    ] as const) {
      writeFileSync(
        join(home, ".bunfig.toml"),
        `[install]\nregistry = { url = 'https://bun.example/npm/', token = ${token} }\n`,
      );
      expect(await asked("bun", env)).toEqual({
        url: "https://bun.example/npm/ravi.bot/3.1.0",
        authorization: `Bearer ${sent}`,
      });
    }
    rmSync(join(home, ".bunfig.toml"));
    // A credential on a parent path of the registry is the installer's too.
    writeFileSync(
      join(home, ".npmrc"),
      `registry=https://mirror.example/team/npm/\n//mirror.example/team/:_auth=${Buffer.from("finn:pw5").toString("base64")}\n`,
    );
    expect((await asked("npm", {})).authorization).toBe(basic("finn:pw5"));
    rmSync(join(home, ".npmrc"));
    // A user and password in the address go as Basic, never in the address asked.
    expect(await asked("npm", { npm_config_registry: "https://bob:p%40ss@mirror.example/npm/" })).toEqual({
      url: "https://mirror.example/npm/ravi.bot/3.1.0",
      authorization: basic("bob:p@ss"),
    });
    // ~/.npmrc for that host: `_auth`, then `username` and `_password`.
    writeFileSync(
      join(home, ".npmrc"),
      `registry=https://mirror.example/npm/\n//mirror.example/:_auth=${Buffer.from("carl:pw2").toString("base64")}\n`,
    );
    expect((await asked("npm", {})).authorization).toBe(basic("carl:pw2"));
    writeFileSync(
      join(home, ".npmrc"),
      "registry=https://mirror.example/npm/\n//mirror.example/npm/:username=dora\n" +
        `//mirror.example/npm/:_password=${Buffer.from("pw3").toString("base64")}\n`,
    );
    expect((await asked("npm", {})).authorization).toBe(basic("dora:pw3"));
    // Another host's credential never goes along.
    writeFileSync(
      join(home, ".npmrc"),
      `registry=https://mirror.example/npm/\n//other.example/:_auth=${Buffer.from("eve:pw4").toString("base64")}\n`,
    );
    expect((await asked("npm", {})).authorization).toBeUndefined();
    // The same registry in both files: ~/.npmrc's credential wins, as bun applies it (a stale bunfig token must not
    // refuse an update the installer can run), with or without its own registry= line.
    for (const npmrc of [
      "registry=https://mirror.example/npm/\n//mirror.example/npm/:_authToken=GOOD\n",
      "//mirror.example/npm/:_authToken=GOOD\n",
    ]) {
      writeFileSync(join(home, ".npmrc"), npmrc);
      writeFileSync(
        join(home, ".bunfig.toml"),
        '[install]\nregistry = { url = "https://mirror.example/npm/", token = "OLD" }\n',
      );
      expect(await asked("bun", env)).toEqual({
        url: "https://mirror.example/npm/ravi.bot/3.1.0",
        authorization: "Bearer GOOD",
      });
    }
    writeFileSync(
      join(home, ".npmrc"),
      `registry=https://mirror.example/npm/\n//other.example/:_auth=${Buffer.from("eve:pw4").toString("base64")}\n`,
    );
    // bun's entry counts only when it is the registry used: here ~/.npmrc's registry wins, without that token.
    writeFileSync(
      join(home, ".bunfig.toml"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: `${BUN_TOKEN}` is bunfig's own syntax, read as text.
      '[install]\nregistry = { url = "https://bun.example/npm/", token = "${BUN_TOKEN}" }\n',
    );
    expect(await asked("bun", env)).toEqual({
      url: "https://mirror.example/npm/ravi.bot/3.1.0",
      authorization: undefined,
    });
  });

  it("says which credential went along when the registry answers 401 or 403, never the credential", async () => {
    const home = tempDir("ravi-registry-home-");
    writeFileSync(
      join(home, ".npmrc"),
      "registry=https://mirror.example/npm/\n//mirror.example/:_authToken=SECRET-T0KEN\n",
    );
    for (const status of [401, 403]) {
      const result = await releaseInRegistry("3.1.0", "npm", {
        env: {},
        home,
        fetchRelease: answering(status).fetchRelease,
      });
      const reason = result.ok ? "" : result.reason;
      expect(reason).toContain(`answered ${status} for ravi.bot@3.1.0, asked with the _authToken of ~/.npmrc`);
      expect(reason).not.toContain("SECRET-T0KEN");
      // What the CLI prints goes through its redactor: nothing in the reason may come out redacted.
      expect(redactDiagnosticText(reason)).toBe(reason);
    }
    const bare = await releaseInRegistry("3.1.0", "npm", {
      env: { npm_config_registry: "https://plain.example/" },
      home: tempDir("ravi-registry-home-"),
      fetchRelease: answering(401).fetchRelease,
    });
    expect(bare.ok ? "" : bare.reason).toContain("asked with no credential");
  });

  it("reads a quoted ~/.npmrc value as the installers do", async () => {
    const home = tempDir("ravi-registry-home-");
    for (const [line, env, sent] of [
      // biome-ignore lint/suspicious/noTemplateCurlyInString: `${NPM_TOKEN}` is .npmrc's own syntax, read as text.
      ['//mirror.example/:_authToken="${NPM_TOKEN}"', { NPM_TOKEN: "ci-T0KEN" }, "ci-T0KEN"],
      ["//mirror.example/:_authToken='single-T0KEN'", {}, "single-T0KEN"],
      ["//mirror.example/:_authToken=plain-T0KEN", {}, "plain-T0KEN"],
    ] as const) {
      writeFileSync(join(home, ".npmrc"), `registry=https://mirror.example/npm/\n${line}\n`);
      expect(installerRegistry("npm", env, home).headers).toEqual({ authorization: `Bearer ${sent}` });
    }
  });

  it("reads a pathological ~/.npmrc in linear time, and refuses a bunfig escape that is not a character", async () => {
    const home = tempDir("ravi-registry-home-");
    // A line of spaces made the old line pattern cubic: seconds per read, a dozen reads per check.
    writeFileSync(
      join(home, ".npmrc"),
      `${" ".repeat(5_000)}\nregistry=https://mirror.example/a/b/\n//mirror.example/:_authToken=T0KEN\n${"=".repeat(5_000)}\n`,
    );
    const started = performance.now();
    expect(installerRegistry("npm", {}, home)).toEqual({
      url: "https://mirror.example/a/b",
      headers: { authorization: "Bearer T0KEN" },
    });
    expect(performance.now() - started).toBeLessThan(2_000);
    rmSync(join(home, ".npmrc"));
    for (const escape of ["\\UFFFFFFFF", "\\uD800"]) {
      writeFileSync(
        join(home, ".bunfig.toml"),
        `[install]\nregistry = { url = "https://bun.example/npm/", token = "x${escape}y" }\n`,
      );
      const probe = answering(200);
      expect(await releaseInRegistry("3.1.0", "bun", { env: {}, home, fetchRelease: probe.fetchRelease })).toEqual({
        ok: false,
        reason:
          "bun's install registry in bunfig.toml has an escape that is not a character, so ravi.bot@3.1.0 cannot be looked up",
      });
      expect(probe.urls).toEqual([]);
    }
  });

  it("takes every credential value out of a request error that quotes it", async () => {
    const home = tempDir("ravi-registry-home-");
    const cases: Array<[NodeJS.ProcessEnv, string, string[]]> = [];
    writeFileSync(
      join(home, ".npmrc"),
      "registry=https://mirror.example/npm/\n//mirror.example/:_authToken=SECRET-T0KEN\n",
    );
    cases.push([{}, "Bearer SECRET-T0KEN", ["SECRET-T0KEN"]]);
    const encoded = Buffer.from("gina:pw-SECRET").toString("base64");
    cases.push([
      { npm_config_registry: "https://gina:pw-SECRET@other.example/npm/" },
      `Basic ${encoded}`,
      ["pw-SECRET", encoded, "gina"],
    ]);
    for (const [env, header, secrets] of cases) {
      // fetch quotes a header value it refuses (a \r inside it, for one).
      const refused = new TypeError(`Header 'authorization' has invalid value: '${header}'`);
      const result = await releaseInRegistry("3.1.0", "npm", {
        env,
        home,
        fetchRelease: answering(refused).fetchRelease,
      });
      const reason = result.ok ? "" : result.reason;
      const cause = result.ok ? "" : String((result.cause as Error | undefined)?.message ?? "");
      expect(reason).toContain("***");
      for (const secret of secrets) {
        expect(reason).not.toContain(secret);
        expect(cause).not.toContain(secret);
      }
    }
  });

  it("records PM2 starting the daemon again during the probe as a refusal the command reports", async () => {
    const stateDir = tempDir("ravi-registry-state-");
    const install = globalInstall("3.2.0");
    process.env.RAVI_STATE_DIR = stateDir;
    const env = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(install.target, [], { PATH: "/usr/bin" });
    const since = Date.now() - 1_000;
    process.env[env] = invocation.env[env];
    try {
      await expect(
        maybeRunManagedRuntimeRebindFromEnv(
          () => false,
          async () => {
            throw new UpdateRuntimeChangedError("ravi pid 10 -> 99", "3.2.0", "3.1.0");
          },
        ),
      ).rejects.toThrow("UPDATE_RUNTIME_CHANGED");
    } finally {
      delete process.env[env];
    }
    expect(readSupervisorRefusal(since, stateDir)).toMatchObject({ code: "UPDATE_RUNTIME_CHANGED" });
    // What differs, named: another pid, the same pid started again, a name listed twice.
    const previous = [{ name: "ravi" as const, status: "online", pid: 10, createdAt: 1 }];
    const daemon = (pid: number, createdAt: number) =>
      pm2Process("ravi", "/x/dist/bundle/index.js", "/x", { pid, createdAt });
    expect(changedManagedProcesses(previous, [daemon(99, 2)])).toBe("ravi pid 10 -> 99");
    expect(changedManagedProcesses(previous, [daemon(10, 2)])).toBe("ravi started again with the same pid 10");
    expect(changedManagedProcesses(previous, [daemon(10, 1), daemon(11, 1)])).toBe("ravi is listed 2 times, not once");
    expect(changedManagedProcesses(previous, [daemon(10, 1)])).toBeNull();
  });

  it("records a missing release as a refusal the command reports with its code", async () => {
    const stateDir = tempDir("ravi-registry-state-");
    const install = globalInstall("3.2.0");
    process.env.RAVI_STATE_DIR = stateDir;
    const env = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(install.target, [], { PATH: "/usr/bin" });
    const since = Date.now() - 1_000;
    process.env[env] = invocation.env[env];
    try {
      await expect(
        maybeRunManagedRuntimeRebindFromEnv(
          () => false,
          async () => {
            throw new UpdatePreviousReleaseUnavailableError({
              reason: "ravi.bot@3.1.0 is not in the registry at https://registry.npmjs.org",
              previousRelease: "3.1.0",
              targetVersion: "3.2.0",
              declared: false,
            });
          },
        ),
      ).rejects.toThrow("UPDATE_PREVIOUS_RELEASE_UNAVAILABLE");
    } finally {
      delete process.env[env];
    }
    expect(readSupervisorRefusal(since, stateDir)).toMatchObject({ code: "UPDATE_PREVIOUS_RELEASE_UNAVAILABLE" });
  });
});
