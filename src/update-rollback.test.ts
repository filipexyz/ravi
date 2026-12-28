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
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { join, relative } from "node:path";
import {
  acquireUpdateSupervisorLock,
  buildManagedRuntimeRebindSupervisorInvocation,
  decodeManagedRuntimeRebindRequest,
  leaveReplaceableWorkingDirectory,
  MANAGED_RUNTIME_REBIND_ENV,
  type ManagedRuntimeSupervisorOutcome,
  maybeRunManagedRuntimeRebindFromEnv,
  readSupervisorRefusal,
  rebindManagedRuntimeProcesses,
  runUpdateSupervisorEntry,
  UPDATE_IN_PROGRESS,
  updateSupervisorRunning,
} from "./managed-runtime-rebind.js";
import { resolveManagedRuntimeTargetFromPackageRoot } from "./managed-runtime.js";
import { type Pm2Process, stableWorkingDirectory } from "./pm2.js";
import { observeRuntimeBoot, writeRuntimeBootReceipt } from "./runtime-process-identity.js";
import { ContractError, mapExecutionErrorToContractError } from "./cli/agent-contract.js";
import { runUpdate } from "./cli/commands/update.js";
import { redactDiagnosticText } from "./utils/error-diagnostic.js";
import { requiredFenceAdoptionWaypoint, UPDATE_WAYPOINT_REQUIRED } from "./update-preflight.js";
import { hopThroughWaypoint, waypointPreparedState } from "./update-waypoint.js";
import {
  globalInstallMethodOf,
  previousReleaseCliEnv,
  legacyServiceFiles,
  readUpdateSupervisorResult,
  resolveUnreceiptedRollbackPlan,
  resolveUpdateRollbackPlan,
  planOperatorRollback,
  NPM_ROLLBACK_UNSUPPORTED,
  rollBackUpdate,
  superviseOperatorRollback,
  UPDATE_ROLLBACK_UNAVAILABLE,
  type UpdateRollbackDependencies,
  type UpdateRollbackPlan,
} from "./update-rollback.js";
import {
  planUpdateSnapshot,
  takeUpdateSnapshot,
  UPDATE_SNAPSHOT_SPACE,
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
    legacyServices: () => [],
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
        processes = processes.filter((process) => String(process.pm_id) !== args[1]);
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

  it("is left from the CLI entry, which runs the supervisor only through that entry", () => {
    const entry = readFileSync(join(import.meta.dir, "cli", "index.ts"), "utf8");
    expect(entry).toMatch(/if \(await runUpdateSupervisorEntry\(\)\) process\.exit\(process\.exitCode \?\? 0\);/);
    expect(entry).not.toContain("maybeRunManagedRuntimeRebindFromEnv");
  });
});

describe("update supervisor state directory", () => {
  it("anchors a relative state directory where the supervisor started, before it leaves that directory", async () => {
    const env: NodeJS.ProcessEnv = { [MANAGED_RUNTIME_REBIND_ENV]: "request", RAVI_STATE_DIR: "state" };
    const seen: string[] = [];
    await runUpdateSupervisorEntry(
      env,
      () => seen.push(`leave with ${env.RAVI_STATE_DIR}`),
      async () => true,
      "/srv/ravi/package",
    );
    expect(seen).toEqual(["leave with /srv/ravi/package/state"]);
    // And the CLI that starts it passes the state it resolved, absolute.
    const install = globalInstall("3.2.0");
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(install.target, [], {
      PATH: "/usr/bin",
      RAVI_STATE_DIR: "relative/state",
    });
    expect(invocation.env.RAVI_STATE_DIR).toBe(join(process.cwd(), "relative", "state"));
  });

  it("holds the same update lock as another process for a relative state directory", async () => {
    // Process A holds the lock of <package>/state; process B starts in <package> with RAVI_STATE_DIR=state, goes
    // through the supervisor's entry (which leaves for another directory) and must find that lock taken.
    const root = tempDir("ravi-relative-state-");
    const packageDir = join(root, "package");
    const home = join(root, "home");
    mkdirSync(join(packageDir, "state"), { recursive: true });
    mkdirSync(home, { recursive: true });
    const rebind = JSON.stringify(new URL("./managed-runtime-rebind.ts", import.meta.url).href);
    const holder = spawn(
      process.execPath,
      [
        "-e",
        `const { acquireUpdateSupervisorLock } = await import(${rebind}); acquireUpdateSupervisorLock(${JSON.stringify(
          join(packageDir, "state"),
        )}); console.log("held"); setTimeout(() => {}, 30000);`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the lock holder never took the lock")), 20_000);
        holder.stdout!.on("data", (chunk) => {
          if (!String(chunk).includes("held")) return;
          clearTimeout(timer);
          resolve();
        });
      });
      const probe = spawnSync(
        process.execPath,
        [
          "-e",
          `const m = await import(${rebind});
           let code = "none";
           try {
             await m.runUpdateSupervisorEntry(process.env, () => process.chdir(${JSON.stringify(home)}), async () => {
               m.acquireUpdateSupervisorLock();
               return true;
             });
           } catch (error) { code = String(error.code ?? error.message).split(":")[0]; }
           console.log(code);`,
        ],
        {
          cwd: packageDir,
          env: { PATH: process.env.PATH, HOME: home, RAVI_STATE_DIR: "state", [MANAGED_RUNTIME_REBIND_ENV]: "request" },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(probe.stdout.trim().split("\n").at(-1), probe.stderr).toBe(UPDATE_IN_PROGRESS);
    } finally {
      holder.kill("SIGKILL");
    }
  });
});

describe("pre-PM2 service detection", () => {
  it("finds a service file, says absent only when the filesystem says so, and fails closed otherwise", () => {
    const home = tempDir("ravi-legacy-home-");
    const agents = join(home, "Library", "LaunchAgents");
    const plist = join(agents, "sh.ravi.daemon.plist");
    const unit = join(home, "ravi.service");
    expect(legacyServiceFiles(home, [plist, unit])).toEqual([]);
    mkdirSync(agents, { recursive: true });
    writeFileSync(plist, "<plist/>");
    expect(legacyServiceFiles(home, [plist, unit])).toEqual([plist]);
    // The default paths are the launchd agent under the home directory and the systemd unit.
    expect(legacyServiceFiles(home)).toContain(plist);
    if (process.getuid?.() !== 0) {
      chmodSync(agents, 0o000);
      try {
        const found = legacyServiceFiles(home, [plist]);
        expect(found).toHaveLength(1);
        expect(found[0]).toContain("não foi possível verificar");
      } finally {
        chmodSync(agents, 0o755);
      }
    }
  });
});

describe("update rollback", () => {
  it("refuses a bun or npm global install before it stops, restores or installs anything", async () => {
    for (const method of ["bun", "npm"] as const) {
      const { deps, calls, order } = rollbackFixture();
      const outcome = await rollBackUpdate({ ...deps, plan: { ...deps.plan, method } });

      expect(outcome).toMatchObject({ ok: false, step: "snapshot", commands: [], restoredAt: null });
      expect((outcome as { message: string }).message).toBe(NPM_ROLLBACK_UNSUPPORTED);
      expect((outcome as { message: string }).message).toContain("signed GitHub release");
      // Not one `pm2 delete`, no `install -g ravi.bot@...`, nothing locked or restored.
      expect(calls).toEqual([]);
      expect(order).toEqual([]);
    }
  });
});

describe("update waypoint", () => {
  it("refuses before installing, stopping or starting anything: the waypoint came from npm", async () => {
    const { install } = rollbackFixture();
    const calls: string[] = [];
    const outcome = await hopThroughWaypoint({
      stateDir: tempDir("ravi-waypoint-state-"),
      waypoint: "3.261113.3",
      target: install.target,
      method: "bun",
      packageRoot: install.root,
      bunPath: "/usr/local/bin/bun",
      run: async (command, args) => {
        calls.push([command, ...args].join(" "));
        return { success: true, output: "" };
      },
      getProcesses: () => [],
      log: () => {},
    });

    expect(outcome).toEqual({ ok: false, step: "install", message: NPM_ROLLBACK_UNSUPPORTED });
    expect(calls).toEqual([]);
  });

  it("counts the state prepared only with the markers and a boot record of both processes from the waypoint", () => {
    const stateDir = tempDir("ravi-waypoint-state-");
    expect(waypointPreparedState(stateDir, "3.261113.2", "3.261113.2")).toMatchObject({ prepared: false });
    expect(waypointPreparedState(stateDir, "3.261113.2", "3.261104.2").prepared).toBe(false);
  });
});

describe("update supervisor with a rollback plan", () => {
  function supervisorFixture(input: {
    targetNeverReady: boolean;
    channelsStopped?: boolean;
    /** What PM2 recorded for the running daemon (`pm2_env.version`). */
    daemonVersion?: string;
    /** No runner registered in PM2: only the daemon. */
    withoutRunner?: boolean;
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
      ...(input.withoutRunner
        ? []
        : [
            pm2Process(
              "ravi-channels",
              bundle,
              install.root,
              input.channelsStopped ? { pm_id: 2, pid: 0, status: "stopped" } : { pm_id: 2, pid: 20, startedAt: epoch },
            ),
          ]),
    ];
    const events: string[] = [];
    let time = 0;
    let nextPmId = 3;
    const rolledBack: (UpdateSnapshotManifest | null)[] = [];
    const rolledBackPlans: UpdateRollbackPlan[] = [];
    const rolledBackPids: (number[] | undefined)[] = [];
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
          ...(input.withoutRunner
            ? []
            : [
                input.channelsStopped
                  ? { name: "ravi-channels", status: "stopped" as const, pid: 0, createdAt: 1 }
                  : { name: "ravi-channels", status: "online" as const, pid: 20, createdAt: 1 },
              ]),
        ],
        install.target,
        {
          stateDir,
          assertPrepared: () => "ready" as const,
          runnerEnv: () => ({}),
          getProcesses: () => processes,
          pidAlive: (pid) => processes.some((process) => process.pid === pid),
          now: () => time,
          wait: async (ms) => {
            time += ms;
          },
          readyTimeoutMs: 1_000,
          stabilityWindowMs: 0,
          // The predecessor would coordinate if this update could not roll back.
          schemaPhase: (process) => (process.pid === 10 ? "ready" : input.targetNeverReady ? null : "ready"),
          rollbackPlan: () => ({
            previousRelease: "3.1.0",
            method: "bun",
            packageRoot: install.root,
            channelsOnline: true,
          }),
          storePaths: () => [ravi],
          // No pre-PM2 service on the test host, whatever the machine running the tests has.
          legacyServices: () => [],
          planSnapshot: (plan) => planUpdateSnapshot({ ...plan, reflink: () => false, free: () => 1e12 }),
          rollBack: async (dependencies) => {
            rolledBack.push(dependencies.manifest);
            rolledBackPlans.push(dependencies.plan);
            rolledBackPids.push(dependencies.stoppedPids);
            return {
              ok: true,
              target: install.target,
              restoredAt: "2026-11-19T20:01:00.000Z",
              candidateDir: join(stateDir, "candidate"),
            };
          },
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
      }
    };
    return {
      stateDir,
      events,
      rolledBack,
      rolledBackPlans,
      rolledBackPids,
      rebind,
      run,
      bringUp,
      processes: () => processes,
      /** The predecessors leave PM2 on their own (an external `pm2 delete`, say). */
      dropPredecessors: () => {
        processes = processes.filter((process) => process.pm_id !== 1 && process.pm_id !== 2);
      },
    };
  }

  it("stops both before the target starts, snapshots, and rolls back when the target never gets ready", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    const since = Date.now() - 1_000;

    expect(await fixture.rebind()).toBe(false);
    expect(fixture.events.slice(0, 3)).toEqual(["delete:ravi-channels", "delete:ravi", "start:ravi"]);
    expect(fixture.rolledBack).toHaveLength(1);
    const manifest = fixture.rolledBack[0]!;
    expect(manifest.files.map((file) => file.name)).toEqual(["0-ravi.db"]);
    expect(existsSync(join(updateSnapshotsDir(fixture.stateDir), manifest.id, "manifest.json"))).toBe(true);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({
      outcome: "rolled-back",
      previousRelease: "3.1.0",
      targetRelease: "3.2.0",
      snapshotId: manifest.id,
      candidateDir: join(fixture.stateDir, "candidate"),
    });
    expect(result?.message).toContain("Ravi 3.1.0 runs again on its state as of");
  });

  it("records a rollback that throws as rollback-failed, with where to look", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    const since = Date.now() - 1_000;

    expect(
      await fixture.rebind({
        rollBack: async () => {
          throw new Error("boom");
        },
      }),
    ).toBe(false);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "rollback-failed", previousRelease: "3.1.0" });
    expect(result?.message).toContain("the rollback threw (boom)");
    expect(result?.commands.at(-1)).toContain("restore.json");
  });

  it("refuses an update that would go through the waypoint, before any stop: the operator takes it by hand", async () => {
    // Whatever the update knows of the running release (its boot record, PM2's record, --running-release), a state
    // that needs the waypoint is refused with the steps by hand: a target that failed after the waypoint would roll
    // back to it, not to the release running now.
    for (const [label, overrides] of [
      ["a daemon with a boot record", {}],
      ["a daemon with no boot record", { rollbackPlan: () => null }],
      ["--running-release given", { rollbackPlan: () => null, declaredRunningRelease: "3.261101.2" }],
    ] as const) {
      const fixture = supervisorFixture({ targetNeverReady: false });
      let hopped = false;
      const refusal = await fixture
        .rebind({
          assertPrepared: () => "adopt-on-start",
          preparedStateRelease: () => null,
          ...overrides,
          hopThroughWaypoint: async () => {
            hopped = true;
            return { ok: true };
          },
        })
        .then(
          () => null,
          (error: Error & { code?: string }) => error,
        );
      expect(refusal?.code, label).toBe(UPDATE_WAYPOINT_REQUIRED);
      expect(refusal?.message, label).toContain("O update não passa mais por essa versão intermediária sozinho");
      expect(refusal?.message, label).toContain("`ravi update --version 3.261113.3`");
      expect(refusal?.message, label).toContain('O RUNBOOK do update (seção "Waypoint")');
      expect(hopped, label).toBe(false);
      expect(fixture.events, label).toEqual([]);
    }
  });

  it("refuses an update that can roll back, before any stop, while a pre-PM2 service is present", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    await expect(fixture.rebind({ legacyServices: () => ["/etc/systemd/system/ravi.service"] })).rejects.toThrow(
      "UPDATE_LEGACY_SERVICE: existe um serviço do Ravi anterior ao PM2 (/etc/systemd/system/ravi.service)",
    );
    expect(fixture.events).toEqual([]);
  });

  it("tells its automatic rollback that the update already stopped the processes", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    let told: string | null | undefined;
    expect(
      await fixture.rebind({
        rollBack: async (dependencies) => {
          told = dependencies.updateStopped;
          return {
            ok: true,
            target: dependencies.plan.packageRoot as never,
            restoredAt: "2026-11-19T20:01:00.000Z",
            candidateDir: join(fixture.stateDir, "candidate"),
          };
        },
      }),
    ).toBe(false);
    expect(told).toBe(
      "O update já tinha removido os processos anteriores do Ravi que estavam registrados no PM2 (daemon e runner)",
    );
  });

  it("says PM2 confirmed no removal by the update when the predecessors left PM2 on their own after its last check", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true });
    const since = Date.now() - 1_000;
    let checks = 0;
    expect(
      await fixture.rebind({
        // The second check is the update's last before its removals: the predecessors leave PM2 right after it.
        legacyServices: () => {
          if (++checks === 2) fixture.dropPredecessors();
          return [];
        },
        // The real rollback, stopped by a pre-PM2 service as it begins.
        rollBack: (dependencies) =>
          rollBackUpdate({ ...dependencies, legacyServices: () => ["/etc/systemd/system/ravi.service"] }),
      }),
    ).toBe(false);
    expect(checks).toBe(2);
    // The update deleted only the target that did not converge.
    expect(fixture.events).toEqual(["start:ravi", "delete:ravi"]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "rollback-failed" });
    expect(result?.message).toContain(
      "O PM2 não confirmou nenhuma remoção de processo anterior do Ravi pelo update antes desta checagem",
    );
    expect(result?.message).toContain("os processos da nova versão podem estar online");
    expect(result?.message).toContain("`ravi daemon status`");
    expect(result?.message).not.toContain("já tinha removido");
    expect(result?.message).not.toContain("Nada foi parado");
  });

  it("names only the daemon when no runner was registered, as the update removed only the daemon", async () => {
    const fixture = supervisorFixture({ targetNeverReady: true, withoutRunner: true });
    let told: string | null | undefined;
    expect(
      await fixture.rebind({
        rollBack: async (dependencies) => {
          told = dependencies.updateStopped;
          return {
            ok: true,
            target: dependencies.plan.packageRoot as never,
            restoredAt: "2026-11-19T20:01:00.000Z",
            candidateDir: join(fixture.stateDir, "candidate"),
          };
        },
      }),
    ).toBe(false);
    // The predecessor daemon, then the target that did not converge; never a runner.
    expect(fixture.events).toEqual(["delete:ravi", "start:ravi", "delete:ravi"]);
    expect(told).toBe(
      "O update já tinha removido os processos anteriores do Ravi que estavam registrados no PM2 (daemon)",
    );
  });

  it("records a converged update and keeps its snapshot", async () => {
    const fixture = supervisorFixture({ targetNeverReady: false });
    const since = Date.now() - 1_000;

    expect(await fixture.rebind()).toBe(true);
    expect(fixture.rolledBack).toHaveLength(0);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "converged", previousRelease: "3.1.0" });
    expect(existsSync(join(updateSnapshotsDir(fixture.stateDir), result!.snapshotId!, "files", "0-ravi.db"))).toBe(
      true,
    );
  });

  it("does not start the target without the snapshot, on any pass: the release that wrote the state comes back", async () => {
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
    expect(fixture.rolledBack).toEqual([null]);
    const result = readUpdateSupervisorResult(since, fixture.stateDir);
    expect(result).toMatchObject({ outcome: "rolled-back", previousRelease: "3.1.0" });
    expect(result?.message).toContain(
      "could be taken (the snapshot failed (copy failed)), so Ravi 3.2.0 was not started",
    );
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

describe("ravi update --rollback", () => {
  it("refuses with UPDATE_LEGACY_SERVICE as its code, in the plan and through the command", async () => {
    const { stateDir, install, processes } = operatorRollbackFixture();
    let planned: (Error & { code?: string }) | null = null;
    try {
      planOperatorRollback({
        stateDir,
        processes,
        legacyServices: () => ["/etc/systemd/system/ravi.service"],
      });
    } catch (error) {
      planned = error as Error & { code?: string };
    }
    expect(planned?.code).toBe("UPDATE_LEGACY_SERVICE");
    const failed = await runUpdate(
      { rollback: true, json: true },
      {
        env: { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir },
        insideDaemonTree: () => false,
        rollbackRuntime: {
          getProcesses: () => processes,
          ownPackageRoot: install.root,
          legacyServices: () => ["/etc/systemd/system/ravi.service"],
        },
      },
    ).then(
      () => null,
      (error: Error & { code?: string }) => error,
    );
    // What the operator and agents read, as the CLI entry renders it: a contract error as it is, anything else through
    // the generic mapping (where a raw error becomes UNHANDLED_ERROR).
    const envelope = failed instanceof ContractError ? failed : mapExecutionErrorToContractError("ravi update", failed);
    expect(envelope.code).toBe("UPDATE_LEGACY_SERVICE");
    expect(envelope.message).toContain("existe um serviço do Ravi anterior ao PM2");
  });

  it("publishes UPDATE_LEGACY_SERVICE at every moment of the refusal: preview, run, and from the supervisor", async () => {
    const { stateDir, install, processes } = operatorRollbackFixture();
    const render = (error: unknown) =>
      error instanceof ContractError ? error : mapExecutionErrorToContractError("ravi update", error);
    const run = (execute: boolean, rollbackRuntime: NonNullable<Parameters<typeof runUpdate>[1]>["rollbackRuntime"]) =>
      runUpdate(
        { rollback: true, execute, json: true },
        { env: { PATH: "/usr/bin", RAVI_STATE_DIR: stateDir }, insideDaemonTree: () => false, rollbackRuntime },
      ).then(
        () => null,
        (error: unknown) => error,
      );
    // Present when the command plans: the preview and the run.
    for (const execute of [false, true]) {
      const refused = await run(execute, {
        getProcesses: () => processes,
        ownPackageRoot: install.root,
        legacyServices: () => ["/etc/systemd/system/ravi.service"],
      });
      expect(render(refused).code, String(execute)).toBe("UPDATE_LEGACY_SERVICE");
    }
    // Present only once the supervisor plans again: it records the refusal, and the command publishes its code.
    const fromSupervisor = await run(true, {
      getProcesses: () => processes,
      ownPackageRoot: install.root,
      legacyServices: () => [],
      supervise: async (): Promise<ManagedRuntimeSupervisorOutcome> => ({
        converged: false,
        refusal: {
          code: "UPDATE_LEGACY_SERVICE",
          message: "UPDATE_LEGACY_SERVICE: existe um serviço",
          pid: 4242,
          at: new Date().toISOString(),
        },
        result: null,
        logPath: null,
      }),
    });
    expect(render(fromSupervisor).code).toBe("UPDATE_LEGACY_SERVICE");
  });

  it("refuses before any stop while a pre-PM2 service is present", () => {
    const { stateDir, processes } = operatorRollbackFixture();
    expect(() =>
      planOperatorRollback({
        stateDir,
        processes,
        legacyServices: () => ["/etc/systemd/system/ravi.service"],
      }),
    ).toThrow("UPDATE_LEGACY_SERVICE: existe um serviço do Ravi anterior ao PM2");
  });

  it("plans the way back to the release before the last update, from its target", () => {
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    const planned = planOperatorRollback({ legacyServices: () => [], stateDir, processes });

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
    expect(() => planOperatorRollback({ legacyServices: () => [], stateDir, processes })).toThrow(
      `${UPDATE_ROLLBACK_UNAVAILABLE}: the snapshot of ${manifest!.createdAt} cannot be put back: it is missing 0-ravi.db`,
    );
    const runs: string[] = [];
    const refused = await superviseOperatorRollback({
      legacyServices: () => [],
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
        planOperatorRollback({ legacyServices: () => [], stateDir, processes: [] });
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
    expect(() =>
      planOperatorRollback({ legacyServices: () => [], stateDir: none.stateDir, processes: none.processes }),
    ).toThrow("there is no update snapshot");
    const used = operatorRollbackFixture({ restored: true });
    expect(() =>
      planOperatorRollback({ legacyServices: () => [], stateDir: used.stateDir, processes: used.processes }),
    ).toThrow("was already restored");
    const other = operatorRollbackFixture({ running: "3.3.0" });
    expect(() =>
      planOperatorRollback({ legacyServices: () => [], stateDir: other.stateDir, processes: other.processes }),
    ).toThrow("the daemon runs Ravi 3.3.0");
    expect(() =>
      planOperatorRollback({ legacyServices: () => [], stateDir: other.stateDir, processes: other.processes }),
    ).toThrow(UPDATE_ROLLBACK_UNAVAILABLE);
  });

  it("refuses with the commands to finish by hand when nothing runs next to an unused snapshot", () => {
    const { stateDir, manifest } = operatorRollbackFixture();
    const keptFile = join(updateSnapshotsDir(stateDir), manifest!.id, "finish-by-hand.txt");
    // The preview writes nothing.
    let preview = "";
    try {
      planOperatorRollback({ legacyServices: () => [], stateDir, processes: [], installMethod: "bun" });
    } catch (error) {
      preview = (error as Error).message;
    }
    expect(preview).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start");
    expect(preview).not.toContain("finish-by-hand.txt");
    expect(existsSync(keptFile)).toBe(false);
    let message = "";
    try {
      planOperatorRollback({
        legacyServices: () => [],
        stateDir,
        processes: [],
        installMethod: "bun",
        keepCommands: true,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain(UPDATE_ROLLBACK_UNAVAILABLE);
    expect(message).toContain(`the snapshot of ${manifest!.createdAt}`);
    expect(message).toContain("was not restored: a rollback may have stopped both processes and been cut");
    // As the RUNBOOK says: not for the operator to run as printed; keep the state and escalate.
    expect(message).toContain("Do not run them yourself: keep the state directory as it is (copy it aside)");
    expect(message).not.toContain("run in order");
    expect(message).toContain(join(updateSnapshotsDir(stateDir), manifest!.id, "files"));
    // One command per line (a line past 2048 characters would not reach the operator), also kept in a file.
    expect(message).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start\nravi channels start");
    expect(message.split("\n").every((line) => line.length < 2048)).toBe(true);
    const kept = readFileSync(keptFile, "utf8");
    expect(kept).toContain("bun install -g ravi.bot@3.1.0\nravi daemon start\n");
    expect(message).toContain("This run stopped nothing.");

    writeFileSync(join(updateSnapshotsDir(stateDir), manifest!.id, "restore.json"), '{"phase":"moving"}\n');
    expect(() => planOperatorRollback({ legacyServices: () => [], stateDir, processes: [] })).toThrow(
      "restore.json lists every move",
    );
  });

  it("rolls back in the supervisor only the snapshot the preview named, and records the outcome", async () => {
    const { stateDir, processes, manifest } = operatorRollbackFixture();
    const since = Date.now() - 1_000;
    const calls: UpdateRollbackDependencies[] = [];
    const supervise = (snapshotId: string, ok: boolean) =>
      superviseOperatorRollback({
        legacyServices: () => [],
        stateDir,
        snapshotId,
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
        legacyServices: () => [],
        stateDir,
        snapshotId: manifest!.id,
        getProcesses: () => processes,
        run: async () => ({ success: true, output: "" }),
        bunPath: "/usr/local/bin/bun",
        pidAlive: () => false,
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
        legacyServices: () => [],
        stateDir,
        snapshotId: manifest!.id,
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
          legacyServices: () => [],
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
            legacyServices: () => [],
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

  it("records a pre-PM2 service found by the rollback's supervisor as its refusal, with its code", async () => {
    // The service appeared between the command's plan and the supervisor's: the supervisor refuses, stopping nothing,
    // and records UPDATE_LEGACY_SERVICE for the command to report.
    const { stateDir, install, processes, manifest } = operatorRollbackFixture();
    process.env.RAVI_STATE_DIR = stateDir;
    const env = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
    const invocation = buildManagedRuntimeRebindSupervisorInvocation(
      install.target,
      processes,
      { PATH: "/usr/bin" },
      { rollback: { snapshotId: manifest!.id } },
    );
    const since = Date.now() - 1_000;
    const rolledBack: string[] = [];
    process.env[env] = invocation.env[env];
    try {
      await expect(
        maybeRunManagedRuntimeRebindFromEnv(() => false, undefined, {
          getProcesses: () => processes,
          legacyServices: () => ["/etc/systemd/system/ravi.service"],
          rollBack: async (dependencies: UpdateRollbackDependencies) => {
            rolledBack.push(dependencies.manifest!.id);
            throw new Error("the rollback must not run");
          },
        }),
      ).rejects.toThrow("UPDATE_LEGACY_SERVICE");
    } finally {
      delete process.env[env];
    }
    expect(rolledBack).toEqual([]);
    expect(readSupervisorRefusal(since, stateDir)?.code).toBe("UPDATE_LEGACY_SERVICE");
  });

  it("records the typed refusal when the service appears as the rollback itself begins, after every earlier check", async () => {
    // The command's plan, the supervisor's plan and the check after the registry probe pass; the service appears as
    // the rollback begins. The rollback refuses before any removal, and the supervisor records the refusal (no
    // rollback-failed result): the command then publishes UPDATE_LEGACY_SERVICE.
    const { stateDir, processes, manifest } = operatorRollbackFixture();
    let checks = 0;
    const runs: string[] = [];
    const recorded: unknown[] = [];
    const refused = await superviseOperatorRollback({
      legacyServices: () => (++checks >= 3 ? ["/etc/systemd/system/ravi.service"] : []),
      stateDir,
      snapshotId: manifest!.id,
      getProcesses: () => processes,
      run: async (command, args) => {
        runs.push([command, ...args].join(" "));
        return { success: true, output: "" };
      },
      bunPath: "/usr/local/bin/bun",
      pidAlive: () => false,
      recordResult: (_stateDir, result) => {
        recorded.push(result);
      },
    }).then(
      () => null,
      (error: Error & { code?: string }) => error,
    );
    expect(checks).toBe(3);
    expect(refused?.code).toBe("UPDATE_LEGACY_SERVICE");
    expect(runs.filter((command) => command.startsWith("pm2 delete"))).toEqual([]);
    expect(recorded).toEqual([]);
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
      legacyServices: () => [],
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
      expect(existsSync(join(stateDir, "restart-reason.txt"))).toBe(false);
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
        rollbackRuntime: {
          legacyServices: () => [],
          getProcesses: () => processes,
          supervise,
          ownPackageRoot: install.root,
        },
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
await maybeRunManagedRuntimeRebindFromEnv(() => false, undefined, { legacyServices: () => [], getProcesses: () => processes, rollBack: ${fakeRollBack} });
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
    rollbackRuntime: { legacyServices: () => [], getProcesses: () => processes, rollBack: ${fakeRollBack}, ownPackageRoot: ${JSON.stringify(install.root)} },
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
