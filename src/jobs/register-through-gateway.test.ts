import "reflect-metadata";
import { afterEach, describe, expect, it } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JobsCommands } from "../cli/commands/jobs.js";
import { runWithContext } from "../cli/context.js";
import { getCliOnlyMetadata } from "../cli/decorators.js";
import { buildRegistry } from "../cli/registry-snapshot.js";
import { buildRouteTable } from "../sdk/gateway/route-table.js";
import { getRaviStateDir } from "../utils/paths.js";
import { getDb } from "../router/router-db.js";
import { DETACH_WRAPPER_FILENAME, isDetachRunLogPath, isDetachRunnerFor } from "./detach.js";
import { DETACH_SCRIPT_FILENAME } from "./detach-script.js";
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

interface Run {
  log: string;
  id: string;
}

/** Uma run como o wrapper deixa: `log`, `job_id` e (depois do runner) `pid`. */
function makeRun(id: string): Run {
  const runDir = join(getRaviStateDir(), "jobs", "runs", `run_${process.pid}_${Date.now()}${cleanupDirs.length}`);
  mkdirSync(runDir, { recursive: true });
  cleanupDirs.push(runDir);
  const log = join(runDir, "log");
  writeFileSync(log, "");
  writeFileSync(join(runDir, "job_id"), `${id}\n`);
  return { log, id };
}

/**
 * Um processo com a linha de comando do runner do wrapper:
 * `sh -c ... <dir>/ravi-jobs-exec.sh --__runner <comando> <log> <log>.exit <run>/detach <run>/job_id <run>/pid`.
 * `runLog` é a run cujos argumentos fixos ficam no fim; `commandText` é o texto do agente.
 */
async function startRunner(runLog: string, commandText = "printf ok", writePidFile = true): Promise<number> {
  const runDir = dirname(runLog);
  const child = spawn(
    "sh",
    [
      "-c",
      "sleep 30; true",
      join(getRaviStateDir(), "jobs", "ravi-jobs-exec.sh"),
      "--__runner",
      commandText,
      runLog,
      `${runLog}.exit`,
      join(runDir, "detach"),
      join(runDir, "job_id"),
      join(runDir, "pid"),
    ],
    { stdio: "ignore" },
  );
  children.push(child);
  await new Promise((resolve) => setTimeout(resolve, 100));
  if (writePidFile) writeFileSync(join(runDir, "pid"), `${child.pid}\n`);
  return child.pid!;
}

let idCounter = 0;
function newId(): string {
  idCounter += 1;
  return `job_${Date.now()}_${process.pid}${idCounter}`;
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
    const run = makeRun(newId());
    const pid = await startRunner(run.log);
    const { error } = await registerViaGateway({ id: run.id, pid, log: run.log });
    expect(error).toBeUndefined();
    expect(dbGetJob(run.id)?.status).toBe("running");
    expect(dbGetJob(run.id)?.pid).toBe(pid);
  });

  it("refuses a log outside the jobs runs directory", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ravi-jobs-outside-"));
    cleanupDirs.push(outside);
    const log = join(outside, "log");
    writeFileSync(log, "secret");
    const id = newId();
    writeFileSync(join(outside, "job_id"), id);
    const pid = await startRunner(log);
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
    const id = newId();
    writeFileSync(join(runDir, "job_id"), id);
    const { error } = await registerViaGateway({ id, log, exit: "0" });
    expect(error?.message).toContain("fora do diretório de jobs");
    expect(dbGetJob(id)).toBeNull();
  });

  it("refuses a pid that is not the runner of that log", async () => {
    const run = makeRun(newId());
    writeFileSync(join(dirname(run.log), "pid"), String(process.pid));
    const { error } = await registerViaGateway({ id: run.id, pid: process.pid, log: run.log });
    expect(error?.message).toContain("não é o runner deste log");
    expect(dbGetJob(run.id)).toBeNull();
  });

  it("refuses a live runner that is not the one the run recorded", async () => {
    const run = makeRun(newId());
    await startRunner(run.log);
    const impostor = await startRunner(run.log, "printf ok", false);
    const { error } = await registerViaGateway({ id: run.id, pid: impostor, log: run.log });
    expect(error?.message).toContain("não é o runner deste log");
    expect(dbGetJob(run.id)).toBeNull();
  });

  // Forja do N1 (revisão de f21fbeb): a sessão A roda um job dela cujo texto de
  // comando carrega os caminhos da run de B, e tenta registrar o log de B.
  it("refuses a session that names another run's log in its own command text", async () => {
    const victim = makeRun(newId());
    await startRunner(victim.log);
    const victimDir = dirname(victim.log);
    const forgedText = `printf x ${victim.log} ${victim.log}.exit ${victimDir}/detach ${victimDir}/job_id ${victimDir}/pid`;

    const attacker = makeRun(newId());
    const attackerPid = await startRunner(attacker.log, forgedText);
    // A sessão A também reescreve o que pode ler da run de B: id e pid dela.
    const { error } = await registerViaGateway({ id: victim.id, pid: attackerPid, log: victim.log });
    expect(error?.message).toContain("não é o runner deste log");
    expect(dbGetJob(victim.id)).toBeNull();
  });

  it("refuses another run's log under the caller's own id", async () => {
    const victim = makeRun(newId());
    const victimPid = await startRunner(victim.log);
    const id = newId();
    const { error } = await registerViaGateway({ id, pid: victimPid, log: victim.log });
    expect(error?.message).toContain("a run deste log não é do job");
    expect(dbGetJob(id)).toBeNull();
  });

  it("refuses a log that another job already owns", async () => {
    const run = makeRun(newId());
    const pid = await startRunner(run.log);
    expect((await registerViaGateway({ id: run.id, pid, log: run.log })).error).toBeUndefined();

    const secondId = newId();
    writeFileSync(join(dirname(run.log), "job_id"), secondId);
    const { error } = await registerViaGateway({ id: secondId, pid, log: run.log });
    expect(error?.message).toContain("já pertence a outro job");
    expect(dbGetJob(secondId)).toBeNull();
  });

  it("refuses an id that already belongs to another job", async () => {
    const run = makeRun(newId());
    const pid = await startRunner(run.log);
    expect((await registerViaGateway({ id: run.id, pid, log: run.log })).error).toBeUndefined();

    const other = makeRun(run.id);
    const otherPid = await startRunner(other.log);
    const { error } = await registerViaGateway({ id: run.id, pid: otherPid, log: other.log });
    expect(error?.message).toContain("já pertence a outro job");
    expect(dbGetJob(run.id)?.logPath).toBe(run.log);
  });

  it("accepts a command that already finished, without recording an unchecked pid", async () => {
    const run = makeRun(newId());
    const { error } = await registerViaGateway({ id: run.id, pid: process.pid, log: run.log, exit: "0" });
    expect(error).toBeUndefined();
    expect(dbGetJob(run.id)?.status).toBe("succeeded");
    expect(dbGetJob(run.id)?.pid).toBeNull();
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

  it("matches the runner by its exact trailing arguments, not by substrings", () => {
    const run = "/state/jobs/runs/run_1_2";
    const log = `${run}/log`;
    const tail = `${log} ${log}.exit ${run}/detach ${run}/job_id ${run}/pid`;
    const other = "/state/jobs/runs/run_3_4";
    const otherTail = `${other}/log ${other}/log.exit ${other}/detach ${other}/job_id ${other}/pid`;
    const runner = (text: string, runTail: string) =>
      `/bin/sh /state/jobs/ravi-jobs-exec.sh --__runner ${text} ${runTail}`;

    expect(isDetachRunnerFor(10, log, () => runner("sleep 9", tail))).toBe(true);
    // O texto do comando carrega o log desta run, mas a run do runner é outra.
    expect(isDetachRunnerFor(10, log, () => runner(`cat ${tail}`, otherTail))).toBe(false);
    expect(isDetachRunnerFor(10, log, () => runner("sleep 9", otherTail))).toBe(false);
    // Outro programa com os mesmos argumentos não é o wrapper.
    expect(isDetachRunnerFor(10, log, () => `/bin/sh /tmp/evil.sh --__runner sleep 9 ${tail}`)).toBe(false);
    expect(isDetachRunnerFor(10, log, () => `vim ${tail}`)).toBe(false);
    expect(isDetachRunnerFor(10, log, () => null)).toBe(false);
  });

  it("uses the same script name as the generated wrapper", () => {
    expect(DETACH_WRAPPER_FILENAME).toBe(DETACH_SCRIPT_FILENAME);
  });
});
