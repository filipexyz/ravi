import { describe, expect, it } from "bun:test";

import { spawnSync as nodeSpawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { which } from "bun";
import { parsePm2Jlist } from "./pm2-output.js";
import {
  buildPm2Env,
  pm2LaunchEnv,
  pm2ReadEnv,
  globalBunBinOf,
  knownRuntimeBinDirs,
  mergePathEntries,
  parsePm2Processes,
  pm2RegistrationLauncherMissing,
  daemonRegistrationNeedsRecreate,
  removeStaleDaemonRegistration,
  DAEMON_PM2_INTERPRETER,
  runPm2,
  runPm2Quiet,
  describePm2ReadFailure,
  pm2JlistOptions,
  stableWorkingDirectory,
} from "./pm2.js";
import { OUTDATED_PM2_BANNER, runWithPm2Jlist } from "./test/pm2-jlist.js";
import { buildManagedRuntimeRebindSupervisorInvocation, runManagedRuntimeCommand } from "./managed-runtime-rebind.js";
import { buildRunnerPm2Env } from "./channels/pm2-env.js";
import { ManagedEnvUnreadableError } from "./runtime/managed-env-values.js";
import { readChannelRunnerPm2ProcessAsync } from "./channels/runner-liveness.js";
import { buildDetachedUpdateEnv } from "./cli/update-run.js";
import { buildRestartHandoffEnv } from "./cli/commands/daemon.js";
import { buildSlashRestartEnv } from "./slash/commands/restart.js";

describe("PM2 jlist output", () => {
  const entry = { name: "ravi", pid: 101, pm_id: 0, pm2_env: { status: "online" } };

  it("reads the real PM2 version warning before compact and pretty JSON", () => {
    for (const indent of [undefined, 2]) {
      const raw = OUTDATED_PM2_BANNER + JSON.stringify([entry], null, indent);
      expect(parsePm2Jlist(raw)).toEqual([entry]);
      expect(parsePm2Processes(raw)[0]).toMatchObject({ name: "ravi", pid: 101, status: "online" });
    }
    expect(parsePm2Jlist(`${OUTDATED_PM2_BANNER}[]\n`)).toEqual([]);
  });

  it("ignores terminal colors and PM2 diagnostics without mistaking them for the JSON array", () => {
    const raw = `\u001b[31m${OUTDATED_PM2_BANNER}\u001b[39m[PM2] Spawning PM2 daemon\n${JSON.stringify([entry])}\n`;
    expect(parsePm2Jlist(raw)).toEqual([entry]);
  });

  it("preserves strings inside the process list verbatim", () => {
    const process = {
      ...entry,
      name: '[PM2] quoted "name"',
      pm2_env: { args: ["line\n>>>> warning", "\u001b[31mvalue"] },
    };
    expect(parsePm2Jlist(OUTDATED_PM2_BANNER + JSON.stringify([process]))).toEqual([process]);
  });

  it("rejects absent, truncated, non-array and malformed snapshots", () => {
    for (const payload of [
      "",
      "not JSON",
      '{"processes":[]}',
      "null",
      "[null]",
      "[42]",
      "[[]]",
      "[{",
      "[]\ntrailing garbage",
    ]) {
      expect(() => parsePm2Jlist(OUTDATED_PM2_BANNER + payload)).toThrow();
    }
  });

  it("keeps strict process discovery usable with a banner and fails closed for corrupt output", () => {
    const script = `import { getPm2Processes } from ${JSON.stringify(new URL("./pm2.ts", import.meta.url).href)};
      try { console.log(JSON.stringify({ processes: getPm2Processes({ strict: true }) })); }
      catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
    const valid = runWithPm2Jlist(OUTDATED_PM2_BANNER + JSON.stringify([entry]), script);
    expect(valid.status, valid.stderr).toBe(0);
    expect(JSON.parse(valid.stdout).processes[0]).toMatchObject({ name: "ravi", pid: 101, status: "online" });
    const invalid = runWithPm2Jlist(OUTDATED_PM2_BANNER + "[{bad]", script);
    expect(invalid.status, invalid.stderr).toBe(0);
    expect(JSON.parse(invalid.stdout).error).toContain("Unable to read the managed PM2 processes");
  });
});

describe("buildPm2Env", () => {
  it("overwrites retained PM2 context with empty values while preserving service settings", () => {
    const env = buildPm2Env({
      RAVI_CONTEXT_KEY: "rctx_child",
      RAVI_INTERNAL_UPDATE_RUNTIME_REBIND: "internal-request",
      RAVI_SESSION_KEY: "session_key",
      RAVI_SESSION_NAME: "main",
      RAVI_SESSION_TOKEN: "session-token",
      RAVI_SESSION_CALLBACK_URL: "https://example.invalid/session",
      RAVI_AGENT_ID: "agent-main",
      RAVI_CHANNEL: "slack",
      RAVI_ACCOUNT_ID: "account",
      RAVI_INSTANCE_ID: "instance",
      RAVI_CANONICAL_CHAT_ID: "canonical-chat",
      RAVI_CHAT_ID: "chat",
      RAVI_THREAD_ID: "thread",
      RAVI_SLACK_CONNECTION: "old-single",
      RAVI_SLACK_CONNECTIONS: "old-a,old-b",
      RAVI_SLACK_CREDENTIAL_CONNECTION: "old-credential",
      RAVI_GATEWAY_URL: "unix:///old-gateway.sock",
      RAVI_GATEWAY_INTERNAL: "1",
      RAVI_HOST_CLI_GATEWAY: "0",
      RAVI_DAEMON_RESTART_HANDOFF: "1",
      RAVI_DAEMON_RESTART_HANDOFF_WORKER: "1",
      RAVI_TASK_ID: "task-old",
      RAVI_TASK_PROFILE_ID: "profile-old",
      RAVI_TASK_SESSION: "session-old",
      RAVI_TASK_WORKSPACE: "/old-task",
      RAVI_TASK_ACTOR: "actor-old",
      RAVI_STATE_DIR: "/isolated-state",
      NATS_URL: "nats://127.0.0.1:4322",
    });

    for (const key of [
      "RAVI_CONTEXT_KEY",
      "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND",
      "RAVI_SESSION_KEY",
      "RAVI_SESSION_NAME",
      "RAVI_SESSION_TOKEN",
      "RAVI_SESSION_CALLBACK_URL",
      "RAVI_AGENT_ID",
      "RAVI_CHANNEL",
      "RAVI_ACCOUNT_ID",
      "RAVI_INSTANCE_ID",
      "RAVI_CANONICAL_CHAT_ID",
      "RAVI_CHAT_ID",
      "RAVI_THREAD_ID",
      "RAVI_SLACK_CONNECTION",
      "RAVI_SLACK_CONNECTIONS",
      "RAVI_SLACK_CREDENTIAL_CONNECTION",
      "RAVI_GATEWAY_URL",
      "RAVI_GATEWAY_INTERNAL",
      "RAVI_HOST_CLI_GATEWAY",
      "RAVI_DAEMON_RESTART_HANDOFF",
      "RAVI_DAEMON_RESTART_HANDOFF_WORKER",
      "RAVI_TASK_ID",
      "RAVI_TASK_PROFILE_ID",
      "RAVI_TASK_SESSION",
      "RAVI_TASK_WORKSPACE",
      "RAVI_TASK_ACTOR",
    ]) {
      const retained = { [key]: "stale-pm2-value", ...env };
      expect(retained[key]).toBe("");
    }
    expect(env.RAVI_STATE_DIR).toBe("/isolated-state");
    expect(env.NATS_URL).toBe("nats://127.0.0.1:4322");
    expect(env.RAVI_PM2_EXECUTABLE).toBe(process.execPath);
    expect(buildPm2Env({ RAVI_PM2_EXECUTABLE: "/custom/bun" }).RAVI_PM2_EXECUTABLE).toBe("/custom/bun");
  });
});

describe("the PATH a successor keeps", () => {
  const THIN = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
  const LOGIN = `/root/.bun/bin:${THIN}`;

  it("appends the predecessor's entries the caller lacks, after the caller's own", () => {
    // The shape of the NBA update: an SSH command's PATH, and a daemon that had been started from a login shell.
    expect(mergePathEntries(THIN, LOGIN)).toBe(`${THIN}:/root/.bun/bin`);
  });

  it("never reorders what the caller already resolves, and adds nothing twice", () => {
    expect(mergePathEntries("/a:/b", "/b:/c:/a:/c")).toBe("/a:/b:/c");
  });

  it("leaves the PATH untouched when there is nothing to add", () => {
    expect(mergePathEntries(THIN, THIN)).toBe(THIN);
    expect(mergePathEntries(THIN, null)).toBe(THIN);
    expect(mergePathEntries(THIN, undefined)).toBe(THIN);
    expect(mergePathEntries(THIN, "")).toBe(THIN);
  });

  it("does not inherit relative or empty entries: the cwd of the daemon must not supply an executable", () => {
    expect(mergePathEntries("/a", "bin::.:~/bin:/b")).toBe("/a:/b");
  });

  it("takes the whole inherited PATH when the caller has none", () => {
    expect(mergePathEntries(undefined, "/a:/b")).toBe("/a:/b");
    expect(mergePathEntries("", "/a")).toBe("/a");
  });

  it("is applied by buildPm2Env to the PATH the caller's environment ends up with, overrides included", () => {
    const previous = process.env.PATH;
    try {
      process.env.PATH = THIN;
      expect(buildPm2Env({}, { inheritPath: LOGIN, knownDirs: [] }).PATH).toBe(`${THIN}:/root/.bun/bin`);
      expect(buildPm2Env({ PATH: "/x/bin" }, { inheritPath: LOGIN, knownDirs: [] }).PATH).toBe(
        `/x/bin:/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
      );
      // No predecessor: the environment is what it always was.
      expect(buildPm2Env({}, { knownDirs: [] }).PATH).toBe(THIN);
      // The retained context is still cleared next to it.
      expect(buildPm2Env({}, { inheritPath: LOGIN, knownDirs: [] }).RAVI_CONTEXT_KEY).toBe("");
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });

  it("reads the PATH PM2 recorded for each process, and nothing when it recorded none", () => {
    const [daemon, channels, bare] = parsePm2Processes(
      JSON.stringify([
        { name: "ravi", pid: 1, pm_id: 1, pm2_env: { status: "online", PATH: LOGIN } },
        { name: "ravi-channels", pid: 2, pm_id: 2, pm2_env: { status: "online", PATH: THIN } },
        { name: "other", pid: 3, pm_id: 3, pm2_env: { status: "online" } },
      ]),
    );
    expect(daemon?.pathEnv).toBe(LOGIN);
    expect(channels?.pathEnv).toBe(THIN);
    expect(bare && "pathEnv" in bare).toBe(false);
  });
});

describe("the tool directories Ravi already knows", () => {
  const INSTALL = "/root/.bun/install/global/node_modules/ravi.bot";

  it("finds the bin of the bun global install that holds the package, and nothing for another layout", () => {
    expect(globalBunBinOf(`${INSTALL}/dist/bundle/index.js`)).toBe("/root/.bun/bin");
    expect(globalBunBinOf(INSTALL)).toBe("/root/.bun/bin");
    expect(globalBunBinOf("/home/ravi/.bun/install/global/node_modules/ravi.bot/bin/ravi")).toBe("/home/ravi/.bun/bin");
    expect(globalBunBinOf("/usr/lib/node_modules/ravi.bot/dist/bundle/index.js")).toBeNull();
    expect(globalBunBinOf("/root/.bun/install/global/node_modules/ravi.bot-extra/x")).toBeNull();
    expect(globalBunBinOf(undefined)).toBeNull();
  });

  it("lists the dir of the running bun and the install's bin, only those that exist", () => {
    const exists = (path: string) => path === "/usr/local/bin" || path === "/root/.bun/bin";
    const env = { RAVI_PM2_EXECUTABLE: "/usr/local/bin/bun", RAVI_BUNDLE: `${INSTALL}/dist/bundle/index.js` };
    const deps = { exists, realpath: (path: string) => path };
    expect(knownRuntimeBinDirs(env, deps)).toEqual(["/usr/local/bin", "/root/.bun/bin"]);
    expect(knownRuntimeBinDirs(env, { ...deps, exists: (path) => path === "/usr/local/bin" })).toEqual([
      "/usr/local/bin",
    ]);
    expect(knownRuntimeBinDirs({ RAVI_PM2_EXECUTABLE: "bun" }, { ...deps, argv1: "" })).toEqual([]);
  });

  it("takes the install's bin from the CLI's own script when no bundle is named, following a symlink", () => {
    const deps = {
      exists: () => true,
      realpath: (path: string) => (path === "/root/.bun/bin/ravi" ? `${INSTALL}/bin/ravi` : path),
      argv1: "/root/.bun/bin/ravi",
    };
    expect(knownRuntimeBinDirs({}, deps)).toEqual(["/root/.bun/bin"]);
  });

  it("is appended to the PATH of a recreated process after the predecessor's entries, and never twice", () => {
    const previous = process.env.PATH;
    try {
      process.env.PATH = "/usr/bin:/bin";
      const env = { RAVI_PM2_EXECUTABLE: "/usr/local/bin/bun" };
      expect(buildPm2Env(env, { inheritPath: "/opt/old/bin", knownDirs: ["/root/.bun/bin", "/usr/bin"] }).PATH).toBe(
        "/usr/bin:/bin:/opt/old/bin:/root/.bun/bin",
      );
      // The default: what the install on this machine knows (a real layout on disk).
      const root = realpathSync(mkdtempSync(join(tmpdir(), "ravi-known-dirs-")));
      try {
        mkdirSync(join(root, "bin"), { recursive: true });
        mkdirSync(join(root, "install", "global", "node_modules", "ravi.bot", "dist", "bundle"), { recursive: true });
        const bundle = join(root, "install", "global", "node_modules", "ravi.bot", "dist", "bundle", "index.js");
        writeFileSync(bundle, "");
        const path = buildPm2Env({ RAVI_PM2_EXECUTABLE: "/nonexistent/bun", RAVI_BUNDLE: bundle }).PATH;
        expect(path).toBe(`/usr/bin:/bin:${join(root, "bin")}`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    }
  });
});

describe("PM2 process start identity", () => {
  it("reads the version PM2 recorded when it launched the process, and nothing else", () => {
    const [daemon, channels, other] = parsePm2Processes(
      JSON.stringify([
        { name: "ravi", pid: 1, pm_id: 1, pm2_env: { status: "online", version: "3.261101.3" } },
        { name: "ravi-channels", pid: 2, pm_id: 2, pm2_env: { status: "online", version: "1.3.3" } },
        { name: "other", pid: 3, pm_id: 3, pm2_env: { status: "online", version: 7 } },
      ]),
    );
    expect(daemon?.version).toBe("3.261101.3");
    expect(channels?.version).toBe("1.3.3");
    expect(other?.version).toBeNull();
  });

  it("uses pm_uptime for the current PID independently of PM2 registration time", () => {
    const [process] = parsePm2Processes(
      JSON.stringify([
        {
          name: "ravi-channels",
          pid: 203,
          pm_id: 2,
          pm2_env: { status: "online", created_at: 1000, pm_uptime: 8000 },
        },
      ]),
    );
    expect(process).toMatchObject({ createdAt: 1000, startedAt: 8000 });
  });

  it("does not substitute created_at when the process start is unknown", () => {
    expect(
      parsePm2Processes(
        JSON.stringify([
          {
            name: "ravi",
            pid: 101,
            pm2_env: { status: "online", created_at: 1000 },
          },
        ]),
      )[0]?.startedAt,
    ).toBeNull();
  });
});

describe("PM2 registration launcher", () => {
  const legacy = "/pkg/dist/bundle/ravi-pm2-stdin";
  const raw = (interpreter: unknown) =>
    JSON.stringify([{ name: "ravi", pid: 0, pm_id: 0, pm2_env: { status: "online", exec_interpreter: interpreter } }]);

  it("reads the interpreter PM2 spawns the script with", () => {
    expect(parsePm2Processes(raw(legacy))[0]?.interpreter).toBe(legacy);
    expect(parsePm2Processes(raw(undefined))[0]?.interpreter).toBeNull();
  });

  it("calls a registration unusable when its absolute launcher file is gone (package replaced in place)", () => {
    const [registered] = parsePm2Processes(raw(legacy));
    expect(pm2RegistrationLauncherMissing(registered!, () => false)).toBe(true);
    expect(pm2RegistrationLauncherMissing(registered!, (path) => path === legacy)).toBe(false);
  });

  it("does not judge shells, bare runtime names or an unknown interpreter", () => {
    for (const interpreter of ["/bin/sh", "bun", "node", "none", "", null, undefined]) {
      const exists = (path: string) => path === "/bin/sh";
      expect(pm2RegistrationLauncherMissing({ interpreter }, exists)).toBe(false);
    }
  });
});

describe("daemon registration written by an earlier release", () => {
  const exists = (path: string) => path === "/bin/sh" || path === "/pkg/.bun/dist/bundle/ravi-pm2-stdin";

  it("keeps only the registration this release writes", () => {
    expect(DAEMON_PM2_INTERPRETER).toBe("/bin/sh");
    expect(daemonRegistrationNeedsRecreate({ interpreter: "/bin/sh" }, exists)).toBe(false);
    expect(daemonRegistrationNeedsRecreate({ interpreter: " /bin/sh " }, exists)).toBe(false);
  });

  it("recreates the earlier wrapper registration even while its launcher still exists", () => {
    // The wrapper's path contains "bun", so PM2 runs its own Bun container and the guard refuses the daemon.
    expect(daemonRegistrationNeedsRecreate({ interpreter: "/pkg/.bun/dist/bundle/ravi-pm2-stdin" }, exists)).toBe(true);
    expect(daemonRegistrationNeedsRecreate({ interpreter: "/pkg/dist/bundle/ravi-pm2-stdin" }, () => false)).toBe(true);
    for (const interpreter of ["bun", "node", "none", "/usr/bin/env"])
      expect(daemonRegistrationNeedsRecreate({ interpreter }, exists)).toBe(true);
  });

  it("does not judge a snapshot without an interpreter", () => {
    for (const interpreter of ["", null, undefined])
      expect(daemonRegistrationNeedsRecreate({ interpreter }, exists)).toBe(false);
  });

  it("removes a stale registration by its pm_id after offering its identifying fields to the backup", () => {
    const removed: number[] = [];
    const backedUp: unknown[] = [];
    const stale = {
      name: "ravi",
      pm_id: 7,
      interpreter: "/pkg/.bun/dist/bundle/ravi-pm2-stdin",
      execPath: "/pkg/.bun/dist/bundle/index.js",
      args: ["daemon", "run"],
      cwd: "/pkg",
      version: "3.260927.5",
      pathEnv: "/opt/tools/bin:/usr/bin",
    };
    const runner = { ...stale, pm_id: 3, name: "ravi-channels", interpreter: "bun" };
    const outcome = removeStaleDaemonRegistration({
      list: () => (removed.length > 0 ? [runner] : [runner, stale]),
      remove: (pmId) => {
        removed.push(pmId);
        return 0;
      },
      backup: (entry) => {
        backedUp.push(entry);
        return "/state/backup.json";
      },
      exists,
    });
    expect(outcome).toEqual({
      replaced: true,
      failed: false,
      interpreter: stale.interpreter,
      backup: "/state/backup.json",
      pathEnv: "/opt/tools/bin:/usr/bin",
    });
    // The judged entry, by id: never "ravi" by name (that also removes duplicates and a namespace named ravi).
    expect(removed).toEqual([7]);
    expect(backedUp).toEqual([stale]);
  });

  it("leaves the official registration and an absent one alone", () => {
    const remove = () => {
      throw new Error("must not remove");
    };
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 0, interpreter: "/bin/sh" }],
        remove,
        exists,
      }),
    ).toEqual({
      replaced: false,
      failed: false,
    });
    expect(removeStaleDaemonRegistration({ list: () => [], remove, exists })).toEqual({
      replaced: false,
      failed: false,
    });
  });

  it("removes nothing with more than one ravi entry", () => {
    const remove = () => {
      throw new Error("must not remove");
    };
    const backup = () => {
      throw new Error("must not back up");
    };
    // An official entry beside a stale one: a supervised restart in flight, left to it.
    expect(
      removeStaleDaemonRegistration({
        list: () => [
          { name: "ravi", pm_id: 1, interpreter: "bun" },
          { name: "ravi", pm_id: 2, interpreter: "/bin/sh" },
        ],
        remove,
        backup,
        exists,
      }),
    ).toEqual({ replaced: false, failed: false });
    // Only stale ones: the operator settles them.
    expect(
      removeStaleDaemonRegistration({
        list: () => [
          { name: "ravi", pm_id: 1, interpreter: "bun" },
          { name: "ravi", pm_id: 2, interpreter: "node" },
        ],
        remove,
        backup,
        exists,
      }),
    ).toEqual({ replaced: false, failed: true, cause: "duplicate", interpreter: "bun", backup: null });
  });

  it("removes nothing when the caller may not remove (inside the daemon tree or a runtime turn)", () => {
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 4, interpreter: "bun" }],
        remove: () => {
          throw new Error("must not remove");
        },
        backup: () => {
          throw new Error("must not back up");
        },
        exists,
        refuseRemoval: () => "inside_daemon",
      }),
    ).toEqual({ replaced: false, failed: true, cause: "inside_daemon", interpreter: "bun", backup: null });
  });

  it("leaves a state written before the thread fence to the upgrade restart", () => {
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 4, interpreter: "bun" }],
        remove: () => {
          throw new Error("must not remove");
        },
        exists,
        refuseRemoval: () => "pre_fence_state",
      }),
    ).toEqual({ replaced: false, failed: true, cause: "pre_fence_state", interpreter: "bun", backup: null });
  });

  it("removes nothing when the judged entry changed before the removal (PM2 reuses ids)", () => {
    const remove = () => {
      throw new Error("must not remove");
    };
    let reads = 0;
    // The second read (right before the removal) shows the official registration under the reused id.
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 0, pid: 100, interpreter: reads++ === 0 ? "bun" : "/bin/sh" }],
        remove,
        exists,
      }),
    ).toMatchObject({ failed: true, cause: "changed" });
  });

  it("removes a crash-looping registration whose pid changes between reads", () => {
    // The state boundary refuses it on every start and PM2 restarts it: a new pid at each read, same registration.
    let reads = 0;
    let removed = false;
    const outcome = removeStaleDaemonRegistration({
      list: () =>
        removed
          ? []
          : [
              {
                name: "ravi",
                pm_id: 0,
                pid: 100 + reads++,
                interpreter: "/pkg/.bun/ravi-pm2-stdin",
                execPath: "/pkg/index.js",
              },
            ],
      remove: () => {
        removed = true;
        return 0;
      },
      exists,
    });
    expect(outcome).toMatchObject({ replaced: true, failed: false });
  });

  it("removes nothing when another process is named or namespaced as the id (pm2 delete <id> would match it)", () => {
    const remove = () => {
      throw new Error("must not remove");
    };
    for (const other of [
      { name: "4", pm_id: 9, interpreter: "node" },
      { name: "api", namespace: "4", pm_id: 9, interpreter: "node" },
    ])
      expect(
        removeStaleDaemonRegistration({
          list: () => [{ name: "ravi", pm_id: 4, interpreter: "bun" }, other],
          remove,
          exists,
        }),
      ).toMatchObject({ failed: true, cause: "changed" });
  });

  it("does not report a replacement when the judged entry is still listed after the delete", () => {
    // pm2 delete <id> resolved another process (a name or namespace equal to the id): the stale entry stays.
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 1, pid: 50, interpreter: "bun" }],
        remove: () => 0,
        exists,
      }),
    ).toMatchObject({ replaced: false, failed: true, cause: "not_removed" });
  });

  it("reports the processes that disappeared with the removal, so nothing starts", () => {
    let removed = false;
    const outcome = removeStaleDaemonRegistration({
      list: () =>
        removed
          ? []
          : [
              { name: "ravi", pm_id: 4, interpreter: "bun" },
              { name: "api", pm_id: 9, interpreter: "node" },
            ],
      remove: () => {
        removed = true;
        return 0;
      },
      exists,
    });
    expect(outcome).toMatchObject({ failed: true, cause: "collateral", missing: ["api (id 9)"] });
  });

  it("reports a removal PM2 refused, so nothing starts over the stale registration", () => {
    expect(
      removeStaleDaemonRegistration({
        list: () => [{ name: "ravi", pm_id: 5, interpreter: "bun" }],
        remove: () => 1,
        exists,
        refuseRemoval: () => null,
      }),
    ).toEqual({ replaced: false, failed: true, cause: "remove_refused", interpreter: "bun", backup: null });
  });
});

it("resolves PM2 before applying the pinned Bun executable PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "ravi-pm2-path-"));
  const originalPath = process.env.PATH;
  const selected = join(root, "selected");
  const pinned = join(root, "pinned");
  mkdirSync(selected);
  mkdirSync(pinned);
  for (const [directory, exitCode] of [
    [selected, 7],
    [pinned, 61],
  ] as const) {
    const executable = join(directory, "pm2");
    writeFileSync(executable, `#!/bin/sh\nexit ${exitCode}\n`);
    chmodSync(executable, 0o755);
  }
  try {
    process.env.PATH = selected;
    expect(runPm2(["fixture"], { PATH: pinned, PM2_HOME: join(root, "manager") }).status).toBe(7);
    process.env.PATH = join(root, "missing");
    expect(runPm2(["fixture"], { PATH: pinned, PM2_HOME: join(root, "manager") }).status).toBe(1);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    rmSync(root, { recursive: true, force: true });
  }
});

describe("strict PM2 read", () => {
  const entry = { name: "ravi", pid: 101, pm_id: 0, pm2_env: { status: "online" } };
  const read = (
    prelude = "",
  ) => `import { getPm2Processes } from ${JSON.stringify(new URL("./pm2.ts", import.meta.url).href)};
      ${prelude}
      try { console.log(JSON.stringify({ processes: getPm2Processes({ strict: true }) })); }
      catch (error) { console.log(JSON.stringify({ error: error.message })); }`;

  it("tries a failed read once more before it gives up", () => {
    // The first call fails, the second answers.
    const pm2 =
      '#!/bin/sh\n[ "$1" = "jlist" ] || exit 1\nif [ ! -e "$PM2_HOME/tried" ]; then : > "$PM2_HOME/tried"; ' +
      'echo "connect ECONNREFUSED" >&2; exit 1; fi\n/bin/cat "$PM2_HOME/../jlist.txt"\n';
    const result = runWithPm2Jlist(JSON.stringify([entry]), read(), pm2);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).processes?.[0]).toMatchObject({ name: "ravi", pid: 101 });
  });

  it("waits a second before the second try, and a display read tries once and shows no processes", () => {
    // Every call fails and is counted.
    const pm2 = '#!/bin/sh\necho x >> "$PM2_HOME/calls"\necho "connect ECONNREFUSED" >&2\nexit 1\n';
    const probe = (strict: boolean) => `import { readFileSync } from "node:fs";
      import { join } from "node:path";
      import { getPm2Processes } from ${JSON.stringify(new URL("./pm2.ts", import.meta.url).href)};
      const started = Date.now();
      let processes = null, error = null;
      try { processes = getPm2Processes(${strict ? "{ strict: true }" : ""}); } catch (cause) { error = cause.message; }
      const calls = readFileSync(join(process.env.PM2_HOME, "calls"), "utf8").trim().split("\\n").length;
      console.log(JSON.stringify({ processes, error, calls, ms: Date.now() - started }));`;
    const strict = runWithPm2Jlist("", probe(true), pm2);
    expect(strict.status, strict.stderr).toBe(0);
    const strictRead = JSON.parse(strict.stdout);
    expect(strictRead).toMatchObject({ processes: null, calls: 2 });
    expect(strictRead.ms).toBeGreaterThanOrEqual(900);
    const display = runWithPm2Jlist("", probe(false), pm2);
    expect(display.status, display.stderr).toBe(0);
    expect(JSON.parse(display.stdout)).toMatchObject({ processes: [], error: null, calls: 1 });
  });

  it("says why the read failed", () => {
    const pm2 = '#!/bin/sh\necho "[PM2][ERROR] Daemon not responding" >&2\nexit 3\n';
    const result = runWithPm2Jlist("", read(), pm2);
    expect(result.status, result.stderr).toBe(0);
    const { error } = JSON.parse(result.stdout);
    expect(error).toContain("Unable to read the managed PM2 processes (pm2 jlist exited with status 3: ");
    expect(error).toContain("Daemon not responding");
  });

  it("reads PM2 from a working directory that was removed (the package directory an update replaced)", () => {
    const gone = `const { mkdtempSync, rmSync } = await import("node:fs");
      const dir = mkdtempSync(process.env.PM2_HOME + "-cwd-");
      process.chdir(dir);
      rmSync(dir, { recursive: true });`;
    const result = runWithPm2Jlist(JSON.stringify([entry]), read(gone));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).processes?.[0]).toMatchObject({ name: "ravi", pid: 101 });
  });

  it("reads a process list larger than 1 MiB", () => {
    const large = [{ ...entry, pm2_env: { status: "online", padding: "x".repeat(2 * 1024 * 1024) } }];
    const result = runWithPm2Jlist(JSON.stringify(large), read());
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).processes?.[0]).toMatchObject({ name: "ravi", pid: 101 });
  });
});

describe("stableWorkingDirectory", () => {
  it("is the home directory when it exists, and the root directory otherwise", () => {
    expect(existsSync(stableWorkingDirectory())).toBe(true);
    expect(
      stableWorkingDirectory(
        () => "/home/ravi",
        () => true,
      ),
    ).toBe("/home/ravi");
    expect(
      stableWorkingDirectory(
        () => "/home/ravi",
        () => false,
      ),
    ).toBe("/");
    expect(
      stableWorkingDirectory(
        () => "",
        () => true,
      ),
    ).toBe("/");
    expect(
      stableWorkingDirectory(
        () => {
          throw new Error("no account");
        },
        () => true,
      ),
    ).toBe("/");
  });
});

describe("describePm2ReadFailure", () => {
  it("names a timeout and an output over the limit", () => {
    expect(describePm2ReadFailure({ code: "ETIMEDOUT" }, 30_000)).toBe("pm2 jlist did not answer within 30 s");
    expect(describePm2ReadFailure({ code: "ENOBUFS" }, 30_000)).toBe("pm2 jlist printed more than the output limit");
  });

  it("names PM2's last error line, not a warning before it", () => {
    const stderr =
      "[PM2][WARN] Current process list is not synchronized\n[PM2][ERROR] first error\n[PM2][ERROR] connect EACCES\n";
    expect(describePm2ReadFailure({ status: 1, stderr }, 30_000)).toBe(
      "pm2 jlist exited with status 1: [PM2][ERROR] connect EACCES",
    );
    expect(describePm2ReadFailure({ status: 1, stderr: "only line\n" }, 30_000)).toBe(
      "pm2 jlist exited with status 1: only line",
    );
  });
});

describe("pm2JlistOptions", () => {
  it("gives a strict read 30 s and a display read 10 s, both 64 MiB of output, from the stable directory", () => {
    expect(pm2JlistOptions(true)).toMatchObject({ timeout: 30_000, maxBuffer: 64 * 1024 * 1024 });
    expect(pm2JlistOptions(false)).toMatchObject({ timeout: 10_000, maxBuffer: 64 * 1024 * 1024 });
    expect(pm2JlistOptions(true).cwd).toBe(stableWorkingDirectory());
  });
});

describe("managed .env values never reach PM2", () => {
  // A synthetic secret, built at run time so no literal credential lives in the repo.
  const secret = ["sk", "test", "pm2", "env", String(process.pid), "x".repeat(24)].join("-");

  /**
   * Runs with a managed `.env` (`file`, or none) in a throwaway state dir and `inherited` set in this process the way
   * an inheriting process has them: plain values, no record of where they came from.
   */
  function withManaged<T>(
    file: Record<string, string> | null,
    inherited: Record<string, string | undefined>,
    run: (stateDir: string) => T,
  ): T {
    const stateDir = mkdtempSync(join(tmpdir(), "ravi-pm2-managed-"));
    if (file) {
      const lines = Object.entries(file).map(([key, value]) => `${key}=${value}`);
      writeFileSync(join(stateDir, ".env"), `# managed\n${lines.join("\n")}\n`, { mode: 0o600 });
    }
    const previous: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries({ ...inherited, RAVI_STATE_DIR: stateDir })) {
      previous[key] = process.env[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const restore = () => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(stateDir, { recursive: true, force: true });
    };
    let result: T;
    try {
      result = run(stateDir);
    } catch (error) {
      restore();
      throw error;
    }
    // An async body keeps the environment until it settles.
    if (result instanceof Promise) return result.finally(restore) as T;
    restore();
    return result;
  }

  it("blanks each key the file names whatever its value (the file's, another, absent or empty)", () => {
    const file = {
      RAVI_TEST_SECRET: secret,
      RAVI_TEST_OTHER: "file-value",
      RAVI_TEST_ABSENT: "x",
      RAVI_TEST_EMPTY: "",
    };
    withManaged(file, { RAVI_TEST_SECRET: secret, RAVI_TEST_OTHER: "operator", RAVI_TEST_ABSENT: undefined }, () => {
      const env = buildPm2Env();
      expect(env.RAVI_TEST_SECRET).toBe("");
      expect(env.RAVI_TEST_OTHER).toBe("");
      expect(env.RAVI_TEST_ABSENT).toBe("");
      expect(env.RAVI_TEST_EMPTY).toBe("");
      expect(JSON.stringify(env)).not.toContain(secret);
      const read = pm2ReadEnv();
      expect(read).not.toHaveProperty("RAVI_TEST_SECRET");
      expect(read).not.toHaveProperty("RAVI_TEST_OTHER");
      // The names (never the values) go to PM2, so the started process keeps blanking them.
      expect(JSON.parse(env.RAVI_ENV_FILE_KEYS ?? "[]")).toEqual(
        expect.arrayContaining(["RAVI_TEST_ABSENT", "RAVI_TEST_EMPTY", "RAVI_TEST_OTHER", "RAVI_TEST_SECRET"]),
      );
    });
    // A key the file never names passes.
    withManaged({ RAVI_TEST_SECRET: secret }, { RAVI_TEST_UNRELATED: "operator" }, () => {
      expect(buildPm2Env().RAVI_TEST_UNRELATED).toBe("operator");
      expect(pm2ReadEnv().RAVI_TEST_UNRELATED).toBe("operator");
    });
  });

  it("a value rotated or removed from the file after this process loaded it is still blanked", () => {
    const rotated = `${secret}-rotated`;
    // The loader ran at boot: it copied the value and recorded the name (`RAVI_ENV_FILE_KEYS`).
    const loaded = {
      RAVI_TEST_SECRET: secret,
      RAVI_TEST_GONE: `${secret}-gone`,
      RAVI_ENV_FILE_KEYS: JSON.stringify(["RAVI_TEST_GONE", "RAVI_TEST_SECRET"]),
    };
    // Another process then rotated one key and removed the other.
    withManaged({ RAVI_TEST_SECRET: rotated }, loaded, () => {
      const env = buildPm2Env();
      expect(env.RAVI_TEST_SECRET).toBe("");
      expect(env.RAVI_TEST_GONE).toBe("");
      expect(JSON.stringify(env)).not.toContain(secret);
      const read = pm2ReadEnv();
      expect(read).not.toHaveProperty("RAVI_TEST_SECRET");
      expect(read).not.toHaveProperty("RAVI_TEST_GONE");
      expect(JSON.stringify(read)).not.toContain(secret);
      expect(JSON.parse(env.RAVI_ENV_FILE_KEYS ?? "[]")).toEqual(
        expect.arrayContaining(["RAVI_TEST_GONE", "RAVI_TEST_SECRET"]),
      );
    });
    // The file gone entirely: the recorded names still filter.
    withManaged(null, loaded, () => {
      expect(buildPm2Env().RAVI_TEST_GONE).toBe("");
      expect(pm2ReadEnv()).not.toHaveProperty("RAVI_TEST_GONE");
    });
  });

  it("keeps PATH, HOME, RAVI_STATE_DIR and PM2_HOME even when the file names them", () => {
    const path = process.env.PATH ?? "/usr/bin";
    withManaged({ PATH: path, HOME: process.env.HOME ?? "/tmp" }, {}, (stateDir) => {
      const env = buildPm2Env();
      expect(env.PATH).toContain(path.split(":")[0] ?? "");
      expect(env).toHaveProperty("HOME", process.env.HOME);
      expect(env.RAVI_STATE_DIR).toBe(stateDir);
      expect(pm2ReadEnv().PATH).toBe(path);
    });
  });

  it("an override cannot bring a file value back: the filter runs last", () => {
    withManaged({ RAVI_TEST_SECRET: secret }, {}, () => {
      expect(buildPm2Env({ RAVI_TEST_SECRET: secret }).RAVI_TEST_SECRET).toBe("");
      expect(buildPm2Env({ RAVI_TEST_SECRET: "explicit" }).RAVI_TEST_SECRET).toBe("");
    });
  });

  it("an inheriting process (the update supervisor) gets nothing back either", () => {
    withManaged({ RAVI_TEST_SECRET: secret }, { RAVI_TEST_SECRET: secret }, () => {
      // B: the supervisor's own environment, built from the whole inherited environment.
      const invocation = buildManagedRuntimeRebindSupervisorInvocation(
        { bundlePath: "/opt/ravi/dist/bundle/index.js", cwd: "/opt/ravi", version: "3.261119.9" },
        [],
      );
      expect(invocation.env.RAVI_TEST_SECRET).toBe("");
      expect(JSON.stringify(invocation.env)).not.toContain(secret);
      // C: what the supervisor hands to `pm2 start` for the daemon and the runner.
      expect(buildPm2Env({ RAVI_BUNDLE: "/opt/ravi/dist/bundle/index.js" }).RAVI_TEST_SECRET).toBe("");
      // D: its PM2 reads and `save`.
      expect(pm2ReadEnv()).not.toHaveProperty("RAVI_TEST_SECRET");
    });
  });

  it("a child process that inherits the environment filters the same way", () => {
    withManaged({ RAVI_TEST_SECRET: secret }, { RAVI_TEST_SECRET: secret }, () => {
      const child = nodeSpawnSync(
        process.execPath,
        [
          "-e",
          `const m = await import(${JSON.stringify(new URL("./pm2.ts", import.meta.url).href)});
           process.stdout.write(JSON.stringify({
             launch: m.buildPm2Env().RAVI_TEST_SECRET,
             read: Object.hasOwn(m.pm2ReadEnv(), "RAVI_TEST_SECRET"),
           }));`,
        ],
        { env: process.env, encoding: "utf8" },
      );
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ launch: "", read: false });
    });
  });

  it("passes everything when there is no managed file, and fails closed in Portuguese when it cannot be read", () => {
    withManaged(null, { RAVI_TEST_SECRET: "from-shell" }, () => {
      expect(buildPm2Env().RAVI_TEST_SECRET).toBe("from-shell");
      expect(pm2ReadEnv().RAVI_TEST_SECRET).toBe("from-shell");
    });
    withManaged(null, { RAVI_TEST_SECRET: secret }, (stateDir) => {
      mkdirSync(join(stateDir, ".env"));
      for (const call of [() => buildPm2Env(), () => pm2ReadEnv(), () => pm2JlistOptions(true)]) {
        let failure: unknown;
        try {
          call();
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ManagedEnvUnreadableError);
        expect((failure as Error).message).toContain("Não consegui ler");
        expect((failure as Error).message).toContain("nada foi enviado ao PM2");
        expect((failure as Error).message).toContain(`ls -l ${JSON.stringify(join(stateDir, ".env"))}`);
        expect((failure as Error).message).not.toContain(secret);
      }
    });
  });

  it("never blanks a key Ravi computes, even when the file names it (start and restart keep the executable)", () => {
    const file = {
      RAVI_PM2_EXECUTABLE: process.execPath,
      RAVI_BUNDLE: "/opt/ravi/dist/bundle/index.js",
      RAVI_LOG_LEVEL: "debug",
      RAVI_TEST_SECRET: secret,
    };
    withManaged(file, { ...file }, () => {
      // Daemon start/restart through `runPm2`/`runPm2Quiet`, and the update supervisor's `runtimeEnv`.
      for (const env of [
        buildPm2Env(),
        buildPm2Env({ RAVI_BUNDLE: file.RAVI_BUNDLE, RAVI_PM2_EXECUTABLE: process.execPath }),
      ]) {
        expect(env.RAVI_PM2_EXECUTABLE).toBe(process.execPath);
        expect(env.RAVI_BUNDLE).toBe(file.RAVI_BUNDLE);
        expect(env.RAVI_TEST_SECRET).toBe("");
      }
      // The runner's behavior flags.
      expect(buildPm2Env(buildRunnerPm2Env()).RAVI_LOG_LEVEL).toBe("debug");
    });
  });

  /**
   * A fake `pm2` first on PATH that records only how `RAVI_TEST_SECRET` arrived (absent, blank or a value), never the
   * value, and prints an empty process list. The spawn paths that resolve `pm2` themselves are checked through it.
   */
  async function recordedByFakePm2(call: () => unknown | Promise<unknown>): Promise<string | null> {
    const bin = mkdtempSync(join(tmpdir(), "ravi-fake-pm2-"));
    const record = join(bin, "record");
    writeFileSync(
      join(bin, "pm2"),
      `#!/bin/sh\nif [ -z "\${RAVI_TEST_SECRET+x}" ]; then s=absent; elif [ -z "$RAVI_TEST_SECRET" ]; then s=blank; else s=value; fi\nprintf '%s' "$s" > ${JSON.stringify(record)}\necho '[]'\n`,
    );
    chmodSync(join(bin, "pm2"), 0o755);
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath ?? ""}`;
    try {
      await call();
      return existsSync(record) ? readFileSync(record, "utf8") : null;
    } finally {
      process.env.PATH = previousPath;
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it("the spawns that resolve pm2 themselves hand it the filtered environment (runPm2, runPm2Quiet, async jlist)", async () => {
    await withManaged({ RAVI_TEST_SECRET: secret }, { RAVI_TEST_SECRET: secret }, async () => {
      // Launch environment: the key is there, blank.
      expect(await recordedByFakePm2(() => runPm2(["save"]))).toBe("blank");
      expect(await recordedByFakePm2(() => runPm2Quiet(["save", "--force"]))).toBe("blank");
      // The update supervisor's command runner forwards the environment it is given (here a `buildPm2Env` result).
      expect(
        await recordedByFakePm2(() => runManagedRuntimeCommand("pm2", ["save"], { env: buildPm2Env(), stream: false })),
      ).toBe("blank");
      // Read environment (the daemon's non-blocking jlist): the key is dropped.
      expect(await recordedByFakePm2(() => readChannelRunnerPm2ProcessAsync())).toBe("absent");
    });
  });

  it("a child started clean (restart handoff, /restart, detached update) keeps the names, so a dropped key stays blank", () => {
    // The parent loaded RAVI_TEST_SECRET at boot; the file has dropped it since. Synthetic value.
    const loaded = { RAVI_TEST_SECRET: secret, RAVI_ENV_FILE_KEYS: JSON.stringify(["RAVI_TEST_SECRET"]) };
    withManaged({ RAVI_TEST_OTHER: "x" }, loaded, (stateDir) => {
      const children = {
        handoff: buildRestartHandoffEnv(process.env, { bundlePath: "/opt/ravi/bundle.js", cwd: "/opt/ravi" }, stateDir),
        slash: buildSlashRestartEnv(process.env, { sessionKey: "k", sessionName: "s", agent: { id: "a" } }),
        update: buildDetachedUpdateEnv(process.env, "run-1", stateDir),
      };
      for (const [point, child] of Object.entries(children)) {
        // The value is inherited either way; the names must be too.
        expect({ point, names: child.RAVI_ENV_FILE_KEYS }).toEqual({ point, names: loaded.RAVI_ENV_FILE_KEYS });
        const launch = pm2LaunchEnv({ ...child, RAVI_STATE_DIR: stateDir });
        expect({ point, value: launch.RAVI_TEST_SECRET }).toEqual({ point, value: "" });
        expect(pm2ReadEnv({ ...child, RAVI_STATE_DIR: stateDir })).not.toHaveProperty("RAVI_TEST_SECRET");
      }
    });
  });

  it("reads PM2 (jlist, info, save) without the managed values", () => {
    withManaged({ RAVI_TEST_SECRET: secret }, { RAVI_TEST_SECRET: secret }, () => {
      for (const strict of [false, true]) {
        const options = pm2JlistOptions(strict) as { env?: Record<string, string> };
        expect(options.env?.PATH).toBe(process.env.PATH);
        expect(options.env).not.toHaveProperty("RAVI_TEST_SECRET");
      }
    });
  });

  const pm2 = which("pm2");
  it.skipIf(!pm2)(
    "a real PM2 (own PM2_HOME) neither stores nor dumps the value, and a restart clears one stored before",
    async () => {
      const home = mkdtempSync(join(tmpdir(), "ravi-pm2-secret-"));
      const script = join(home, "idle.js");
      writeFileSync(script, "setInterval(() => {}, 1000);\n");
      const previousHome = process.env.PM2_HOME;
      process.env.PM2_HOME = join(home, "pm2");
      const pm2Env = { ...process.env, PM2_HOME: join(home, "pm2") } as Record<string, string>;
      const readDump = async () => {
        const file = join(home, "pm2", "dump.pm2");
        return existsSync(file) ? readFileSync(file, "utf8") : "";
      };
      try {
        // The state before this fix: the value went to PM2 with the rest of the environment.
        const old = nodeSpawnSync(pm2 as string, ["start", script, "--name", "ravi-secret-probe"], {
          env: { ...pm2Env, RAVI_TEST_FILE_SECRET: secret },
        });
        expect(old.status).toBe(0);
        nodeSpawnSync(pm2 as string, ["save"], { env: pm2Env });
        expect(await readDump()).toContain(secret);

        const managed = { RAVI_TEST_FILE_SECRET: secret, RAVI_PM2_EXECUTABLE: process.execPath };
        const storedExecutable = (name: string) => {
          const list = nodeSpawnSync(pm2 as string, ["jlist"], { env: pm2ReadEnv(), encoding: "utf8" }).stdout;
          expect(list).not.toContain(secret);
          const entry = parsePm2Jlist(list).find((item) => item.name === name) as
            | { pm2_env?: { env?: Record<string, unknown> } }
            | undefined;
          return entry?.pm2_env?.env?.RAVI_PM2_EXECUTABLE;
        };
        withManaged(managed, { ...managed }, () => {
          expect(runPm2(["restart", "ravi-secret-probe", "--update-env"]).status).toBe(0);
          expect(runPm2(["save"]).status).toBe(0);
          expect(storedExecutable("ravi-secret-probe")).toBe(process.execPath);
        });
        expect(await readDump()).not.toContain(secret);

        withManaged(managed, { ...managed }, () => {
          expect(runPm2(["start", script, "--name", "ravi-secret-fresh"], undefined, { cwd: home }).status).toBe(0);
          expect(runPm2(["save"]).status).toBe(0);
          expect(storedExecutable("ravi-secret-fresh")).toBe(process.execPath);
        });
        const fresh = await readDump();
        expect(fresh).toContain("ravi-secret-fresh");
        expect(fresh).not.toContain(secret);
      } finally {
        nodeSpawnSync(pm2 as string, ["kill"], { env: pm2Env });
        if (previousHome === undefined) delete process.env.PM2_HOME;
        else process.env.PM2_HOME = previousHome;
        rmSync(home, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

describe("every pm2 spawn uses the managed .env filter", () => {
  /** A call that runs `pm2` (literal command or `run("pm2"`), sync, async or streaming. */
  const PM2_CALL = /\b(?:spawn|spawnSync|execSync|execFile|execFileSync|run)\(\s*(?:"pm2[" ]|`pm2 )/g;
  const FILTERED = /env:\s*(?:pm2ReadEnv|buildPm2Env)\(|pm2JlistOptions\(/;

  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === "test" ? [] : sources(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  }

  /**
   * Spawns the text scan cannot judge (the environment sits in a variable, or `pm2` is resolved first), per call: each
   * entry counts how many calls of its kind the file has, and names the test that runs them and checks the environment
   * PM2 receives. A new call of that kind in the same file breaks the count. A comment next to a call proves nothing.
   */
  const RESOLVED_SPAWN = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync|exec)\(\s*[A-Za-z_$][\w$]*\s*,/g;
  const CHECKED_BY_BEHAVIOR = [
    {
      file: "managed-runtime-rebind.ts",
      kind: 'the update supervisor\'s `run("pm2", …)`',
      pattern: /\brun\(\s*"pm2"/g,
      calls: 1,
      test: ["update-preflight.test.ts", "the update supervisor hands PM2 no managed .env value"],
    },
    {
      file: "managed-runtime-rebind.ts",
      kind: "the supervisor's command runner (`runManagedRuntimeCommand`), a resolved executable",
      pattern: RESOLVED_SPAWN,
      calls: 1,
      test: ["pm2.test.ts", "the spawns that resolve pm2 themselves hand it the filtered environment"],
    },
    {
      file: "pm2.ts",
      kind: "`runPm2` and `runPm2Quiet`, a resolved `pm2`",
      pattern: RESOLVED_SPAWN,
      calls: 2,
      test: ["pm2.test.ts", "the spawns that resolve pm2 themselves hand it the filtered environment"],
    },
  ] as const;

  /** The entries whose count `text` (the source of `file`) does not match. */
  function inventoryMismatches(file: string, text: string): string[] {
    return CHECKED_BY_BEHAVIOR.filter((entry) => entry.file === file)
      .filter((entry) => [...text.matchAll(entry.pattern)].length !== entry.calls)
      .map((entry) => `${file}: ${entry.kind}`);
  }

  it("passes pm2ReadEnv, pm2JlistOptions or buildPm2Env in the call itself at every call site", () => {
    const root = new URL(".", import.meta.url).pathname;
    const unfiltered: string[] = [];
    let calls = 0;
    for (const file of sources(root)) {
      const text = readFileSync(file, "utf8");
      const relative = file.split("/src/")[1] ?? file;
      const checked = CHECKED_BY_BEHAVIOR.filter((entry) => entry.file === relative);
      unfiltered.push(...inventoryMismatches(relative, text));
      for (const match of text.matchAll(PM2_CALL)) {
        calls += 1;
        const call = text.slice(match.index, match.index + 400).split(");")[0] ?? "";
        if (FILTERED.test(call)) continue;
        // Accepted only through an inventory entry of this file, whose count covers every such call.
        if (checked.some((entry) => new RegExp(entry.pattern.source).test(call))) continue;
        unfiltered.push(`${relative}:${text.slice(0, match.index).split("\n").length}`);
      }
      // A file that resolves `pm2` itself spawns it under another name: only a behavior test can vouch for it.
      if (/which\(\s*"pm2"/.test(text) && checked.length === 0) unfiltered.push(`${relative}: resolves pm2 itself`);
    }
    expect(calls).toBeGreaterThan(8);
    expect(unfiltered).toEqual([]);
  });

  /**
   * Code that strips `RAVI_*` from an environment. Only `withoutRaviRuntimeContext` builds a child's environment that
   * way (it keeps the recorded `.env` names); the others read or classify names and build no environment.
   */
  const RAVI_PREFIX_STRIPS: Record<string, string> = {
    "runtime/managed-env-values.ts": "withoutRaviRuntimeContext itself",
    "runtime/pi-provider.ts": "a signature and a listing of the Pi process's RAVI_* keys; no environment is built",
    "bash/hook.ts": "classifies a command's `env -u` flags; no environment is built",
  };

  it("strips RAVI_* for a child only through withoutRaviRuntimeContext, which keeps the .env names", () => {
    const found = new Set<string>();
    for (const file of sources(new URL(".", import.meta.url).pathname)) {
      const text = readFileSync(file, "utf8");
      if (/startsWith\(\s*["'`]RAVI_["'`]\s*\)|\/\^RAVI_/.test(text)) found.add(file.split("/src/")[1] ?? file);
    }
    expect([...found].sort()).toEqual(Object.keys(RAVI_PREFIX_STRIPS).sort());
  });

  it("each spawn checked by behavior is counted per call, and the test that runs it exists", () => {
    const root = new URL(".", import.meta.url).pathname;
    for (const entry of CHECKED_BY_BEHAVIOR) {
      expect(readFileSync(join(root, entry.test[0]), "utf8")).toContain(entry.test[1]);
    }
    // A third resolved spawn in a file already listed, with no test of its own, is refused.
    const pm2Source = readFileSync(join(root, "pm2.ts"), "utf8");
    expect(inventoryMismatches("pm2.ts", pm2Source)).toEqual([]);
    const withThird = `${pm2Source}\nexport function inert(executable: string) { return spawnSync(executable, [], { env: {} }); }\n`;
    expect(inventoryMismatches("pm2.ts", withThird)).toEqual(["pm2.ts: `runPm2` and `runPm2Quiet`, a resolved `pm2`"]);
  });
});
