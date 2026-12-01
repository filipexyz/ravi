import "reflect-metadata";
import { afterEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobsCommands } from "../cli/commands/jobs.js";
import { runWithContext } from "../cli/context.js";
import { getCliOnlyMetadata } from "../cli/decorators.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { getRaviStateDir } from "../utils/paths.js";
import { getDb } from "../router/router-db.js";
import { isDetachRunLogPath, isDetachRunnerFor } from "./detach.js";
import { dbGetJob } from "./store.js";

/**
 * Bug de 30/11: o wrapper de detach roda dentro do turno, onde o CLI manda tudo
 * para o gateway. `jobs register` e `jobs finish` eram `@CliOnly()`, o gateway
 * recusava, e 4.020 de 4.063 jobs destacados naquela máquina nunca foram
 * registrados: o comando seguia, o desfecho nunca voltava.
 */

const cleanupIds: string[] = [];
const cleanupDirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  const db = getDb();
  for (const id of cleanupIds.splice(0)) db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRunLog(): string {
  const runDir = join(getRaviStateDir(), "jobs", "runs", `run_${process.pid}_${Date.now()}${cleanupDirs.length}`);
  mkdirSync(runDir, { recursive: true });
  cleanupDirs.push(runDir);
  const log = join(runDir, "log");
  writeFileSync(log, "");
  return log;
}

/** Um processo com a mesma linha de comando do runner do wrapper. */
async function startFakeRunner(log: string): Promise<number> {
  const child = spawn("sh", ["-c", "sleep 30; true", "--__runner", "printf ok", log, `${log}.exit`], {
    stdio: "ignore",
  });
  children.push(child);
  await new Promise((resolve) => setTimeout(resolve, 100));
  return child.pid!;
}

async function attempt<T>(run: () => T | Promise<T>): Promise<{ result?: T; error?: Error }> {
  const original = console.log;
  console.log = () => {};
  try {
    return { result: await run() };
  } catch (error) {
    return { error: error as Error };
  } finally {
    console.log = original;
  }
}

function registerViaGateway(input: { id: string; pid?: number; log: string; exit?: string }) {
  cleanupIds.push(input.id);
  const commands = new JobsCommands();
  return attempt(() =>
    runWithContext({ transport: "gateway" }, () =>
      commands.register(
        input.id,
        input.pid === undefined ? undefined : String(input.pid),
        input.log,
        "printf ok",
        tmpdir(),
        `test-session-${process.pid}`,
        undefined,
        input.exit,
        true,
      ),
    ),
  );
}

describe("jobs register and finish reach the gateway", () => {
  it("are not CLI-only, so a session turn can register the job it detached", () => {
    const cliOnly = getCliOnlyMetadata(JobsCommands);
    expect(cliOnly.has("register")).toBe(false);
    expect(cliOnly.has("finish")).toBe(false);

    const table = buildRouteTable(buildRegistry([JobsCommands]));
    const routed = [...table.byPath.values()].map((command) => command.fullName);
    expect(routed).toContain("jobs.register");
    expect(routed).toContain("jobs.finish");
  });
});

describe("a remote register only accepts the wrapper's own job", () => {
  it("registers the wrapper's log with the runner's pid", async () => {
    const log = makeRunLog();
    const pid = await startFakeRunner(log);
    const id = `job_${Date.now()}_${process.pid}`;
    const { error } = await registerViaGateway({ id, pid, log });
    expect(error).toBeUndefined();
    expect(dbGetJob(id)?.status).toBe("running");
    expect(dbGetJob(id)?.pid).toBe(pid);
  });

  it("refuses a log outside the jobs runs directory", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ravi-jobs-outside-"));
    cleanupDirs.push(outside);
    const log = join(outside, "log");
    writeFileSync(log, "secret");
    const pid = await startFakeRunner(log);
    const id = `job_${Date.now()}_1`;
    const { error } = await registerViaGateway({ id, pid, log });
    expect(error?.message).toContain("fora do diretório de jobs");
    expect(dbGetJob(id)).toBeNull();
  });

  it("refuses a symlink that points out of the runs directory", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ravi-jobs-outside-"));
    cleanupDirs.push(outside);
    writeFileSync(join(outside, "target"), "secret");
    const runDir = join(getRaviStateDir(), "jobs", "runs", `run_${process.pid}_9${Date.now()}`);
    mkdirSync(runDir, { recursive: true });
    cleanupDirs.push(runDir);
    const log = join(runDir, "log");
    symlinkSync(join(outside, "target"), log);
    const id = `job_${Date.now()}_2`;
    const { error } = await registerViaGateway({ id, log, exit: "0" });
    expect(error?.message).toContain("fora do diretório de jobs");
    expect(dbGetJob(id)).toBeNull();
  });

  it("refuses a pid that is not the runner of that log", async () => {
    const log = makeRunLog();
    const id = `job_${Date.now()}_3`;
    const { error } = await registerViaGateway({ id, pid: process.pid, log });
    expect(error?.message).toContain("não é o runner deste log");
    expect(dbGetJob(id)).toBeNull();
  });

  it("refuses an id that already belongs to another job", async () => {
    const log = makeRunLog();
    const pid = await startFakeRunner(log);
    const id = `job_${Date.now()}_4`;
    expect((await registerViaGateway({ id, pid, log })).error).toBeUndefined();

    const otherLog = makeRunLog();
    const otherPid = await startFakeRunner(otherLog);
    const { error } = await registerViaGateway({ id, pid: otherPid, log: otherLog });
    expect(error?.message).toContain("já pertence a outro job");
    expect(dbGetJob(id)?.logPath).toBe(log);
  });

  it("accepts a command that already finished without a live pid", async () => {
    const log = makeRunLog();
    const id = `job_${Date.now()}_5`;
    const { error } = await registerViaGateway({ id, log, exit: "0" });
    expect(error).toBeUndefined();
    expect(dbGetJob(id)?.status).toBe("succeeded");
  });
});

describe("detach run log and runner checks", () => {
  it("accepts only <state>/jobs/runs/run_<n>_<n>/log", () => {
    const state = mkdtempSync(join(tmpdir(), "ravi-jobs-state-"));
    cleanupDirs.push(state);
    const ok = join(state, "jobs", "runs", "run_12_34");
    const bad = join(state, "jobs", "runs", "other");
    mkdirSync(ok, { recursive: true });
    mkdirSync(bad, { recursive: true });
    writeFileSync(join(ok, "log"), "");
    writeFileSync(join(ok, "notes"), "");
    writeFileSync(join(bad, "log"), "");

    expect(isDetachRunLogPath(join(ok, "log"), state)).toBe(true);
    expect(isDetachRunLogPath(join(ok, "notes"), state)).toBe(false);
    expect(isDetachRunLogPath(join(bad, "log"), state)).toBe(false);
    expect(isDetachRunLogPath(join(ok, "..", "run_12_34", "log"), state)).toBe(true);
    expect(isDetachRunLogPath(join(ok, "missing", "log"), state)).toBe(false);
    expect(isDetachRunLogPath(join(state, "jobs", "runs", "run_1_2", "log"), state)).toBe(false);
  });

  it("matches the runner by its command line, not by pid alone", () => {
    const log = "/state/jobs/runs/run_1_2/log";
    const runner = `/bin/sh /state/jobs/ravi-jobs-exec.sh --__runner sleep 9 ${log} ${log}.exit /d /j /p`;
    expect(isDetachRunnerFor(10, log, () => runner)).toBe(true);
    expect(isDetachRunnerFor(10, log, () => `/bin/sh x --__runner sleep 9 /other/log /other/log.exit`)).toBe(false);
    expect(isDetachRunnerFor(10, log, () => `vim ${log} --__runner`)).toBe(false);
    expect(isDetachRunnerFor(10, log, () => null)).toBe(false);
  });
});
