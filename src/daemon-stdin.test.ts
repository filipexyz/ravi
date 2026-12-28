import { processExitState } from "./runtime-maintenance.js";
import { createIsolatedPm2 } from "./test/isolated-pm2.js";
import { seedPreparedThreadState } from "./test/prepared-thread-state.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { which } from "bun";
import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { checkSavedProcesses } from "./distribution/saved-processes.js";
import {
  buildPm2Env,
  clearedPm2ContextEnv,
  daemonRegistrationNeedsRecreate,
  parsePm2Processes,
  removeStaleDaemonRegistration,
} from "./pm2.js";
import {
  buildChannelsPm2Env,
  buildChannelsPm2StartArgs,
  buildDaemonPm2StartArgs,
  isDaemonRunArgv,
  maybeNeuterDaemonStdin,
  PM2_CHANNELS_SHELL_COMMAND,
  PM2_INERT_STDIN_SHELL_COMMAND,
  PM2_KILL_TIMEOUT_MS,
} from "./daemon-stdin.js";

const BUN_FILE_READER_CHUNK = 256 * 1024;
let stateDir: string;
let previousStateDir: string | undefined;

beforeEach(() => {
  previousStateDir = process.env.RAVI_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), "ravi-bun-state-'quoted\" path-"));
  process.env.RAVI_STATE_DIR = stateDir;
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.RAVI_STATE_DIR;
  else process.env.RAVI_STATE_DIR = previousStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

function collectChildOutput(child: ChildProcess): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
}> {
  const stdoutStream = child.stdout;
  const stderrStream = child.stderr;
  if (!stdoutStream || !stderrStream) {
    return Promise.reject(new Error("child stdio missing"));
  }
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    stdoutStream.setEncoding("utf8");
    stderrStream.setEncoding("utf8");
    stdoutStream.on("data", (chunk: string) => {
      stdout += chunk;
    });
    stderrStream.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ stdout, stderr, code }));
  });
}

function stdinProbeScript(mode: "neuter" | "maybe" | "raw"): string {
  const moduleUrl = new URL("./daemon-stdin.ts", import.meta.url).href;
  return `
      import { readSync, readlinkSync } from "node:fs";
      import { maybeNeuterDaemonStdin, neuterDaemonStdin } from ${JSON.stringify(moduleUrl)};
      const mode = ${JSON.stringify(mode)};
      const result = mode === "raw"
        ? { replaced: false, reason: "raw" }
        : mode === "maybe"
          ? maybeNeuterDaemonStdin()
          : neuterDaemonStdin();
      const started = Date.now();
      const buf = Buffer.alloc(${BUN_FILE_READER_CHUNK});
      const bytesRead = readSync(0, buf);
      let fd0 = null;
      try { fd0 = readlinkSync("/proc/self/fd/0"); } catch {}
      process.stdout.write(JSON.stringify({
        result,
        bytesRead,
        elapsedMs: Date.now() - started,
        fd0,
      }));
    `;
}

async function runStdinProbe(input: {
  mode: "neuter" | "maybe" | "raw";
  stdin: "pipe" | "socketpair";
  extraArgs?: string[];
  timeoutMs?: number;
}): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}> {
  const script = stdinProbeScript(input.mode);
  const extraArgs = input.extraArgs ?? [];
  const child =
    input.stdin === "pipe"
      ? spawn(process.execPath, ["--eval", script, ...extraArgs], { stdio: ["pipe", "pipe", "pipe"] })
      : spawn(
          "python3",
          [
            "-c",
            [
              "import socket, subprocess, sys",
              "bun, script, *extra = sys.argv[1], sys.argv[2], *sys.argv[3:]",
              "reader, writer = socket.socketpair()",
              "proc = subprocess.Popen([bun, '--eval', script, *extra], stdin=reader, stdout=subprocess.PIPE, stderr=subprocess.PIPE)",
              "reader.close()",
              "try:",
              "    out, err = proc.communicate(timeout=2.5)",
              "except subprocess.TimeoutExpired:",
              "    proc.kill()",
              "    sys.exit(99)",
              "sys.stdout.buffer.write(out or b'')",
              "sys.stderr.buffer.write(err or b'')",
              "sys.exit(proc.returncode or 0)",
            ].join("\n"),
            process.execPath,
            script,
            ...extraArgs,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );

  const completed = collectChildOutput(child);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, input.timeoutMs ?? 2500);

  try {
    const result = await completed;
    return { ...result, timedOut };
  } finally {
    clearTimeout(timeout);
    child.stdin?.destroy();
  }
}

async function runShellAgainstIdleSocketpair(): Promise<{
  stdout: string;
  stderr: string;
  code: number | null;
  timedOut: boolean;
}> {
  const script = stdinProbeScript("raw");
  const child = spawn(
    "python3",
    [
      "-c",
      [
        "import socket, subprocess, sys",
        "command, script = sys.argv[1], sys.argv[2]",
        "reader, writer = socket.socketpair()",
        "proc = subprocess.Popen(['/bin/sh', '-c', command, '--eval', script], stdin=reader, stdout=subprocess.PIPE, stderr=subprocess.PIPE)",
        "reader.close()",
        "try:",
        "    out, err = proc.communicate(timeout=2.5)",
        "except subprocess.TimeoutExpired:",
        "    proc.kill()",
        "    sys.exit(99)",
        "sys.stdout.buffer.write(out or b'')",
        "sys.stderr.buffer.write(err or b'')",
        "sys.exit(proc.returncode or 0)",
      ].join("\n"),
      PM2_INERT_STDIN_SHELL_COMMAND,
      script,
    ],
    { stdio: ["ignore", "pipe", "pipe"], env: buildPm2Env() },
  );

  const completed = collectChildOutput(child);
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 2500);

  try {
    return { ...(await completed), timedOut };
  } finally {
    clearTimeout(timeout);
  }
}

describe("daemon stdin argv gating", () => {
  it("matches only the daemon run invocation", () => {
    expect(isDaemonRunArgv(["bun", "dist/bundle/index.js", "daemon", "run"])).toBe(true);
    expect(isDaemonRunArgv(["bun", "src/cli/index.ts", "daemon", "run", "--json"])).toBe(true);
    expect(isDaemonRunArgv(["bun", "src/cli/index.ts", "daemon", "status"])).toBe(false);
    expect(isDaemonRunArgv(["bun", "src/cli/index.ts", "daemon", "dev"])).toBe(false);
    expect(isDaemonRunArgv(["bun", "src/cli/index.ts", "contacts", "list"])).toBe(false);
  });

  it("does not replace stdin for non-daemon argv in this process", () => {
    expect(maybeNeuterDaemonStdin(["bun", "contacts", "list"])).toEqual({
      replaced: false,
      reason: "not-daemon-run",
    });
  });
});

describe("daemon stdin neuter", () => {
  it.each([
    ["idle open pipe", "pipe"],
    ["idle socketpair", "socketpair"],
  ] as const)("makes a 256KiB read(0) return immediately on an %s", async (_label, stdin) => {
    const probe = await runStdinProbe({ mode: "neuter", stdin });
    expect(probe.timedOut).toBe(false);
    expect(probe.code).toBe(0);
    expect(probe.stderr).toBe("");
    const parsed = JSON.parse(probe.stdout) as {
      result: { replaced: boolean; path?: string };
      bytesRead: number;
      elapsedMs: number;
      fd0: string | null;
    };
    expect(parsed.result.replaced).toBe(true);
    expect(parsed.result.path).toBe("/dev/null");
    expect(parsed.bytesRead).toBe(0);
    expect(parsed.elapsedMs).toBeLessThan(1000);
    if (process.platform === "linux") {
      expect(parsed.fd0).toBe("/dev/null");
    }
  });

  it("auto-neuters when the child argv is daemon run", async () => {
    const probe = await runStdinProbe({ mode: "maybe", stdin: "socketpair", extraArgs: ["daemon", "run"] });
    expect(probe.timedOut).toBe(false);
    expect(probe.code).toBe(0);
    const parsed = JSON.parse(probe.stdout) as {
      result: { replaced: boolean };
      bytesRead: number;
      elapsedMs: number;
      fd0: string | null;
    };
    expect(parsed.result.replaced).toBe(true);
    expect(parsed.bytesRead).toBe(0);
    expect(parsed.elapsedMs).toBeLessThan(1000);
    if (process.platform === "linux") {
      expect(parsed.fd0).toBe("/dev/null");
    }
  });

  it("leaves an idle socketpair hanging without the helper", async () => {
    const probe = await runStdinProbe({ mode: "raw", stdin: "socketpair", timeoutMs: 1500 });
    expect(probe.timedOut || probe.code === 99).toBe(true);
  });
});

describe("persisted GitHub release launchers", () => {
  const flags = ["--no-install", "--no-env-file", "--config=/dev/null"];
  const inherited = [
    "BUN_OPTIONS",
    "NODE_OPTIONS",
    "NODE_PATH",
    "BUN_CONFIG_PRELOAD",
    "RAVI_REPO",
    "RAVI_DAEMON_CMD",
    "RAVI_CREDENTIALS_DB_PATH",
    "RAVI_CONTEXT_KEY",
    "RAVI_SESSION_KEY",
    "RAVI_GATEWAY_URL",
    "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND",
  ];

  function registration(role: "daemon" | "channels") {
    const state = realpathSync(stateDir);
    const cwd = join(state, "distribution", "releases", "a".repeat(64), "package");
    const bundle = join(cwd, "dist/bundle/index.js");
    const bun = join(state, "r9-bun-recorder");
    mkdirSync(join(cwd, "dist/bundle"), { recursive: true });
    const recorder = [
      "#!/bin/sh",
      "if IFS= read -r line; then exit 73; fi",
      ...inherited.map((key) => `if [ "\${${key}+x}" = x ]; then exit 74; fi`),
      'printf "%s\\n" "$0" "$@" "$PWD" "$RAVI_STATE_DIR" "$RAVI_BUNDLE" "$RAVI_PM2_EXECUTABLE" "$BUN_CONFIG_INSTALL_AUTO"',
    ];
    writeFileSync(bun, `${recorder.join("\n")}\n`, { mode: 0o700, flag: "wx" });
    const daemon = role === "daemon";
    const start = daemon
      ? buildDaemonPm2StartArgs({ bundlePath: bundle })
      : buildChannelsPm2StartArgs({ bundlePath: bundle, bunPath: bun });
    const option = (flag: string) => start[start.indexOf(flag) + 1]!;
    const shell = /^-c '([^']+)'$/.exec(option("--interpreter-args"))![1]!;
    const env = {
      ...clearedPm2ContextEnv(),
      RAVI_STATE_DIR: state,
      RAVI_BUNDLE: bundle,
      RAVI_DAEMON_CWD: cwd,
      RAVI_PM2_EXECUTABLE: bun,
      RAVI_REPO: "",
    };
    const item = {
      ...env,
      env,
      name: option("--name"),
      status: "online",
      pm_cwd: option("--cwd"),
      pm_exec_path: join(daemon ? cwd : state, start[1]!),
      exec_interpreter: option("--interpreter"),
      node_args: ["-c", shell],
      args: start.slice(start.indexOf("--") + 1),
    };
    return { state, cwd, bundle, bun, item, shell, dump: join(state, "synthetic-dump.json") };
  }

  for (const role of ["daemon", "channels"] as const) {
    it(`replays the saved ${role} shell against a recorder with inert stdin and offline Bun settings`, () => {
      const { state, cwd, bundle, bun, item, shell, dump } = registration(role);
      writeFileSync(dump, JSON.stringify([item]));
      const [saved] = JSON.parse(readFileSync(dump, "utf8")) as [typeof item];
      expect(saved.name).toBe(role === "daemon" ? "ravi" : "ravi-channels");
      expect(saved.exec_interpreter).toBe("/bin/sh");
      expect(saved.pm_exec_path).toBe(role === "daemon" ? bundle : bun);
      expect(saved.args).toEqual(role === "daemon" ? ["daemon", "run"] : [bundle, "channels", "run"]);
      expect(shell).not.toContain(state);
      const dirty = Object.fromEntries(inherited.map((key) => [key, "old"]));
      const result = spawnSync("/bin/sh", [...saved.node_args, saved.pm_exec_path, ...saved.args], {
        env: { ...saved.env, ...dirty, BUN_CONFIG_INSTALL_AUTO: "auto" },
        cwd: saved.pm_cwd,
        input: "must not reach the service\n",
        encoding: "utf8",
        timeout: 3000,
      });
      expect(result.status).toBe(0);
      expect(result.stdout.trimEnd().split("\n")).toEqual([
        bun,
        ...flags,
        bundle,
        role,
        "run",
        cwd,
        state,
        bundle,
        bun,
        "disable",
      ]);
    });

    it(`checks both the live and saved ${role} launch independently`, () => {
      const { state, bun, item, shell, dump } = registration(role);
      function verify(saved: unknown, observed: unknown) {
        const raw = [{ name: item.name, pm_id: 1, pid: 123, pm2_env: observed }];
        const live = parsePm2Processes(JSON.stringify(raw));
        writeFileSync(dump, JSON.stringify([saved]));
        checkSavedProcesses(state, live, bun, dump);
      }
      verify(item, item);
      const flat = { ...item, env: undefined };
      verify(flat, flat);
      const parsed = parsePm2Processes(
        JSON.stringify([{ name: item.name, pm2_env: { ...item, marker: "fixture-only" } }]),
      );
      expect(JSON.stringify(parsed)).not.toContain("fixture-only");
      expect(JSON.stringify(parsed)).not.toContain("--no-install");
      const reject = (bad: unknown) => {
        expect(() => verify(bad, item)).toThrow("did not persist");
        expect(() => verify(item, bad)).toThrow("did not persist");
        expect(() => verify(bad, bad)).toThrow("did not persist");
      };
      for (const flag of flags) reject({ ...item, node_args: ["-c", shell.replace(`${flag} `, "")] });
      const prior = role === "daemon" ? PM2_INERT_STDIN_SHELL_COMMAND : PM2_CHANNELS_SHELL_COMMAND;
      reject({ ...item, node_args: ["-c", prior] });
      reject({ ...item, node_args: undefined });
      reject({ ...item, args: [...item.args, "extra"] });
      reject({ ...item, args: [...item.args, 0] });
      reject({ ...item, pm_exec_path: "/other" });
      reject({ ...item, exec_interpreter: "/other" });
      reject({ ...item, env: null });
      for (const key of [
        "RAVI_STATE_DIR",
        "RAVI_BUNDLE",
        "RAVI_DAEMON_CWD",
        "RAVI_PM2_EXECUTABLE",
        "BUN_CONFIG_INSTALL_AUTO",
        ...inherited,
      ]) {
        const value = key === "BUN_CONFIG_INSTALL_AUTO" ? "auto" : "/other";
        reject({ ...item, [key]: value });
        reject({ ...item, env: { ...item.env, [key]: value } });
      }
    });
  }
});

describe("daemon PM2 inert-stdin launch", () => {
  it("uses a fixed shell command independently of package/state paths", () => {
    const args = buildDaemonPm2StartArgs({ bundlePath: "/opt/.bun/ravi 'package\"/dist/bundle/index.js" });
    expect(args).toEqual([
      "start",
      "dist/bundle/index.js",
      "--cwd",
      "/opt/.bun/ravi 'package\"",
      "--name",
      "ravi",
      "--interpreter",
      "/bin/sh",
      "--interpreter-args",
      `-c '${PM2_INERT_STDIN_SHELL_COMMAND}'`,
      "--kill-timeout",
      "20000",
      "--",
      "daemon",
      "run",
    ]);
    expect(PM2_INERT_STDIN_SHELL_COMMAND).not.toContain(stateDir);
  });

  it("gives the daemon and the channels runner longer than the shutdown guard before PM2's SIGKILL", () => {
    // daemon.ts forces exit 15 s into a graceful shutdown; PM2's default kill
    // timeout (1600 ms) killed it before the restart checkpoint was recorded.
    const DAEMON_SHUTDOWN_GUARD_MS = 15_000;
    expect(PM2_KILL_TIMEOUT_MS).toBeGreaterThan(DAEMON_SHUTDOWN_GUARD_MS);
    const daemonArgs = buildDaemonPm2StartArgs({ bundlePath: join(stateDir, "dist", "bundle", "index.js") });
    const channelsArgs = buildChannelsPm2StartArgs({ bundlePath: join(stateDir, "dist", "bundle", "index.js") });
    expect(channelsArgs[channelsArgs.indexOf("--interpreter-args") + 1]).toBe(`-c '${PM2_CHANNELS_SHELL_COMMAND}'`);
    for (const args of [daemonArgs, channelsArgs]) {
      const separator = args.indexOf("--");
      const flag = args.indexOf("--kill-timeout");
      expect(flag).toBeGreaterThan(-1);
      expect(flag).toBeLessThan(separator);
      expect(args[flag + 1]).toBe(String(PM2_KILL_TIMEOUT_MS));
    }
  });

  it("rejects a local Bun-name collision and unsupported canonical binary names before PM2 starts", () => {
    const bundlePath = join(stateDir, "dist", "bundle", "index.js");
    writeFileSync(join(stateDir, basename(process.execPath)), "conflicting package file");
    expect(() => buildChannelsPm2StartArgs({ bundlePath })).toThrow("shadows the selected Bun executable");
    for (const filename of ["unsupported bun", "all"]) {
      const unsupported = join(stateDir, filename);
      writeFileSync(unsupported, "fixture");
      expect(() => buildChannelsPm2StartArgs({ bundlePath, bunPath: unsupported })).toThrow(
        "unsupported Bun executable filename",
      );
    }
  });

  it("makes Bun fd 0 /dev/null when launched through the shell on an idle socketpair", async () => {
    const probe = await runShellAgainstIdleSocketpair();
    expect(probe.timedOut).toBe(false);
    expect(probe.code).toBe(0);
    expect(probe.stderr).toBe("");
    const parsed = JSON.parse(probe.stdout) as {
      bytesRead: number;
      elapsedMs: number;
      fd0: string | null;
    };
    expect(parsed.bytesRead).toBe(0);
    expect(parsed.elapsedMs).toBeLessThan(1000);
    if (process.platform === "linux") expect(parsed.fd0).toBe("/dev/null");
  });
});

describe("daemon CLI boot wiring", () => {
  it("imports the stdin neuter module before any other local module", () => {
    const source = readFileSync(new URL("./cli/index.ts", import.meta.url), "utf8");
    const imports = [...source.matchAll(/^import .+;$/gm)].map((match) => match[0]);
    expect(imports[0]).toBe('import "../daemon-stdin.js";');
  });
});

// Stand in for a detached manager and its app, even on hosts without PM2.
// Neither process accepts signals from the fixture. Both have a hard lifetime.
function fakeManager() {
  const cli = join(stateDir, "fake-pm2");
  writeFileSync(
    cli,
    `#!/usr/bin/env python3
import os, pathlib, socket, subprocess, sys, time
home = pathlib.Path(os.environ["PM2_HOME"])
stop = home / "stop"
if sys.argv[1] == "kill":
    if (home / "fail-once").exists():
        (home / "fail-once").unlink()
        sys.exit(1)
    stop.touch()
elif sys.argv[1] == "ping":
    if stop.exists(): stop.unlink()
    subprocess.Popen([sys.executable, __file__, "manager"], start_new_session=True,
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(300):
        if (home / "pm2.pid").exists(): break
        time.sleep(.01)
    else: sys.exit(1)
elif sys.argv[1] == "late-app":
    for _ in range(1200):
        if os.getppid() != int(sys.argv[2]): break
        time.sleep(.01)
    else: sys.exit(1)
    time.sleep(.3)
    pathlib.Path(os.environ["LATE_APP_REPORT"]).write_text("home present" if home.is_dir() else "home removed")
else:
    server = socket.socket(socket.AF_UNIX)
    server.bind(str(home / "rpc.sock"))
    server.listen()
    late = "LATE_APP_REPORT" in os.environ
    app = subprocess.Popen([sys.executable, __file__, "late-app", str(os.getpid())] if late else
                           [sys.executable, "-c", "import time; time.sleep(12)"])
    (home / "pids").mkdir(exist_ok=True)
    (home / "pids" / "app.pid").write_text(str(app.pid))
    (home / "pm2.pid").write_text(str(os.getpid()))
    for _ in range(1000):
        if stop.exists(): break
        time.sleep(.01)
    time.sleep(.05)
    if not late:
        app.terminate()
        app.wait()
`,
    { mode: 0o755 },
  );
  return cli;
}

describe("isolated PM2 teardown", () => {
  it.each(["success", "error", "retry", "SIGINT", "SIGTERM"] as const)(
    "waits for manager and app on %s",
    (mode) => {
      const report = join(stateDir, "report.json");
      const driver = `
      import { createIsolatedPm2 } from "./src/test/isolated-pm2.ts";
      import { readFileSync, rmSync, writeFileSync } from "node:fs";
      const { pm2Home, pm2Command, cleanup } = createIsolatedPm2(${JSON.stringify(fakeManager())});
      if (pm2Command(["ping"]).status !== 0) throw new Error("ping failed");
      const pid = file => Number(readFileSync(pm2Home + "/" + file));
      writeFileSync(${JSON.stringify(report)}, JSON.stringify([pm2Home, pid("pm2.pid"), pid("pids/app.pid")]));
      rmSync(pm2Home + "/pm2.pid");
      const mode = ${JSON.stringify(mode)};
      if (mode === "retry") writeFileSync(pm2Home + "/fail-once", "");
      if (mode.startsWith("SIG")) {
        process.kill(process.pid, mode);
        await Bun.sleep(3000);
        process.exit(99);
      }
      try {
        if (mode === "error") throw new Error("fixture failed");
      } finally {
        cleanup();
      }
    `;
      const result = spawnSync(process.execPath, ["-e", driver], { encoding: "utf8", timeout: 10_000 });
      expect(result.status, result.stderr).toBe({ success: 0, error: 1, retry: 0, SIGINT: 130, SIGTERM: 143 }[mode]);
      const [home, manager, app] = JSON.parse(readFileSync(report, "utf8"));
      expect(existsSync(home)).toBe(false);
      expect(processExitState(manager)).toBe("exited");
      expect(processExitState(app)).toBe("exited");
    },
    15_000,
  );

  it("keeps the home until an app that outlives its manager exits", () => {
    const fixture = createIsolatedPm2(fakeManager());
    const report = join(stateDir, "late-app.txt");
    try {
      expect(fixture.pm2Command(["ping"], { LATE_APP_REPORT: report }).status).toBe(0);
      const app = Number(readFileSync(join(fixture.pm2Home, "pids", "app.pid")));
      fixture.cleanup();
      expect(processExitState(app)).toBe("exited");
      expect(readFileSync(report, "utf8")).toBe("home present");
      expect(existsSync(fixture.pm2Home)).toBe(false);
    } finally {
      fixture.cleanup();
    }
  }, 15_000);

  it("refuses a replaced socket without pm2.pid and preserves the other manager", () => {
    const cli = fakeManager();
    const own = createIsolatedPm2(cli);
    const other = createIsolatedPm2(cli);
    const socket = join(own.pm2Home, "rpc.sock");
    const replacement = join(other.pm2Home, "rpc.sock");
    const held = join(own.pm2Home, "original.sock");
    try {
      expect(own.pm2Command(["ping"]).status).toBe(0);
      expect(other.pm2Command(["ping"]).status).toBe(0);
      const pid = Number(readFileSync(join(other.pm2Home, "pm2.pid")));
      const inode = lstatSync(replacement).ino;
      rmSync(join(own.pm2Home, "pm2.pid"));
      renameSync(socket, held);
      try {
        // Same home and cached PID. Only the socket identity changes.
        linkSync(replacement, socket);
        expect(own.cleanup).toThrow("manager changed");
        expect(lstatSync(socket).ino).toBe(inode);
        expect(existsSync(join(own.pm2Home, "stop"))).toBe(false);
        expect(existsSync(join(other.pm2Home, "stop"))).toBe(false);
        expect(processExitState(pid)).toBe("present");
      } finally {
        if (existsSync(held)) renameSync(held, socket);
      }
      own.cleanup();
      expect(lstatSync(replacement).ino).toBe(inode);
      expect(processExitState(pid)).toBe("present");
    } finally {
      try {
        own.cleanup();
      } finally {
        other.cleanup();
      }
    }
  }, 15_000);

  it("pins the new manager after an explicit stop and restart", () => {
    const fixture = createIsolatedPm2(fakeManager());
    try {
      expect(fixture.pm2Command(["ping"]).status).toBe(0);
      const pidFile = join(fixture.pm2Home, "pm2.pid");
      const first = Number(readFileSync(pidFile));
      expect(fixture.pm2Command(["kill"]).status).toBe(0);
      expect(processExitState(first)).toBe("exited");
      expect(fixture.pm2Command(["ping"]).status).toBe(0);
      expect(Number(readFileSync(pidFile))).not.toBe(first);
    } finally {
      fixture.cleanup();
    }
  }, 15_000);

  it("refuses a replaced home and leaves another live instance alone", () => {
    const cli = fakeManager();
    const own = createIsolatedPm2(cli);
    const other = createIsolatedPm2(cli);
    const held = own.pm2Home + "-held";
    try {
      expect(other.pm2Command(["ping"]).status).toBe(0);
      expect(own.pm2Command(["ping"], { PM2_HOME: other.pm2Home }).status).toBe(0);
      const pid = Number(readFileSync(join(other.pm2Home, "pm2.pid")));
      const pidFile = join(own.pm2Home, "pm2.pid");
      const original = readFileSync(pidFile);
      writeFileSync(pidFile, String(pid));
      try {
        expect(own.cleanup).toThrow("manager changed");
        expect(existsSync(join(own.pm2Home, "stop"))).toBe(false);
      } finally {
        writeFileSync(pidFile, original);
      }
      renameSync(own.pm2Home, held);
      try {
        symlinkSync(other.pm2Home, own.pm2Home);
        expect(own.cleanup).toThrow("home changed");
        expect(existsSync(join(other.pm2Home, "stop"))).toBe(false);
        expect(processExitState(pid)).toBe("present");
      } finally {
        rmSync(own.pm2Home, { force: true });
        renameSync(held, own.pm2Home);
      }
      own.cleanup();
      expect(processExitState(pid)).toBe("present");
    } finally {
      own.cleanup();
      other.cleanup();
    }
  }, 15_000);
});

const isolatedPm2Executable = which("pm2");
if (process.env.RAVI_REQUIRE_PM2_TEST === "1" && !isolatedPm2Executable) {
  throw new Error(
    "RAVI_REQUIRE_PM2_TEST requires PM2 on PATH; install the pinned CI version before running this suite",
  );
}

it.skipIf(!isolatedPm2Executable)(
  "preserves daemon and channels identity without context through real PM2 package replacement",
  async () => {
    const pm2 = isolatedPm2Executable!;
    const packageRoot = join(stateDir, ".bun", "install", "ravi 'package\" with spaces");
    const bundlePath = join(packageRoot, "dist", "bundle", "index.js");
    const fixtureHome = join(stateDir, "account");
    const fixtureDatabase = join(fixtureHome, ".ravi", "ravi.db");
    mkdirSync(join(fixtureHome, ".ravi"), { recursive: true });
    const seed = new Database(fixtureDatabase);
    seed.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('existing-installation')");
    seed.close();
    const output = (role: string) => join(stateDir, `${role}.json`);
    const contextKeys = Object.keys(clearedPm2ContextEnv());
    const bunDir = join(stateDir, "ravi 'bun\" executable");
    mkdirSync(bunDir);
    const executable = join(bunDir, basename(process.execPath));
    copyFileSync(process.execPath, executable);
    const bunPath = join(stateDir, "ravi 'bun\" alias");
    symlinkSync(executable, bunPath);
    const { pm2Home, pm2Command, cleanup } = createIsolatedPm2(pm2);
    const writePackage = () => {
      mkdirSync(join(packageRoot, "dist", "bundle"), { recursive: true });
      writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", type: "module" }));
      copyFileSync(
        new URL("./db/state-boundary.ts", import.meta.url),
        join(packageRoot, "dist", "bundle", "state-boundary.ts"),
      );
      copyFileSync(new URL("./pm2-output.ts", import.meta.url), join(packageRoot, "dist", "pm2-output.ts"));
      copyFileSync(
        new URL("./pm2-env-allowlist.ts", import.meta.url),
        join(packageRoot, "dist", "pm2-env-allowlist.ts"),
      );
      mkdirSync(join(packageRoot, "dist", "utils"), { recursive: true });
      copyFileSync(
        new URL("./utils/account-home.ts", import.meta.url),
        join(packageRoot, "dist", "utils", "account-home.ts"),
      );
      mkdirSync(join(packageRoot, "dist", "threads"), { recursive: true });
      mkdirSync(join(packageRoot, "dist", "db"), { recursive: true });
      copyFileSync(
        new URL("./threads/schema-fence.ts", import.meta.url),
        join(packageRoot, "dist", "threads", "schema-fence.ts"),
      );
      copyFileSync(new URL("./db/schema-lock.ts", import.meta.url), join(packageRoot, "dist", "db", "schema-lock.ts"));
      copyFileSync(
        new URL("./db/state-boundary.ts", import.meta.url),
        join(packageRoot, "dist", "db", "state-boundary.ts"),
      );
      writeFileSync(
        bundlePath,
        `import { readSync, writeFileSync } from "node:fs";
         import { openStateDatabase } from "./state-boundary.ts";
         const db = openStateDatabase(${JSON.stringify(fixtureDatabase)}, undefined, { homeDir: ${JSON.stringify(fixtureHome)} });
         const sentinel = db.query("SELECT value FROM sentinel").get();
         db.close();
         writeFileSync(${JSON.stringify(stateDir)} + "/" + process.argv[2] + ".json", JSON.stringify({
           pid: process.pid, ppid: process.ppid, argv: process.argv, cwd: process.cwd(),
           sentinel,
           stdinBytes: readSync(0, Buffer.alloc(1)),
           contextKeys: ${JSON.stringify(contextKeys)}.filter(key => Object.hasOwn(process.env, key)),
         }));
         setInterval(() => {}, 1000);`,
      );
    };
    const waitForProcess = async (role: "daemon" | "channels", previousPid?: number) => {
      for (let attempt = 0; attempt < 100; attempt++) {
        if (existsSync(output(role))) {
          const processInfo = JSON.parse(readFileSync(output(role), "utf8"));
          if (processInfo.pid !== previousPid) return processInfo;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const errorLog = join(pm2Home, "logs", "ravi-error.log");
      const registration = JSON.parse(pm2Command(["jlist"]).stdout).map((p: { pm2_env: Record<string, unknown> }) => ({
        script: p.pm2_env.pm_exec_path,
        interpreter: p.pm2_env.exec_interpreter,
        nodeArgs: p.pm2_env.node_args,
        args: p.pm2_env.args,
      }));
      throw new Error(
        `Isolated PM2 fixture did not start: ${JSON.stringify(registration)} ${existsSync(errorLog) ? readFileSync(errorLog, "utf8").slice(-300) : "no error log"}`,
      );
    };
    try {
      writePackage();
      expect(
        pm2Command(["ping"], Object.fromEntries(contextKeys.map((key) => [key, "stale-manager-context"]))).status,
      ).toBe(0);
      const managerPid = Number(readFileSync(join(pm2Home, "pm2.pid"), "utf8"));
      // Existing hosts can have a live PM2 with no default manager PID file.
      // Keep the actual manager and its registry; only remove fixture metadata.
      rmSync(join(pm2Home, "pm2.pid"));
      const args = buildDaemonPm2StartArgs({ bundlePath });
      const serviceEnv = { ...clearedPm2ContextEnv(), RAVI_PM2_EXECUTABLE: bunPath };
      const started = pm2Command(args, serviceEnv);
      expect(started.status).toBe(0);
      const first = await waitForProcess("daemon");
      expect(first).toMatchObject({
        argv: [realpathSync(executable), realpathSync(bundlePath), "daemon", "run"],
        stdinBytes: 0,
        cwd: realpathSync(packageRoot),
        contextKeys: [],
        sentinel: { value: "existing-installation" },
      });
      expect(first.ppid).toBe(managerPid);
      const [registration] = JSON.parse(pm2Command(["jlist"]).stdout);
      expect(registration).toMatchObject({
        name: "ravi",
        pid: first.pid,
        pm2_env: {
          pm_exec_path: bundlePath,
          pm_cwd: packageRoot,
          exec_interpreter: "/bin/sh",
          args: ["daemon", "run"],
        },
      });

      for (const key of contextKeys) expect(registration.pm2_env[key]).toBe("");
      const channelArgs = buildChannelsPm2StartArgs({ bundlePath, bunPath });
      expect(pm2Command(channelArgs, { ...serviceEnv, ...buildChannelsPm2Env(bunPath) }).status).toBe(0);
      const firstChannels = await waitForProcess("channels");
      expect(firstChannels).toMatchObject({
        argv: [realpathSync(executable), realpathSync(bundlePath), "channels", "run"],
        stdinBytes: 0,
        cwd: realpathSync(packageRoot),
        contextKeys: [],
      });
      const channelRegistration = JSON.parse(pm2Command(["jlist"]).stdout).find(
        (p: { name: string }) => p.name === "ravi-channels",
      );
      expect(channelRegistration).toMatchObject({
        pid: firstChannels.pid,
        pm2_env: {
          pm_exec_path: realpathSync(executable),
          pm_cwd: packageRoot,
          exec_interpreter: "/bin/sh",
          args: [bundlePath, "channels", "run"],
        },
      });
      for (const key of contextKeys) expect(channelRegistration.pm2_env[key]).toBe("");

      for (const collision of ["name", "namespace"] as const) {
        const name = collision === "name" ? basename(executable) : "unrelated-sleeper";
        const namespace = collision === "namespace" ? basename(executable) : "default";
        expect(
          pm2Command([
            "start",
            "/bin/sleep",
            "--name",
            name,
            "--namespace",
            namespace,
            "--interpreter",
            "none",
            "--",
            "120",
          ]).status,
        ).toBe(0);
        const snapshot = parsePm2Processes(pm2Command(["jlist"]).stdout);
        const sleeper = snapshot.find((process) => process.name === name)!;
        expect(sleeper.pid).toBeGreaterThan(0);
        expect(() => buildChannelsPm2StartArgs({ bundlePath, bunPath, processes: snapshot })).toThrow(
          "conflicts with an existing PM2 process or namespace",
        );
        expect(parsePm2Processes(pm2Command(["jlist"]).stdout).map((process) => process.pid)).toEqual(
          snapshot.map((process) => process.pid),
        );
        expect(pm2Command(["delete", String(sleeper.pm_id)]).status).toBe(0);
      }

      rmSync(packageRoot, { recursive: true, force: true });
      writePackage();
      expect(pm2Command(["restart", "ravi"]).status).toBe(0);
      const second = await waitForProcess("daemon", first.pid);
      expect(second.argv).toEqual(first.argv);
      expect(second.sentinel).toEqual({ value: "existing-installation" });
      expect(second.stdinBytes).toBe(0);
      expect(second.contextKeys).toEqual([]);
      expect(pm2Command(["restart", "ravi-channels"]).status).toBe(0);
      const secondChannels = await waitForProcess("channels", firstChannels.pid);
      expect(secondChannels.argv).toEqual(firstChannels.argv);
      expect(secondChannels.sentinel).toEqual({ value: "existing-installation" });
      expect(secondChannels.stdinBytes).toBe(0);
      expect(secondChannels.contextKeys).toEqual([]);
      const forcedArgs = [...args];
      forcedArgs.splice(1, 0, "--force");
      expect(pm2Command(forcedArgs, serviceEnv).status).toBe(0);
      const standby = await waitForProcess("daemon", second.pid);
      expect(standby.argv).toEqual(second.argv);
      expect(standby.stdinBytes).toBe(0);
      expect(standby.contextKeys).toEqual([]);
      const registrations = JSON.parse(pm2Command(["jlist"]).stdout).filter((p: { name: string }) => p.name === "ravi");
      expect(registrations).toHaveLength(2);
      expect(registrations.map((p: { pid: number }) => p.pid).sort()).toEqual([second.pid, standby.pid].sort());
      expect(
        registrations.every(
          (p: { name: string; pm2_env: { status: string; pm_exec_path: string; args: string[] } }) =>
            p.name === "ravi" &&
            p.pm2_env.status === "online" &&
            p.pm2_env.pm_exec_path === bundlePath &&
            JSON.stringify(p.pm2_env.args) === JSON.stringify(["daemon", "run"]),
        ),
      ).toBe(true);
      expect(existsSync(join(stateDir, "ravi.db"))).toBe(false);
      expect(existsSync(join(pm2Home, "pm2.pid"))).toBe(false);
    } finally {
      cleanup();
    }
  },
  45_000,
);

it.skipIf(!isolatedPm2Executable)(
  "recreates a daemon registration written by an earlier release instead of restarting it (real PM2)",
  async () => {
    const pm2 = isolatedPm2Executable!;
    // The global install path of a bun-installed package: every file under it has "bun" in its path.
    // No spaces or quotes here: PM2 rewrites such absolute script paths into a bash command, and the
    // registrations earlier releases wrote named the bundle by its absolute path.
    const fixtureRoot = mkdtempSync("/tmp/ravi-legacy-registration-");
    const packageRoot = join(fixtureRoot, ".bun", "install", "global", "node_modules", "ravi.bot");
    const bundleDir = join(packageRoot, "dist", "bundle");
    const bundlePath = join(bundleDir, "index.js");
    const fixtureHome = join(fixtureRoot, "account");
    const fixtureDatabase = join(fixtureHome, ".ravi", "ravi.db");
    mkdirSync(join(fixtureHome, ".ravi"), { recursive: true });
    const seed = new Database(fixtureDatabase);
    seed.exec("CREATE TABLE sentinel (value TEXT); INSERT INTO sentinel VALUES ('existing-installation')");
    seed.close();
    const report = join(fixtureRoot, "daemon.json");
    const { pm2Command, cleanup } = createIsolatedPm2(pm2);
    const jlist = () => parsePm2Processes(pm2Command(["jlist"]).stdout);
    for (const dir of ["", "db", "utils", "threads"]) mkdirSync(join(packageRoot, "dist", dir), { recursive: true });
    mkdirSync(bundleDir, { recursive: true });
    writeFileSync(join(packageRoot, "package.json"), JSON.stringify({ name: "ravi.bot", type: "module" }));
    copyFileSync(new URL("./pm2-output.ts", import.meta.url), join(packageRoot, "dist", "pm2-output.ts"));
    copyFileSync(new URL("./pm2-env-allowlist.ts", import.meta.url), join(packageRoot, "dist", "pm2-env-allowlist.ts"));
    copyFileSync(
      new URL("./utils/account-home.ts", import.meta.url),
      join(packageRoot, "dist", "utils", "account-home.ts"),
    );
    copyFileSync(
      new URL("./threads/schema-fence.ts", import.meta.url),
      join(packageRoot, "dist", "threads", "schema-fence.ts"),
    );
    copyFileSync(new URL("./db/schema-lock.ts", import.meta.url), join(packageRoot, "dist", "db", "schema-lock.ts"));
    copyFileSync(
      new URL("./db/state-boundary.ts", import.meta.url),
      join(packageRoot, "dist", "db", "state-boundary.ts"),
    );
    copyFileSync(new URL("./db/state-boundary.ts", import.meta.url), join(bundleDir, "state-boundary.ts"));
    writeFileSync(
      bundlePath,
      `import { writeFileSync } from "node:fs";
       import { openStateDatabase } from "./state-boundary.ts";
       try {
         const db = openStateDatabase(${JSON.stringify(fixtureDatabase)}, undefined, { homeDir: ${JSON.stringify(fixtureHome)} });
         const sentinel = db.query("SELECT value FROM sentinel").get();
         db.close();
         writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, argv: process.argv, sentinel }));
       } catch (error) {
         writeFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, argv: process.argv, refused: error.code }));
       }
       setInterval(() => {}, 1000);`,
    );
    // The launcher releases before the /bin/sh registration wrote next to the bundle.
    const legacyLauncher = join(bundleDir, "ravi-pm2-stdin");
    writeFileSync(legacyLauncher, '#!/bin/sh\nexec "$@" < /dev/null\n', { mode: 0o755 });
    const awaitReport = async (previousPid?: number) => {
      for (let attempt = 0; attempt < 200; attempt++) {
        if (existsSync(report)) {
          const seen = JSON.parse(readFileSync(report, "utf8"));
          if (seen.pid !== previousPid) return seen;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error(`no report from the fixture daemon: ${JSON.stringify(jlist())}`);
    };
    // An operator's own app in a namespace called "ravi": `pm2 delete ravi` by name would take it too.
    const operatorApp = join(fixtureRoot, "operator-app.js");
    writeFileSync(operatorApp, "setInterval(() => {}, 1000);\n");
    try {
      expect(
        pm2Command(["start", operatorApp, "--name", "api", "--namespace", "ravi", "--interpreter", process.execPath])
          .status,
      ).toBe(0);
      // The registration an earlier release wrote: its wrapper as the interpreter, Bun as the argument.
      const legacy = pm2Command([
        "start",
        bundlePath,
        "--name",
        "ravi",
        "--interpreter",
        legacyLauncher,
        "--interpreter-args",
        process.execPath,
        "--",
        "daemon",
        "run",
      ]);
      expect(legacy.status).toBe(0);
      // As the earlier release left it: saved, so a resurrect (reboot) brings it back.
      expect(pm2Command(["save", "--force"]).status).toBe(0);
      const refused = await awaitReport();
      // PM2 saw "bun" in the interpreter path and ran its own Bun container: the bundle is no longer the entry.
      expect(refused.refused).toBe("REAL_STATE_ACCESS_REFUSED");
      expect(refused.argv[1]).not.toBe(realpathSync(bundlePath));
      const stale = jlist().find((entry) => entry.name === "ravi")!;
      expect(stale).toMatchObject({
        name: "ravi",
        execPath: bundlePath,
        interpreter: legacyLauncher,
        args: ["daemon", "run"],
      });
      expect(daemonRegistrationNeedsRecreate(stale)).toBe(true);

      // Starting over it keeps the old interpreter: that is why the registration is removed first.
      const startArgs = buildDaemonPm2StartArgs({ bundlePath });
      pm2Command(startArgs, { RAVI_PM2_EXECUTABLE: process.execPath });
      expect(jlist().find((entry) => entry.name === "ravi")?.interpreter).toBe(legacyLauncher);
      // PM2 adds the new registration beside the stale one (another script path), a second "ravi". Two entries
      // are what a supervised restart in flight looks like, so the removal leaves both alone.
      const beside = jlist().filter((entry) => entry.name === "ravi");
      expect(beside.map((entry) => entry.interpreter).sort()).toEqual(["/bin/sh", legacyLauncher].sort());
      expect(
        removeStaleDaemonRegistration({
          list: jlist,
          remove: () => {
            throw new Error("must not remove beside an official entry");
          },
        }),
      ).toEqual({ replaced: false, failed: false });
      for (const entry of beside.filter((candidate) => candidate.interpreter === "/bin/sh"))
        expect(pm2Command(["delete", String(entry.pm_id)]).status).toBe(0);

      const backups: unknown[] = [];
      const outcome = removeStaleDaemonRegistration({
        list: jlist,
        remove: (pmId) => pm2Command(["delete", String(pmId)]).status ?? 1,
        backup: (entry) => {
          backups.push(entry);
          return "backup";
        },
      });
      expect(outcome).toMatchObject({ replaced: true, failed: false, interpreter: legacyLauncher, backup: "backup" });
      expect(backups).toHaveLength(1);
      expect(Object.keys(backups[0] as object)).not.toContain("env");
      expect(jlist().filter((entry) => entry.name === "ravi")).toEqual([]);
      // Removed by its pm_id: the operator's app in the "ravi" namespace is still there.
      expect(jlist().find((entry) => entry.name === "api")).toMatchObject({ namespace: "ravi", status: "online" });

      rmSync(report, { force: true });
      expect(pm2Command(startArgs, { ...clearedPm2ContextEnv(), RAVI_PM2_EXECUTABLE: process.execPath }).status).toBe(
        0,
      );
      const adopted = await awaitReport(refused.pid);
      expect(adopted).toMatchObject({
        argv: [realpathSync(process.execPath), realpathSync(bundlePath), "daemon", "run"],
        sentinel: { value: "existing-installation" },
      });
      const current = jlist().find((entry) => entry.name === "ravi")!;
      expect(current.interpreter).toBe("/bin/sh");
      expect(daemonRegistrationNeedsRecreate(current)).toBe(false);
      // Saved as `daemon start` does: a resurrect (reboot) brings back the official registration, not the old one.
      expect(pm2Command(["save", "--force"]).status).toBe(0);
      expect(pm2Command(["kill"]).status).toBe(0);
      expect(
        pm2Command(["resurrect"], { ...clearedPm2ContextEnv(), RAVI_PM2_EXECUTABLE: process.execPath }).status,
      ).toBe(0);
      expect(jlist().find((entry) => entry.name === "ravi")?.interpreter).toBe("/bin/sh");
      expect(jlist().find((entry) => entry.name === "api")).toMatchObject({ namespace: "ravi" });
      // Idempotent: the official registration is left alone.
      expect(removeStaleDaemonRegistration({ list: jlist, remove: () => 1 })).toEqual({
        replaced: false,
        failed: false,
      });
    } finally {
      cleanup();
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  },
  60_000,
);

it.skipIf(!isolatedPm2Executable)(
  "daemon start over a pre-fence state removes nothing while an earlier release's daemon and runner run (real PM2)",
  () => {
    const pm2 = isolatedPm2Executable!;
    const root = mkdtempSync("/tmp/ravi-prefence-start-");
    const packageRoot = join(root, ".bun", "install", "global", "node_modules", "ravi.bot");
    const bundleDir = join(packageRoot, "dist", "bundle");
    const bundlePath = join(bundleDir, "index.js");
    const runner = join(root, "runner.js");
    const stateDir = join(root, "state");
    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(bundlePath, "setInterval(() => {}, 1000);\n");
    writeFileSync(runner, "setInterval(() => {}, 1000);\n");
    const legacyLauncher = join(bundleDir, "ravi-pm2-stdin");
    writeFileSync(legacyLauncher, '#!/bin/sh\nexec "$@" < /dev/null\n', { mode: 0o755 });
    // A database an earlier release wrote, before the thread fence.
    const legacy = new Database(join(stateDir, "ravi.db"));
    legacy.run("create table sessions (name text)");
    legacy.close();
    const { pm2Home, pm2Command, cleanup } = createIsolatedPm2(pm2);
    const online = () =>
      parsePm2Processes(pm2Command(["jlist"]).stdout)
        .filter((entry) => entry.status === "online")
        .map((entry) => ({ name: entry.name, pid: entry.pid, interpreter: entry.interpreter }));
    try {
      expect(
        pm2Command([
          "start",
          bundlePath,
          "--name",
          "ravi",
          "--interpreter",
          legacyLauncher,
          "--interpreter-args",
          process.execPath,
          "--",
          "daemon",
          "run",
        ]).status,
      ).toBe(0);
      expect(pm2Command(["start", runner, "--name", "ravi-channels", "--interpreter", process.execPath]).status).toBe(
        0,
      );
      const before = online();
      expect(before.map((entry) => entry.name).sort()).toEqual(["ravi", "ravi-channels"]);

      const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "start", "--json"], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: `${join(pm2, "..")}:${process.env.PATH ?? ""}`,
          HOME: join(root, "home"),
          PM2_HOME: pm2Home,
          RAVI_STATE_DIR: stateDir,
          RAVI_BUNDLE: bundlePath,
          RAVI_DAEMON_CWD: packageRoot,
          RAVI_CREDENTIALS_PATH: join(root, "missing-credentials.json"),
          RAVI_SUPPRESS_AUDIT_EVENTS: "1",
        },
      });
      // Refused before anything changed: the earlier release's daemon and runner run as they did.
      expect(result.status).not.toBe(0);
      expect(`${result.stdout}${result.stderr}`).toContain("ravi daemon restart -m");
      expect(online()).toEqual(before);
      expect(existsSync(join(stateDir, "pm2-registration-backups"))).toBe(false);
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

it.skipIf(!isolatedPm2Executable)(
  "never removes an operator process named or namespaced as the stale registration's id (real PM2)",
  () => {
    const pm2 = isolatedPm2Executable!;
    const root = mkdtempSync("/tmp/ravi-pm2-id-collision-");
    const idle = join(root, "idle.js");
    writeFileSync(idle, "setInterval(() => {}, 1000);\n");
    const legacyLauncher = join(root, ".bun", "ravi-pm2-stdin");
    mkdirSync(join(legacyLauncher, ".."), { recursive: true });
    writeFileSync(legacyLauncher, '#!/bin/sh\nexec "$@" < /dev/null\n', { mode: 0o755 });
    const { pm2Command, cleanup } = createIsolatedPm2(pm2);
    const jlist = () => parsePm2Processes(pm2Command(["jlist"]).stdout);
    try {
      // The earlier release's daemon gets id 0; then an operator app named "0" and one in a namespace named "0".
      const legacyStart = ["start", idle, "--name", "ravi", "--interpreter", legacyLauncher];
      expect(pm2Command([...legacyStart, "--interpreter-args", process.execPath]).status).toBe(0);
      const stale = jlist().find((entry) => entry.name === "ravi")!;
      expect(stale.pm_id).toBe(0);
      for (const args of [
        ["--name", String(stale.pm_id)],
        ["--name", "billing", "--namespace", String(stale.pm_id)],
      ]) {
        expect(pm2Command(["start", idle, ...args, "--interpreter", process.execPath]).status).toBe(0);
        const before = jlist().map((entry) => `${entry.name}:${entry.pm_id}`);
        const outcome = removeStaleDaemonRegistration({
          list: jlist,
          remove: (pmId) => pm2Command(["delete", String(pmId)]).status ?? 1,
        });
        // `pm2 delete 0` would resolve the operator's app first: refused before anything is removed.
        expect(outcome).toMatchObject({ replaced: false, failed: true, cause: "changed" });
        expect(jlist().map((entry) => `${entry.name}:${entry.pm_id}`)).toEqual(before);
        expect(pm2Command(["delete", args[1]!]).status).toBe(0);
      }
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  },
  90_000,
);

it.skipIf(!isolatedPm2Executable)(
  "daemon start replaces a crash-looping registration of an earlier release with /bin/sh (real PM2)",
  async () => {
    const pm2 = isolatedPm2Executable!;
    const root = mkdtempSync("/tmp/ravi-crash-loop-");
    const packageRoot = join(root, ".bun", "install", "global", "node_modules", "ravi.bot");
    const bundleDir = join(packageRoot, "dist", "bundle");
    const bundlePath = join(bundleDir, "index.js");
    const crashing = join(root, "refused-daemon.js");
    const operatorApp = join(root, "operator-app.js");
    const stateDir = join(root, "state");
    mkdirSync(bundleDir, { recursive: true });
    seedPreparedThreadState(stateDir);
    writeFileSync(bundlePath, "setInterval(() => {}, 1000);\n");
    writeFileSync(operatorApp, "setInterval(() => {}, 1000);\n");
    // As the state boundary does to the old registration: refuse and exit, so PM2 restarts it with a new pid.
    writeFileSync(crashing, "setTimeout(() => process.exit(1), 300);\n");
    const legacyLauncher = join(bundleDir, "ravi-pm2-stdin");
    writeFileSync(legacyLauncher, '#!/bin/sh\nexec "$@" < /dev/null\n', { mode: 0o755 });
    const { pm2Home, pm2Command, cleanup } = createIsolatedPm2(pm2);
    const jlist = () => parsePm2Processes(pm2Command(["jlist"]).stdout);
    try {
      expect(
        pm2Command(["start", operatorApp, "--name", "api", "--namespace", "ravi", "--interpreter", process.execPath])
          .status,
      ).toBe(0);
      expect(
        pm2Command([
          "start",
          crashing,
          "--name",
          "ravi",
          "--interpreter",
          legacyLauncher,
          "--interpreter-args",
          process.execPath,
          "--max-restarts",
          "1000",
        ]).status,
      ).toBe(0);
      // Restarting: more than one pid seen before the command runs.
      const pids = new Set<number>();
      for (let attempt = 0; attempt < 100 && pids.size < 3; attempt++) {
        const ravi = jlist().find((entry) => entry.name === "ravi");
        if (ravi?.pid) pids.add(ravi.pid);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(pids.size).toBeGreaterThanOrEqual(3);

      const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "start", "--json"], {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 60_000,
        env: {
          PATH: `${join(pm2, "..")}:${process.env.PATH ?? ""}`,
          HOME: join(root, "home"),
          PM2_HOME: pm2Home,
          RAVI_STATE_DIR: stateDir,
          RAVI_BUNDLE: bundlePath,
          RAVI_DAEMON_CWD: packageRoot,
          RAVI_CREDENTIALS_PATH: join(root, "missing-credentials.json"),
          RAVI_SUPPRESS_AUDIT_EVENTS: "1",
        },
      });
      expect({ status: result.status, out: `${result.stdout}${result.stderr}`.slice(-600) }).toMatchObject({
        status: 0,
      });
      const ravi = jlist().filter((entry) => entry.name === "ravi");
      expect(ravi.map((entry) => entry.interpreter)).toEqual(["/bin/sh"]);
      expect(jlist().find((entry) => entry.name === "api")).toMatchObject({ namespace: "ravi", status: "online" });
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true });
    }
  },
  120_000,
);
