import { describe, expect, it } from "bun:test";

import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePm2Jlist } from "./pm2-output.js";
import {
  buildPm2Env,
  globalBunBinOf,
  knownRuntimeBinDirs,
  mergePathEntries,
  parsePm2Processes,
  Pm2DeadlineError,
  readStrictPm2Within,
  pm2RegistrationLauncherMissing,
  daemonRegistrationNeedsRecreate,
  removeStaleDaemonRegistration,
  DAEMON_PM2_INTERPRETER,
  runPm2,
  describePm2ReadFailure,
  pm2JlistOptions,
  stableWorkingDirectory,
} from "./pm2.js";
import { OUTDATED_PM2_BANNER, runWithPm2Jlist } from "./test/pm2-jlist.js";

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

describe("readStrictPm2Within (a slow PM2 never carries the update's cutover past its deadline)", () => {
  /** A PM2 that takes `answerMs` for each `pm2 jlist` on a simulated clock: a timeout shorter than that fails. */
  function slowPm2(answerMs: number) {
    let time = 0;
    const timeouts: number[] = [];
    return {
      now: () => time,
      timeouts,
      sleep: (ms: number) => {
        time += ms;
      },
      jlist: (timeoutMs: number) => {
        timeouts.push(timeoutMs);
        if (timeoutMs < answerMs) {
          time += timeoutMs;
          throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
        }
        time += answerMs;
        return [];
      },
    };
  }

  it("ends at the deadline: each attempt waits at most what is left, and the retry gets only the rest", () => {
    const pm2 = slowPm2(60_000);
    expect(() => readStrictPm2Within({ deadlineAt: 40_000, ...pm2 })).toThrow(Pm2DeadlineError);
    // 30 s, a 1 s pause, then the 9 s left: the read stops at 40 s, not at the 61 s of two full attempts.
    expect(pm2.timeouts).toEqual([30_000, 9_000]);
    expect(pm2.now()).toBe(40_000);
  });

  it("does not start a read or a retry with no time left, and refuses an answer that came after the deadline", () => {
    const spent = slowPm2(1);
    expect(() => readStrictPm2Within({ deadlineAt: 0, ...spent })).toThrow(Pm2DeadlineError);
    expect(spent.timeouts).toEqual([]);
    const late = slowPm2(20_000);
    late.sleep(15_000);
    // 20 s answer with 25 s left would fit; with 5 s left after the first try, no retry is attempted.
    expect(() => readStrictPm2Within({ deadlineAt: 20_500, ...late })).toThrow(Pm2DeadlineError);
    expect(late.timeouts).toEqual([5_500]);
    // An answer PM2 gave past the deadline (the timeout did not fire in time) is not used.
    let time = 0;
    expect(() =>
      readStrictPm2Within({
        deadlineAt: 5_000,
        now: () => time,
        sleep: () => {},
        jlist: () => {
          time += 6_000;
          return [];
        },
      }),
    ).toThrow(Pm2DeadlineError);
  });

  it("without a deadline keeps the strict read as it was: two attempts of 30 s, then the PM2 failure", () => {
    const pm2 = slowPm2(60_000);
    expect(() => readStrictPm2Within(pm2)).toThrow("pm2 jlist did not answer within 30 s");
    expect(pm2.timeouts).toEqual([30_000, 30_000]);
    expect(readStrictPm2Within({ deadlineAt: 100_000, ...slowPm2(10_000) })).toEqual([]);
  });
});
