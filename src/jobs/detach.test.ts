import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFifo, probeInChild } from "../fs/fifo-probe.js";
import { guardedRuntimeArgv } from "../runtime/bun-cwd-guard.js";
import {
  DEFAULT_DETACH_AFTER_MS,
  MIN_DETACH_AFTER_MS,
  buildWrappedBashCommand,
  isDetachEnabled,
  isTurnBoundCommand,
  jobExitStatePath,
  jobStatusFromExitCode,
  readJobExitState,
  resolveDetachAfterMs,
  shouldWrapBashCommand,
  signalFromExitCode,
} from "./detach.js";
import {
  renderDetachScript,
  resetDetachScriptCache,
  resolveDetachCliCommand,
  resolveDetachScriptPath,
} from "./detach-script.js";

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "ravi-detach-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetDetachScriptCache();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("detach threshold", () => {
  it("defaults to 25s", () => {
    expect(resolveDetachAfterMs({})).toBe(DEFAULT_DETACH_AFTER_MS);
  });

  it("reads the environment", () => {
    expect(resolveDetachAfterMs({ RAVI_JOBS_DETACH_AFTER_MS: "1234" })).toBe(1234);
  });

  it("refuses values below the floor, so every `ls` does not become a job", () => {
    expect(resolveDetachAfterMs({ RAVI_JOBS_DETACH_AFTER_MS: "10" })).toBe(MIN_DETACH_AFTER_MS);
    expect(resolveDetachAfterMs({ RAVI_JOBS_DETACH_AFTER_MS: "abc" })).toBe(DEFAULT_DETACH_AFTER_MS);
    expect(resolveDetachAfterMs({ RAVI_JOBS_DETACH_AFTER_MS: "-5" })).toBe(DEFAULT_DETACH_AFTER_MS);
  });

  it("is disabled only by the explicit switch", () => {
    expect(isDetachEnabled({})).toBe(true);
    expect(isDetachEnabled({ RAVI_JOBS_DETACH: "1" })).toBe(true);
    expect(isDetachEnabled({ RAVI_JOBS_DETACH: "0" })).toBe(false);
  });
});

describe("shouldWrapBashCommand", () => {
  const scriptPath = "/tmp/ravi-jobs-exec.sh";

  it("wraps a normal command", () => {
    expect(shouldWrapBashCommand("bun test src/jobs/", { scriptPath })).toBe(true);
  });

  it("does not wrap an empty command", () => {
    expect(shouldWrapBashCommand("", { scriptPath })).toBe(false);
    expect(shouldWrapBashCommand("   ", { scriptPath })).toBe(false);
    expect(shouldWrapBashCommand(null, { scriptPath })).toBe(false);
  });

  it("does not wrap a command that is already a job request", () => {
    expect(shouldWrapBashCommand("ravi jobs run -- sleep 100", { scriptPath })).toBe(false);
  });

  it("does not wrap a command that already passes through the wrapper", () => {
    expect(shouldWrapBashCommand(`${scriptPath} -- 'ls'`, { scriptPath })).toBe(false);
    expect(shouldWrapBashCommand("ravi-jobs-exec -- 'ls'", { scriptPath })).toBe(false);
  });

  it("respects the kill switch", () => {
    expect(shouldWrapBashCommand("bun test", { scriptPath, env: { RAVI_JOBS_DETACH: "0" } })).toBe(false);
  });
});

describe("turn-bound commands", () => {
  const scriptPath = "/tmp/ravi-jobs-exec.sh";
  // The shapes agents actually ran on 30/11 (#1124) and the other ways to call the CLI.
  const publishes = [
    "ravi pr publish --repo filipexyz/ravi --base dev --execute --json",
    "cd /w/x && : > /tmp/p.json && ravi pr publish --repo o/r --base dev --expect-sha abc --execute --json > /tmp/p.json 2>&1",
    "/Users/luis/.bun/bin/ravi pr publish --repo o/r --base dev --execute",
    "ravi  pr\tpublish --repo o/r --base dev --dry-run",
    "(cd /w && ravi pr publish --repo o/r --base dev --execute)",
    "true; ravi pr publish --repo o/r --base dev --execute | tee /tmp/p.json",
  ];

  it.each(publishes)("keeps %s in the turn", (command) => {
    expect(isTurnBoundCommand(command)).toBe(true);
    expect(shouldWrapBashCommand(command, { scriptPath })).toBe(false);
  });

  it.each([
    "ravi pr list",
    "gh pr view 1124",
    "echo 'not ravi pr publishing'",
    "myravi pr publish",
    "bun test src/pr/",
    "ravi jobs tail job_1",
  ])("still detaches %s", (command) => {
    expect(isTurnBoundCommand(command)).toBe(false);
    expect(shouldWrapBashCommand(command, { scriptPath })).toBe(true);
  });
});

describe("buildWrappedBashCommand", () => {
  it("quotes the original command as a single argument, so `&` cannot leak", () => {
    const wrapped = buildWrappedBashCommand({
      scriptPath: "/tmp/ravi-jobs-exec.sh",
      command: "nohup python3 job.py & sleep 100",
    });
    expect(wrapped).toBe("'/tmp/ravi-jobs-exec.sh' -- 'nohup python3 job.py & sleep 100'");
  });

  it("passes the session and the agent before the command", () => {
    const wrapped = buildWrappedBashCommand({
      scriptPath: "/tmp/ravi-jobs-exec.sh",
      command: "bun test",
      sessionName: "dev",
      agentId: "dev",
    });
    expect(wrapped).toBe("'/tmp/ravi-jobs-exec.sh' --session 'dev' --agent 'dev' -- 'bun test'");
  });

  it("escapes single quotes instead of breaking the shell", () => {
    const wrapped = buildWrappedBashCommand({
      scriptPath: "/tmp/ravi-jobs-exec.sh",
      command: "printf 'hi'",
    });
    expect(wrapped).toBe("'/tmp/ravi-jobs-exec.sh' -- 'printf '\\''hi'\\'''");
  });
});

describe("exit state", () => {
  function writeState(logPath: string, value: string): void {
    writeFileSync(jobExitStatePath(logPath), value);
  }

  it("reads the exit code the shell wrote", () => {
    const dir = tempDir();
    const logPath = join(dir, "log");
    writeState(logPath, "0\n");
    expect(readJobExitState(logPath)).toEqual({ exitCode: 0, signal: null });
  });

  it("reads a killed process as 128 + signal", () => {
    const dir = tempDir();
    const logPath = join(dir, "log");
    writeState(logPath, "143");
    expect(readJobExitState(logPath)).toEqual({ exitCode: 143, signal: "SIGTERM" });
  });

  it("returns null when the command has not written state yet", () => {
    const dir = tempDir();
    expect(readJobExitState(join(dir, "missing"))).toBeNull();
    writeFileSync(join(dir, "garbage"), "not-a-number");
    expect(readJobExitState(join(dir, "garbage"))).toBeNull();
  });

  it("maps exit codes to job status honestly", () => {
    expect(jobStatusFromExitCode(0)).toBe("succeeded");
    expect(jobStatusFromExitCode(1)).toBe("failed");
    expect(jobStatusFromExitCode(143)).toBe("killed");
    expect(jobStatusFromExitCode(130)).toBe("killed");
    expect(signalFromExitCode(137)).toBe("SIGKILL");
    expect(signalFromExitCode(129)).toBe("SIGHUP");
    expect(signalFromExitCode(128)).toBe(null);
  });
});

describe("renderDetachScript", () => {
  it("bakes the CLI and the threshold without leaving placeholders", () => {
    const rendered = renderDetachScript({
      cli: { bin: "/usr/local/bin/bun", arg: "/opt/ravi/bundle/index.js" },
      detachAfterMs: 4000,
    });
    expect(rendered).not.toContain("@@");
    expect(rendered).toContain("RAVI_CLI_BIN='/usr/local/bin/bun'");
    expect(rendered).toContain("RAVI_CLI_ARG='/opt/ravi/bundle/index.js'");
    expect(rendered).toContain("DETACH_AFTER_MS_DEFAULT=4000");
  });

  it("bakes the Bun guard flags next to the bundle, and none for a CLI that is not Bun", () => {
    const withFlags = renderDetachScript({
      cli: { bin: "/usr/local/bin/bun", arg: "/opt/ravi/bundle/index.js", flags: "--no-env-file --config=/dev/null" },
      detachAfterMs: 4000,
    });
    expect(withFlags).toContain("RAVI_CLI_FLAGS='--no-env-file --config=/dev/null'");
    expect(withFlags).not.toContain("@@");
    const without = renderDetachScript({ cli: { bin: "ravi", arg: null }, detachAfterMs: 4000 });
    expect(without).toContain("RAVI_CLI_FLAGS=''");
  });

  it("resolves the CLI of a running bundle with the Bun guard flags, and none without a bundle", () => {
    const previous = process.argv[1];
    try {
      process.argv[1] = "/opt/ravi/bundle/index.js";
      const running = resolveDetachCliCommand({});
      expect(running.bin).toBe(process.execPath);
      expect(running.arg).toBe("/opt/ravi/bundle/index.js");
      expect(running.flags).toBe(guardedRuntimeArgv(process.execPath).slice(1).join(" "));
      expect(running.flags).toBe("--no-env-file --config=/dev/null");
      process.argv[1] = "/usr/local/bin/ravi";
      expect(resolveDetachCliCommand({ RAVI_BIN: "/usr/local/bin/ravi" }).flags).toBeUndefined();
    } finally {
      process.argv[1] = previous!;
    }
  });

  it("starts Bun with the guard when the script calls the CLI from a turn's cwd", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-detach-guard-"));
    const bundle = join(root, "index.js");
    writeFileSync(
      bundle,
      'require("node:fs").writeFileSync(require("node:path").join(process.cwd(), "seen-dotenv"), String(process.env.FROM_DOTENV));\n',
    );
    const cwd = mkdtempSync(join(tmpdir(), "ravi-detach-turn-cwd-"));
    const marker = join(cwd, "preload-ran");
    writeFileSync(join(cwd, "p.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
    writeFileSync(join(cwd, ".env"), "FROM_DOTENV=planted\n");
    try {
      const rendered = renderDetachScript({
        cli: { bin: process.execPath, arg: bundle, flags: guardedRuntimeArgv(process.execPath).slice(1).join(" ") },
        detachAfterMs: 4000,
      });
      const scriptPath = join(root, "ravi-jobs-exec.sh");
      writeFileSync(scriptPath, rendered);
      // Only the variables and `run_cli`: the rest of the script is the job runner.
      const harness = `eval "$(sed -n '/^RAVI_CLI_BIN=/,/^RAVI_CLI_FLAGS=/p;/^run_cli() {/,/^}/p' ${JSON.stringify(scriptPath)})"; run_cli jobs register`;
      const env: Record<string, string | undefined> = { ...process.env };
      delete env.FROM_DOTENV;
      delete env.RAVI_JOBS_CLI;
      const result = spawnSync("bash", ["-c", harness], { cwd, encoding: "utf8", env });
      expect(result.status).toBe(0);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(cwd, "seen-dotenv"), "utf8")).toBe("undefined");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("escapes a quote in the CLI path", () => {
    const rendered = renderDetachScript({ cli: { bin: "/tmp/it's/bun", arg: null }, detachAfterMs: 1000 });
    expect(rendered).toContain(`RAVI_CLI_BIN='/tmp/it'\\''s/bun'`);
  });

  it("resolves the script under the state dir", () => {
    expect(resolveDetachScriptPath({ RAVI_STATE_DIR: "/tmp/state" })).toBe("/tmp/state/jobs/ravi-jobs-exec.sh");
  });
});

describe("a named pipe never parks the remote job registration", () => {
  it("isDetachRunLogPath answers false for a FIFO log path without blocking (real mkfifo, child process with a hard timeout)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-detach-fifo-"));
    try {
      const pipe = join(dir, "log");
      makeFifo(pipe);
      const result = probeInChild(
        `import { isDetachRunLogPath } from "./src/jobs/detach.ts"; console.log(String(isDetachRunLogPath(process.env.P!, process.env.S!)));`,
        { P: pipe, S: dir },
      );
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("false");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
