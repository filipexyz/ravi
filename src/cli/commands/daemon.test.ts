import { FAKE_PM2_ENV_PRELUDE, shellQuote, writeFakePm2Env } from "../../test/fake-pm2-env.js";
import { seedPreparedThreadState, preparedThreadStateTables } from "../../test/prepared-thread-state.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  cleanupIsolatedRaviState,
  createIsolatedRaviState,
  withoutRaviRuntimeContextEnv,
} from "../../test/ravi-state.js";
import { ContractError } from "../agent-contract.js";
import { runWithContext } from "../context.js";
import {
  DaemonCommands,
  daemonRegistrationOnTarget,
  findSourceProjectRoot,
  isInsideDaemonProcessTree,
  resolveDaemonRuntimeTarget,
} from "./daemon.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writePackageRoot(root: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "ravi.bot" }), "utf8");
}

function clearDaemonRuntimeEnv(): void {
  delete process.env.RAVI_REPO;
  delete process.env.RAVI_BUNDLE;
  delete process.env.RAVI_DAEMON_CWD;
}

function withFakePm2Env(binDir: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  writeFakePm2Env(binDir, env);
  return env;
}

function statefulFakePm2Script(): string {
  return [
    "#!/bin/sh",
    FAKE_PM2_ENV_PRELUDE,
    'printf "%s\\n" "$*" >> "$DAEMON_TEST_PM2_LOG"',
    'if [ "$1" = "start" ]; then date +%s000 > "$DAEMON_TEST_STARTED"; fi',
    'if [ "$1" = "start" ]; then printf "%s\\n" "$NODE_EXTRA_CA_CERTS" >> "$DAEMON_TEST_PM2_LOG.start-ca"; fi',
    // The PATH each `pm2 start` was given: what the new process will run with.
    'if [ "$1" = "start" ]; then printf "%s\\n" "$PATH" >> "$DAEMON_TEST_PM2_LOG.start-path"; fi',
    'if [ "$1" = "delete" ]; then printf "%s\\n" "$2" >> "$DAEMON_TEST_DELETED"; fi',
    'if [ "$1" = "jlist" ]; then',
    "  started=0",
    '  [ -f "$DAEMON_TEST_STARTED" ] && started=1',
    "  started_at=1",
    '  [ "$started" = "1" ] && started_at=$(cat "$DAEMON_TEST_STARTED")',
    "  deleted=0",
    '  if [ -f "$DAEMON_TEST_DELETED" ] && grep -qx "4" "$DAEMON_TEST_DELETED"; then deleted=1; fi',
    '  predpath=""; if [ -n "$DAEMON_TEST_PRED_PATH" ]; then predpath=",\\"PATH\\":\\"$DAEMON_TEST_PRED_PATH\\""; fi',
    '  pred="{\\"name\\":\\"ravi\\",\\"pm_id\\":4,\\"pid\\":999999,\\"pm2_env\\":{\\"status\\":\\"online\\"$predpath},\\"monit\\":{\\"cpu\\":0,\\"memory\\":0}}"',
    `  succ="{\\"name\\":\\"ravi\\",\\"pm_id\\":5,\\"pid\\":\${DAEMON_TEST_LIVE_PID},\\"pm2_env\\":{\\"status\\":\\"online\\",\\"pm_uptime\\":\${started_at}},\\"monit\\":{\\"cpu\\":0,\\"memory\\":0}}"`,
    '  if [ "$started" = "1" ]; then',
    '    phase="ready"',
    '    [ "$DAEMON_TEST_PM2_MODE" = "replace" ] && [ "$deleted" = "0" ] && phase="waiting"',
    '    mkdir -p "$RAVI_STATE_DIR/runtime-processes"',
    `    printf '{"protocol":1,"pid":%s,"phase":"%s","observedAt":%s}' "$DAEMON_TEST_LIVE_PID" "$phase" "$started_at" > "$RAVI_STATE_DIR/runtime-processes/schema-owner-$DAEMON_TEST_LIVE_PID.json"`,
    "  fi",
    '  case "$DAEMON_TEST_PM2_MODE" in',
    "    replace)",
    '      if [ "$deleted" = "1" ]; then printf "[%s]\\n" "$succ"',
    '      elif [ "$started" = "1" ]; then printf "[%s,%s]\\n" "$pred" "$succ"',
    '      else printf "[%s]\\n" "$pred"; fi',
    "      ;;",
    "    upgrade)",
    // An upgrade from a pre-fence daemon: the predecessor stays listed until `pm2 delete ravi`, then nothing, then the successor.
    '      if [ "$started" = "1" ]; then printf "[%s]\\n" "$succ"',
    '      elif [ -f "$DAEMON_TEST_DELETED" ] && grep -qx "ravi" "$DAEMON_TEST_DELETED"; then printf "[]\\n"',
    '      else printf "[%s]\\n" "$pred"; fi',
    "      ;;",
    "    stuck)",
    '      printf "[%s]\\n" "$pred"',
    "      ;;",
    "    *)",
    '      if [ "$started" = "1" ]; then printf "[%s]\\n" "$succ"; else printf "[]\\n"; fi',
    "      ;;",
    "  esac",
    "fi",
    "exit 0",
  ].join("\n");
}

/** `seed: false` leaves the state directory absent, as on a machine that never ran a daemon. */
function restartCliEnv(
  tempRoot: string,
  pm2LogPath: string,
  extra: Record<string, string> = {},
  options: { seed?: boolean } = {},
): NodeJS.ProcessEnv {
  if (options.seed !== false) seedPreparedThreadState(join(tempRoot, "state"));
  const env = {
    ...withoutRaviRuntimeContextEnv(process.env),
    HOME: join(tempRoot, "home"),
    PATH: `${join(tempRoot, "bin")}${delimiter}${process.env.PATH ?? ""}`,
    RAVI_STATE_DIR: join(tempRoot, "state"),
    RAVI_CREDENTIALS_PATH: join(tempRoot, "missing-credentials.json"),
    RAVI_BUNDLE: join(tempRoot, "runtime", "index.js"),
    RAVI_DAEMON_CWD: tempRoot,
    RAVI_SUPPRESS_AUDIT_EVENTS: "1",
    DAEMON_TEST_PM2_LOG: pm2LogPath,
    DAEMON_TEST_STARTED: join(tempRoot, "started"),
    DAEMON_TEST_DELETED: join(tempRoot, "deleted"),
    DAEMON_TEST_LIVE_PID: String(process.pid),
    DAEMON_TEST_CHILD_MARKER: join(tempRoot, "handoff-child.log"),
    ...extra,
  };
  mkdirSync(join(tempRoot, "bin"), { recursive: true });
  writeFakePm2Env(join(tempRoot, "bin"), env);
  return env;
}

beforeEach(clearDaemonRuntimeEnv);
afterEach(clearDaemonRuntimeEnv);

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("daemon runtime target", () => {
  it("builds a CLI bundle that PM2 can synchronously require under Bun", () => {
    const tempRoot = makeTempDir("ravi-daemon-pm2-bootstrap-");
    const bundleDir = join(tempRoot, "dist", "bundle");
    const bundlePath = join(bundleDir, "index.js");
    const wrapperPath = join(tempRoot, "pm2-require-wrapper.cjs");
    const fakeBinDir = join(tempRoot, "bin");
    const fakePm2Path = join(fakeBinDir, "pm2");

    mkdirSync(bundleDir, { recursive: true });
    mkdirSync(fakeBinDir, { recursive: true });
    writeFileSync(join(tempRoot, "package.json"), JSON.stringify({ name: "ravi.bot", version: "test" }), "utf8");
    symlinkSync(join(process.cwd(), "node_modules"), join(tempRoot, "node_modules"), "dir");
    writeFileSync(
      wrapperPath,
      [
        'const Module = require("node:module");',
        "const originalRequire = Module.prototype.require;",
        "Module.prototype.require = function patchedRequire() {",
        "  return originalRequire.apply(this, arguments);",
        "};",
        "require(process.env.RAVI_TEST_BUNDLE);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(fakePm2Path, '#!/bin/sh\n[ "$1" = "jlist" ] && printf "[]"\nexit 0\n', "utf8");
    chmodSync(fakePm2Path, 0o755);

    const build = spawnSync(
      "bun",
      [
        "build",
        "src/cli/index.ts",
        "--outdir",
        bundleDir,
        "--target",
        "bun",
        "--minify",
        "--external",
        "ink",
        "--external",
        "react",
        "--external",
        "@anthropic-ai/*",
        "--external",
        "openai",
        "--external",
        "@google/*",
        "--external",
        "nats",
        "--external",
        "@elevenlabs/*",
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
      },
    );
    expect(build.status).toBe(0);
    expect(build.stderr).not.toContain("error:");

    const result = spawnSync("bun", [wrapperPath, "daemon", "status"], {
      cwd: tempRoot,
      encoding: "utf8",
      env: {
        ...withoutRaviRuntimeContextEnv(process.env),
        PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
        RAVI_STATE_DIR: join(tempRoot, "state"),
        RAVI_TEST_BUNDLE: bundlePath,
      },
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Ravi Daemon Status");
    expect(result.stderr).not.toContain("require() async module");
  }, 20_000);

  it("restarts the installed runtime from any operator cwd without requiring a source project root", () => {
    const tempRoot = makeTempDir("ravi-daemon-runtime-");
    const bundlePath = join(tempRoot, "install", "global", "node_modules", "ravi.bot", "dist", "bundle", "index.js");
    const operatorHome = join(tempRoot, "home", "ravi");

    mkdirSync(join(bundlePath, ".."), { recursive: true });
    mkdirSync(operatorHome, { recursive: true });
    writeFileSync(bundlePath, "", "utf8");

    expect(
      resolveDaemonRuntimeTarget({
        cwd: operatorHome,
        argvEntry: bundlePath,
        daemonCwd: operatorHome,
      }),
    ).toEqual({
      bundlePath: realpathSync(bundlePath),
      cwd: operatorHome,
    });
  });

  it("infers daemon cwd from the bundle project root when no explicit cwd is configured", () => {
    const tempRoot = makeTempDir("ravi-daemon-bundle-root-");
    const sourceRoot = join(tempRoot, "source");
    const bundlePath = join(sourceRoot, "dist", "bundle", "index.js");
    const operatorHome = join(tempRoot, "home", "ravi");

    writePackageRoot(sourceRoot);
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    mkdirSync(operatorHome, { recursive: true });
    writeFileSync(bundlePath, "", "utf8");

    expect(
      resolveDaemonRuntimeTarget({
        cwd: operatorHome,
        argvEntry: bundlePath,
      }),
    ).toEqual({
      bundlePath: realpathSync(bundlePath),
      cwd: realpathSync(sourceRoot),
    });
  });

  it("uses a source project root only for build/dev flows", () => {
    const tempRoot = makeTempDir("ravi-daemon-source-root-");
    const sourceRoot = join(tempRoot, "source");
    const operatorHome = join(tempRoot, "home", "ravi");

    writePackageRoot(sourceRoot);
    mkdirSync(operatorHome, { recursive: true });

    expect(findSourceProjectRoot({ configuredPath: null, cwd: operatorHome })).toBeNull();
    expect(
      resolveDaemonRuntimeTarget({
        build: true,
        configuredPath: sourceRoot,
        cwd: operatorHome,
      }),
    ).toEqual({
      bundlePath: join(realpathSync(sourceRoot), "dist", "bundle", "index.js"),
      cwd: realpathSync(sourceRoot),
      sourceProjectRoot: realpathSync(sourceRoot),
    });
  });

  it("executes a direct CLI restart once instead of handing off recursively", async () => {
    const tempRoot = makeTempDir("ravi-daemon-restart-once-");
    const fakeBinDir = join(tempRoot, "bin");
    const fakePm2Path = join(fakeBinDir, "pm2");
    const fakeBundlePath = join(tempRoot, "runtime", "dist", "bundle", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    const childMarkerPath = join(tempRoot, "handoff-child.log");

    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(fakeBundlePath, ".."), { recursive: true });
    writeFileSync(fakePm2Path, statefulFakePm2Script(), "utf8");
    chmodSync(fakePm2Path, 0o755);
    writeFileSync(
      fakeBundlePath,
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(process.env.DAEMON_TEST_CHILD_MARKER, process.argv.slice(2).join(" "));',
      ].join("\n"),
      "utf8",
    );

    seedPreparedThreadState(join(tempRoot, "state"));
    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "restart", "-m", "restart once", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: withFakePm2Env(fakeBinDir, {
        ...withoutRaviRuntimeContextEnv(process.env),
        HOME: join(tempRoot, "home"),
        PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}`,
        RAVI_STATE_DIR: join(tempRoot, "state"),
        RAVI_CREDENTIALS_PATH: join(tempRoot, "missing-credentials.json"),
        RAVI_BUNDLE: fakeBundlePath,
        RAVI_DAEMON_CWD: tempRoot,
        RAVI_SUPPRESS_AUDIT_EVENTS: "1",
        DAEMON_TEST_PM2_LOG: pm2LogPath,
        DAEMON_TEST_PM2_MODE: "fresh",
        DAEMON_TEST_STARTED: join(tempRoot, "started"),
        DAEMON_TEST_DELETED: join(tempRoot, "deleted"),
        DAEMON_TEST_LIVE_PID: String(process.pid),
        DAEMON_TEST_CHILD_MARKER: childMarkerPath,
      }),
    });

    await new Promise((resolve) => setTimeout(resolve, 250));

    expect(result.status).toBe(0);
    expect(preparedThreadStateTables(join(tempRoot, "state"))).toEqual([
      "thread_schema_fence",
      "thread_schema_write_lease",
    ]);
    expect(result.stdout).not.toContain('"mode": "handoff"');
    const pm2Log = readFileSync(pm2LogPath, "utf8");
    expect(pm2Log).toContain(`start dist/bundle/index.js --cwd ${realpathSync(join(tempRoot, "runtime"))}`);
    expect(pm2Log).toContain("--interpreter /bin/sh");
    expect(pm2Log).toContain('exec "$RAVI_PM2_EXECUTABLE" "$0" "$@" < /dev/null');
    expect(pm2Log).toContain("daemon run");
    expect(pm2Log).toContain("save --force");
    expect(existsSync(childMarkerPath)).toBe(false);
    expect(readFileSync(join(tempRoot, "state", "logs", "daemon-restart.log"), "utf8")).toContain("outcome=started");
  }, 20_000);

  it("cuts over by pm id when a handoff worker still has runtime session env", () => {
    const tempRoot = makeTempDir("ravi-daemon-restart-cutover-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), statefulFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");

    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "restart", "-m", "cut over", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: restartCliEnv(tempRoot, pm2LogPath, {
        DAEMON_TEST_PM2_MODE: "replace",
        RAVI_DAEMON_RESTART_HANDOFF: "1",
        RAVI_DAEMON_RESTART_HANDOFF_WORKER: "1",
        RAVI_SESSION_NAME: "main",
        RAVI_DAEMON_RESTART_POLL_MS: "20",
      }),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain('"mode": "handoff"');
    expect(result.stdout).toContain('"code": "restarted"');
    expect(result.stdout).toContain('"successorPmId": 5');
    const lines = readFileSync(pm2LogPath, "utf8").split("\n").filter(Boolean);
    const startAt = lines.findIndex((line) => line.startsWith("start "));
    const deleteAt = lines.findIndex((line) => line.startsWith("delete "));
    expect(startAt).toBeGreaterThanOrEqual(0);
    expect(lines[startAt]).toContain("--force");
    expect(deleteAt).toBeGreaterThan(startAt);
    expect(lines.some((line) => line.startsWith("delete 4"))).toBe(true);
    expect(lines.some((line) => line.startsWith("delete 5"))).toBe(false);
    expect(lines.some((line) => line === "delete ravi")).toBe(false);
    expect(lines.filter((line) => line.startsWith("save --force")).length).toBe(2);
  }, 20_000);

  it("starts the standby with the PATH of the daemon it will replace, after the caller's", () => {
    // A restart over SSH: the caller has no login-shell directories, the running daemon was started with them.
    const tempRoot = makeTempDir("ravi-daemon-restart-path-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), statefulFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");

    const env = restartCliEnv(tempRoot, pm2LogPath, {
      DAEMON_TEST_PM2_MODE: "replace",
      DAEMON_TEST_PRED_PATH: "/opt/login-only/bin:/usr/bin",
      RAVI_DAEMON_RESTART_HANDOFF: "1",
      RAVI_DAEMON_RESTART_HANDOFF_WORKER: "1",
      RAVI_SESSION_NAME: "main",
      RAVI_DAEMON_RESTART_POLL_MS: "20",
    });
    writeFileSync(join(tempRoot, "state", ".env"), "NODE_EXTRA_CA_CERTS=/installation.pem\n");
    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "restart", "-m", "keep the path", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(0);

    const started = readFileSync(`${pm2LogPath}.start-path`, "utf8").trim().split("\n");
    expect(started).toHaveLength(1);
    const entries = started[0]!.split(delimiter);
    expect(readFileSync(`${pm2LogPath}.start-ca`, "utf8").trim()).toBe("/installation.pem");
    expect(entries).toContain("/opt/login-only/bin");
    // Appended: the caller's own directories still come first.
    expect(entries.indexOf("/opt/login-only/bin")).toBeGreaterThan(entries.indexOf(fakeBinDir));
    expect(env.PATH?.split(delimiter)).not.toContain("/opt/login-only/bin");
  }, 20_000);

  it("starts the upgraded daemon with the PATH of the one it removed, read before the remove", () => {
    // adopt-on-start: a database written before the thread fence, so the daemon is stopped, removed and started anew.
    const tempRoot = makeTempDir("ravi-daemon-restart-adopt-path-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    mkdirSync(join(tempRoot, "state"), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), statefulFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");
    const legacy = new Database(join(tempRoot, "state", "ravi.db"));
    legacy.run("create table sessions (name text)");
    legacy.close();
    writeFileSync(join(tempRoot, "state", ".env"), "NODE_EXTRA_CA_CERTS=/installation.pem\n");

    const env = restartCliEnv(
      tempRoot,
      pm2LogPath,
      {
        DAEMON_TEST_PM2_MODE: "upgrade",
        DAEMON_TEST_PRED_PATH: "/opt/login-only/bin:/usr/bin",
        RAVI_DAEMON_RESTART_HANDOFF: "1",
        RAVI_DAEMON_RESTART_HANDOFF_WORKER: "1",
        RAVI_SESSION_NAME: "main",
        RAVI_DAEMON_RESTART_POLL_MS: "20",
        RAVI_DAEMON_RESTART_READY_TIMEOUT_MS: "4000",
      },
      { seed: false },
    );
    const result = spawnSync(
      "bun",
      ["src/cli/index.ts", "daemon", "restart", "-m", "adopt and keep the path", "--json"],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env,
      },
    );
    const lines = readFileSync(pm2LogPath, "utf8").split("\n").filter(Boolean);
    expect(lines.some((line) => line === "delete ravi")).toBe(true);
    expect(lines.findIndex((line) => line.startsWith("start "))).toBeGreaterThan(lines.indexOf("delete ravi"));

    const started = readFileSync(`${pm2LogPath}.start-path`, "utf8").trim().split("\n");
    expect(started).toHaveLength(1);
    expect(readFileSync(`${pm2LogPath}.start-ca`, "utf8").trim()).toBe("/installation.pem");
    expect(started[0]!.split(delimiter)).toContain("/opt/login-only/bin");
    // The registration the upgrade removed is kept like the one `daemon start` replaces.
    expect(readdirSync(join(tempRoot, "state", "pm2-registration-backups"))).toHaveLength(1);
    // The fake daemon never adopts the database, so the restart ends THREAD_FENCE_UPGRADE_TIMEOUT; what is proven
    // here is that the adopt-on-start branch ran and its start carried the removed daemon's PATH.
    expect(result.stdout).toContain('"mode": "upgrade"');
  }, 30_000);

  it("refuses to stop the running daemon when no successor stays supervised", () => {
    const tempRoot = makeTempDir("ravi-daemon-restart-abort-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), statefulFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");

    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "restart", "-m", "no successor", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: restartCliEnv(tempRoot, pm2LogPath, {
        DAEMON_TEST_PM2_MODE: "stuck",
        RAVI_DAEMON_RESTART_HANDOFF: "1",
        RAVI_DAEMON_RESTART_HANDOFF_WORKER: "1",
        RAVI_SESSION_NAME: "main",
        RAVI_DAEMON_RESTART_READY_TIMEOUT_MS: "200",
        RAVI_DAEMON_RESTART_POLL_MS: "40",
      }),
    });

    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.status).not.toBe(0);
    expect(output).toContain("no supervised successor stayed online");
    expect(output).toContain("running daemon was not stopped");
    const lines = readFileSync(pm2LogPath, "utf8").split("\n").filter(Boolean);
    expect(lines.some((line) => line.startsWith("start "))).toBe(true);
    expect(lines.some((line) => line.startsWith("delete"))).toBe(false);
    expect(readFileSync(join(tempRoot, "state", "logs", "daemon-restart.log"), "utf8")).toContain(
      "outcome=successor_not_supervised",
    );
  }, 20_000);

  it("hands the restart off without stopping when the caller is a runtime session", () => {
    const tempRoot = makeTempDir("ravi-daemon-restart-handoff-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    const childMarkerPath = join(tempRoot, "handoff-child.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), statefulFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(
      bundlePath,
      [
        'import { appendFileSync } from "node:fs";',
        'appendFileSync(process.env.DAEMON_TEST_CHILD_MARKER, process.argv.slice(2).join(" "));',
      ].join("\n"),
      "utf8",
    );

    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "restart", "-m", "hand off", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      env: restartCliEnv(tempRoot, pm2LogPath, {
        DAEMON_TEST_PM2_MODE: "replace",
        RAVI_SESSION_NAME: "main",
        RAVI_BUNDLE: bundlePath,
        DAEMON_TEST_CHILD_MARKER: childMarkerPath,
      }),
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"mode": "handoff"');
    expect(result.stdout).toContain('"supervision": "pending"');
    expect(result.stdout).toContain('"predecessorStopped": false');
    const pm2Log = existsSync(pm2LogPath) ? readFileSync(pm2LogPath, "utf8") : "";
    expect(pm2Log).not.toContain("start ");
    expect(pm2Log).not.toContain("delete");
    expect(readFileSync(join(tempRoot, "state", "logs", "daemon-restart.log"), "utf8")).toContain("handoff accepted");
  }, 20_000);
});

describe("DaemonCommands --json", () => {
  it("uses the daemon's PM2 cwd for relative state and the same CA with or without JSON", () => {
    const root = realpathSync(makeTempDir("ravi-daemon-ca-cwd-"));
    const caller = join(root, "caller");
    const install = join(root, "install");
    const state = join(install, "state");
    const bundle = join(install, "dist", "bundle", "index.js");
    const log = join(root, "pm2.log");
    const cli = join(process.cwd(), "src/cli/index.ts");
    mkdirSync(join(bundle, ".."), { recursive: true });
    writeFileSync(bundle, "export {};\n");
    mkdirSync(caller);
    // Bun needs the project decorator settings to register commands when running the source CLI outside the repo.
    symlinkSync(join(process.cwd(), "tsconfig.json"), join(caller, "tsconfig.json"));
    seedPreparedThreadState(state);
    const env = restartCliEnv(caller, log, { RAVI_BUNDLE: bundle, RAVI_DAEMON_CWD: caller });
    const fake = join(caller, "bin", "pm2");
    writeFileSync(
      fake,
      [
        "#!/bin/sh",
        FAKE_PM2_ENV_PRELUDE,
        'if [ "$1" = "start" ]; then',
        '  printf "%s\\n" "$RAVI_STATE_DIR" "$NODE_EXTRA_CA_CERTS" > "$DAEMON_TEST_PM2_LOG"',
        "fi",
        'printf "[]\\n"',
      ].join("\n"),
    );
    chmodSync(fake, 0o755);
    writeFileSync(join(caller, "state", ".env"), "NODE_EXTRA_CA_CERTS=/caller.pem\n");
    const file = join(state, ".env");
    writeFileSync(file, "NODE_EXTRA_CA_CERTS=/installation.pem\n");
    const start = (dir: string, json: boolean, ca: string) => {
      rmSync(log, { force: true });
      const result = spawnSync(process.execPath, [cli, "daemon", "start", ...(json ? ["--json"] : [])], {
        cwd: caller,
        env: { ...env, RAVI_STATE_DIR: dir },
        encoding: "utf8",
        timeout: 20_000,
      });
      expect(result.status).toBe(0);
      expect(readFileSync(log, "utf8")).toBe(`${state}\n${ca}\n`);
    };
    start(state, true, "/installation.pem");
    start("state", false, "/installation.pem");
    start("state", true, "/installation.pem");
    rmSync(file);
    start("state", false, "");

    // The restart worker must use the same state even when RAVI_DAEMON_CWD differs from PM2's --cwd.
    const handoff = spawnSync(process.execPath, [cli, "daemon", "restart", "-m", "CA rotation", "--json"], {
      cwd: caller,
      env: { ...env, RAVI_STATE_DIR: "state", RAVI_SESSION_NAME: "main" },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(handoff.status).toBe(0);
    expect(handoff.stdout).toContain('"mode": "handoff"');
    expect(readFileSync(join(state, "restart-reason.txt"), "utf8")).toContain("CA rotation");
    expect(existsSync(join(caller, "state", "restart-reason.txt"))).toBe(false);
  }, 90_000);

  it("starts a quiet daemon with Bun and without inherited session routing", () => {
    const tempRoot = makeTempDir("ravi-daemon-start-json-");
    const binDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "dist", "bundle", "index.js");
    const markerPath = join(tempRoot, "boot.json");
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(
      join(binDir, "pm2"),
      [
        "#!/bin/sh",
        FAKE_PM2_ENV_PRELUDE,
        'if [ "$1" = "start" ]; then',
        '  exec "$RAVI_PM2_EXECUTABLE" "$RAVI_BUNDLE" daemon run < /dev/null',
        "fi",
        'printf "[]\\n"',
      ].join("\n"),
    );
    chmodSync(join(binDir, "pm2"), 0o755);
    writeFileSync(
      bundlePath,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        "writeFileSync(process.env.DAEMON_TEST_BOOT, JSON.stringify({",
        "  executable: process.execPath, argv: process.argv.slice(2), stdin: readFileSync(0, 'utf8'),",
        "  context: process.env.RAVI_CONTEXT_KEY, session: process.env.RAVI_SESSION_KEY,",
        "  gateway: process.env.RAVI_GATEWAY_URL, callback: process.env.RAVI_SESSION_CALLBACK_URL,",
        "}));",
      ].join("\n"),
    );
    const result = spawnSync(
      process.execPath,
      [
        "-e",
        [
          'import { DaemonCommands } from "./src/cli/commands/daemon.ts";',
          'process.env.RAVI_CONTEXT_KEY = "stale-context";',
          'process.env.RAVI_SESSION_KEY = "stale-session";',
          'process.env.RAVI_GATEWAY_URL = "unix:///missing-stale-gateway";',
          'process.env.RAVI_SESSION_CALLBACK_URL = "https://invalid.example/callback";',
          "delete process.env.RAVI_PM2_EXECUTABLE;",
          "await new DaemonCommands().start(true);",
        ].join("\n"),
      ],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        timeout: 20_000,
        env: restartCliEnv(tempRoot, join(tempRoot, "pm2.log"), {
          RAVI_BUNDLE: bundlePath,
          DAEMON_TEST_BOOT: markerPath,
        }),
      },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: true, pm2Status: 0 });
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toEqual({
      executable: process.execPath,
      argv: ["daemon", "run"],
      stdin: "",
      context: "",
      session: "",
      gateway: "",
      callback: "",
    });
    expect(preparedThreadStateTables(join(tempRoot, "state"))).toEqual([
      "thread_schema_fence",
      "thread_schema_write_lease",
    ]);
  }, 25_000);

  it("prints structured daemon status without stdout fallback fields", () => {
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map((arg) => String(arg)).join(" "));
    };

    try {
      new DaemonCommands().status(true);
    } finally {
      console.log = originalLog;
    }

    expect(lines).toHaveLength(1);
    const payload = JSON.parse(lines[0] ?? "{}");
    expect(typeof payload.pm2Available).toBe("boolean");
    expect(payload.processName).toBe("ravi");
    expect(["aligned", "drifted", "unknown", "not_running"]).toContain(payload.runtime.alignment);
    expect(payload.ravi).toEqual(
      expect.objectContaining({
        name: "ravi",
        managed: expect.any(Boolean),
        running: expect.any(Boolean),
        status: expect.any(String),
      }),
    );
    expect(payload.stdout).toBeUndefined();
    expect(payload.stderr).toBeUndefined();
  });
});

/**
 * A fake PM2 for a first start. It lists the daemon only after `start`, and the toggles say how that
 * daemon behaves: `DAEMON_TEST_STATUS` is the status PM2 reports, and `DAEMON_TEST_RECEIPT=1` makes the
 * incarnation publish its `ready` phase receipt (what the real daemon writes right before `Daemon ready`)
 * from the `DAEMON_TEST_RECEIPT_AFTER`-th `jlist` after `start`, as a daemon that takes a few polls to boot.
 */
function firstStartFakePm2Script(): string {
  return [
    "#!/bin/sh",
    FAKE_PM2_ENV_PRELUDE,
    'printf "%s\\n" "$*" >> "$DAEMON_TEST_PM2_LOG"',
    'if [ "$1" = "start" ]; then date +%s000 > "$DAEMON_TEST_STARTED"; exit 0; fi',
    'if [ "$1" = "jlist" ]; then',
    '  if [ ! -f "$DAEMON_TEST_STARTED" ]; then printf "[]\\n"; exit 0; fi',
    '  started_at=$(cat "$DAEMON_TEST_STARTED")',
    '  polls=$(cat "$DAEMON_TEST_STARTED.polls" 2>/dev/null || echo 0)',
    "  polls=$((polls + 1))",
    '  echo "$polls" > "$DAEMON_TEST_STARTED.polls"',
    `  if [ "$DAEMON_TEST_RECEIPT" = "1" ] && [ "$polls" -ge "\${DAEMON_TEST_RECEIPT_AFTER:-1}" ]; then`,
    '    mkdir -p "$RAVI_STATE_DIR/runtime-processes"',
    `    printf '{"protocol":1,"pid":%s,"phase":"ready","observedAt":%s}' "$DAEMON_TEST_LIVE_PID" "$started_at" > "$RAVI_STATE_DIR/runtime-processes/schema-owner-$DAEMON_TEST_LIVE_PID.json"`,
    "  fi",
    `  printf '[{"name":"ravi","pm_id":0,"pid":%s,"pm2_env":{"status":"%s","pm_uptime":%s},"monit":{"cpu":0,"memory":0}}]\\n' "$DAEMON_TEST_LIVE_PID" "\${DAEMON_TEST_STATUS:-online}" "$started_at"`,
    "fi",
    "exit 0",
  ].join("\n");
}

function registrationFakePm2Script(): string {
  return [
    "#!/bin/sh",
    FAKE_PM2_ENV_PRELUDE,
    'printf "%s\\n" "$*" >> "$DAEMON_TEST_PM2_LOG"',
    'if [ "$1" = "delete" ]; then [ -z "$DAEMON_TEST_DELETE_STATUS" ] || exit "$DAEMON_TEST_DELETE_STATUS"; : > "$DAEMON_TEST_DELETED"; exit 0; fi',
    // The PATH PM2 hands the new registration (what it keeps from its predecessor).
    'if [ "$1" = "start" ]; then date +%s000 > "$DAEMON_TEST_STARTED"; printf "%s" "$PATH" > "$DAEMON_TEST_STARTED.path"; exit 0; fi',
    'if [ "$1" = "jlist" ]; then',
    '  [ -z "$DAEMON_TEST_JLIST_FAIL" ] || exit 1',
    '  if [ -f "$DAEMON_TEST_STARTED" ]; then interpreter="/bin/sh"',
    '  elif [ -f "$DAEMON_TEST_DELETED" ]; then printf "[]\\n"; exit 0',
    '  else interpreter="$DAEMON_TEST_INTERPRETER"; fi',
    `  printf '[{"name":"ravi","pm_id":4,"pid":%s,"pm2_env":{"status":"online","exec_interpreter":"%s","pm_exec_path":"%s","args":["daemon","run"],"PATH":"/opt/predecessor-tools/bin"},"monit":{"cpu":0,"memory":0}}]\\n' "$DAEMON_TEST_LIVE_PID" "$interpreter" "$RAVI_BUNDLE"`,
    "fi",
    "exit 0",
  ].join("\n");
}

describe("upgrade restart target of a daemon registration", () => {
  const root = mkdtempSync(join(tmpdir(), "ravi-daemon-on-target-"));
  tempDirs.push(root);
  const bundle = join(root, "dist", "bundle", "index.js");
  const other = join(root, "other", "index.js");
  const wrapper = join(root, ".bun", "dist", "bundle", "ravi-pm2-stdin");
  mkdirSync(join(bundle, ".."), { recursive: true });
  mkdirSync(join(other, ".."), { recursive: true });
  mkdirSync(join(wrapper, ".."), { recursive: true });
  for (const file of [bundle, other, wrapper]) writeFileSync(file, "");
  const entry = (execPath: string, interpreter: string | null) =>
    ({ name: "ravi", pm_id: 0, pid: 1, status: "online", cpu: 0, memory: 0, execPath, interpreter }) as const;

  it("starts the official registration of the target bundle as it is", () => {
    expect(daemonRegistrationOnTarget(entry(bundle, "/bin/sh"), bundle)).toBe(true);
  });

  it("recreates a registration of another bundle or written by an earlier release", () => {
    expect(daemonRegistrationOnTarget(entry(other, "/bin/sh"), bundle)).toBe(false);
    // The wrapper file still exists: only its interpreter tells it apart.
    expect(daemonRegistrationOnTarget(entry(bundle, wrapper), bundle)).toBe(false);
    expect(daemonRegistrationOnTarget(entry(bundle, join(root, "gone", "ravi-pm2-stdin")), bundle)).toBe(false);
  });
});

describe("DaemonCommands start over an earlier release's registration", () => {
  const legacy = "/opt/pkg/.bun/install/global/node_modules/ravi.bot/dist/bundle/ravi-pm2-stdin";
  // A pid outside this test's ancestry: the CLI is not inside that "daemon" tree.
  const OUTSIDE_PID = "999999";

  function startOver(
    interpreter: string,
    extra: Record<string, string> = {},
    options: { preFence?: boolean; orphanJournal?: boolean } = {},
  ) {
    const tempRoot = makeTempDir("ravi-daemon-legacy-registration-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), registrationFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");
    if (options.orphanJournal) {
      // A journal without its database: the start's own readiness check refuses (THREAD_FENCE_BOOTSTRAP_BLOCKED).
      mkdirSync(join(tempRoot, "state"), { recursive: true });
      writeFileSync(join(tempRoot, "state", "ravi.db-wal"), "");
    }
    if (options.preFence) {
      // A database an earlier release wrote, before the thread fence.
      mkdirSync(join(tempRoot, "state"), { recursive: true });
      const legacy = new Database(join(tempRoot, "state", "ravi.db"));
      legacy.run("create table sessions (name text)");
      legacy.close();
    }
    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "start", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 20_000,
      env: restartCliEnv(
        tempRoot,
        pm2LogPath,
        { DAEMON_TEST_INTERPRETER: interpreter, DAEMON_TEST_LIVE_PID: OUTSIDE_PID, ...extra },
        { seed: !options.preFence && !options.orphanJournal },
      ),
    });
    const pm2Lines = existsSync(pm2LogPath) ? readFileSync(pm2LogPath, "utf8").split("\n").filter(Boolean) : [];
    const backups = join(tempRoot, "state", "pm2-registration-backups");
    const startedPath = join(tempRoot, "started.path");
    const startPath = existsSync(startedPath) ? readFileSync(startedPath, "utf8") : null;
    return { result, pm2Lines, backups, startPath };
  }

  it("removes the wrapper registration (even online) by its id, starts the official one and saves the list", () => {
    const { result, pm2Lines, backups, startPath } = startOver(legacy);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: true, pm2Status: 0 });
    // By pm_id, never by name: `pm2 delete ravi` also removes duplicates and a namespace named ravi.
    const deleteAt = pm2Lines.indexOf("delete 4");
    const startAt = pm2Lines.findIndex((line) => line.startsWith("start ") && line.includes("--interpreter /bin/sh"));
    const saveAt = pm2Lines.indexOf("save --force");
    expect(deleteAt).toBeGreaterThanOrEqual(0);
    expect(pm2Lines).not.toContain("delete ravi");
    expect(startAt).toBeGreaterThan(deleteAt);
    // Saved after the start, or a resurrect (reboot) brings the earlier registration back.
    expect(saveAt).toBeGreaterThan(startAt);
    // The new registration keeps the PATH its predecessor ran with.
    expect(startPath?.split(delimiter)).toContain("/opt/predecessor-tools/bin");
    expect(result.stderr).toContain("versão anterior do Ravi");
    expect(result.stderr).toContain(legacy);
    // The copy keeps the identifying fields only, never PM2's environment, in a private file and folder.
    const [copy] = readdirSync(backups);
    const saved = JSON.parse(readFileSync(join(backups, copy!), "utf8"));
    expect(saved).toMatchObject({ name: "ravi", exec_interpreter: legacy, args: ["daemon", "run"] });
    expect(Object.keys(saved).sort()).toEqual(["args", "cwd", "exec_interpreter", "name", "pm_exec_path", "version"]);
    expect(statSync(backups).mode & 0o777).toBe(0o700);
    expect(statSync(join(backups, copy!)).mode & 0o777).toBe(0o600);
  }, 25_000);

  it("starts nothing when PM2 refuses the removal", () => {
    const { result, pm2Lines } = startOver(legacy, { DAEMON_TEST_DELETE_STATUS: "1" });
    expect(result.status).not.toBe(0);
    expect(pm2Lines).toContain("delete 4");
    expect(pm2Lines.some((line) => line.startsWith("start ") || line.startsWith("save"))).toBe(false);
    // The refusal is the command's error (a JSON envelope on stdout with --json).
    expect(`${result.stdout}${result.stderr}`).toContain("nada foi iniciado");
  }, 25_000);

  it("removes nothing from inside the daemon tree, and says what to run from the operator's terminal", () => {
    // The registered daemon is this test process, an ancestor of the CLI: an agent session's place.
    const { result, pm2Lines, backups } = startOver(legacy, { DAEMON_TEST_LIVE_PID: String(process.pid) });
    expect(result.status).not.toBe(0);
    expect(pm2Lines.some((line) => /^(delete|start|save)\b/.test(line))).toBe(false);
    expect(existsSync(backups)).toBe(false);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain("dentro do daemon");
    expect(output).toContain("No terminal do operador");
  }, 25_000);

  it("removes nothing from a runtime turn outside the daemon tree (agent session, job, hook)", () => {
    const { result, pm2Lines, backups } = startOver(legacy, { RAVI_SESSION_NAME: "main" });
    expect(result.status).not.toBe(0);
    expect(pm2Lines.some((line) => /^(delete|start|save)\b/.test(line))).toBe(false);
    expect(existsSync(backups)).toBe(false);
    expect(`${result.stdout}${result.stderr}`).toContain("dentro do daemon");
  }, 25_000);

  it("says so when the PM2 list cannot be read, and removes nothing", () => {
    const { result, pm2Lines, backups } = startOver(legacy, { DAEMON_TEST_JLIST_FAIL: "1" });
    expect(result.stderr).toContain("não foi possível ler os processos do PM2");
    expect(pm2Lines.some((line) => line.startsWith("delete"))).toBe(false);
    expect(existsSync(backups)).toBe(false);
  }, 25_000);

  it("removes nothing over a state written before the thread fence, and names the upgrade restart", () => {
    // The new daemon would not adopt that state while the old channel runner is up: only the upgrade restart
    // stops the runner first. Before this change this start answered "already running".
    const { result, pm2Lines, backups } = startOver(legacy, {}, { preFence: true });
    expect(result.status).not.toBe(0);
    expect(pm2Lines.some((line) => /^(delete|start|save|stop)\b/.test(line))).toBe(false);
    expect(existsSync(backups)).toBe(false);
    const output = `${result.stdout}${result.stderr}`;
    expect(output).toContain("cerca de threads");
    expect(output).toContain("ravi daemon restart -m");
  }, 25_000);

  it("removes nothing when the start itself cannot proceed, and surfaces its own error", () => {
    const { result, pm2Lines, backups } = startOver(legacy, {}, { orphanJournal: true });
    expect(result.status).not.toBe(0);
    expect(pm2Lines.some((line) => /^(delete|start|save)\b/.test(line))).toBe(false);
    expect(existsSync(backups)).toBe(false);
    expect(`${result.stdout}${result.stderr}`).toContain("THREAD_FENCE_BOOTSTRAP_BLOCKED");
  }, 25_000);

  it("answers already running for an official registration without resolving readiness", () => {
    // The same unreadable state as above: a running official daemon is not asked about it, as before this change.
    const { result, pm2Lines } = startOver("/bin/sh", {}, { orphanJournal: true });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: false, reason: "already_running" });
    expect(pm2Lines.some((line) => /^(delete|start|save)\b/.test(line))).toBe(false);
  }, 25_000);

  it("leaves a running official registration alone", () => {
    const { result, pm2Lines, backups } = startOver("/bin/sh");
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: false, reason: "already_running" });
    expect(pm2Lines.some((line) => line.startsWith("delete") || line.startsWith("start"))).toBe(false);
    expect(existsSync(backups)).toBe(false);
  }, 25_000);
});

describe("DaemonCommands start on a new installation", () => {
  function startWith(extra: Record<string, string>, options: { seed: boolean }) {
    const tempRoot = makeTempDir("ravi-daemon-first-start-");
    const fakeBinDir = join(tempRoot, "bin");
    const bundlePath = join(tempRoot, "runtime", "index.js");
    const pm2LogPath = join(tempRoot, "pm2.log");
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(join(bundlePath, ".."), { recursive: true });
    writeFileSync(join(fakeBinDir, "pm2"), firstStartFakePm2Script(), "utf8");
    chmodSync(join(fakeBinDir, "pm2"), 0o755);
    writeFileSync(bundlePath, "export {};\n", "utf8");

    const result = spawnSync("bun", ["src/cli/index.ts", "daemon", "start", "--json"], {
      cwd: process.cwd(),
      encoding: "utf8",
      timeout: 20_000,
      env: restartCliEnv(tempRoot, pm2LogPath, extra, options),
    });
    const pm2Lines = existsSync(pm2LogPath) ? readFileSync(pm2LogPath, "utf8").split("\n").filter(Boolean) : [];
    return { result, pm2Lines };
  }

  it("waits until the daemon has published its ready receipt, and says nothing else on stdout", () => {
    // The receipt appears at the third `jlist` after `start`, as for a daemon that needs a few polls to boot.
    const { result, pm2Lines } = startWith(
      { DAEMON_TEST_RECEIPT: "1", DAEMON_TEST_RECEIPT_AFTER: "3" },
      { seed: false },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: true, pm2Status: 0 });
    expect(result.stderr).not.toContain("has not finished");
    // Without the wait, `start` asks PM2 once after launching it (for the status it prints). It asked at least
    // three times: it kept looking for the receipt and did not take the launch for readiness.
    const startAt = pm2Lines.findIndex((line) => line.startsWith("start "));
    expect(startAt).toBeGreaterThanOrEqual(0);
    expect(pm2Lines.slice(startAt + 1).filter((line) => line.startsWith("jlist")).length).toBeGreaterThanOrEqual(3);
  }, 25_000);

  it("does not take PM2 online for ready: no receipt means a bounded wait and a warning, not a failure", () => {
    const { result } = startWith(
      { DAEMON_TEST_RECEIPT: "0", RAVI_DAEMON_START_READY_TIMEOUT_MS: "400" },
      { seed: false },
    );

    expect(result.status).toBe(0);
    // Still one JSON document on stdout; the warning goes to stderr.
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: true, pm2Status: 0 });
    expect(result.stderr).toContain("The daemon has not finished preparing its state");
    // ready comes after the NATS connection, so the wait that ran out says where to look first.
    expect(result.stderr).toContain("nats-server");
    expect(result.stderr).toContain("ravi daemon logs");
  }, 25_000);

  it("stops waiting as soon as PM2 reports the daemon errored", () => {
    const { result } = startWith(
      { DAEMON_TEST_RECEIPT: "0", DAEMON_TEST_STATUS: "errored", RAVI_DAEMON_START_READY_TIMEOUT_MS: "60000" },
      { seed: false },
    );

    // Well inside the 20 s process bound although the wait bound is 60 s.
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("The daemon stopped before it finished preparing its state");
    expect(result.stderr).not.toContain("nats-server");
  }, 25_000);

  it("does not wait when the state already exists", () => {
    // A prepared state is not a first start: with no receipt and a 60 s bound, a wait would outlive the process bound.
    const { result } = startWith(
      { DAEMON_TEST_RECEIPT: "0", RAVI_DAEMON_START_READY_TIMEOUT_MS: "60000" },
      { seed: true },
    );

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ action: "start", changed: true, pm2Status: 0 });
    expect(result.stderr).not.toContain("has not finished");
  }, 25_000);
});

describe("DaemonCommands log transport", () => {
  it("blocks --clear before probing or flushing PM2 when --execute is absent", () => {
    let failure: unknown;
    try {
      runWithContext({ transport: "tool", suppressCliOutput: true }, () =>
        new DaemonCommands().logs(false, "50", true, false, true, undefined),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3, op: "daemon logs" });
    expect((failure as ContractError).envelope()).toMatchObject({
      success: false,
      op: "daemon logs",
      error: {
        code: "WRITE_REQUIRES_EXECUTE",
        dryRun: true,
        plan: { action: "flush-logs", process: "ravi" },
      },
    });
  });

  it("keeps process state unchanged when logs --clear is blocked", () => {
    const fakeBin = makeTempDir("ravi-daemon-logs-clear-sink-");
    const markerPath = join(fakeBin, "process-state.txt");
    writeFileSync(markerPath, "unchanged", "utf8");
    const executableSuffix = process.platform === "win32" ? ".cmd" : "";
    const fakeScript =
      process.platform === "win32"
        ? '@echo invoked>>"%RAVI_F012_PROCESS_MARKER%"\r\n@exit /b 0\r\n'
        : `#!/bin/sh\nprintf invoked >> ${shellQuote(markerPath)}\nexit 0\n`;
    for (const executable of ["which", "pm2"]) {
      const executablePath = join(fakeBin, `${executable}${executableSuffix}`);
      writeFileSync(executablePath, fakeScript, "utf8");
      if (process.platform !== "win32") chmodSync(executablePath, 0o755);
    }

    const previousPath = process.env.PATH;
    const previousMarker = process.env.RAVI_F012_PROCESS_MARKER;
    process.env.PATH = `${fakeBin}${delimiter}${previousPath ?? ""}`;
    process.env.RAVI_F012_PROCESS_MARKER = markerPath;
    let failure: unknown;
    try {
      runWithContext({ transport: "tool", suppressCliOutput: true }, () =>
        new DaemonCommands().logs(false, "50", true, false, true, undefined),
      );
    } catch (error) {
      failure = error;
    } finally {
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousMarker === undefined) delete process.env.RAVI_F012_PROCESS_MARKER;
      else process.env.RAVI_F012_PROCESS_MARKER = previousMarker;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3, op: "daemon logs" });
    expect(readFileSync(markerPath, "utf8")).toBe("unchanged");
  });

  it("rejects an unbounded follow stream before spawning it through a tool transport", () => {
    let failure: unknown;
    try {
      runWithContext({ transport: "tool", suppressCliOutput: true }, () =>
        new DaemonCommands().logs(true, "50", false, false, true),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ code: "INTERACTIVE_ONLY", exitCode: 2, op: "daemon logs" });
  });
});

describe("DaemonCommands init-admin-key negated storage", () => {
  let stateDir: string | null = null;
  let previousCredentialsPath: string | undefined;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-daemon-admin-key-");
    previousCredentialsPath = process.env.RAVI_CREDENTIALS_PATH;
    process.env.RAVI_CREDENTIALS_PATH = join(stateDir, "credentials.json");
  });

  afterEach(async () => {
    if (previousCredentialsPath === undefined) delete process.env.RAVI_CREDENTIALS_PATH;
    else process.env.RAVI_CREDENTIALS_PATH = previousCredentialsPath;
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  async function issueAdminKey(noStore: boolean) {
    const originalLog = console.log;
    console.log = () => {};
    try {
      return new DaemonCommands().initAdminKey("test", false, noStore, false, true);
    } finally {
      console.log = originalLog;
    }
  }

  it("persists credentials by default", async () => {
    const result = await issueAdminKey(false);

    expect("persisted" in result).toBe(true);
    if (!("persisted" in result)) throw new Error("expected a newly issued admin key");
    expect(result.persisted).toBe(true);
    expect(result.credentialsPath).toBe(process.env.RAVI_CREDENTIALS_PATH!);
    expect(existsSync(process.env.RAVI_CREDENTIALS_PATH!)).toBe(true);
  });

  it("does not persist credentials when --no-store is present", async () => {
    const result = await issueAdminKey(true);

    expect("persisted" in result).toBe(true);
    if (!("persisted" in result)) throw new Error("expected a newly issued admin key");
    expect(result.persisted).toBe(false);
    expect(result.credentialsPath).toBeNull();
    expect(existsSync(process.env.RAVI_CREDENTIALS_PATH!)).toBe(false);
  });

  it("reports an existing admin context as a policy block", async () => {
    await issueAdminKey(true);

    let failure: unknown;
    try {
      runWithContext({ suppressCliOutput: true }, () =>
        new DaemonCommands().initAdminKey("test", false, true, false, true),
      );
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(ContractError);
    expect(failure).toMatchObject({ code: "ADMIN_CONTEXT_EXISTS", exitCode: 3, op: "daemon init-admin-key" });
  });
});

describe("daemon restart process-tree guard", () => {
  // Chain helper: pid -> parent, so tests do not depend on the real process tree.
  function chainFrom(map: Record<number, number>) {
    return (pid: number): number | null => (pid in map ? map[pid]! : null);
  }

  it("detects a caller that descends from the daemon", () => {
    // 900 (cli) -> 800 (shell) -> 700 (cron runner) -> 500 (daemon)
    expect(
      isInsideDaemonProcessTree({
        daemonPid: 500,
        startPid: 900,
        readParentPid: chainFrom({ 900: 800, 800: 700, 700: 500 }),
      }),
    ).toBe(true);
  });

  it("ignores callers outside the daemon tree", () => {
    expect(
      isInsideDaemonProcessTree({
        daemonPid: 500,
        startPid: 900,
        readParentPid: chainFrom({ 900: 800, 800: 1 }),
      }),
    ).toBe(false);
  });

  it("returns false when the daemon is not running", () => {
    expect(isInsideDaemonProcessTree({ daemonPid: null, startPid: 900, readParentPid: () => 800 })).toBe(false);
  });

  it("terminates on a cyclic parent chain", () => {
    expect(
      isInsideDaemonProcessTree({
        daemonPid: 500,
        startPid: 900,
        readParentPid: chainFrom({ 900: 800, 800: 900 }),
      }),
    ).toBe(false);
  });

  it("gives up when the parent lookup fails", () => {
    expect(isInsideDaemonProcessTree({ daemonPid: 500, startPid: 900, readParentPid: () => null })).toBe(false);
  });
});
