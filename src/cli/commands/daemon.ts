import {
  assertRuntimeMaintenanceInactive,
  processExitState,
  runtimeReplacementReadiness,
  runtimeStartReadiness,
} from "../../runtime-maintenance.js";
import { performUpgradeRestart } from "../daemon-upgrade-restart.js";
import {
  DEFAULT_DAEMON_START_READY_TIMEOUT_MS,
  describeFirstStartNotReady,
  waitForDaemonStateReady,
} from "../daemon-start-ready.js";
import { isInsideDaemonProcessTree } from "../daemon-process-tree.js";
import { settleThreadFenceLeftovers } from "../../threads/fence-adoption.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { withoutRaviRuntimeContext } from "../../runtime/managed-env-values.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import { getRestartReasonPath, resolveHandoffStateDir } from "../../runtime/restart-reason.js";
import { readDaemonSchemaPhase } from "../../db/daemon-schema-owner.js";
import { startUpdateFromTurn } from "../../update-from-turn.js";
import { handOffUpdateFromTurn } from "./update.js";
/**
 * Daemon Commands - Manage ravi via PM2
 */

import "reflect-metadata";
import { execSync, spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  writeFileSync,
  readFileSync,
  mkdirSync,
  realpathSync,
  statSync,
  openSync,
  closeSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { Command, CommandAccess, Entrypoint, Group, Option, Returns } from "../decorators.js";
import { routerQueryTime } from "../../db/query-time-window.js";
import { isDaemonProcess } from "../../daemon-profile/process-role.js";
import {
  PROFILE_DEFAULT_SECONDS,
  PROFILE_MAX_SECONDS,
  clampProfileSeconds,
  ProfileBusyError,
  runDaemonProfile,
  type DaemonProfileReport,
} from "../../daemon-profile/run.js";
import { daemonJsSampler } from "../../daemon-profile/sampler.js";
import { getContext, hasRuntimeInvocationContext, fail } from "../context.js";
import { CONTRACT_EXIT_POLICY, CONTRACT_EXIT_USAGE, contractDryRun, contractFail } from "../agent-contract.js";
import {
  daemonEnvReturnSchema,
  daemonInitAdminKeyReturnSchema,
  daemonLogsReturnSchema,
  daemonMutationReturnSchema,
  daemonProfileReturnSchema,
  daemonStatusReturnSchema,
  daemonUpdateReturnSchema,
} from "./operational-return-schemas.js";
import { buildDaemonPm2StartArgs, maybeNeuterDaemonStdin } from "../../daemon-stdin.js";
import {
  DAEMON_RESTART_HANDOFF_ENV,
  DAEMON_RESTART_HANDOFF_WORKER_ENV,
  appendDaemonRestartLog,
  daemonRestartLogPath,
  formatDaemonRestartOutcome,
  performSupervisedDaemonRestart,
  shouldHandoffDaemonRestart,
} from "../daemon-restart-supervision.js";
import {
  buildPm2Env,
  pm2ReadEnv,
  isPm2Available,
  runPm2,
  isRaviRunning,
  getRaviPid,
  getPm2Processes,
  PM2_PROCESS_NAME,
  daemonRegistrationNeedsRecreate,
  removeStaleDaemonRegistration,
  type Pm2EnvOptions,
  type Pm2Process,
} from "../../pm2.js";
import {
  buildManagedRuntimeIdentity,
  managedRuntimeBundlePath,
  managedRuntimeWarnings,
  normalizeRuntimePath,
} from "../../managed-runtime.js";
import {
  ADMIN_BOOTSTRAP_AGENT_ID,
  ADMIN_BOOTSTRAP_KIND,
  DEFAULT_BOOTSTRAP_CONTEXT_TTL_MS,
  createRuntimeContext,
  listLiveAdminContexts,
  resolveRuntimeContext,
} from "../../runtime/context-registry.js";
import { dbCreateAgent, dbGetAgent, dbUpsertDaemonRestartEpoch } from "../../router/router-db.js";
import {
  CredentialsFileError,
  emptyCredentialsFile,
  getCredentialsPath,
  readCredentialsFile,
  upsertCredentialsEntry,
  writeCredentialsFile,
} from "../../runtime/credentials-store.js";

const RAVI_DIR = join(homedir(), ".ravi");
const ENV_FILE = join(RAVI_DIR, ".env");
const RESTART_REASON_FILE = getRestartReasonPath();
type RestartReasonFile = {
  reason?: string;
  sessionName?: string;
  restartEpoch?: string;
  createdAt?: number;
};

function newRestartEpoch(createdAt = Date.now()): string {
  return `restart_${createdAt}_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

// Shared with `ravi update`, which has the same tree-kill hazard.
export { isInsideDaemonProcessTree };

function readRestartReason(file = RESTART_REASON_FILE): RestartReasonFile | null {
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, "utf-8").trim();
    if (!raw) return null;
    try {
      return JSON.parse(raw) as RestartReasonFile;
    } catch {
      return { reason: raw };
    }
  } catch {
    return null;
  }
}

function writeRestartReason(
  reason: string,
  sessionName?: string,
  options: { preserveExistingSession?: boolean; file?: string } = {},
): void {
  const file = options.file ?? RESTART_REASON_FILE;
  mkdirSync(dirname(file), { recursive: true });
  const existing = options.preserveExistingSession ? readRestartReason(file) : null;
  const existingSession = existing?.sessionName;
  const targetSession = sessionName ?? existingSession;
  const createdAt = existing?.createdAt ?? Date.now();
  const restartEpoch = existing?.restartEpoch ?? newRestartEpoch(createdAt);
  const payload = {
    reason,
    restartEpoch,
    createdAt,
    ...(targetSession ? { sessionName: targetSession } : {}),
  };
  writeFileSync(file, JSON.stringify(payload));
  // The installed operator hands this file to the daemon; only runtime code
  // may persist the epoch in the real database.
  if (!hasRuntimeInvocationContext()) return;
  try {
    dbUpsertDaemonRestartEpoch({
      restartEpoch,
      reason,
      callerSessionName: targetSession,
      createdAt,
      updatedAt: Date.now(),
    });
  } catch {
    // The daemon will upsert this again during shutdown/boot. The file is the handoff contract.
  }
}

type SourceProjectRootLookupOptions = {
  configuredPath?: string | null;
  cwd?: string;
};

type DaemonRuntimeTargetOptions = SourceProjectRootLookupOptions & {
  build?: boolean;
  configuredBundle?: string | null;
  argvEntry?: string | null;
  daemonCwd?: string | null;
};

export type DaemonRuntimeTarget = {
  bundlePath: string;
  cwd: string;
  sourceProjectRoot?: string;
};

type Pm2ProcessSnapshot = ReturnType<typeof getPm2Processes>[number];

function printJson(payload: unknown): void {
  console.log(JSON.stringify(payload, null, 2));
}

function printJsonl(payload: unknown): void {
  console.log(JSON.stringify(payload));
}

/**
 * Environment of the restart handoff worker: no runtime context (`withoutRaviRuntimeContext`, which keeps the recorded
 * `.env` names), the target bundle and cwd, the handoff marker and the daemon's state directory.
 */
export function buildRestartHandoffEnv(
  env: NodeJS.ProcessEnv,
  target: { bundlePath: string; cwd: string },
  handoffStateDir: string | null | undefined,
): Record<string, string> {
  const cleanEnv = withoutRaviRuntimeContext(env);
  cleanEnv.RAVI_BUNDLE = target.bundlePath;
  cleanEnv.RAVI_DAEMON_CWD = target.cwd;
  cleanEnv[DAEMON_RESTART_HANDOFF_ENV] = "1";
  if (handoffStateDir) cleanEnv.RAVI_STATE_DIR = handoffStateDir;
  return cleanEnv;
}

function runPm2Quiet(args: string[], options: { cwd?: string } & Pm2EnvOptions = {}): { status: number } {
  const result = spawnSync("pm2", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
    cwd: options.cwd,
    env: buildPm2Env(undefined, { inheritPath: options.inheritPath }),
  });
  return { status: result.status ?? 1 };
}

function capturePm2(
  args: string[],
  options: { cwd?: string } = {},
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("pm2", args, {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
    cwd: options.cwd,
    env: pm2ReadEnv(),
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function persistPm2ProcessList(): number {
  return runPm2Quiet(["save", "--force"]).status;
}

function serializePm2Process(process: Pm2ProcessSnapshot | undefined, fallbackName: string): Record<string, unknown> {
  if (!process) {
    return {
      name: fallbackName,
      managed: false,
      running: false,
      status: fallbackName === PM2_PROCESS_NAME ? "stopped" : "not_managed_by_pm2",
      pid: null,
      pmId: null,
      cpu: null,
      memoryBytes: null,
      memoryMb: null,
    };
  }

  return {
    name: process.name,
    managed: true,
    running: process.status === "online",
    status: process.status,
    pid: process.pid,
    pmId: process.pm_id,
    cpu: process.cpu,
    memoryBytes: process.memory,
    memoryMb: Number((process.memory / 1024 / 1024).toFixed(1)),
  };
}

export function buildDaemonStatusJson(
  warn = false,
  options: { pm2Available?: boolean; processes?: Pm2ProcessSnapshot[]; cliBundlePath?: string } = {},
) {
  const pm2Available = options.pm2Available ?? isPm2Available();
  const processes = options.processes ?? (pm2Available ? getPm2Processes() : []);
  const findProcess = (name: string) => processes.find((process) => process.name === name);
  const runtime = buildManagedRuntimeIdentity(
    processes,
    options.cliBundlePath ?? process.env.RAVI_BUNDLE ?? process.argv[1],
  );
  const warnings = managedRuntimeWarnings(runtime);
  if (warn) for (const warning of warnings) console.warn(warning);

  return {
    pm2Available,
    processName: PM2_PROCESS_NAME,
    ravi: { ...serializePm2Process(findProcess(PM2_PROCESS_NAME), PM2_PROCESS_NAME), ...runtime.daemon },
    infrastructure: {
      omniNats: serializePm2Process(findProcess("omni-nats"), "omni-nats"),
      omniApi: serializePm2Process(findProcess("omni-api"), "omni-api"),
    },
    runtime,
    warnings,
    processes: processes.map((process) => serializePm2Process(process, process.name)),
  };
}

function resolvePm2OutLogPath(): string | null {
  try {
    const info = execSync(`pm2 info ${PM2_PROCESS_NAME} --no-color 2>/dev/null`, {
      env: pm2ReadEnv(),
      encoding: "utf-8",
    });
    const line = info
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => item.includes("out log path"));
    const logPath = line?.split("│").pop()?.trim();
    return logPath || null;
  } catch {
    return null;
  }
}

function normalizeRootSearchStart(startPath: string | null | undefined): string | null {
  const trimmed = startPath?.trim();
  if (!trimmed) return null;

  try {
    const realPath = realpathSync(trimmed);
    return statSync(realPath).isDirectory() ? realPath : dirname(realPath);
  } catch {
    return trimmed;
  }
}

function isRaviProjectRoot(dir: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!existsSync(pkgPath)) return false;

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    return pkg.name === "ravi.bot" || pkg.name === "@filipelabs/ravi";
  } catch {
    return false;
  }
}

function findRaviProjectRootFrom(startPath: string | null | undefined): string | null {
  let dir = normalizeRootSearchStart(startPath);
  while (dir) {
    if (isRaviProjectRoot(dir)) return dir;

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return null;
}

export function findSourceProjectRoot(options: SourceProjectRootLookupOptions = {}): string | null {
  const candidates = [options.configuredPath ?? process.env.RAVI_REPO, options.cwd ?? process.cwd()];

  for (const candidate of candidates) {
    const root = findRaviProjectRootFrom(candidate);
    if (root) return root;
  }

  return null;
}

function resolveExistingFile(path: string | null | undefined): string | null {
  const trimmed = path?.trim();
  if (!trimmed) return null;
  try {
    const realPath = realpathSync(trimmed);
    return statSync(realPath).isFile() ? realPath : null;
  } catch {
    return null;
  }
}

export function resolveDaemonRuntimeTarget(options: DaemonRuntimeTargetOptions = {}): DaemonRuntimeTarget | null {
  if (options.build) {
    const sourceProjectRoot = findSourceProjectRoot(options);
    if (!sourceProjectRoot) return null;

    return {
      bundlePath: join(sourceProjectRoot, "dist", "bundle", "index.js"),
      cwd: sourceProjectRoot,
      sourceProjectRoot,
    };
  }

  const bundlePath = resolveExistingFile(
    options.configuredBundle ?? process.env.RAVI_BUNDLE ?? options.argvEntry ?? process.argv[1],
  );
  if (!bundlePath) return null;

  const inferredProjectRoot = findRaviProjectRootFrom(bundlePath);

  return {
    bundlePath,
    cwd: options.daemonCwd?.trim() || process.env.RAVI_DAEMON_CWD?.trim() || inferredProjectRoot || homedir(),
  };
}

function requirePm2() {
  if (!isPm2Available()) {
    fail("PM2 not found. Install it: bun add -g pm2");
  }
}

function startDaemonPm2Args(bundlePath: string, options: { force?: boolean } = {}): string[] {
  const args = buildDaemonPm2StartArgs({ bundlePath });
  // A supervised standby has to exist before the running owner is stopped.
  // PM2 refuses that unless the start is forced; the old pm id is deleted later.
  if (options.force) args.splice(1, 0, "--force");
  return args;
}

/**
 * Whether the upgrade restart may start this registration as it is. Same bundle is not enough: a
 * registration whose launcher is gone, or that an earlier release wrote with another interpreter,
 * cannot start this bundle as the daemon and is recreated (`daemonRegistrationNeedsRecreate`).
 */
export function daemonRegistrationOnTarget(
  process: Pm2Process,
  targetBundlePath: string,
  exists?: (path: string) => boolean,
): boolean {
  return (
    normalizeRuntimePath(managedRuntimeBundlePath(process)) === normalizeRuntimePath(targetBundlePath) &&
    !daemonRegistrationNeedsRecreate(process, exists)
  );
}

/**
 * Removes a `ravi` registration this release did not write (see `daemonRegistrationNeedsRecreate`),
 * by its `pm_id`, after keeping a copy of its identifying fields (never its environment, which holds
 * secrets) under `<state>/pm2-registration-backups/`. Returns whether one was removed, with the PATH
 * the removed process ran with, so the caller starts the official registration in its place.
 * Nothing is removed from inside the daemon tree or a runtime turn (the removal would kill the caller
 * before the new registration exists), nor when more than one `ravi` entry is registered; those, and
 * a removal PM2 refuses, stop the command.
 */
function replaceStaleDaemonRegistration(
  asJson: boolean,
  /** Readiness, with the runtime target resolved too; asked only when a stale registration is about to be removed. */
  prepare: () => ReturnType<typeof runtimeStartReadiness>,
): { replaced: boolean; pathEnv: string | null } {
  // A start that cannot proceed (its own error, e.g. a fenced state or no runtime target) removes nothing.
  let notReady: unknown = null;
  try {
    getPm2Processes({ strict: true });
  } catch {
    // no-cause: the start goes on as before this check; the operator is told the registration was not checked.
    console.error(
      "Aviso: não foi possível ler os processos do PM2 (pm2 jlist) para conferir se o registro do daemon é de " +
        "uma versão anterior; ele não foi trocado. Se o daemon não subir, rode `ravi daemon start` de novo.",
    );
    return { replaced: false, pathEnv: null };
  }
  let outcome: ReturnType<typeof removeStaleDaemonRegistration>;
  try {
    outcome = removeStaleDaemonRegistration({
      // Read again each time: the removal is checked against the list right before and right after it.
      list: () => getPm2Processes({ strict: true }),
      remove: (pmId) => (asJson ? runPm2Quiet(["delete", String(pmId)]) : runPm2(["delete", String(pmId)])).status,
      backup: recordReplacedDaemonRegistration,
      refuseRemoval: () => {
        if (isInsideDaemonProcessTree() || hasRuntimeInvocationContext()) return "inside_daemon";
        try {
          return prepare() === "adopt-on-start" ? "pre_fence_state" : null;
        } catch (cause) {
          notReady = cause;
          return "not_ready";
        }
      },
    });
  } catch (cause) {
    fail(
      "Não foi possível ler os processos do PM2 (pm2 jlist) durante a troca do registro do daemon, então nada foi " +
        `iniciado: ${cause instanceof Error ? cause.message : String(cause)}`,
      "No terminal do operador, confira com `pm2 jlist` e rode `ravi daemon start` de novo.",
    );
  }
  // The start's own refusal, unchanged: nothing was removed.
  if (outcome.failed && outcome.cause === "not_ready") throw notReady;
  if (!outcome.replaced && !outcome.failed) return { replaced: false, pathEnv: null };
  const notice =
    "O registro do daemon no PM2 foi criado por uma versão anterior do Ravi e não consegue iniciar esta versão " +
    `(interpretador: ${outcome.interpreter ?? "desconhecido"})` +
    (outcome.backup ? `; cópia do registro antigo em ${outcome.backup}` : "");
  if (outcome.failed) {
    if (outcome.cause === "inside_daemon")
      fail(
        `${notice}. Este comando está rodando dentro do daemon (sessão de agente, job ou hook): apagar o registro ` +
          "daqui encerraria o próprio comando antes de criar o novo, então nada foi alterado.",
        "No terminal do operador, rode `ravi daemon start`: ele recria o registro.",
      );
    if (outcome.cause === "pre_fence_state")
      fail(
        `${notice}. O banco foi escrito por uma versão anterior à cerca de threads, e só o restart de atualização o ` +
          "adota (ele para o runner de canais antes, porque o daemon novo não adota com o runner antigo no ar); " +
          "nada foi alterado.",
        'No terminal do operador, rode `ravi daemon restart -m "atualizar o registro do daemon"`.',
      );
    if (outcome.cause === "changed")
      fail(
        `${notice}. A lista do PM2 mudou entre a conferência e a remoção (ou há um processo com nome ou namespace ` +
          "igual ao id do registro), então nada foi removido nem iniciado.",
        "No terminal do operador, confira com `pm2 jlist` e rode `ravi daemon start` de novo.",
      );
    if (outcome.cause === "not_removed")
      fail(
        `${notice}. O PM2 respondeu à remoção, mas o registro antigo continua listado: o id pode ter sido resolvido para ` +
          "outro processo (um nome ou namespace igual ao número). Nada foi iniciado.",
        "No terminal do operador, confira com `pm2 jlist` o que mudou antes de rodar `ravi daemon start` de novo.",
      );
    if (outcome.cause === "collateral")
      fail(
        `${notice}. Ele foi removido, mas outros processos sumiram do PM2 junto: ${(outcome.missing ?? []).join(", ")}; ` +
          "nada foi iniciado.",
        "No terminal do operador, confira com `pm2 jlist`, recrie os processos que sumiram e rode `ravi daemon start`.",
      );
    if (outcome.cause === "duplicate")
      fail(
        `${notice}. Há mais de um processo \`ravi\` registrado no PM2, então nada foi removido nem iniciado.`,
        "No terminal do operador, confira com `pm2 jlist`, remova pelo id o registro antigo (`pm2 delete <id>`) e rode `ravi daemon start`.",
      );
    fail(
      `${notice}. Não foi possível removê-lo do PM2, então nada foi iniciado.`,
      "No terminal do operador, remova pelo id o registro antigo (`pm2 delete <id>`, o id está em `pm2 jlist`) e rode `ravi daemon start`.",
    );
  }
  const replaced = `${notice}. Ele foi removido e o registro oficial é criado agora.`;
  if (asJson) console.error(replaced);
  else console.log(replaced);
  return { replaced: true, pathEnv: outcome.pathEnv };
}

function recordReplacedDaemonRegistration(entry: {
  name: string;
  execPath?: string | null;
  interpreter?: string | null;
  args?: string[];
  cwd?: string | null;
  version?: string | null;
}): string | null {
  try {
    const dir = join(getRaviStateDir(), "pm2-registration-backups");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, `ravi-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
    const copy = {
      name: entry.name,
      pm_exec_path: entry.execPath ?? null,
      exec_interpreter: entry.interpreter ?? null,
      args: entry.args ?? [],
      cwd: entry.cwd ?? null,
      version: entry.version ?? null,
    };
    writeFileSync(file, `${JSON.stringify(copy, null, 2)}\n`, { mode: 0o600 });
    return file;
  } catch {
    // no-cause: the copy is a courtesy for the operator; the replacement itself does not depend on it.
    return null;
  }
}

function spawnDetachedRestart(args: string[], env: NodeJS.ProcessEnv, cwd: string): void {
  const logPath = daemonRestartLogPath();
  mkdirSync(dirname(logPath), { recursive: true });
  const fd = openSync(logPath, "a");
  try {
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      cwd,
      env,
    });
    child.unref();
  } finally {
    closeSync(fd);
  }
}

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function optionalDurationMs(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * The first start on a new installation: the state the CLI reads does not exist until the daemon has
 * created it, and every command that reads it refuses until then. This waits for the daemon's own
 * `ready` evidence, within a bound (`RAVI_DAEMON_START_READY_TIMEOUT_MS` overrides it). The outcome
 * never fails the start; a daemon that does not get ready says why on stderr, so `--json` keeps
 * stdout a single document.
 */
async function awaitFirstStartState(asJson: boolean): Promise<void> {
  const timeoutMs = optionalDurationMs("RAVI_DAEMON_START_READY_TIMEOUT_MS") ?? DEFAULT_DAEMON_START_READY_TIMEOUT_MS;
  if (!asJson) console.log(`Waiting for the daemon to prepare its state (up to ${Math.ceil(timeoutMs / 1000)}s)...`);
  const result = await waitForDaemonStateReady({
    daemon: () => {
      try {
        return getPm2Processes({ strict: true }).find((entry) => entry.name === PM2_PROCESS_NAME);
      } catch {
        // no-cause: an unreadable PM2 snapshot is one missed poll; the wait is bounded and reports its own outcome.
        return undefined;
      }
    },
    phase: readDaemonSchemaPhase,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    timeoutMs,
  });
  if (result.ready) {
    if (!asJson) console.log("Daemon ready");
    return;
  }
  console.error(describeFirstStartNotReady(result));
}

@Group({
  name: "daemon",
  description: "Manage ravi via PM2",
  scope: "admin",
})
export class DaemonCommands {
  @Command({ name: "start", description: "Start the daemon via PM2" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "start", risk: "high" })
  @Returns(daemonMutationReturnSchema)
  async start(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    // Leftovers of an interrupted upgrade settle here too, so this start reaches the daemon entry.
    settleThreadFenceLeftovers(getRaviStateDir());
    assertRuntimeMaintenanceInactive();
    requirePm2();

    // Readiness and target are resolved before anything is removed, and only then: a running official daemon
    // still answers "already running" without them.
    let readinessCache: ReturnType<typeof runtimeStartReadiness> | undefined;
    let targetCache: DaemonRuntimeTarget | undefined;
    const prepare = () => {
      targetCache ??= this.requireRuntimeTarget();
      readinessCache ??= runtimeStartReadiness();
      return readinessCache;
    };

    // A registration written by an earlier release is recreated, not restarted: PM2 keeps the old
    // interpreter on `pm2 start` while it is online, and that interpreter can run this bundle through
    // PM2's own Bun container, which the state boundary refuses on every start (a crash loop).
    const replacement = replaceStaleDaemonRegistration(Boolean(asJson), prepare);
    const replaced = replacement.replaced;

    if (!replaced && isRaviRunning()) {
      const payload = {
        action: "start" as const,
        changed: false,
        reason: "already_running" as const,
        status: buildDaemonStatusJson(!asJson),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log("Daemon is already running");
        console.log(`PID: ${getRaviPid()}`);
      }
      return payload;
    }

    // A database written by a pre-fence release is upgraded by the daemon at its entry;
    // on a new installation the daemon creates it there.
    const readiness = prepare();
    const target = targetCache!;
    if (readiness === "adopt-on-start" && !asJson)
      console.log("The database was written by an earlier release; the daemon upgrades it as it starts.");
    if (readiness === "fresh" && !asJson) console.log("No state database yet: the daemon creates it as it starts.");

    // Clean up old launchd/systemd if present
    this.cleanupLegacyServices({ silent: Boolean(asJson) });

    const args = startDaemonPm2Args(target.bundlePath);
    // A recreated registration keeps the PATH its predecessor ran with, as the other recreations do.
    const inheritPath = replacement.pathEnv;
    const { status } = asJson
      ? runPm2Quiet(args, { cwd: target.cwd, inheritPath })
      : runPm2(args, undefined, { cwd: target.cwd, inheritPath });
    // Saved, or the next PM2 resurrect (a reboot with `pm2 startup`) brings the earlier registration back.
    if (status === 0 && replaced && persistPm2ProcessList() !== 0)
      console.error(
        "Aviso: o registro novo do daemon está rodando, mas `pm2 save` falhou; rode `pm2 save` para que um " +
          "reinício da máquina não traga de volta o registro antigo.",
      );

    // On a new installation the daemon creates the state the CLI reads as it boots. Return once it has,
    // so the command the STATE_SCHEMA_NOT_READY message names is the one after which the next one works.
    if (status === 0 && readiness === "fresh") await awaitFirstStartState(Boolean(asJson));

    const payload = {
      action: "start" as const,
      changed: status === 0,
      pm2Status: status,
      target,
      status: buildDaemonStatusJson(!asJson),
    };

    if (asJson) {
      printJson(payload);
      if (status !== 0) fail("Failed to start daemon");
      return payload;
    }

    if (status === 0) {
      console.log("Daemon started via PM2");
    } else {
      fail("Failed to start daemon");
    }
    return payload;
  }

  @Command({ name: "stop", description: "Stop the daemon" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "stop", risk: "medium" })
  @Returns(daemonMutationReturnSchema)
  stop(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    requirePm2();

    if (!isRaviRunning()) {
      const payload = {
        action: "stop" as const,
        changed: false,
        reason: "not_running" as const,
        status: buildDaemonStatusJson(!asJson),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log("Daemon is not running");
      }
      return payload;
    }

    const { status } = asJson ? runPm2Quiet(["delete", PM2_PROCESS_NAME]) : runPm2(["delete", PM2_PROCESS_NAME]);
    const payload = {
      action: "stop" as const,
      changed: status === 0,
      pm2Status: status,
      status: buildDaemonStatusJson(!asJson),
    };
    if (asJson) {
      printJson(payload);
      if (status !== 0) fail("Failed to stop daemon");
      return payload;
    }

    if (status === 0) {
      console.log("Daemon stopped");
    } else {
      fail("Failed to stop daemon");
    }
    return payload;
  }

  @Command({ name: "restart", description: "Restart the daemon" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "restart", risk: "high" })
  @Returns(daemonMutationReturnSchema)
  async restart(
    @Option({ flags: "-m, --message <msg>", description: "Restart reason to notify main agent" }) message?: string,
    @Option({ flags: "-b, --build", description: "Run build before restarting (dev mode)" }) build?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    settleThreadFenceLeftovers(getRaviStateDir());
    assertRuntimeMaintenanceInactive();
    requirePm2();
    const readiness = runtimeReplacementReadiness();

    if (!message) {
      fail('Flag -m é obrigatória. Use: ravi daemon restart -m "motivo"');
    }

    // Callers inside the daemon cannot run the stop themselves: `pm2 delete`
    // tree-kills their process group before the successor is started. Hand the
    // work to a detached worker, and make that worker leave the tree before it
    // is allowed to stop anything.
    const insideDaemonTree = isInsideDaemonProcessTree();
    const decision = shouldHandoffDaemonRestart({
      handoffEnv: process.env[DAEMON_RESTART_HANDOFF_ENV],
      workerEnv: process.env[DAEMON_RESTART_HANDOFF_WORKER_ENV],
      runtimeInvocation: hasRuntimeInvocationContext(),
      insideDaemonTree,
    });

    if (decision === "reparent") {
      const env = { ...process.env, [DAEMON_RESTART_HANDOFF_WORKER_ENV]: "1" };
      appendDaemonRestartLog("reparented restart worker");
      spawnDetachedRestart(process.argv.slice(1), env, process.cwd());
      process.exit(0);
    }

    if (decision === "handoff") {
      const target = this.requireRuntimeTarget({ build });
      const sessionName = getContext()?.sessionName ?? process.env.RAVI_SESSION_NAME;
      // The daemon resolves a relative RAVI_STATE_DIR against target.cwd; the reason file, the worker and the
      // successor must all use that one directory, whatever cwd this caller is in.
      const handoffStateDir = resolveHandoffStateDir(process.env, target.cwd);
      writeRestartReason(message, sessionName, {
        file: getRestartReasonPath(handoffStateDir ? { ...process.env, RAVI_STATE_DIR: handoffStateDir } : process.env),
      });

      const args = [target.bundlePath, "daemon", "restart", "-m", message, "--json"];
      if (build) args.push("--build");

      const cleanEnv = buildRestartHandoffEnv(process.env, target, handoffStateDir);

      const logPath = daemonRestartLogPath();
      appendDaemonRestartLog(
        `handoff accepted reason=${insideDaemonTree ? "daemon-process-tree" : "runtime-invocation"} session=${sessionName ?? "-"}`,
      );
      spawnDetachedRestart(args, cleanEnv, target.cwd);

      const payload = {
        action: "restart" as const,
        mode: "handoff" as const,
        handoffReason: insideDaemonTree ? ("daemon-process-tree" as const) : ("runtime-invocation" as const),
        supervision: "pending" as const,
        predecessorStopped: false,
        changed: true,
        message,
        build: Boolean(build),
        target,
        sessionName,
        logPath,
      };

      if (asJson) {
        printJson(payload);
      } else {
        console.log(
          `Daemon restart handed off. The running daemon stays up until a supervised replacement is waiting to take over. Log: ${logPath}`,
        );
      }
      return payload;
    }

    const target = this.requireRuntimeTarget({ build });
    let buildResult: { requested: boolean; ok: boolean } = { requested: Boolean(build), ok: true };
    if (build) {
      if (!asJson) console.log("Building...");
      try {
        execSync("bun run build", {
          stdio: asJson ? ["ignore", "pipe", "pipe"] : "inherit",
          cwd: target.cwd,
        });
        if (!asJson) console.log("Build completed");
      } catch (error) {
        buildResult = { requested: true, ok: false };
        contractFail("daemon restart", "COMMAND_FAILED", "Build failed, aborting restart", {
          asJson,
          diagnostic: errorDiagnostic(error, { operation: "daemon restart" }),
          details: asJson
            ? {
                action: "restart",
                changed: false,
                build: buildResult,
                message,
                target,
                status: buildDaemonStatusJson(false),
              }
            : undefined,
        });
      }
    }

    writeRestartReason(message, undefined, { preserveExistingSession: true });

    const previousRunning = isRaviRunning();
    const daemonManaged = getPm2Processes().some((process) => process.name === PM2_PROCESS_NAME);
    if (!daemonManaged) this.cleanupLegacyServices({ silent: Boolean(asJson) });

    // Read before the upgrade restart removes the registration: the new daemon keeps that process's PATH.
    const predecessor = getPm2Processes().find((process) => process.name === PM2_PROCESS_NAME);
    const predecessorPath = predecessor?.pathEnv ?? null;
    const runPm2Status = (args: string[], cwd?: string, inheritPath?: string | null) =>
      (asJson ? runPm2Quiet(args, { cwd, inheritPath }) : runPm2(args, undefined, { cwd, inheritPath })).status;
    if (readiness === "adopt-on-start") {
      // No overlap here: the new daemon only adopts once every legacy writer is gone.
      const upgrade = await performUpgradeRestart({
        stateDir: getRaviStateDir(),
        list: () =>
          getPm2Processes({ strict: true }).map((process) => ({
            name: process.name,
            pid: process.pid,
            status: process.status,
            onTarget: daemonRegistrationOnTarget(process, target.bundlePath),
          })),
        stop: (name) => runPm2Status(["stop", name]),
        start: (name) => runPm2Status(["start", name]),
        // The registration it removes is kept like the one `daemon start` replaces (identifying fields only).
        remove: (name) => {
          if (name === PM2_PROCESS_NAME && predecessor) recordReplacedDaemonRegistration(predecessor);
          return runPm2Status(["delete", name]);
        },
        startNew: () => runPm2Status(startDaemonPm2Args(target.bundlePath), target.cwd, predecessorPath),
        daemonReady: () => {
          const daemon = getPm2Processes({ strict: true }).find(
            (process) => process.name === PM2_PROCESS_NAME && process.status === "online",
          );
          return Boolean(
            daemon && readDaemonSchemaPhase({ pid: daemon.pid, startedAt: daemon.startedAt ?? undefined }) === "ready",
          );
        },
        exitState: (pid) => processExitState(pid),
        wait: () => new Promise((resolve) => setTimeout(resolve, 500)),
        timeoutMs: optionalDurationMs("RAVI_DAEMON_RESTART_READY_TIMEOUT_MS"),
      });
      if (upgrade.ok) persistPm2ProcessList();
      const logPath = appendDaemonRestartLog(`upgrade restart: ${upgrade.code} ${upgrade.message}`);
      const payload = {
        action: "restart" as const,
        mode: "upgrade" as const,
        changed: upgrade.ok,
        code: upgrade.code,
        message: upgrade.message,
        channelsStarted: upgrade.channelsStarted,
        previousRunning,
        build: buildResult,
        target,
        logPath,
        status: buildDaemonStatusJson(!asJson),
      };
      if (asJson) printJson(payload);
      if (!upgrade.ok)
        fail(
          upgrade.message,
          "The database keeps its pre-upgrade state until the daemon adopts it. Fix the cause above, then run the same restart again.",
        );
      if (!asJson) console.log(upgrade.message);
      return payload;
    }
    const cutover = await performSupervisedDaemonRestart({
      processName: PM2_PROCESS_NAME,
      mustBeDetached: process.env[DAEMON_RESTART_HANDOFF_WORKER_ENV] === "1",
      isInsidePredecessorTree: () => isInsideDaemonProcessTree(),
      list: () =>
        getPm2Processes()
          .filter((process) => process.name === PM2_PROCESS_NAME)
          .map((process) => ({
            name: process.name,
            pmId: process.pm_id,
            pid: process.pid,
            status: process.status,
            startedAt: process.startedAt ?? undefined,
          })),
      // The standby starts while the predecessor is still registered: it keeps that process's PATH.
      start: ({ force }) =>
        runPm2Status(
          startDaemonPm2Args(target.bundlePath, { force }),
          target.cwd,
          getPm2Processes().find((process) => process.name === PM2_PROCESS_NAME)?.pathEnv,
        ),
      deletePmId: (pmId) => runPm2Status(["delete", String(pmId)]),
      save: () => persistPm2ProcessList(),
      pidAlive,
      schemaPhase: readDaemonSchemaPhase,
      readyTimeoutMs: optionalDurationMs("RAVI_DAEMON_RESTART_READY_TIMEOUT_MS"),
      detachTimeoutMs: optionalDurationMs("RAVI_DAEMON_RESTART_DETACH_TIMEOUT_MS"),
      pollMs: optionalDurationMs("RAVI_DAEMON_RESTART_POLL_MS"),
    });

    const logPath = appendDaemonRestartLog(formatDaemonRestartOutcome(cutover));
    const payload = {
      action: "restart" as const,
      changed: cutover.ok,
      code: cutover.code,
      message: cutover.message,
      predecessorPreserved: cutover.predecessorPreserved,
      predecessorPmIds: cutover.predecessorPmIds,
      successorPmId: cutover.successorPmId,
      replacementStarted: !cutover.ok && cutover.changed,
      previousRunning,
      saveStatus: cutover.saveStatus,
      deletedPmIds: cutover.deletedPmIds,
      build: buildResult,
      target,
      logPath,
      status: buildDaemonStatusJson(!asJson),
    };

    if (asJson) printJson(payload);
    if (!cutover.ok) {
      fail(
        cutover.message,
        cutover.predecessorPreserved
          ? "The running daemon was left supervised. Read the daemon restart log, then retry once a successor can stay online."
          : "Read the daemon restart log and start the daemon again if no supervised ravi process is online.",
      );
    }
    if (!asJson) console.log(cutover.message);
    return payload;
  }

  @Command({
    name: "update",
    description:
      "Update Ravi from the operator's own turn: a detached worker installs the release and rebinds daemon and channels; the session that asked hears the outcome after the restart",
  })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "update", risk: "high" })
  @Returns(daemonUpdateReturnSchema)
  async update(
    @Option({ flags: "--version <version>", description: "Install one exact Ravi release" }) version?: string,
    @Option({ flags: "--expected-integrity <sri>", description: "Require the npm sha512 SRI for an exact release" })
    expectedIntegrity?: string,
    @Option({ flags: "--next", description: "Switch to dev builds (npm @next tag)" }) next?: boolean,
    @Option({ flags: "--stable", description: "Switch to stable releases (npm @latest tag)" }) stable?: boolean,
    @Option({
      flags: "--running-release <release>",
      description: "The release the running daemon was started with, when it wrote no boot record",
    })
    runningRelease?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "daemon update";
    if (!hasRuntimeInvocationContext()) {
      // The terminal has the full command, with its progress, rollback and inline run.
      contractFail(op, "USAGE_ERROR", "From a terminal, run ravi update (ravi daemon update is the entry for turns).", {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "Run ravi update --next (or --version, --stable) in the terminal." },
        diagnostic: errorDiagnostic("ravi daemon update called outside a turn", { operation: op }),
      });
    }
    // Who asked comes first: a contact, a routine or another agent never starts an install.
    const handoff = await startUpdateFromTurn(
      { version, expectedIntegrity, next, stable, runningRelease, json: true },
      { handOff: (options, origin) => handOffUpdateFromTurn(options, origin) },
    );
    const payload = { ...handoff, action: "update" as const, changed: true as const };
    if (asJson) printJson(payload);
    else
      console.log(
        `${handoff.message} This turn may be cut by the restart; the outcome comes back to session ${handoff.origin.sessionName}. Log: ${handoff.logPath}`,
      );
    return payload;
  }

  @Command({
    name: "profile",
    description:
      "Profile the daemon's main thread for a few seconds: event-loop lag, database time by statement and caller, and JavaScript sampling (native calls, and frames as sampled: function @ loaded file:line:column, not attributed to source files)",
    remoteTimeoutMs: (PROFILE_MAX_SECONDS + 60) * 1000,
  })
  // mutate: the first run turns JavaScript sampling on until the daemon restarts (correctness review of 3ba2442d, N6).
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "profile", risk: "medium" })
  @Returns(daemonProfileReturnSchema)
  async profile(
    @Option({
      flags: "--for <seconds>",
      description: `How long to sample (default ${PROFILE_DEFAULT_SECONDS}, max ${PROFILE_MAX_SECONDS}). Starting JavaScript sampling keeps it on until the daemon restarts (about 7% of the main thread)`,
    })
    forSeconds?: string,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    const op = "daemon profile";
    if (!isDaemonProcess()) {
      const message =
        "ravi daemon profile samples the process it runs in, and this one is not the daemon: the operator's installed CLI runs commands in its own process.";
      contractFail(op, "NOT_IN_DAEMON", message, {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: { suggestedAction: "Ask an agent to run it (its turn reaches the daemon through the gateway)." },
        diagnostic: errorDiagnostic(message, { operation: op }),
      });
    }
    const requested = forSeconds === undefined ? undefined : Number(forSeconds);
    // A value that is not a number is refused, not replaced by the default in silence (Sonnet N3 of 4de2b2dc).
    if (requested !== undefined && (forSeconds!.trim() === "" || !Number.isFinite(requested))) {
      const message = `--for must be a number of seconds (1 to ${PROFILE_MAX_SECONDS}); got "${forSeconds}".`;
      contractFail(op, "VALIDATION_ERROR", message, {
        asJson,
        exitCode: CONTRACT_EXIT_USAGE,
        details: {
          argument: "--for",
          suggestedAction: `Pass --for <seconds>, for example --for ${PROFILE_DEFAULT_SECONDS}.`,
        },
        diagnostic: errorDiagnostic(message, { operation: op }),
      });
    }
    const seconds = clampProfileSeconds(requested);
    let report: DaemonProfileReport;
    try {
      report = await runDaemonProfile(seconds * 1000, {
        sampler: daemonJsSampler,
        queryTime: routerQueryTime,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
    } catch (error) {
      if (!(error instanceof ProfileBusyError)) throw error;
      return contractFail(op, "PROFILE_BUSY", error.message, {
        asJson,
        details: {
          retryable: true,
          suggestedAction: "Wait for the running profile to finish (at most 60 s) and run it again.",
        },
        diagnostic: errorDiagnostic(error, { operation: op }),
      });
    }
    if (requested !== undefined && requested !== seconds) report = { ...report, requestedSeconds: requested };
    // The result is the report: through the gateway (the only way to reach the daemon) it is returned as JSON.
    if (asJson) printJson(report);
    return report;
  }

  @Command({ name: "status", description: "Show daemon and infrastructure status" })
  @CommandAccess({ kind: "read", resource: "daemon", action: "status", risk: "low" })
  @Returns(daemonStatusReturnSchema)
  status(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    const payload = buildDaemonStatusJson();
    if (asJson) {
      printJson(payload);
      return payload;
    }

    if (!isPm2Available()) {
      console.log("\nPM2 not installed. Install: bun add -g pm2\n");
      return payload;
    }

    const procs = payload.processes;
    const ravi = procs.find((p) => p.name === PM2_PROCESS_NAME);
    const omniApi = procs.find((p) => p.name === "omni-api");
    const omniNats = procs.find((p) => p.name === "omni-nats");
    const runtime = payload.runtime;

    console.log("\nRavi Daemon Status");
    console.log("──────────────────");

    if (ravi) {
      const mem = ravi.memoryMb;
      console.log(`  ravi:      ${ravi.status === "online" ? "online" : ravi.status}  (PID ${ravi.pid}, ${mem}MB)`);
    } else {
      console.log("  ravi:      stopped");
    }

    console.log(`  runtime:   ${runtime.alignment}`);
    console.log(`    cli:      ${runtime.cli.version ?? "unknown"}  ${runtime.cli.bundlePath ?? "-"}`);
    for (const member of [runtime.daemon, runtime.channels]) {
      console.log(
        `    ${member.name}: running=${member.runningVersion ?? "unknown"} disk=${member.diskVersion ?? "unknown"} stale=${member.stale}`,
      );
      if (member.startedAt !== null) console.log(`      started: ${new Date(member.startedAt).toISOString()}`);
    }
    for (const warning of payload.warnings) console.warn(warning);

    if (omniNats) {
      console.log(`  omni-nats: ${omniNats.status === "online" ? "online" : omniNats.status}  (PID ${omniNats.pid})`);
    } else {
      console.log("  omni-nats: not managed by PM2");
    }

    if (omniApi) {
      const mem = omniApi.memoryMb;
      console.log(
        `  omni-api:  ${omniApi.status === "online" ? "online" : omniApi.status}  (PID ${omniApi.pid}, ${mem}MB)`,
      );
    } else {
      console.log("  omni-api:  not managed by PM2");
    }

    console.log();
    return payload;
  }

  @Command({ name: "logs", description: "Show daemon logs (PM2)" })
  @CommandAccess({
    kind: "mutate",
    resource: "daemon",
    action: "logs",
    risk: "destructive",
    requiresConfirmation: true,
  })
  @Returns(daemonLogsReturnSchema)
  logs(
    @Option({ flags: "-f, --follow", description: "Follow log output" }) follow?: boolean,
    @Option({ flags: "-t, --tail <lines>", description: "Number of lines to show", defaultValue: "50" }) tail?: string,
    @Option({ flags: "--clear", description: "Flush PM2 logs for ravi" }) clear?: boolean,
    @Option({ flags: "--path", description: "Print PM2 log file path" }) path?: boolean,
    @Option({ flags: "--json", description: "Print structured log result; with --follow, print JSONL records" })
    asJson?: boolean,
    @Option({
      flags: "--execute",
      description: "Actually flush PM2 logs when --clear is set; ignored for read-only log requests",
    })
    execute?: boolean,
  ) {
    if (follow && getContext()?.transport) {
      contractFail("daemon logs", "INTERACTIVE_ONLY", "--follow requires an interactive CLI terminal.", {
        ...{
          asJson,
          exitCode: CONTRACT_EXIT_USAGE,
          details: {
            acceptedFlags: ["--tail <lines>", "--path", "--json"],
            suggestedAction: "Request a bounded log snapshot with --tail instead of --follow",
          },
        },
        diagnostic: errorDiagnostic("--follow requires an interactive CLI terminal.", { operation: "daemon logs" }),
      });
    }

    if (clear && !path && execute !== true) {
      contractDryRun(
        "daemon logs",
        {
          action: "flush-logs",
          process: PM2_PROCESS_NAME,
        },
        { asJson },
      );
    }

    requirePm2();

    if (path) {
      const logPath = resolvePm2OutLogPath();
      const payload = {
        action: "logs" as const,
        process: PM2_PROCESS_NAME,
        path: logPath,
        available: Boolean(logPath),
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log(logPath || "Run 'pm2 info ravi' to find log path");
      }
      return payload;
    }

    if (clear) {
      const result = asJson ? runPm2Quiet(["flush", PM2_PROCESS_NAME]) : runPm2(["flush", PM2_PROCESS_NAME]);
      const payload = {
        action: "flush-logs" as const,
        changed: result.status === 0,
        pm2Status: result.status,
        process: PM2_PROCESS_NAME,
      };
      if (asJson) {
        printJson(payload);
      } else {
        console.log("Logs flushed");
      }
      return payload;
    }

    const lines = tail || "50";
    const args = ["logs", PM2_PROCESS_NAME, "--lines", lines];
    if (!follow) args.push("--nostream");

    if (!follow) {
      const result = capturePm2(args);
      const records = [
        ...result.stdout
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => ({ stream: "stdout", line })),
        ...result.stderr
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => ({ stream: "stderr", line })),
      ];
      const payload = {
        action: "logs",
        process: PM2_PROCESS_NAME,
        follow: false,
        tail: lines,
        pm2Status: result.status,
        records,
      };
      if (asJson) {
        printJson(payload);
      } else {
        for (const record of records) {
          if (record.stream === "stderr") console.error(record.line);
          else console.log(record.line);
        }
      }
      return payload;
    }

    if (asJson && follow) {
      const child = spawn("pm2", args, { stdio: ["ignore", "pipe", "pipe"], env: pm2ReadEnv() });
      const emitLines = (stream: NodeJS.ReadableStream | null, streamName: "stdout" | "stderr") => {
        if (!stream) return;
        let buffer = "";
        stream.on("data", (chunk: Buffer | string) => {
          buffer += chunk.toString();
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line) continue;
            printJsonl({
              type: "daemon.log",
              time: new Date().toISOString(),
              process: PM2_PROCESS_NAME,
              stream: streamName,
              line,
            });
          }
        });
        stream.on("end", () => {
          if (!buffer) return;
          printJsonl({
            type: "daemon.log",
            time: new Date().toISOString(),
            process: PM2_PROCESS_NAME,
            stream: streamName,
            line: buffer,
          });
        });
      };

      emitLines(child.stdout, "stdout");
      emitLines(child.stderr, "stderr");
      process.on("SIGINT", () => {
        child.kill();
        process.exit(0);
      });
      child.on("close", (code) => {
        printJsonl({
          type: "daemon.logs_closed",
          time: new Date().toISOString(),
          process: PM2_PROCESS_NAME,
          code: code ?? 0,
        });
        process.exit(code || 0);
      });
      return;
    }

    const child = spawn("pm2", args, { stdio: "inherit", env: pm2ReadEnv() });

    if (follow) {
      process.on("SIGINT", () => {
        child.kill();
        process.exit(0);
      });
    }

    child.on("close", (code) => {
      process.exit(code || 0);
    });
  }

  @Command({ name: "install", description: "Save PM2 process list and suggest startup" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "install", risk: "high" })
  @Returns(daemonMutationReturnSchema)
  install(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    requirePm2();
    const result = asJson ? runPm2Quiet(["save"]) : runPm2(["save"]);
    const payload = {
      action: "install" as const,
      changed: result.status === 0,
      pm2Status: result.status,
      startupCommand: "pm2 startup",
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log("\nPM2 process list saved.");
      console.log("To start on boot, run: pm2 startup");
    }
    return payload;
  }

  @Command({ name: "uninstall", description: "Remove ravi from PM2 and clean up" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "uninstall", risk: "destructive" })
  @Returns(daemonMutationReturnSchema)
  uninstall(@Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean) {
    requirePm2();

    const wasRunning = isRaviRunning();
    let deleteStatus: number | null = null;
    if (isRaviRunning()) {
      const result = asJson ? runPm2Quiet(["delete", PM2_PROCESS_NAME]) : runPm2(["delete", PM2_PROCESS_NAME]);
      deleteStatus = result.status;
    }
    const saveResult = asJson ? runPm2Quiet(["save"]) : runPm2(["save"]);

    // Clean up old launchd/systemd if present
    this.cleanupLegacyServices({ silent: Boolean(asJson) });

    const payload = {
      action: "uninstall" as const,
      changed: wasRunning || saveResult.status === 0,
      wasRunning,
      deleteStatus,
      saveStatus: saveResult.status,
      status: buildDaemonStatusJson(!asJson),
    };
    if (asJson) {
      printJson(payload);
    } else {
      console.log("Ravi removed from PM2");
    }
    return payload;
  }

  @Command({ name: "run", description: "Run daemon in foreground (used by PM2)" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "run", risk: "high" })
  @Entrypoint({ control: "ravi daemon status, ravi daemon restart -m <reason>" })
  async run() {
    maybeNeuterDaemonStdin();
    const { startDaemon } = await import("../../daemon.js");
    await startDaemon();
  }

  @Command({ name: "dev", description: "Run daemon in dev mode with auto-rebuild on file changes" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "dev", risk: "high" })
  @Entrypoint({ control: "ravi daemon status, ravi daemon restart -m <reason>" })
  async dev() {
    const projectRoot = this.requireSourceProjectRoot();

    console.log(`Dev mode - watching ${projectRoot}/src`);
    console.log("Auto-rebuild on changes. Use 'ravi daemon restart -m \"motivo\"' to apply.\n");
    console.log("Press Ctrl+C to stop\n");

    // Initial build
    console.log("Building...");
    try {
      execSync("bun run build", { stdio: "inherit", cwd: projectRoot });
      console.log("Build completed\n");
    } catch {
      fail("Initial build failed");
    }

    const rebuild = () => {
      console.log("\nRebuilding...");
      try {
        execSync("bun run build", { stdio: "inherit", cwd: projectRoot });
        console.log("Build completed - run 'ravi daemon restart -m \"motivo\"' to apply");
      } catch {
        console.error("Build failed");
      }
    };

    // Watch for file changes using native fs.watch
    const { watch } = await import("node:fs");
    const { resolve } = await import("node:path");
    const srcDir = resolve(projectRoot, "src");

    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const debounceMs = 500;

    const watchDir = (dir: string) => {
      try {
        watch(dir, { recursive: true }, (_eventType, filename) => {
          if (!filename || !filename.endsWith(".ts")) return;

          const normalizedPath = filename.replace(/\\/g, "/");
          const ignoredFiles = ["cli/commands/index.ts"];
          if (ignoredFiles.some((f) => normalizedPath === f || normalizedPath.endsWith(`/${f}`))) {
            return;
          }

          if (debounceTimer) clearTimeout(debounceTimer);
          debounceTimer = setTimeout(() => {
            console.log(`\nChanged: ${filename}`);
            rebuild();
          }, debounceMs);
        });
      } catch (err) {
        console.error(`Failed to watch ${dir}:`, err);
      }
    };

    watchDir(srcDir);
    console.log(`Watching ${srcDir} for changes...\n`);

    process.on("SIGINT", () => {
      console.log("\n\nStopping dev mode...");
      process.exit(0);
    });

    await new Promise(() => {});
  }

  @Command({ name: "env", description: "Edit environment file (~/.ravi/.env)" })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "env", risk: "medium" })
  @Returns(daemonEnvReturnSchema)
  env(@Option({ flags: "--json", description: "Print raw JSON result without opening an editor" }) asJson?: boolean) {
    mkdirSync(RAVI_DIR, { recursive: true });

    const existedBefore = existsSync(ENV_FILE);
    if (!existsSync(ENV_FILE)) {
      const defaultEnv = `# Ravi Daemon Environment
# This file is loaded when the daemon starts.
# Edit and restart the daemon for changes to take effect.

# Required (one of these)
ANTHROPIC_API_KEY=
# CLAUDE_CODE_OAUTH_TOKEN=

# NATS connection (default: nats://127.0.0.1:4222)
# NATS_URL=nats://127.0.0.1:4222

# Omni overrides (default: read from ~/.omni/config.json)
# OMNI_API_URL=http://127.0.0.1:8882
# OMNI_API_KEY=

# Optional
# OPENAI_API_KEY=
# RAVI_MODEL=sonnet
# RAVI_LOG_LEVEL=info

# Webhooks HTTP server (disabled unless RAVI_HTTP_PORT is set)
# RAVI_HTTP_HOST=127.0.0.1
# RAVI_HTTP_PORT=4211
# ELEVENLABS_WEBHOOK_SECRET=

# SDK gateway CORS (closed by default; chrome-extension:// is always allowed)
# Never uses Access-Control-Allow-Origin: *. Echoes Origin only if allowed.
# RAVI_CORS_ORIGINS=http://127.0.0.1:8088
# RAVI_CORS_LOCALHOST=1

`;
      writeFileSync(ENV_FILE, defaultEnv);
      if (!asJson) {
        console.log(`Created ${ENV_FILE}`);
      }
    }

    if (asJson) {
      const payload = {
        action: "env" as const,
        path: ENV_FILE,
        existedBefore,
        created: !existedBefore,
        openedEditor: false,
      };
      printJson(payload);
      return payload;
    }

    const editor = process.env.EDITOR || "nano";
    let openedEditor = true;
    try {
      execSync(`${editor} ${ENV_FILE}`, { stdio: "inherit" });
    } catch {
      openedEditor = false;
      console.log(`Edit the file manually: ${ENV_FILE}`);
    }
    return {
      action: "env" as const,
      path: ENV_FILE,
      existedBefore,
      created: !existedBefore,
      openedEditor,
    };
  }

  @Command({
    name: "init-admin-key",
    description: "Bootstrap the admin runtime context-key. Refuses to run if any live admin context already exists.",
  })
  @CommandAccess({ kind: "mutate", resource: "daemon", action: "init-admin-key", risk: "medium" })
  @Returns(daemonInitAdminKeyReturnSchema)
  initAdminKey(
    @Option({ flags: "--label <name>", description: "Label for the bootstrap context (default: hostname)" })
    label?: string,
    @Option({
      flags: "--print-only",
      description: "Print the rctx key without writing it to the credentials file",
    })
    printOnly = false,
    @Option({
      flags: "--no-store",
      description: "Alias for --print-only (do not write to ~/.ravi/credentials.json)",
    })
    noStore = false,
    @Option({
      flags: "--from-env",
      description:
        "Read RAVI_BOOTSTRAP_KEY from env. Imports it as the admin context key when the registry is empty; idempotent if it matches an existing live admin context; fails loud if it conflicts.",
    })
    fromEnv = false,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson = false,
  ) {
    const persist = printOnly === false && !noStore;
    const resolvedLabel = label?.trim() || hostname() || "admin";

    const live = listLiveAdminContexts();

    if (fromEnv) {
      const envKey = process.env.RAVI_BOOTSTRAP_KEY?.trim();
      if (!envKey) {
        fail("--from-env was passed but RAVI_BOOTSTRAP_KEY is not set");
      }
      if (!envKey.startsWith("rctx_")) {
        fail("RAVI_BOOTSTRAP_KEY must be an rctx_* runtime context key");
      }

      if (live.length > 0) {
        const resolved = resolveRuntimeContext(envKey, { touch: false });
        const matching = resolved ? live.find((ctx) => ctx.contextId === resolved.contextId) : undefined;
        if (matching) {
          const payload = {
            action: "init-admin-key" as const,
            changed: false,
            reason: "idempotent" as const,
            contextId: matching.contextId,
          };
          if (asJson) {
            printJson(payload);
          } else {
            console.log(`Admin context already configured: ${matching.contextId} (idempotent).`);
          }
          return payload;
        }
        fail(
          `RAVI_BOOTSTRAP_KEY does not match any of the ${live.length} existing live admin context(s). ` +
            "Revoke the existing admin contexts before importing a new one.",
        );
      }

      const created = this.createBootstrapContext({
        label: resolvedLabel,
        contextKey: envKey,
      });
      const persisted = persist ? this.persistBootstrapCredential(created.contextKey, created.entry) : null;
      return this.printBootstrapResult({
        created,
        persisted,
        persist,
        asJson,
        importedFromEnv: true,
      });
    }

    if (live.length > 0) {
      const existing = live.map((ctx) => ({
        contextId: ctx.contextId,
        label: typeof ctx.metadata?.label === "string" ? ctx.metadata.label : null,
        kind: ctx.kind,
        createdAt: ctx.createdAt,
        expiresAt: ctx.expiresAt ?? null,
      }));
      contractFail(
        "daemon init-admin-key",
        "ADMIN_CONTEXT_EXISTS",
        "Refusing to bootstrap: a live admin context already exists.",
        {
          ...{
            asJson,
            exitCode: CONTRACT_EXIT_POLICY,
            details: {
              reason: "admin_context_exists",
              existing,
              suggestedAction:
                "Revoke the existing admin context with 'ravi context revoke <id>' before rotating the bootstrap key",
            },
          },
          diagnostic: errorDiagnostic("Refusing to bootstrap: a live admin context already exists.", {
            operation: "daemon init-admin-key",
          }),
        },
      );
    }

    const created = this.createBootstrapContext({ label: resolvedLabel });
    const persisted = persist ? this.persistBootstrapCredential(created.contextKey, created.entry) : null;
    return this.printBootstrapResult({
      created,
      persisted,
      persist,
      asJson,
      importedFromEnv: false,
    });
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────────────────────────────────────

  private requireRuntimeTarget(options: { build?: boolean } = {}): DaemonRuntimeTarget {
    const target = resolveDaemonRuntimeTarget(options);
    if (!target) {
      fail(
        options.build
          ? "Could not resolve source build target. Set RAVI_REPO or run from the Ravi source repo after building."
          : "Could not resolve Ravi runtime bundle. Reinstall ravi.bot or set RAVI_BUNDLE.",
      );
    }
    return target;
  }

  private requireSourceProjectRoot(): string {
    const projectRoot = this.findSourceProjectRoot();
    if (!projectRoot) {
      fail("Could not find source project root (package.json with ravi.bot). Set RAVI_REPO or run from the repo.");
    }
    return projectRoot;
  }

  private findSourceProjectRoot(): string | null {
    return findSourceProjectRoot();
  }

  /**
   * Remove old launchd plist or systemd unit if they exist.
   */
  private cleanupLegacyServices(options: { silent?: boolean } = {}) {
    const plistPath = join(homedir(), "Library/LaunchAgents/sh.ravi.daemon.plist");
    const systemdPath = "/etc/systemd/system/ravi.service";

    if (existsSync(plistPath)) {
      try {
        execSync(`launchctl unload ${plistPath} 2>/dev/null`, { stdio: "pipe" });
      } catch {
        /* ignore */
      }
      try {
        const { unlinkSync } = require("node:fs");
        unlinkSync(plistPath);
        if (!options.silent) {
          console.log("Removed old launchd service");
        }
      } catch {
        /* ignore */
      }
    }

    if (existsSync(systemdPath)) {
      try {
        execSync("sudo systemctl stop ravi 2>/dev/null", { stdio: "pipe" });
        execSync("sudo systemctl disable ravi 2>/dev/null", { stdio: "pipe" });
        execSync(`sudo rm ${systemdPath} 2>/dev/null`, { stdio: "pipe" });
        execSync("sudo systemctl daemon-reload 2>/dev/null", { stdio: "pipe" });
        if (!options.silent) {
          console.log("Removed old systemd service");
        }
      } catch {
        /* ignore */
      }
    }
  }

  private createBootstrapContext(input: { label: string; contextKey?: string }) {
    if (!dbGetAgent(ADMIN_BOOTSTRAP_AGENT_ID)) {
      dbCreateAgent({
        id: ADMIN_BOOTSTRAP_AGENT_ID,
        cwd: RAVI_DIR,
      });
    }

    const issuedAt = Date.now();
    const expiresAt = issuedAt + DEFAULT_BOOTSTRAP_CONTEXT_TTL_MS;
    const record = createRuntimeContext({
      kind: ADMIN_BOOTSTRAP_KIND,
      agentId: ADMIN_BOOTSTRAP_AGENT_ID,
      capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "config:admin-bootstrap" }],
      metadata: {
        label: input.label,
        host: hostname(),
        bootstrap: true,
      },
      expiresAt,
      contextKey: input.contextKey,
    });

    const entry = {
      context_id: record.contextId,
      agent_id: ADMIN_BOOTSTRAP_AGENT_ID,
      label: input.label,
      kind: ADMIN_BOOTSTRAP_KIND,
      issued_at: record.createdAt,
      expires_at: record.expiresAt ?? null,
    };

    return { record, contextKey: record.contextKey, entry, expiresAt };
  }

  private persistBootstrapCredential(
    contextKey: string,
    entry: ReturnType<DaemonCommands["createBootstrapContext"]>["entry"],
  ) {
    const path = getCredentialsPath();
    let file;
    try {
      file = readCredentialsFile(path) ?? emptyCredentialsFile();
    } catch (err) {
      if (err instanceof CredentialsFileError && err.code === "permissions_too_loose") {
        fail(err.message);
      }
      throw err;
    }
    const next = upsertCredentialsEntry(file, contextKey, entry, { setDefault: true });
    writeCredentialsFile(next, path);
    return { path };
  }

  private printBootstrapResult(input: {
    created: ReturnType<DaemonCommands["createBootstrapContext"]>;
    persisted: { path: string } | null;
    persist: boolean;
    asJson: boolean;
    importedFromEnv: boolean;
  }) {
    const { created, persisted, persist, asJson, importedFromEnv } = input;
    const payload = {
      action: "init-admin-key" as const,
      changed: true,
      importedFromEnv,
      contextId: created.record.contextId,
      contextKey: created.contextKey,
      agentId: ADMIN_BOOTSTRAP_AGENT_ID,
      kind: ADMIN_BOOTSTRAP_KIND,
      label: created.entry.label,
      expiresAt: created.expiresAt,
      credentialsPath: persisted?.path ?? null,
      persisted: persist,
    };
    if (asJson) {
      printJson(payload);
      return payload;
    }

    console.log("\nAdmin runtime context-key issued. Save this now — it will not be shown again.\n");
    console.log(`  rctx: ${created.contextKey}`);
    console.log(`  context_id: ${created.record.contextId}`);
    console.log(`  agent: ${ADMIN_BOOTSTRAP_AGENT_ID}`);
    console.log(`  kind: ${ADMIN_BOOTSTRAP_KIND}`);
    console.log(`  label: ${created.entry.label}`);
    console.log(`  expires: ${new Date(created.expiresAt).toISOString()}`);
    if (persisted) {
      console.log(`\nWritten to ${persisted.path} (mode 0600).`);
      console.log("Set RAVI_CONTEXT_KEY in your env or rely on the credentials default to use this key.");
    } else {
      console.log("\nNot persisted (printed only). Save it somewhere safe.");
    }
    return payload;
  }
}
