/**
 * Runner de jobs: quem é dono do processo.
 *
 * O job é despachado pelo daemon (líder), não pelo processo do CLI. É isso que
 * permite destacar o comando, observar o desfecho e entregá-lo na sessão muito
 * depois de o pedido ter sido feito.
 *
 * O CLI só cria o registro e publica `ravi.jobs.start`. Se ninguém estiver escutando
 * (daemon fora), o job fica `pending` e é liquidado no próximo start.
 */

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, openSync, closeSync, readFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import { nats } from "../nats.js";
import { publishSessionPrompt } from "../omni/session-stream.js";
import { filterAgentRuntimeBaseEnv } from "../runtime/agent-env-policy.js";
import { spawnedAutomationEnv } from "../runtime/turn-origin.js";
import { logger } from "../utils/logger.js";
import {
  dbClaimJobDelivery,
  dbFinishJob,
  dbGetJob,
  dbListJobs,
  dbListRunningJobs,
  dbListUndeliveredJobs,
  dbMarkJobNotified,
  dbMarkJobRunning,
  dbRecordJobDeliveryFailure,
} from "./store.js";
import { isJobTerminal, type JobRecord } from "./types.js";
import { jobStatusFromExitCode, readJobCommandPgid, readJobDeadlineState, readJobExitState } from "./detach.js";
import { sweepJobContinuations } from "./continuation.js";

const log = logger.child("jobs:runner");

export const JOB_START_TOPIC = "ravi.jobs.start";
export const JOB_KILL_TOPIC = "ravi.jobs.kill";
/** Publicado pelo processo que terminou o comando (o shell do detach). */
export const JOB_FINISHED_TOPIC = "ravi.jobs.finished";

/** Depois disso, quem ignorou SIGTERM recebe SIGKILL. */
export const KILL_ESCALATION_MS = 5_000;
/** Depois do KILL ao comando, o runner tem este prazo para gravar o exit antes de levar KILL também. */
export const KILL_RUNNER_GRACE_MS = 2_000;

/** Tail que acompanha o aviso de conclusão. Suficiente para decidir, não para afogar. */
export const JOB_RESULT_TAIL_CHARS = 2_000;
/**
 * Tentativas de entregar um desfecho antes de desistir. O reconcile roda a cada
 * 30 s, então isto cobre alguns minutos de fila fora do ar; depois disso a linha
 * fica com `delivery_error` como registro de quem ficou sem resposta.
 */
export const JOB_DELIVERY_MAX_ATTEMPTS = 20;

/**
 * Uma entrega `inflight` mais velha que isto é de quem morreu ou travou no meio
 * da publicação, e o reconcile pode retomá-la.
 *
 * Precisa ser menor que a janela de deduplicação do SESSION_PROMPTS menos o
 * intervalo do reconcile (30 s): o stream tem `max_age` de 60 s, e a janela de
 * duplicatas do JetStream nunca passa do `max_age`. Com 30 s, a retomada cai
 * entre 30 s e 60 s depois da reserva, dentro da janela — se a primeira
 * publicação chegou à fila, a segunda colide com a chave e é descartada.
 * Depois da janela (daemon fora por mais de um minuto com entrega em voo) a
 * garantia volta a ser "pelo menos uma vez".
 */
export const JOB_DELIVERY_INFLIGHT_STALE_MS = 30_000;

/** Chave estável do desfecho de um job: toda publicação dele carrega a mesma. */
export function jobOutcomeMessageId(jobId: string): string {
  return `job:${jobId}:done`;
}

export interface JobOutcomeDelivery {
  /** Id de deduplicação da publicação; igual em toda tentativa do mesmo job. */
  messageId: string;
}

/**
 * Env completo com que um job começa: sempre o env filtrado de um runtime de
 * agent (`runtime/agent-env-policy.ts`). O comando roda no daemon e a saída
 * volta para quem pediu, então herdar o env do daemon devolveria os segredos
 * dele. Não há exceção para o operador: o daemon não consegue provar quem
 * pediu um job (o `ravi` do terminal roda local, e a credencial padrão é de um
 * agent). Segredo que um job precisa vem de `RAVI_AGENT_ENV_PASSTHROUGH`, só
 * para nome sem prefixo de provedor: `CLAUDE_*`, `ANTHROPIC_*`, `CODEX_*`,
 * `PI_*` e `GROK_*` são do runtime do agente e nunca chegam a job, nem pela
 * passthrough (o filtro roda sem provedor). O broker de credenciais ainda não
 * tem caminho testado para job. Em todos, o job age em nome dele mesmo.
 */
export function buildJobEnv(
  job: Pick<JobRecord, "id">,
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return { ...filterAgentRuntimeBaseEnv(baseEnv), ...spawnedAutomationEnv("job", job.id) };
}

export interface JobsRunnerOptions {
  /** Injetável para teste. Recebe o env completo do processo (ver `buildJobEnv`). */
  spawnCommand?: (
    command: string,
    cwd: string | null,
    logPath: string,
    env: Record<string, string>,
  ) => { pid: number | null; onExit: (cb: (code: number | null, signal: string | null) => void) => void };
  notifySession?: (job: JobRecord, summary: string, delivery: JobOutcomeDelivery) => Promise<void>;
  now?: () => number;
}

interface SpawnedJob {
  pid: number | null;
}

export class JobsRunner {
  private running = false;
  private readonly jobs = new Map<string, SpawnedJob>();
  /** Jobs cujo kill foi pedido: o desfecho não pode ser confundido com falha própria. */
  private readonly killRequested = new Set<string>();
  private subscription: { unsubscribe?: () => void } | undefined;
  private reconcileTimer: ReturnType<typeof setInterval> | undefined;
  private readonly spawnCommand: NonNullable<JobsRunnerOptions["spawnCommand"]>;
  private readonly notify: NonNullable<JobsRunnerOptions["notifySession"]>;
  private readonly now: () => number;

  constructor(options: JobsRunnerOptions = {}) {
    this.spawnCommand = options.spawnCommand ?? defaultSpawnCommand;
    this.notify = options.notifySession ?? defaultNotifySession;
    this.now = options.now ?? Date.now;
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Jobs que ficaram pendentes/rodando de um daemon anterior.
    await this.reconcileOrphans();

    this.subscription = nats.subscribe(JOB_START_TOPIC) as unknown as { unsubscribe?: () => void };
    void this.consumeStartRequests();
    void this.consumeKillRequests();
    void this.consumeFinishedRequests();

    this.reconcileTimer = setInterval(() => {
      void this.reconcileOrphans();
    }, 30_000);
    this.reconcileTimer.unref?.();
    log.info("Jobs runner started");
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.reconcileTimer) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = undefined;
    }
    this.subscription?.unsubscribe?.();
    this.subscription = undefined;
    log.info("Jobs runner stopped", { tracked: this.jobs.size });
  }

  /** Marca rodando e começa a observar o desfecho. */
  startJob(jobId: string): boolean {
    if (!this.running) return false;
    const job = dbGetJob(jobId);
    if (!job || isJobTerminal(job.status)) return false;
    if (this.jobs.has(jobId)) return true;

    let spawned: { pid: number | null; onExit: (cb: (code: number | null, signal: string | null) => void) => void };
    try {
      // O job age em nome dele mesmo, nunca como o terminal do operador.
      spawned = this.spawnCommand(job.command, job.cwd, job.logPath, buildJobEnv(job));
    } catch (error) {
      dbFinishJob(jobId, { status: "failed", exitCode: null, signal: null });
      appendFileSync(
        job.logPath,
        `\n[jobs] falha ao iniciar: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      log.warn("Job failed to spawn", { jobId, error });
      return false;
    }

    dbMarkJobRunning(jobId, spawned.pid);
    this.jobs.set(jobId, { pid: spawned.pid });

    spawned.onExit((exitCode, signal) => {
      this.jobs.delete(jobId);
      const status = signal ? "killed" : exitCode === 0 ? "succeeded" : "failed";
      dbFinishJob(jobId, { status, exitCode, signal });
      const finished = dbGetJob(jobId);
      if (!finished) return;
      log.info("Job finished", { jobId, status, exitCode, signal, sessionName: finished.sessionName });
      void this.deliverOutcome(finished);
    });

    log.info("Job started", { jobId, pid: spawned.pid, sessionName: job.sessionName, origin: job.origin });
    return true;
  }

  /**
   * Entrega o desfecho na sessão que pediu. Sem sessão, não há para quem avisar.
   *
   * Várias rotas veem o mesmo desfecho (o tópico publicado pelo CLI, o reconcile,
   * o kill), e a publicação é assíncrona. Por isso a entrega é reservada no banco
   * ANTES do await: quem não leva a reserva não publica. Reler `notifiedAt` não
   * bastava — ele só é gravado depois da publicação, e nesse intervalo uma
   * segunda rota publicava o mesmo job e a sessão rodava dois turnos.
   */
  private async deliverOutcome(job: JobRecord): Promise<void> {
    if (!job.sessionName) return;
    const claimed = dbClaimJobDelivery(job.id, { staleAfterMs: JOB_DELIVERY_INFLIGHT_STALE_MS, now: this.now() });
    if (!claimed) return;
    const current = dbGetJob(job.id);
    if (!current?.sessionName) return;
    try {
      await this.notify(current, buildJobOutcomeSummary(current), { messageId: jobOutcomeMessageId(current.id) });
      dbMarkJobNotified(current.id);
    } catch (error) {
      // Nunca engolir: a linha guarda o motivo e o reconcile tenta de novo.
      const reason = error instanceof Error ? error.message : String(error);
      dbRecordJobDeliveryFailure(current.id, reason);
      log.error("Could not deliver job outcome to session; will retry", {
        jobId: current.id,
        sessionName: current.sessionName,
        attempts: current.deliveryAttempts + 1,
        error,
      });
    }
  }

  /**
   * Um job terminou fora do daemon (detach) e avisou pelo tópico.
   *
   * Idempotente: o `finish` do CLI pode chegar duas vezes, e o reconcile pode
   * ter chegado antes. Quem já foi avisado não é avisado de novo.
   */
  async handleJobFinished(jobId: string): Promise<void> {
    const job = dbGetJob(jobId);
    if (!job) return;
    if (!isJobTerminal(job.status)) this.finishFromExitState(job);
    const finished = dbGetJob(jobId);
    if (!finished || !isJobTerminal(finished.status) || finished.notifiedAt) return;
    await this.deliverOutcome(finished);
  }

  /**
   * O shell que rodou o comando escreveu o exit code. Esse arquivo é a verdade:
   * `pid vivo` não distingue comando terminando de processo reutilizado, e
   * `signal` não é adivinhável a partir do banco.
   */
  private finishFromExitState(job: JobRecord): boolean {
    const state = readJobExitState(job.logPath);
    if (!state) return false;
    dbFinishJob(job.id, {
      status: jobStatusFromExitCode(state.exitCode),
      exitCode: state.exitCode,
      signal: state.signal,
    });
    return true;
  }

  async killJob(jobId: string): Promise<boolean> {
    const job = dbGetJob(jobId);
    if (!job || isJobTerminal(job.status)) return false;
    this.killRequested.add(jobId);
    const pid = this.jobs.get(jobId)?.pid ?? job.pid ?? null;
    if (!pid) {
      dbFinishJob(jobId, { status: "killed", exitCode: null, signal: "SIGTERM" });
      return true;
    }
    const signalled = killProcessGroup(pid);
    if (!signalled) return false;
    // SIGTERM não é garantia: um processo que ignora o sinal deixaria o job
    // "running" para sempre, e o desfecho nunca chegaria na sessão.
    // O comando do detach vive em grupo próprio (o runner publica o pgid): TERM
    // vai aos dois grupos e, na escalada, o KILL vai PRIMEIRO ao grupo do comando
    // e só depois ao do runner, para o runner ainda gravar o exit antes de morrer.
    const commandPgid = readJobCommandPgid(job.logPath);
    if (commandPgid && isPidAlive(commandPgid)) killProcessGroup(commandPgid);
    const escalation = setTimeout(() => {
      if (commandPgid && isPidAlive(commandPgid)) killProcessGroup(commandPgid, "SIGKILL");
      const runnerEscalation = setTimeout(() => {
        if (isPidAlive(pid)) killProcessGroup(pid, "SIGKILL");
      }, KILL_RUNNER_GRACE_MS);
      runnerEscalation.unref?.();
    }, KILL_ESCALATION_MS);
    escalation.unref?.();
    // Job criado fora do daemon não tem `onExit` para chamar: alguém precisa
    // observar a morte e entregar o desfecho, senão o kill parece não ter efeito.
    if (!this.jobs.has(jobId)) void this.settleKilledJob(jobId, pid);
    return true;
  }

  private async settleKilledJob(jobId: string, pid: number): Promise<void> {
    const deadline = Date.now() + KILL_ESCALATION_MS + KILL_RUNNER_GRACE_MS + 2_000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    if (this.jobs.has(jobId)) return;
    const job = dbGetJob(jobId);
    if (!job) return;
    // O runner que rodou o comando também fecha a linha quando termina. Neste
    // ponto ela já pode estar terminal — o que falta não é o status, é a entrega.
    if (!isJobTerminal(job.status) && !this.finishFromExitState(job)) {
      dbFinishJob(jobId, { status: "killed", exitCode: null, signal: "SIGTERM" });
    }
    const finished = dbGetJob(jobId);
    if (finished && !finished.notifiedAt) await this.deliverOutcome(finished);
  }

  /** Desfechos que terminaram mas não chegaram à sessão (fila fora do ar, daemon reiniciando). */
  async redeliverUndeliveredOutcomes(): Promise<void> {
    const undelivered = dbListUndeliveredJobs({
      maxAttempts: JOB_DELIVERY_MAX_ATTEMPTS,
      staleAfterMs: JOB_DELIVERY_INFLIGHT_STALE_MS,
      now: this.now(),
    });
    for (const job of undelivered) {
      await this.deliverOutcome(job);
    }
  }

  async reconcileOrphans(): Promise<void> {
    await this.reconcileRunningJobs();
    await this.redeliverUndeliveredOutcomes();
    // A turn context held for a job that died without `finish` (crash, kill
    // -9) is released here instead of living until its cap.
    try {
      sweepJobContinuations();
    } catch (error) {
      log.warn("Job continuation sweep failed", { error });
    }
  }

  private async reconcileRunningJobs(): Promise<void> {
    for (const job of dbListRunningJobs()) {
      if (this.jobs.has(job.id)) continue;
      if (job.status === "pending") {
        // Pedido feito com o daemon fora: assume agora.
        this.startJob(job.id);
        continue;
      }
      // Job de detach: o estado escrito pelo shell fecha o job com o código real.
      if (this.finishFromExitState(job)) {
        const finished = dbGetJob(job.id);
        if (finished && !finished.notifiedAt) await this.deliverOutcome(finished);
        continue;
      }
      if (job.pid && isPidAlive(job.pid)) continue;
      const killed = this.killRequested.has(job.id);
      dbFinishJob(job.id, {
        status: killed ? "killed" : "failed",
        exitCode: null,
        signal: killed ? "SIGTERM" : null,
      });
      const finished = dbGetJob(job.id);
      if (finished && !finished.notifiedAt) {
        // O processo sumiu sem o daemon ver: entrega o que houver no log.
        await this.deliverOutcome(finished);
      }
    }
  }

  private async consumeFinishedRequests(): Promise<void> {
    for await (const event of nats.subscribe(JOB_FINISHED_TOPIC)) {
      if (!this.running) return;
      const data = event.data as { jobId?: string } | undefined;
      if (!data?.jobId) continue;
      await this.handleJobFinished(data.jobId);
    }
  }

  private async consumeKillRequests(): Promise<void> {
    for await (const event of nats.subscribe(JOB_KILL_TOPIC)) {
      if (!this.running) return;
      const data = event.data as { jobId?: string } | undefined;
      if (!data?.jobId) continue;
      const killed = await this.killJob(data.jobId);
      log.info("Job kill requested", { jobId: data.jobId, killed });
    }
  }

  private async consumeStartRequests(): Promise<void> {
    for await (const event of nats.subscribe(JOB_START_TOPIC)) {
      if (!this.running) return;
      const data = event.data as { jobId?: string } | undefined;
      if (!data?.jobId) continue;
      this.startJob(data.jobId);
    }
  }
}

/** Resumo curto + tail do log: o agente decide o próximo passo a partir disso. */
export function buildJobOutcomeSummary(job: JobRecord, tailChars = JOB_RESULT_TAIL_CHARS): string {
  const exit = job.exitCode === null ? "sem exit code" : `exit ${job.exitCode}`;
  const when = job.signal ? `sinal ${job.signal}` : exit;
  const header = `[System] Job ${job.id} terminou (${job.status}, ${when}).`;
  // Recusas do Ravi a chamadas de dentro do job: o turno que o lançou acabou.
  // Sem esta linha, um script que tratou a recusa como "nada encontrado" passa
  // por sucesso (foi o falso alerta de 02/12).
  const denials =
    job.authDenials > 0
      ? `\nAtenção: ${job.authDenials} chamada(s) \`ravi\` dentro do job foram recusadas porque o turno que o lançou terminou` +
        ` (última: ${job.lastAuthDenial ?? "sem detalhe"}). O resultado não é confiável: rode de novo num turno aberto ou num cron.`
      : "";
  // Prazo estourado: o motivo vem do marcador do runner, nunca de exit 0.
  const deadline = readJobDeadlineState(job.logPath);
  const cpuIsZero = (cpu: string) => /^0m0(\.0+)?s 0m0(\.0+)?s$/.test(cpu);
  const deadlineLine = deadline
    ? `\nDEADLINE_EXCEEDED: o job passou do prazo de ${Math.round(deadline.deadlineMs / 1000)} s (contado a partir do destaque); o comando e o grupo de processos dele foram encerrados` +
      " (processo que abriu outra sessão fica fora do grupo)." +
      `${deadline.survivors ? " Ainda restam processos do grupo vivos depois do KILL: confira com ps." : ""}` +
      `${deadline.cpu && !cpuIsZero(deadline.cpu) ? ` CPU do comando e filhos esperados (user sys): ${deadline.cpu}.` : " CPU não medida (só entram filhos que o shell esperou)."} ` +
      "Procure o motivo no log (laço sem saída, erro de sintaxe, espera que não termina) antes de repetir; para um job legítimo mais longo, prefixe o comando com RAVI_JOBS_DEADLINE_MS=<ms> (0 desliga o prazo)."
    : "";
  const tail = readJobTail(job.logPath, tailChars);
  const body = tail.trim() ? `\nÚltimas linhas:\n${tail.trim()}` : "\n(sem saída)";
  return `${header}${denials}${deadlineLine}${body}\nO turno não está bloqueado; siga com o próximo passo ou use \`ravi jobs tail ${job.id}\`.`;
}

export function readJobTail(logPath: string, maxChars = JOB_RESULT_TAIL_CHARS): string {
  if (!existsSync(logPath)) return "";
  try {
    const content = readFileSync(logPath, "utf8");
    if (content.length <= maxChars) return content;
    return content.slice(content.length - maxChars);
  } catch {
    return "";
  }
}

async function defaultNotifySession(job: JobRecord, summary: string, delivery: JobOutcomeDelivery): Promise<void> {
  if (!job.sessionName) return;
  await publishSessionPrompt(
    job.sessionName,
    {
      prompt: summary,
      deliveryBarrier: "after_response",
      deliveryBarrierSource: "default",
      _jobOutcome: { jobId: job.id, status: job.status },
    },
    // Mesma chave em toda tentativa: a fila descarta a republicação do mesmo desfecho.
    { messageId: delivery.messageId },
  );
}

function defaultSpawnCommand(command: string, cwd: string | null, logPath: string, env: Record<string, string>) {
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  const child = spawn(command, {
    shell: true,
    cwd: cwd ?? process.cwd(),
    stdio: ["ignore", fd, fd],
    detached: process.platform !== "win32",
    // Env completo, já decidido por `buildJobEnv`; nunca o do daemon por baixo.
    env,
  });
  closeSync(fd);
  return {
    pid: child.pid ?? null,
    onExit: (callback: (code: number | null, signal: string | null) => void) => {
      child.on("close", (code, signal) => callback(code, signal));
      child.on("error", () => callback(null, null));
    },
  };
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessGroup(pid: number, signal: NodeJS.Signals = "SIGTERM"): boolean {
  try {
    if (process.platform !== "win32") {
      process.kill(-pid, signal);
      return true;
    }
  } catch {
    // cai no kill direto
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

let singleton: JobsRunner | null = null;

export function getJobsRunner(): JobsRunner {
  if (!singleton) singleton = new JobsRunner();
  return singleton;
}

export async function startJobsRunner(): Promise<void> {
  if (process.env.RAVI_JOBS_ENABLED === "0") {
    log.info("Jobs runner disabled by RAVI_JOBS_ENABLED=0");
    return;
  }
  // O wrapper de detach precisa existir antes do primeiro comando longo, e precisa
  // ser gerado pelo mesmo runtime que observa os jobs.
  try {
    const { ensureDetachScript } = await import("./detach-script.js");
    ensureDetachScript();
  } catch (error) {
    log.warn("Could not materialize the detach wrapper; long commands stay in the turn", { error });
  }
  await getJobsRunner().start();
}

export async function stopJobsRunner(): Promise<void> {
  if (!singleton) return;
  await singleton.stop();
}

export { dbListJobs };
