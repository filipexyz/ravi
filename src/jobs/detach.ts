/**
 * Detach por tempo decorrido.
 *
 * A promoção antiga (`promotion.ts`) decide **antes** de o comando rodar, e só
 * aceita sintaxe que se declara longa: `timeout` alto, `sleep` longo, `nohup ... & wait`.
 * O problema é que os comandos que realmente prendem o turno não declaram nada —
 * `bun test`, `docker build`, `gh run watch`, deploy — e ficam minutos dentro do
 * turno enquanto a sessão parece morta do outro lado.
 *
 * Aqui a decisão é tomada **enquanto o comando roda**: um wrapper executa o comando
 * de verdade como filho e, se ele passar do limiar, registra um job, devolve o
 * handle e sai. O turno continua. Nada é adivinhado a partir da sintaxe.
 *
 * Contrato do wrapper (`detach-script.ts` gera o script):
 *
 * 1. abaixo do limiar: comportamento indistinguível de rodar o comando solto —
 *    mesma saída, mesmo exit code;
 * 2. acima do limiar: o job é registrado **antes** de o wrapper sair, o comando
 *    fica vivo em outra sessão (setsid) e o agente recebe um handle honesto:
 *    handle, não saída;
 * 3. o desfecho volta para a sessão pelo runner de jobs, com tail, quando termina.
 *
 * Este módulo é a parte pura: decisão de reescrever, texto do resultado e leitura
 * do arquivo de saída. O shell mora em `detach-script.ts`.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { safeRealpathSync } from "../fs/safe-realpath.js";

/** Limiar padrão. 25s é folgado para comando rápido e curto para o turno parecer vivo. */
export const DEFAULT_DETACH_AFTER_MS = 25_000;

/** Piso: abaixo disso todo `ls` viraria job, e o handle seria pior que a saída. */
export const MIN_DETACH_AFTER_MS = 200;

/**
 * Prazo de relógio de um job destacado. Passado o prazo o runner mata o grupo do
 * comando e o job fecha `failed` (exit 124, `DEADLINE_EXCEEDED`). Visto em 05/12:
 * um `bun test` preso girou ~0,94 núcleo por 81 min sem saída. 30 min cobre build e
 * suíte legítimos; `RAVI_JOBS_DEADLINE_MS=0` desliga, outro valor troca o prazo.
 */
export const DEFAULT_DEADLINE_MS = 1_800_000;
export const DEADLINE_EXIT_CODE = 124;
export const DEADLINE_MS_ENV = "RAVI_JOBS_DEADLINE_MS";

/** Prazo estourado e CPU gasta, gravados pelo runner ao lado do arquivo de exit. */
export function readJobDeadlineState(
  logPath: string,
): { deadlineMs: number; cpu: string | null; survivors: boolean } | null {
  try {
    const raw = readFileSync(`${jobExitStatePath(logPath)}.deadline`, "utf8").trim();
    const deadlineMs = Number.parseInt(raw, 10);
    if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) return null;
    let cpu: string | null = null;
    try {
      cpu = readFileSync(`${jobExitStatePath(logPath)}.cpu`, "utf8").trim() || null;
    } catch {
      // no-cause: o runner pode não ter gravado a CPU; o desfecho segue sem ela.
      cpu = null;
    }
    const survivors = existsSync(`${jobExitStatePath(logPath)}.survivors`);
    return { deadlineMs, cpu, survivors };
  } catch {
    // no-cause: sem marcador não há prazo estourado; é o caso normal.
    return null;
  }
}

/** Pgid do comando destacado (grupo próprio), publicado pelo runner; null quando o runner não criou grupo. */
export function readJobCommandPgid(logPath: string): number | null {
  try {
    const parsed = Number.parseInt(readFileSync(`${jobExitStatePath(logPath)}.pgid`, "utf8").trim(), 10);
    return Number.isInteger(parsed) && parsed > 1 ? parsed : null;
  } catch {
    // no-cause: sem arquivo o runner não criou grupo separado; o kill usa só o grupo do runner.
    return null;
  }
}

export const DETACH_DISABLED_ENV = "RAVI_JOBS_DETACH";
export const DETACH_AFTER_ENV = "RAVI_JOBS_DETACH_AFTER_MS";

export function isDetachEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[DETACH_DISABLED_ENV] !== "0";
}

export function resolveDetachAfterMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(String(env[DETACH_AFTER_ENV] ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_DETACH_AFTER_MS;
  return Math.max(MIN_DETACH_AFTER_MS, parsed);
}

/**
 * Comandos presos ao turno que os lançou.
 *
 * Rodam com o contexto do turno (`RAVI_CONTEXT_KEY`) e o reautorizam a cada
 * escrita. Destacados, o Bash "termina" no limiar enquanto eles seguem vivos: o
 * runtime solta a mensagem enfileirada atrás da tool (`after_tool`), interrompe o
 * turno ou o deixa terminar, o contexto é revogado e a próxima escrita falha com
 * `RUNTIME_CONTEXT_INACTIVE` — longe do agente, que só tinha o handle.
 * Visto em 30/11 na #1124: dois publishes morreram na fase `follow` no mesmo
 * segundo da interrupção do turno (`tool_barrier_released`).
 *
 * Esses comandos têm prazo próprio (o do publish chega a 900 s), então segurar o
 * turno é honesto: o resultado volta como saída da tool e a fila espera.
 */
export const TURN_BOUND_COMMAND_PATTERNS: readonly RegExp[] = [/(^|[\s/;&|(`'"])ravi\s+pr\s+publish\b/];

/**
 * Timeout de tool para um comando preso ao turno. 600 s é o máximo que o Bash do
 * provider aceita; abaixo disso, o padrão de 120 s mata um publish grande antes do
 * prazo dele, e o desfecho se perde do mesmo jeito.
 */
export const TURN_BOUND_TOOL_TIMEOUT_MS = 600_000;

export function isTurnBoundCommand(command: string | null | undefined): boolean {
  const trimmed = (command ?? "").trim();
  if (!trimmed) return false;
  return TURN_BOUND_COMMAND_PATTERNS.some((pattern) => pattern.test(trimmed));
}

/**
 * Comando que não deve ser reescrito.
 *
 * O critério não é "vai demorar?" (não sabemos), é "reescrever quebraria ou
 * mentiria?": comando vazio, comando que já é job, comando que já está dentro
 * do wrapper, e comando preso ao turno (destacado, ele morre quando o turno acaba).
 */
export function shouldWrapBashCommand(
  command: string | null | undefined,
  options: { scriptPath?: string | null; env?: NodeJS.ProcessEnv } = {},
): boolean {
  const env = options.env ?? process.env;
  if (!isDetachEnabled(env)) return false;
  const trimmed = (command ?? "").trim();
  if (!trimmed) return false;
  if (/\bravi\s+jobs\s+run\b/.test(trimmed)) return false;
  if (options.scriptPath && trimmed.includes(options.scriptPath)) return false;
  if (/\bravi-jobs-exec\b/.test(trimmed)) return false;
  if (isTurnBoundCommand(trimmed)) return false;
  return true;
}

/**
 * Reescreve o comando para passar pelo wrapper.
 *
 * O comando original vai **citado como um argumento só**: junto do `--`, ele é
 * dado, não sintaxe do shell do provider. Sem isso, um `&` no comando destacaria
 * o wrapper e o resto continuaria rodando no turno.
 */
export function buildWrappedBashCommand(input: {
  scriptPath: string;
  command: string;
  sessionName?: string | null;
  agentId?: string | null;
}): string {
  const parts = [shellQuote(input.scriptPath)];
  if (input.sessionName) parts.push("--session", shellQuote(input.sessionName));
  if (input.agentId) parts.push("--agent", shellQuote(input.agentId));
  parts.push("--", shellQuote(input.command));
  return parts.join(" ");
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Arquivo com o exit code do comando, escrito pelo próprio shell que o executou. */
export function jobExitStatePath(logPath: string): string {
  return `${logPath}.exit`;
}

export interface JobExitState {
  exitCode: number;
  /** Quando o shell morreu por sinal, `128 + n` é o código que ele reporta. */
  signal: string | null;
}

export function readJobExitState(logPath: string): JobExitState | null {
  try {
    const raw = readFileSync(jobExitStatePath(logPath), "utf8").trim();
    if (!raw) return null;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isFinite(parsed)) return null;
    return { exitCode: parsed, signal: signalFromExitCode(parsed) };
  } catch {
    return null;
  }
}

const SIGNAL_NAMES: Record<number, string> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  6: "SIGABRT",
  9: "SIGKILL",
  13: "SIGPIPE",
  15: "SIGTERM",
};

/** `143` de um `kill` é SIGTERM: o job foi encerrado, não falhou por conta própria. */
export function signalFromExitCode(exitCode: number): string | null {
  if (exitCode <= 128) return null;
  return SIGNAL_NAMES[exitCode - 128] ?? null;
}

export function jobStatusFromExitCode(exitCode: number): "succeeded" | "failed" | "killed" {
  if (exitCode === 0) return "succeeded";
  if (exitCode > 128 && signalFromExitCode(exitCode)) return "killed";
  return "failed";
}

/**
 * Texto do resultado é do próprio wrapper (`ravi-jobs-exec.sh`), não deste módulo:
 * o shell é quem decide e quem responde, e duplicar a frase em dois lugares
 * garante que um dia os dois vão divergir.
 */

/**
 * O único log que o wrapper de detach cria: `<state>/jobs/runs/run_<pid>_<epoch>/log`.
 *
 * `jobs register` chega pelo gateway quando o wrapper roda dentro de um turno. O
 * daemon lê esse log (`jobs tail`, entrega do desfecho) e mata o pid registrado
 * (`jobs kill`), então um registro remoto só vale para um log desse formato, dentro
 * do state dir do daemon, e para um pid que é o runner desse mesmo log. Sem isso,
 * registrar seria um jeito de o daemon ler um arquivo qualquer ou matar um
 * processo qualquer em nome de quem chamou.
 */
export function isDetachRunLogPath(logPath: string, stateDir: string): boolean {
  let realLog: string;
  let realRuns: string;
  try {
    realLog = safeRealpathSync(logPath);
    realRuns = safeRealpathSync(join(stateDir, "jobs", "runs"));
  } catch {
    // no-cause: A path that does not resolve is not the wrapper's log; the caller refuses the registration and says why.
    return false;
  }
  if (!statSync(realLog, { throwIfNoEntry: false })?.isFile()) return false;
  if (basename(realLog) !== "log") return false;
  const runDir = dirname(realLog);
  if (dirname(runDir) !== realRuns) return false;
  return /^run_\d+_\d+$/.test(basename(runDir));
}

/** Linha de comando completa de um processo vivo, ou null. */
export function readProcessCommandLine(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const result = spawnSync("ps", ["-ww", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  if (result.status !== 0) return null;
  const line = result.stdout.trim();
  return line ? line : null;
}

/**
 * O pid é o runner do wrapper para ESTE log, conferido pela linha de comando
 * inteira, não por pedaços dela.
 *
 * O runner nasce como `<sh> <...>/ravi-jobs-exec.sh --__runner <comando> <log>
 * <log>.exit <run>/detach <run>/job_id <run>/pid`. O `<comando>` é texto do
 * agente e pode conter qualquer coisa, inclusive o caminho do log de outra run.
 * Por isso a linha precisa (1) ter o script do wrapper logo antes do primeiro
 * `--__runner` e (2) TERMINAR exatamente com os cinco argumentos fixos desta
 * run: o texto do comando vem antes deles e não consegue ocupar essas posições.
 *
 * `ps` devolve o argv juntado por espaço; os argumentos fixos são caminhos sem
 * espaço gerados pelo próprio wrapper, então o sufixo é exato.
 */
export function isDetachRunnerFor(
  pid: number,
  logPath: string,
  readCommandLine: (pid: number) => string | null = readProcessCommandLine,
): boolean {
  const commandLine = readCommandLine(pid);
  if (!commandLine) return false;
  const marker = commandLine.indexOf(" --__runner ");
  if (marker < 0) return false;
  if (!commandLine.slice(0, marker).endsWith(`/${DETACH_WRAPPER_FILENAME}`)) return false;
  const runDir = dirname(logPath);
  // Concatenação literal, como o shell faz (`$run_dir/detach`): `join` normaliza
  // e deixaria de casar com um state dir que tenha `//` no caminho.
  const fixedArgs = [logPath, `${logPath}.exit`, `${runDir}/detach`, `${runDir}/job_id`, `${runDir}/pid`];
  return commandLine.endsWith(` ${fixedArgs.join(" ")}`);
}

/**
 * Nome do script do wrapper. Igual a `DETACH_SCRIPT_FILENAME` (detach-script.ts,
 * que importa este módulo); um teste confere que os dois não divergem.
 */
export const DETACH_WRAPPER_FILENAME = "ravi-jobs-exec.sh";

/** Conteúdo de um arquivo de estado da run (`job_id`, `pid`), sem espaço nas pontas. */
export function readDetachRunFile(logPath: string, name: "job_id" | "pid"): string | null {
  try {
    return readFileSync(join(dirname(logPath), name), "utf8").trim() || null;
  } catch {
    // no-cause: A run file that cannot be read does not prove ownership; the caller refuses the registration and says why.
    return null;
  }
}
