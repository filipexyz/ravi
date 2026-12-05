it("a RAVI_JOBS_DEADLINE_MS=0 prefix turns the deadline off even when the environment sets a short one", async () => {
  const scriptPath = scriptPathFor(300);
  // O ambiente diz 1 s; o prefixo 0 do comando manda: o job de 3 s termina em sucesso.
  const result = runWrapper(scriptPath, "RAVI_JOBS_DEADLINE_MS=0 sleep 3; printf ok", {
    detachAfterMs: 300,
    env: { RAVI_JOBS_DEADLINE_MS: "1000" },
  });
  const id = detachedJobId(result.stdout);
  expect(id).toBeTruthy();
  trackJob(await waitForJob(id!, (job) => job.pid !== null));
  const finished = await waitForJob(id!, (job) => job.status === "succeeded" || job.status === "failed", 15_000);
  expect(finished.status).toBe("succeeded");
  expect(finished.exitCode).toBe(0);
}, 30_000);

import { afterEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getDb } from "../router/router-db.js";
import { dbGetJob, dbListJobs } from "./store.js";
import { JobsRunner } from "./runner.js";
import { ensureDetachScript, resetDetachScriptCache } from "./detach-script.js";
import type { JobRecord } from "./types.js";

/**
 * Teste do wrapper de verdade: shell, timer, setsid, registro e desfecho.
 *
 * O CLI falso (`__test__/fake-jobs-cli.ts`) escreve no DB real do store, mas sem
 * pagar os ~5s de boot do CLI inteiro. O que se testa aqui é o mecanismo, não o
 * parser de flags do CLI (coberto em `jobs.test.ts`).
 */

const FAKE_CLI = join(import.meta.dir, "__test__", "fake-jobs-cli.ts");
const SESSION = `test-detach-${process.pid}-${Date.now()}`;
const cleanupIds: string[] = [];
const cleanupDirs: string[] = [];
const tempStateDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempStateDirs.push(dir);
  return dir;
}

function scriptPathFor(detachAfterMs: number): string {
  return ensureDetachScript({
    env: { ...process.env, RAVI_STATE_DIR: tempDir("ravi-detach-script-") },
    detachAfterMs,
  });
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}

function runWrapper(
  scriptPath: string,
  command: string,
  options: { detachAfterMs?: number; env?: Record<string, string> } = {},
): RunResult {
  const started = Date.now();
  const result = spawnSync(scriptPath, ["--session", SESSION, "--", command], {
    encoding: "utf8",
    timeout: 30_000,
    env: {
      ...process.env,
      RAVI_JOBS_CLI: `bun ${FAKE_CLI}`,
      RAVI_JOBS_DETACH_AFTER_MS: String(options.detachAfterMs ?? 25_000),
      ...options.env,
    },
  });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    durationMs: Date.now() - started,
  };
}

/** Vivo = existe e não é zumbi (um zumbi já morreu; só falta o pai colhê-lo). */
function processAlive(pid: number): boolean {
  const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
  return state !== "" && !state.startsWith("Z");
}

function jobsForSession(): JobRecord[] {
  return dbListJobs({ sessionName: SESSION, limit: 50 });
}

async function waitForJob(id: string, predicate: (job: JobRecord) => boolean, timeoutMs = 10_000): Promise<JobRecord> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = dbGetJob(id);
    if (job && predicate(job)) return job;
    if (Date.now() > deadline)
      throw new Error(`job ${id} did not reach the expected state; last=${JSON.stringify(job)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

afterEach(() => {
  const db = getDb();
  for (const id of cleanupIds.splice(0)) db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
  for (const job of jobsForSession()) db.prepare("DELETE FROM jobs WHERE id = ?").run(job.id);
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const dir of tempStateDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  resetDetachScriptCache();
});

function trackJob(job: JobRecord): JobRecord {
  cleanupIds.push(job.id);
  cleanupDirs.push(join(job.logPath, ".."));
  return job;
}

/** O handle é o token `job_…` da primeira linha do retorno do wrapper. */
function detachedJobId(stdout: string): string | undefined {
  const firstLine = stdout.split("\n", 1)[0] ?? "";
  return firstLine.split(" ").find((token) => token.startsWith("job_"));
}

describe("detach wrapper: fast path", () => {
  it("is indistinguishable from running the command directly", () => {
    const scriptPath = scriptPathFor(25_000);
    const result = runWrapper(scriptPath, "printf hi");

    expect(result.stdout).toBe("hi");
    expect(result.status).toBe(0);
    expect(result.durationMs).toBeLessThan(5_000);
    // Nada foi registrado: o diretório de execução é descartável.
    expect(jobsForSession()).toEqual([]);
  });

  it("keeps the output and the exit code", () => {
    const scriptPath = scriptPathFor(25_000);
    const result = runWrapper(scriptPath, "printf out; printf err >&2; exit 7");

    // O log do job é um stream só; stderr sai junto do stdout, como no resultado
    // combinado da tool. O que não pode mudar é o conteúdo e o exit code.
    expect(result.stdout).toBe("outerr");
    expect(result.status).toBe(7);
    expect(jobsForSession()).toEqual([]);
  });

  it("honours the kill switch by running the command without the wrapper", () => {
    const scriptPath = scriptPathFor(0);
    const result = runWrapper(scriptPath, "printf direct", { env: { RAVI_JOBS_DETACH: "0" } });

    expect(result.stdout).toBe("direct");
    expect(result.status).toBe(0);
    expect(jobsForSession()).toEqual([]);
  });
});

describe("detach wrapper: detach path", () => {
  it("returns a handle while the command keeps running, then delivers the outcome", async () => {
    const scriptPath = scriptPathFor(400);
    const result = runWrapper(scriptPath, "sleep 1.2; printf done", { detachAfterMs: 400 });

    // O turno não espera o comando: o wrapper sai com um handle.
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("[detached] job ");
    expect(result.stdout).toContain("Você NÃO tem a saída dele neste retorno");
    // O handle diz a verdade sobre o que o job pode fazer depois do turno.
    expect(result.stdout).toContain("chamadas `ravi` de dentro do job só valem para uma lista curta de leituras");
    expect(result.durationMs).toBeLessThan(3_000);

    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();

    const registered = trackJob(await waitForJob(id!, (job) => job.status !== "pending"));
    expect(registered.origin).toBe("detach");
    expect(registered.sessionName).toBe(SESSION);
    expect(registered.command).toBe("sleep 1.2; printf done");
    expect(registered.pid).toBeGreaterThan(0);

    // O runner que sobrevive ao wrapper fecha o job com o exit code real.
    const finished = await waitForJob(id!, (job) => job.status === "succeeded" || job.status === "failed");
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
    expect(readFileSync(finished.logPath, "utf8")).toContain("done");

    // O desfecho chega na sessão uma vez, com tail.
    const deliveries: string[] = [];
    const runner = new JobsRunner({ notifySession: async (_job, summary) => void deliveries.push(summary) });
    await runner.handleJobFinished(id!);
    await runner.handleJobFinished(id!);

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain(id!);
    expect(deliveries[0]).toContain("done");
    expect(dbGetJob(id!)?.notifiedAt).toBeGreaterThan(0);
  }, 20_000);

  it("reports a failed command as failed with its exit code", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 0.8; printf boom; exit 9", { detachAfterMs: 300 });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();

    const finished = trackJob(await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded"));
    expect(finished.status).toBe("failed");
    expect(finished.exitCode).toBe(9);
  }, 20_000);

  it("hands the gateway a log and pid that pass its remote checks", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 1; printf done", {
      detachAfterMs: 300,
      env: { RAVI_TEST_FAKE_CLI_REMOTE_CHECKS: "1" },
    });

    expect(result.stdout).toContain("[detached]");
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const finished = trackJob(await waitForJob(id!, (job) => job.status === "succeeded"));
    expect(finished.exitCode).toBe(0);
  }, 20_000);

  it("is honest when the job was not registered", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 0.6; printf done", {
      detachAfterMs: 300,
      env: { RAVI_TEST_FAKE_CLI_REGISTER_FAILS: "1" },
    });

    expect(result.status).toBe(1);
    expect(result.stdout).toContain("[detached-untracked]");
    expect(result.stdout).toContain("o job não foi registrado");
    // O motivo da recusa volta junto: sem ele o agente não distingue recusa de falha.
    expect(result.stdout).toContain("motivo: fake-cli: register refused on purpose");
    expect(result.stdout).toContain("Não repita o comando");
    // Não mentiu: não há linha de job para entregar um desfecho que não existe.
    expect(jobsForSession()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }, 20_000);
});

describe("detach kill path", () => {
  it("kills the process group and delivers a killed outcome", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 30", { detachAfterMs: 300 });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();

    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    expect(registered.status).toBe("running");

    const deliveries: Array<{ job: JobRecord; summary: string }> = [];
    const runner = new JobsRunner({
      notifySession: async (job, summary) => void deliveries.push({ job, summary }),
    });

    expect(await runner.killJob(id!)).toBe(true);

    const killed = await waitForJob(id!, (job) => job.status === "killed" || job.status === "failed", 12_000);
    expect(killed.status).toBe("killed");
    expect(killed.signal).toBe("SIGTERM");
    expect(killed.exitCode).toBe(143);

    const deadline = Date.now() + 5_000;
    while (deliveries.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.summary).toContain("killed");
    expect(existsSync(killed.logPath)).toBe(true);
  }, 25_000);
});

describe("detach kill escalation", () => {
  it("kills a command that ignores TERM, and the runner still writes the exit file", async () => {
    const dir = tempDir("ravi-killesc-");
    const pidFile = join(dir, "cmd.pid");
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, `echo $$ > ${pidFile}; trap '' TERM; while :; do sleep 0.2; done`, {
      detachAfterMs: 300,
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const cmdPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);

    const runner = new JobsRunner({ notifySession: async () => undefined });
    expect(await runner.killJob(id!)).toBe(true);

    const killed = await waitForJob(id!, (job) => job.status === "killed" || job.status === "failed", 20_000);
    expect(killed.status).toBe("killed");
    // O comando ignorava TERM: sem o KILL ao grupo dele ele ficaria órfão e vivo.
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && processAlive(cmdPid)) await new Promise((resolve) => setTimeout(resolve, 100));
    const alive = processAlive(cmdPid);
    expect(alive).toBe(false);
    expect(existsSync(`${registered.logPath}.exit`)).toBe(true);
  }, 40_000);
});

describe("detach cancel waits for the whole group", () => {
  it("writes the exit file only after a worker that ignores TERM is dead", async () => {
    const dir = tempDir("ravi-cancelwait-");
    const workerFile = join(dir, "worker.pid");
    const scriptPath = scriptPathFor(300);
    const command = `sh -c 'trap "" TERM; sleep 25' & echo $! > ${workerFile}; trap 'exit 0' TERM; wait`;
    const result = runWrapper(scriptPath, command, { detachAfterMs: 300 });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const runner = new JobsRunner({ notifySession: async () => undefined });
    expect(await runner.killJob(id!)).toBe(true);
    const exitFile = `${registered.logPath}.exit`;
    const deadline = Date.now() + 20_000;
    while (!existsSync(exitFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(existsSync(exitFile)).toBe(true);
    const workerPid = Number.parseInt(readFileSync(workerFile, "utf8").trim(), 10);
    const alive = processAlive(workerPid);
    // O exit só existe depois de o grupo inteiro sumir: o worker já está morto neste instante.
    expect(alive).toBe(false);
  }, 40_000);
});

describe("detach deadline: lifecycle owner", () => {
  it("the natural exit survives a runner that resumes long after the command finished", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 1; exit 37", {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "2500" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const runnerPid = registered.pid!;
    // Runner parado: o comando termina e grava o exit natural sem ser colhido; o
    // aviso de prazo chega junto com a retomada, na ordem do escalonamento ruim.
    process.kill(runnerPid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 3_800));
    process.kill(runnerPid, "SIGCONT");
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 30_000);

  it("a lost claim means the natural exit wins: the deadline never stamps 124 over a command that already decided", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 2.2; exit 37", {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "1000" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    // Quem grava o exit natural toma o claim primeiro; aqui o claim é tomado por fora para
    // fixar a ordem "o comando decidiu antes do prazo", sem depender de relógio.
    mkdirSync(`${registered.logPath}.exit.claim`);
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 30_000);

  it("a runner delayed past the deadline cannot turn a late success into a success: the timer decides at the real time", async () => {
    const scriptPath = scriptPathFor(200);
    const result = runWrapper(scriptPath, "sleep 3; exit 0", {
      detachAfterMs: 200,
      env: { RAVI_JOBS_DEADLINE_MS: "1800" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    process.kill(registered.pid!, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 4_300));
    process.kill(registered.pid!, "SIGCONT");
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 20_000);
    expect(finished.exitCode).toBe(124);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(true);
  }, 40_000);

  it("a group leader delayed after the command exited cannot turn an early exit into 124", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 1.2; exit 37", {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "3000" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const cmdPidFile = `${registered.logPath}.exit.cmdpid`;
    const cmdDeadline = Date.now() + 5_000;
    while (!existsSync(cmdPidFile) && Date.now() < cmdDeadline) await new Promise((resolve) => setTimeout(resolve, 50));
    const cmdPid = Number.parseInt(readFileSync(cmdPidFile, "utf8").trim(), 10);
    // O líder do grupo é o pai do comando.
    const leaderPid = Number.parseInt(
      spawnSync("ps", ["-o", "ppid=", "-p", String(cmdPid)], { encoding: "utf8" }).stdout.trim(),
      10,
    );
    // Líder do grupo (quem espera o comando e grava o exit natural) parado: o comando termina
    // e vira zumbi; o prazo (3,3 s) vence antes de o líder poder gravar o exit.
    process.kill(leaderPid, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 4_300));
    process.kill(leaderPid, "SIGCONT");
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 20_000);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 40_000);

  it("refuses to start the command when there is no setsid and no perl to supervise its group", () => {
    const dir = tempDir("ravi-nogroup-");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const marker = join(dir, "ran");
    for (const tool of [
      "sh",
      "date",
      "mkdir",
      "cat",
      "rm",
      "head",
      "tr",
      "cut",
      "sleep",
      "mv",
      "sed",
      "awk",
      "ps",
      "env",
      "bun",
      "true",
      "touch",
    ]) {
      const found = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
      if (found) symlinkSync(found, join(bin, tool));
    }
    const scriptPath = scriptPathFor(25_000);
    const result = spawnSync(scriptPath, ["--session", SESSION, "--", `touch ${marker}`], {
      encoding: "utf8",
      timeout: 30_000,
      env: { PATH: bin, HOME: process.env.HOME ?? dir, RAVI_STATE_DIR: dir, RAVI_JOBS_CLI: `bun ${FAKE_CLI}` },
    });
    expect(result.status).toBe(126);
    expect(`${result.stdout}${result.stderr}`).toContain("sem setsid nem perl");
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("kills a worker that ignores TERM and outlives its leader before the job closes", async () => {
    const dir = tempDir("ravi-survivor-");
    const workerFile = join(dir, "worker.pid");
    const scriptPath = scriptPathFor(300);
    const command = `sh -c 'trap "" TERM; sleep 25' & echo $! > ${workerFile}; trap 'exit 0' TERM; wait`;
    const result = runWrapper(scriptPath, command, { detachAfterMs: 300, env: { RAVI_JOBS_DEADLINE_MS: "1500" } });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 20_000);
    expect(finished.exitCode).toBe(124);
    const workerPid = Number.parseInt(readFileSync(workerFile, "utf8").trim(), 10);
    // O job só fecha depois de o grupo inteiro sumir: o worker que ignorava TERM morreu por KILL.
    expect(processAlive(workerPid)).toBe(false);
  }, 40_000);

  it("reports a known lower bound of CPU for the command that was killed", async () => {
    const scriptPath = scriptPathFor(300);
    const command = "i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done; sleep 30";
    const result = runWrapper(scriptPath, command, { detachAfterMs: 300, env: { RAVI_JOBS_DEADLINE_MS: "4000" } });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 20_000);
    expect(finished.exitCode).toBe(124);
    const deliveries: string[] = [];
    const runner = new JobsRunner({ notifySession: async (_job, summary) => void deliveries.push(summary) });
    await runner.handleJobFinished(id!);
    const cpuMatch = deliveries[0]?.match(/\(soma\): ([0-9.]+) s/);
    expect(cpuMatch).not.toBeNull();
    // O comando gastou CPU de verdade (laço de 2M iterações) antes do prazo.
    expect(Number.parseFloat(cpuMatch?.[1] ?? "0")).toBeGreaterThan(0.3);
  }, 40_000);

  it("reads a zero-padded deadline as decimal and does not disable the protection", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "RAVI_JOBS_DEADLINE_MS=0001900 sleep 60", { detachAfterMs: 300 });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.exitCode).toBe(124);
  }, 30_000);

  it("counts the deadline from the detach: a short deadline does not kill the synchronous path", () => {
    const scriptPath = scriptPathFor(2_000);
    const result = runWrapper(scriptPath, "sleep 1; printf ok", {
      detachAfterMs: 2_000,
      env: { RAVI_JOBS_DEADLINE_MS: "450" },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("ok");
  }, 20_000);

  it("returns the exit that the runner recorded when the wrapper resumes after the detach timer", async () => {
    const scriptPath = scriptPathFor(300);
    const proc = spawn(scriptPath, ["--session", SESSION, "--", "sleep 0.6; exit 37"], {
      env: { ...process.env, RAVI_JOBS_CLI: `bun ${FAKE_CLI}`, RAVI_JOBS_DETACH_AFTER_MS: "300" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    proc.stdout.on("data", (chunk) => {
      out += String(chunk);
    });
    const exited = new Promise<number | null>((resolve) => proc.on("close", (code) => resolve(code)));
    // Embrulho parado: o timer de destaque e o comando seguem, o exit é gravado, e só então o wrapper retoma.
    await new Promise((resolve) => setTimeout(resolve, 100));
    process.kill(proc.pid as number, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    process.kill(proc.pid as number, "SIGCONT");
    const code = await exited;
    for (const job of jobsForSession()) trackJob(job);
    expect(code).toBe(37);
    expect(out).not.toContain("[detached]");
  }, 30_000);
});

describe("detach deadline", () => {
  it("kills the command group at the deadline and closes the job failed with DEADLINE_EXCEEDED, never exit 0", async () => {
    const dir = tempDir("ravi-deadline-");
    const pidFile = join(dir, "child.pid");
    const scriptPath = scriptPathFor(300);
    // O comando trata TERM com `exit 0`: sem a regra do prazo, o job fecharia como sucesso.
    const grandchildFile = join(dir, "grandchild.pid");
    const command = `echo $$ > ${pidFile}; trap 'exit 0' TERM; sleep 60 & echo $! > ${grandchildFile}; wait`;
    const result = runWrapper(scriptPath, command, {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "2000" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));

    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.status).toBe("failed");
    expect(finished.exitCode).toBe(124);

    const deliveries: string[] = [];
    const runner = new JobsRunner({ notifySession: async (_job, summary) => void deliveries.push(summary) });
    await runner.handleJobFinished(id!);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toContain("DEADLINE_EXCEEDED");
    expect(deliveries[0]).toContain("prazo de 2 s");
    expect(deliveries[0]).toContain("CPU");

    // O grupo inteiro morreu: nem o shell do comando nem o `sleep` ficam para trás.
    const childPid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10);
    expect(processAlive(childPid)).toBe(false);
    // O neto (`sleep 60`) só morre se o sinal alcançou o GRUPO, não só o pid do shell.
    const grandchildPid = Number.parseInt(readFileSync(grandchildFile, "utf8").trim(), 10);
    expect(processAlive(grandchildPid)).toBe(false);
  }, 30_000);

  it("takes the deadline from a RAVI_JOBS_DEADLINE_MS prefix on the command, which is all an agent can reach", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "RAVI_JOBS_DEADLINE_MS=1500 sleep 60", { detachAfterMs: 300 });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.status).toBe("failed");
    expect(finished.exitCode).toBe(124);
  }, 30_000);

  it("never stamps a deadline on a command that finished by itself first: the written exit wins", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 1.2; printf done", {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "4000" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "failed" || job.status === "succeeded", 15_000);
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
    // Passado o prazo, o watchdog já não existe: nenhum marcador aparece depois.
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 30_000);

  it("RAVI_JOBS_DEADLINE_MS=0 turns the deadline off", async () => {
    const scriptPath = scriptPathFor(300);
    const result = runWrapper(scriptPath, "sleep 2.5; printf ok", {
      detachAfterMs: 300,
      env: { RAVI_JOBS_DEADLINE_MS: "0" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    trackJob(await waitForJob(id!, (job) => job.pid !== null));
    const finished = await waitForJob(id!, (job) => job.status === "succeeded" || job.status === "failed", 15_000);
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
  }, 30_000);
});
