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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  it("passes the reserved job id to the command before it detaches", async () => {
    const result = runWrapper(scriptPathFor(300), 'echo "$RAVI_DETACHED_JOB_ID"; sleep 1.5', {
      detachAfterMs: 300,
      env: { RAVI_DETACHED_JOB_ID: "job_outer" },
    });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const job = trackJob(await waitForJob(id!, (row) => row.status === "succeeded"));
    expect(readFileSync(job.logPath, "utf8").trim()).toBe(id!);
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
    // The command must outlive the registration on any machine: it waits for a gate the test opens
    // only after the wrapper returned. A fixed `sleep` raced the fake CLI's startup (flaky under load).
    const gate = join(tempDir("ravi-detach-gate-"), "release");
    const result = runWrapper(
      scriptPath,
      `i=0; while [ ! -e '${gate}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; printf done`,
      {
        detachAfterMs: 300,
        env: { RAVI_TEST_FAKE_CLI_REGISTER_FAILS: "1" },
      },
    );
    writeFileSync(gate, "");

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

  it("keeps the real outcome when the command finishes while a refused registration is in flight", async () => {
    const scriptPath = scriptPathFor(300);
    const dir = tempDir("ravi-detach-race-");
    const marker = join(dir, "register-entered");
    const cliLog = join(dir, "cli.log");
    // The command cannot finish before the wrapper called `register` (it waits for the marker the fake
    // CLI writes on entry, bounded so a broken wrapper fails loudly instead of hanging). The fake CLI
    // then holds `register` until the command's exit file exists and only THEN refuses it (exit 3):
    // the wrapper must return the real outcome (done, 4), never "not registered". Moving the refusal
    // branch (ravi-jobs-exec.sh:827) above the finished branch (817) makes this test fail.
    const result = runWrapper(
      scriptPath,
      `i=0; while [ ! -e '${marker}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; [ -e '${marker}' ] || exit 99; printf done; exit 4`,
      {
        detachAfterMs: 300,
        env: {
          RAVI_TEST_FAKE_CLI_REGISTER_MARKER: marker,
          RAVI_TEST_FAKE_CLI_REGISTER_WAITS_FOR_EXIT: "1",
          RAVI_TEST_FAKE_CLI_REGISTER_FAILS: "1",
          RAVI_TEST_FAKE_CLI_LOG: cliLog,
        },
      },
    );

    // Evidence that the refusal really was in flight: register was called and the marker exists.
    expect(existsSync(marker)).toBe(true);
    expect(readFileSync(cliLog, "utf8")).toContain("jobs register");
    expect(result.status).toBe(4);
    expect(result.stdout).toContain("done");
    expect(result.stdout).not.toContain("[detached-untracked]");
    expect(result.stdout).not.toContain("o job não foi registrado");
    expect(jobsForSession()).toEqual([]);
  }, 30_000);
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

describe("detach deadline", () => {
  async function runDetached(command: string, options: { env?: Record<string, string>; detachAfterMs?: number } = {}) {
    const scriptPath = scriptPathFor(options.detachAfterMs ?? 300);
    const result = runWrapper(scriptPath, command, { detachAfterMs: options.detachAfterMs ?? 300, env: options.env });
    const id = detachedJobId(result.stdout);
    expect(id).toBeTruthy();
    const registered = trackJob(await waitForJob(id!, (job) => job.pid !== null));
    return { id: id!, registered };
  }

  async function settled(id: string, timeoutMs = 25_000): Promise<JobRecord> {
    return waitForJob(
      id,
      (job) => job.status === "failed" || job.status === "succeeded" || job.status === "killed",
      timeoutMs,
    );
  }

  it("kills the whole group at the deadline, closes the job failed/124 with DEADLINE_EXCEEDED and the group CPU, and no worker is left", async () => {
    const dir = tempDir("ravi-deadline-");
    const workerFile = join(dir, "worker.pid");
    const termFile = join(dir, "term.seen");
    // Laço de CPU, um worker que ignora TERM e um comando que trata TERM com `exit 0`.
    const command = `sh -c 'trap "" TERM; sleep 25' & echo $! > ${workerFile}; trap 'echo term > ${termFile}; exit 0' TERM; i=0; while [ $i -lt 2000000 ]; do i=$((i+1)); done; sleep 30 & wait`;
    const { id } = await runDetached(command, { env: { RAVI_JOBS_DEADLINE_MS: "4000" } });
    const finished = await settled(id);
    expect(finished.status).toBe("failed");
    expect(finished.exitCode).toBe(124);

    const deliveries: string[] = [];
    const runner = new JobsRunner({ notifySession: async (_job, summary) => void deliveries.push(summary) });
    await runner.handleJobFinished(id);
    expect(deliveries[0]).toContain("DEADLINE_EXCEEDED");
    expect(deliveries[0]).toContain("prazo de 4 s");
    const cpuMatch = deliveries[0]?.match(/\(soma\): ([0-9.]+) s/);
    expect(cpuMatch).not.toBeNull();
    expect(Number.parseFloat(cpuMatch?.[1] ?? "0")).toBeGreaterThan(0.3);
    // O TERM chegou ao comando antes do KILL (encerramento limpo primeiro, como no cancelamento).
    expect(existsSync(termFile)).toBe(true);
    // O worker que ignorava TERM morreu por KILL ao grupo, como no cancelamento.
    const workerPid = Number.parseInt(readFileSync(workerFile, "utf8").trim(), 10);
    expect(processAlive(workerPid)).toBe(false);
  }, 60_000);

  it("a call already detached as a job keeps running when the runtime that started it ends (own deadline only)", async () => {
    const stateDir = process.env.RAVI_STATE_DIR;
    expect(stateDir).toBeTruthy();
    const tree = `rt_${"fedcba9876543210".repeat(2)}`;
    const markDir = join(stateDir!, "runtime-trees");
    mkdirSync(markDir, { recursive: true });
    const mark = join(markDir, tree);
    writeFileSync(mark, "{}\n");
    cleanupDirs.push(mark);
    const { id } = await runDetached("sleep 5; printf ok", {
      env: { RAVI_JOBS_DEADLINE_MS: "60000", RAVI_RUNTIME_TREE: tree },
    });
    // The runtime ends while the job runs: the job is a Ravi job now, owned by the jobs runner.
    rmSync(mark, { force: true });
    const finished = await settled(id);
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
    expect(existsSync(`${finished.logPath}.exit.runtime_ended`)).toBe(false);
  }, 40_000);

  it("a command that exits before the deadline keeps its own exit code", async () => {
    const { id } = await runDetached("sleep 1; exit 37", { env: { RAVI_JOBS_DEADLINE_MS: "2500" } });
    const finished = await settled(id);
    expect(finished.exitCode).toBe(37);
    await new Promise((resolve) => setTimeout(resolve, 3_500));
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 30_000);

  it("a command that already exited with 37 before the deadline keeps 37 even if the runner only resumes after the deadline", async () => {
    const { id, registered } = await runDetached("sleep 1; exit 37", { env: { RAVI_JOBS_DEADLINE_MS: "2500" } });
    // Runner parado: o comando sai com 37 (vira zumbi, não colhido) bem antes do prazo (2,8 s) e o
    // watchdog vence o relógio com o runner ainda parado. O comando já tinha terminado: vale o 37.
    process.kill(registered.pid!, "SIGSTOP");
    await new Promise((resolve) => setTimeout(resolve, 4_300));
    process.kill(registered.pid!, "SIGCONT");
    const finished = await settled(id);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 40_000);

  it("the watchdog stops with the runner: a forced (KILL) cancel does not leave it sleeping until the deadline", async () => {
    const { id, registered } = await runDetached("trap '' TERM; while :; do sleep 0.2; done", {
      env: { RAVI_JOBS_DEADLINE_MS: "600000" },
    });
    const runner = new JobsRunner({ notifySession: async () => undefined });
    expect(await runner.killJob(id)).toBe(true);
    await settled(id, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 4_500));
    const listing = spawnSync("ps", ["-A", "-o", "command="], { encoding: "utf8" }).stdout;
    expect(listing.includes(`--__watchdog`) && listing.includes(`${registered.logPath}.exit `)).toBe(false);
  }, 40_000);

  it("fails closed: a delayed claim helper or a failing process scan never turns an exited 37 into 124", async () => {
    const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
    const realMkdir = spawnSync("sh", ["-c", "command -v mkdir"], { encoding: "utf8" }).stdout.trim();
    const shims = tempDir("ravi-shims-");
    // mkdir só atrasa quando quem o chama é o runner (o auxiliar de claim dele); o do watchdog segue normal.
    writeFileSync(
      join(shims, "mkdir"),
      `#!/bin/sh\ncase "$*" in *.claim*) parent=$(${realPs} -ww -o command= -p "$PPID" 2>/dev/null); case "$parent" in *--__runner*) sleep 4 ;; esac ;; esac\nexec ${realMkdir} "$@"\n`,
      { mode: 0o755 },
    );
    const delayed = await runDetached("sleep 1; exit 37", {
      env: { RAVI_JOBS_DEADLINE_MS: "1500", PATH: `${shims}:${process.env.PATH}` },
    });
    const delayedDone = await settled(delayed.id);
    expect(delayedDone.exitCode).toBe(37);
    expect(existsSync(`${delayedDone.logPath}.exit.deadline`)).toBe(false);

    // Varredura indisponível (a consulta de prova do comando falha): inconclusivo, o comando
    // segue até o fim e fecha com o exit real; nada é morto nem declarado 124.
    const psShims = tempDir("ravi-psshim-");
    writeFileSync(join(psShims, "ps"), `#!/bin/sh\ncase "$*" in *stat=*ppid=*) exit 1 ;; esac\nexec ${realPs} "$@"\n`, {
      mode: 0o755,
    });
    const failing = await runDetached("sleep 3; exit 37", {
      env: { RAVI_JOBS_DEADLINE_MS: "1000", PATH: `${psShims}:${process.env.PATH}` },
    });
    const failingDone = await settled(failing.id);
    expect(failingDone.exitCode).toBe(37);
    expect(existsSync(`${failingDone.logPath}.exit.deadline`)).toBe(false);
  }, 60_000);

  it("a failed identity check right before the TERM publishes no deadline marker and keeps the command's own exit", async () => {
    const realPs = spawnSync("sh", ["-c", "command -v ps"], { encoding: "utf8" }).stdout.trim();
    const shims = tempDir("ravi-lastcheck-");
    const counter = join(shims, "count");
    // A consulta de identidade do runner (`ps -ww -o command= -p <pid>`) é a última antes do TERM:
    // a 4ª chamada (a do runner no arranque + 3 do watchdog) ela falha uma única vez.
    writeFileSync(
      join(shims, "ps"),
      `#!/bin/sh\ncase "$*" in *-ww*command=*) n=$(cat ${counter} 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${counter}; [ "$n" = "$FAIL_AT" ] && exit 1 ;; esac\nexec ${realPs} "$@"\n`,
      { mode: 0o755 },
    );
    // Prazo 1,3 s com fatias de 2 s: queries de identidade: (1) fim da 1ª fatia... a falha mira a
    // consulta imediatamente antes do TERM (a de número 2: após a fatia e antes do kill).
    const done = await runDetached("sleep 3; exit 37", {
      env: { RAVI_JOBS_DEADLINE_MS: "1000", FAIL_AT: "4", PATH: `${shims}:${process.env.PATH}` },
    });
    const finished = await settled(done.id);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 40_000);

  it("an orphan watchdog never signals a group whose leader is not this run's runner (pid reuse)", async () => {
    const dir = tempDir("ravi-pidreuse-");
    // Líder de grupo alheio que "reusou" o pid do runner morto: sessão própria, com um filho vivo no
    // grupo (parece um comando em andamento), mas sem relação com a run.
    const decoy = spawn("perl", ["-MPOSIX", "-e", 'POSIX::setsid(); exec "sh", "-c", "sleep 100 & wait"'], {
      stdio: "ignore",
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    const decoyPid = decoy.pid as number;
    const scriptPath = scriptPathFor(300);
    const exitFile = join(dir, "log.exit");
    // Watchdog direto, com prazo curto (0,8 s): vence logo depois de o decoy existir.
    const watchdog = spawnSync(
      scriptPath,
      ["--__watchdog", String(decoyPid), exitFile, join(dir, "detach"), join(dir, "job_id"), "800", "800"],
      {
        encoding: "utf8",
        timeout: 20_000,
        env: { ...process.env, RAVI_JOBS_CLI: "true", RAVI_STATE_DIR: dir },
      },
    );
    expect(watchdog.status).toBe(0);
    const alive = processAlive(decoyPid);
    // Limpa o grupo inteiro do decoy (líder e filho), também quando uma asserção falha.
    try {
      process.kill(-decoyPid, "SIGKILL");
    } catch {
      // no-cause: o grupo pode já ter sumido; o que importa é não deixar o filho órfão.
    }
    expect(alive).toBe(true);
    expect(existsSync(`${exitFile}.deadline`)).toBe(false);
    expect(existsSync(exitFile)).toBe(false);
    // Not even recorded as a reaped leftover: the group is not ours.
    expect(existsSync(join(dir, "jobs", "reaped.log"))).toBe(false);
  }, 30_000);

  it("a lost claim means the natural exit wins: the deadline never stamps 124 over a command that already decided", async () => {
    const { id, registered } = await runDetached("sleep 2.2; exit 37", { env: { RAVI_JOBS_DEADLINE_MS: "1000" } });
    // Quem decide primeiro toma o claim; aqui ele é tomado por fora para fixar a ordem sem relógio.
    mkdirSync(`${registered.logPath}.exit.claim`);
    const finished = await settled(id);
    expect(finished.exitCode).toBe(37);
    expect(existsSync(`${finished.logPath}.exit.deadline`)).toBe(false);
  }, 30_000);

  it("takes the deadline from a prefix on the command; a 0 prefix beats a short environment value; zeros are decimal", async () => {
    const prefixed = await runDetached("RAVI_JOBS_DEADLINE_MS=1500 sleep 60");
    const prefixedDone = await settled(prefixed.id);
    expect(prefixedDone.exitCode).toBe(124);
    // O arquivo de exit (a verdade do desfecho) também fica em 124: o runner não o sobrescreve com o TERM.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(readFileSync(`${prefixedDone.logPath}.exit`, "utf8").trim()).toBe("124");
    const padded = await runDetached("RAVI_JOBS_DEADLINE_MS=0001900 sleep 60");
    expect((await settled(padded.id)).exitCode).toBe(124);
    const off = await runDetached("RAVI_JOBS_DEADLINE_MS=0 sleep 3; printf ok", {
      env: { RAVI_JOBS_DEADLINE_MS: "1000" },
    });
    const finished = await settled(off.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
  }, 60_000);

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
    // Sincroniza por arquivo, não por relógio: para o wrapper assim que o runner publicou o pid
    // (antes do timer de destaque) e só o libera depois de o runner ter gravado o exit.
    const runsRoot = join(process.env.RAVI_STATE_DIR ?? "", "jobs", "runs");
    const findRunDir = (): string | null => {
      try {
        const name = readdirSync(runsRoot).find((entry) => entry.startsWith(`run_${proc.pid}_`));
        return name ? join(runsRoot, name) : null;
      } catch {
        // no-cause: o diretório da run ainda não existe; o laço de espera tenta de novo.
        return null;
      }
    };
    const waitFor = async (predicate: () => boolean, label: string) => {
      const limit = Date.now() + 10_000;
      while (!predicate()) {
        if (Date.now() > limit) throw new Error(`timeout waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await waitFor(() => {
      const dir = findRunDir();
      return dir !== null && existsSync(join(dir, "pid"));
    }, "runner pid");
    const runDir = findRunDir() as string;
    process.kill(proc.pid as number, "SIGSTOP");
    try {
      await waitFor(() => existsSync(join(runDir, "log.exit")), "runner exit file");
    } finally {
      // Sempre libera o wrapper, mesmo se a espera estourar: parado ele ficaria para sempre.
      process.kill(proc.pid as number, "SIGCONT");
    }
    const code = await exited;
    for (const job of jobsForSession()) trackJob(job);
    expect(code).toBe(37);
    expect(out).not.toContain("[detached]");
  }, 30_000);

  it("a huge prefix deadline is capped at 30 days, not wrapped around into an immediate kill", async () => {
    const { id } = await runDetached("RAVI_JOBS_DEADLINE_MS=9223372036854775807 sleep 2; printf ok");
    const finished = await settled(id);
    expect(finished.status).toBe("succeeded");
    expect(finished.exitCode).toBe(0);
  }, 30_000);

  it("says so when the host ps cannot identify the runner, and runs without a deadline instead of staying silent", () => {
    const shims = tempDir("ravi-psblind-");
    writeFileSync(join(shims, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const scriptPath = scriptPathFor(25_000);
    const result = runWrapper(scriptPath, "sleep 1.5; printf ok", {
      detachAfterMs: 25_000,
      env: { RAVI_JOBS_DEADLINE_MS: "400", PATH: `${shims}:${process.env.PATH}` },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("ok");
    expect(result.stdout).toContain("NÃO será aplicado");
  }, 30_000);

  it("refuses to start the command when there is no setsid and no perl to supervise the deadline", () => {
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
});
