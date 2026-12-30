/**
 * PM2 Utilities
 *
 * Thin wrapper around pm2 CLI for process management.
 */

import { execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { which } from "bun";
import { parsePm2Jlist } from "./pm2-output.js";
import { applyRaviEnvFile } from "./cli/env-file.js";
import { PM2_DAEMON_CA_PATH, pm2AllowedEnv, pm2ReadEnv } from "./pm2-env-allowlist.js";

export { pm2ReadEnv } from "./pm2-env-allowlist.js";

export const PM2_PROCESS_NAME = "ravi";
export const CHANNELS_PM2_PROCESS_NAME = "ravi-channels";
const PM2_ENV_DENYLIST = [
  "RAVI_CONTEXT_KEY",
  "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND",
  "RAVI_GATEWAY_URL",
  "RAVI_GATEWAY_INTERNAL",
  "RAVI_HOST_CLI_GATEWAY",
  "RAVI_DAEMON_RESTART_HANDOFF",
  "RAVI_DAEMON_RESTART_HANDOFF_WORKER",
  // Markers of a detached `ravi update` run (src/cli/update-run.ts). A service
  // started by the update worker must not inherit them: a later update from
  // inside that service would skip the handoff and write over the old run.
  "RAVI_UPDATE_HANDOFF",
  "RAVI_UPDATE_HANDOFF_WORKER",
  "RAVI_UPDATE_RUN_ID",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_SESSION_TOKEN",
  "RAVI_SESSION_CALLBACK_URL",
  "RAVI_AGENT_ID",
  "RAVI_CHANNEL",
  "RAVI_ACCOUNT_ID",
  "RAVI_INSTANCE_ID",
  "RAVI_CANONICAL_CHAT_ID",
  "RAVI_CHAT_ID",
  "RAVI_THREAD_ID",
  "RAVI_SLACK_CONNECTION",
  "RAVI_SLACK_CONNECTIONS",
  "RAVI_SLACK_CREDENTIAL_CONNECTION",
  "RAVI_TASK_ID",
  "RAVI_TASK_PROFILE_ID",
  "RAVI_TASK_SESSION",
  "RAVI_TASK_WORKSPACE",
  "RAVI_TASK_ACTOR",
] as const;

export function clearedPm2ContextEnv(): Record<string, string> {
  // PM2 merges environments on restart; omitted keys retain their old values.
  return Object.fromEntries(PM2_ENV_DENYLIST.map((key) => [key, ""]));
}

// PM2 persists the interpreter command. Keep paths in positional parameters and apply Bun settings on every boot.
const releaseClearedKeys = [
  ...PM2_ENV_DENYLIST,
  "BUN_OPTIONS",
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_CONFIG_PRELOAD",
  "RAVI_REPO",
  "RAVI_DAEMON_CMD",
  "RAVI_CREDENTIALS_DB_PATH",
];
const releasePrefix = `unset ${releaseClearedKeys.join(" ")}; export BUN_CONFIG_INSTALL_AUTO=disable; exec`;
const releaseFlags = "--no-install --no-env-file --config=/dev/null";

export function releasePm2Shell(name: string, cwd: string): string | undefined {
  if (!/\/distribution\/releases\/[a-f0-9]{64}\/package$/.test(cwd)) return undefined;
  if (name === PM2_PROCESS_NAME) {
    return `${releasePrefix} "$RAVI_PM2_EXECUTABLE" ${releaseFlags} "$0" "$@" < /dev/null`;
  }
  if (name === CHANNELS_PM2_PROCESS_NAME) return `${releasePrefix} "$0" ${releaseFlags} "$@" < /dev/null`;
  return undefined;
}

// Keep only the verified paths for comparison with the dump. Never serialize PM2's environment or shell text.
export const PM2_RELEASE_LAUNCH = Symbol("PM2 release launch");

export function readReleaseLaunch(name: string, raw: unknown) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const entry = raw as Record<string, unknown>;
  const { pm_cwd: cwd, RAVI_STATE_DIR: state, RAVI_PM2_EXECUTABLE: bun } = entry;
  if (typeof cwd !== "string" || typeof state !== "string" || typeof bun !== "string") return;
  const shell = releasePm2Shell(name, cwd);
  if (!shell || !isAbsolute(cwd) || !isAbsolute(state) || !isAbsolute(bun)) return;
  if (entry.name !== undefined && entry.name !== name) return;
  const bundle = join(cwd, "dist/bundle/index.js");
  const daemon = name === PM2_PROCESS_NAME;
  const args = daemon ? ["daemon", "run"] : [bundle, "channels", "run"];
  const matches = (value: unknown, expected: string[]) =>
    Array.isArray(value) && value.length === expected.length && expected.every((arg, i) => value[i] === arg);
  if (
    entry.exec_interpreter !== "/bin/sh" ||
    entry.pm_exec_path !== (daemon ? bundle : bun) ||
    !matches(entry.node_args, ["-c", shell]) ||
    !matches(entry.args, args)
  ) {
    return;
  }

  const routed = (value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const env = value as Record<string, unknown>;
    return (
      env.RAVI_STATE_DIR === state &&
      env.RAVI_BUNDLE === bundle &&
      env.RAVI_DAEMON_CWD === cwd &&
      env.RAVI_PM2_EXECUTABLE === bun &&
      (env.BUN_CONFIG_INSTALL_AUTO === undefined || env.BUN_CONFIG_INSTALL_AUTO === "disable") &&
      releaseClearedKeys.every((key) => env[key] === undefined || env[key] === "")
    );
  };
  if (!routed(entry) || (entry.env !== undefined && !routed(entry.env))) return;
  return { name, cwd, state, bun };
}

/**
 * `current` followed by the absolute entries of `inherited` it does not have. Appended, never prepended:
 * whatever the caller's PATH already resolves keeps winning. Nothing to add returns `current` untouched.
 */
export function mergePathEntries(
  current: string | undefined,
  inherited: string | null | undefined,
): string | undefined {
  const have = new Set((current ?? "").split(delimiter));
  const added: string[] = [];
  for (const entry of (inherited ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry) || have.has(entry)) continue;
    have.add(entry);
    added.push(entry);
  }
  if (added.length === 0) return current;
  return [...(current ? [current] : []), ...added].join(delimiter);
}

/**
 * `<install>/bin` of the bun global install that holds `packagePath` (`<install>/install/global/node_modules/ravi.bot/...`),
 * where `bun add -g` links `omni`, `claude`, `pm2` and `ravi` itself. Null for any other layout.
 */
export function globalBunBinOf(packagePath: string | null | undefined): string | null {
  const match = /^(.+)\/install\/global\/node_modules\/ravi\.bot(?:\/|$)/.exec(packagePath ?? "");
  return match?.[1] ? `${match[1]}/bin` : null;
}

/**
 * The directories this installation of Ravi already knows hold its tools: the one of the bun that runs it
 * (`RAVI_PM2_EXECUTABLE`) and the bin of the bun global install that holds its package. Only absolute directories
 * that exist. A process that lost them (started from a non-interactive shell, by a release that carried no PATH)
 * gets them back at its next update or restart.
 */
export function knownRuntimeBinDirs(
  env: Record<string, string | undefined>,
  deps: { exists?: (path: string) => boolean; realpath?: (path: string) => string; argv1?: string | undefined } = {},
): string[] {
  const exists = deps.exists ?? existsSync;
  const realpath = deps.realpath ?? realpathSync;
  const candidates: string[] = [];
  const bun = env.RAVI_PM2_EXECUTABLE;
  if (bun && isAbsolute(bun)) candidates.push(dirname(bun));
  const packagePath = env.RAVI_BUNDLE || (deps.argv1 ?? process.argv[1]);
  if (packagePath) {
    let resolved = packagePath;
    try {
      resolved = realpath(packagePath);
    } catch {
      // no-cause: an unresolvable path is matched as written; the lookup of the install's bin dir is best effort.
    }
    const bin = globalBunBinOf(resolved);
    if (bin) candidates.push(bin);
  }
  return [...new Set(candidates)].filter((dir) => isAbsolute(dir) && exists(dir));
}

export interface Pm2EnvOptions {
  /** Absolute state dir at the daemon’s PM2 cwd, only when creating a daemon registration. */
  daemonStateDir?: string;
  /**
   * The PATH of the registration this process replaces. PM2 gives a new process the environment of whoever
   * starts it, and a non-interactive shell (an SSH command, a detached update) lacks the directories a login
   * shell adds, such as `~/.bun/bin`. Without this the successor cannot run what the predecessor ran.
   */
  inheritPath?: string | null;
  /** The known tool directories to append (default: `knownRuntimeBinDirs`). A seam for tests. */
  knownDirs?: readonly string[];
}

/**
 * The caller's whole environment with Ravi's launch settings and without its runtime context, for a Ravi CLI started
 * as a child (the update supervisor). Not for PM2: `buildPm2Env` keeps only the allowed names of this.
 */
export function composeRuntimeCliEnv(
  envOverrides?: Record<string, string>,
  options: Pm2EnvOptions = {},
): Record<string, string> {
  const env = {
    ...process.env,
    RAVI_PM2_EXECUTABLE: process.execPath,
    ...envOverrides,
    ...clearedPm2ContextEnv(),
  } as Record<string, string>;
  // The predecessor's entries first, then the directories Ravi knows hold its tools; both only appended.
  const inherited = mergePathEntries(env.PATH, options.inheritPath);
  const path = mergePathEntries(inherited, (options.knownDirs ?? knownRuntimeBinDirs(env)).join(delimiter));
  if (path !== undefined) env.PATH = path;
  return env;
}

/**
 * The environment for a `pm2` call that starts or restarts a process. Filters the composed caller environment by name
 * (`src/pm2-env-allowlist.ts`) after applying overrides. Sends the runtime-context names with empty values for PM2
 * restarts that merge environments.
 */
export function buildPm2Env(
  envOverrides?: Record<string, string>,
  options: Pm2EnvOptions = {},
): Record<string, string> {
  const env = { ...pm2AllowedEnv(composeRuntimeCliEnv(envOverrides, options)), ...clearedPm2ContextEnv() };
  if (options.daemonStateDir) {
    if (env.RAVI_STATE_DIR) env.RAVI_STATE_DIR = options.daemonStateDir;
    // Bun sets up trust before cli/env.ts runs. Read the current installation even if the
    // shell, a previous daemon or the update supervisor still holds a different CA.
    const installation: NodeJS.ProcessEnv = Object.create(null);
    applyRaviEnvFile(installation, join(options.daemonStateDir, ".env"), true);
    const path = installation[PM2_DAEMON_CA_PATH];
    if (path && isAbsolute(path) && !/[\0\r\n]/.test(path)) env[PM2_DAEMON_CA_PATH] = path;
  }
  return env;
}

/**
 * Check if pm2 is available in PATH.
 */
export function isPm2Available(): boolean {
  try {
    execSync("which pm2", { stdio: "pipe" });
    return true;
  } catch {
    return false;
  }
}

/**
 * Run a pm2 command with inherited stdio.
 */
export function runPm2(
  args: string[],
  envOverrides?: Record<string, string>,
  options: { cwd?: string } & Pm2EnvOptions = {},
): { status: number } {
  const executable = which("pm2", { PATH: process.env.PATH });
  if (!executable) return { status: 1 };
  const result = spawnSync(executable, args, {
    stdio: "inherit",
    env: buildPm2Env(envOverrides, options),
    cwd: options.cwd,
  });

  return { status: result.status ?? 1 };
}

/**
 * Run a pm2 command and capture stdout.
 */
export function capturePm2(...args: string[]): string {
  try {
    return execSync(`pm2 ${args.join(" ")}`, {
      env: pm2ReadEnv(),
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch (err: any) {
    return err.stdout?.toString()?.trim() ?? "";
  }
}

export interface Pm2Process {
  name: string;
  [PM2_RELEASE_LAUNCH]?: ReturnType<typeof readReleaseLaunch>;
  namespace?: string;
  pm_id: number;
  pid: number;
  status: string;
  cpu: number;
  memory: number;
  execPath?: string | null;
  /** `pm2_env.exec_interpreter`: what PM2 spawns the script with (a launcher file, a shell or a runtime name). */
  interpreter?: string | null;
  cwd?: string | null;
  args?: string[];
  createdAt?: number | null;
  /** Start of this PID; PM2 created_at survives some restarts and is not process age. */
  startedAt?: number | null;
  /**
   * Digest of `pm2_env.node_args` (the shell command of a launcher), compared with the dump's. Only the
   * digest is kept: PM2's shell text is never serialized.
   */
  nodeArgsDigest?: string;
  /** `pm2_env.autorestart`: whether PM2 brings the process back by itself. */
  autorestart?: boolean;
  /** `pm2_env.PATH`: the PATH the process was started with (what a successor keeps, see `Pm2EnvOptions`). */
  pathEnv?: string;
  /**
   * `pm2_env.version`: the version PM2 read, when it started the process, from the package of the script it runs
   * (Ravi's for a daemon started from the bundle; the runtime's when PM2 runs a binary such as bun).
   */
  version?: string | null;
}

/** Digest of a `node_args` value as PM2 stores it (live or in the dump). */
export function pm2NodeArgsDigest(value: unknown): string {
  const args = Array.isArray(value) ? value.filter((arg): arg is string => typeof arg === "string") : [];
  return createHash("sha256").update(JSON.stringify(args)).digest("hex");
}

/**
 * Parse pm2 jlist output into structured data.
 */
export function parsePm2Processes(raw: string): Pm2Process[] {
  const list = parsePm2Jlist(raw);
  return list.map((p: any) => ({
    name: p.name,
    [PM2_RELEASE_LAUNCH]: readReleaseLaunch(p.name, p.pm2_env),
    namespace: typeof p.pm2_env?.namespace === "string" ? p.pm2_env.namespace : undefined,
    pm_id: p.pm_id,
    pid: p.pid,
    status: p.pm2_env?.status ?? "unknown",
    cpu: p.monit?.cpu ?? 0,
    memory: p.monit?.memory ?? 0,
    execPath: typeof p.pm2_env?.pm_exec_path === "string" ? p.pm2_env.pm_exec_path : null,
    interpreter: typeof p.pm2_env?.exec_interpreter === "string" ? p.pm2_env.exec_interpreter : null,
    cwd: typeof p.pm2_env?.pm_cwd === "string" ? p.pm2_env.pm_cwd : null,
    args: Array.isArray(p.pm2_env?.args)
      ? p.pm2_env.args.filter((arg: unknown): arg is string => typeof arg === "string")
      : [],
    createdAt: typeof p.pm2_env?.created_at === "number" ? p.pm2_env.created_at : null,
    startedAt: typeof p.pm2_env?.pm_uptime === "number" ? p.pm2_env.pm_uptime : null,
    version: typeof p.pm2_env?.version === "string" ? p.pm2_env.version : null,
    ...(typeof p.pm2_env?.PATH === "string" && p.pm2_env.PATH ? { pathEnv: p.pm2_env.PATH } : {}),
    ...(Array.isArray(p.pm2_env?.node_args) ? { nodeArgsDigest: pm2NodeArgsDigest(p.pm2_env.node_args) } : {}),
    ...(typeof p.pm2_env?.autorestart === "boolean" ? { autorestart: p.pm2_env.autorestart } : {}),
  }));
}

/**
 * A registration made by an older release can name a launcher file that lives next to the
 * bundle (`dist/bundle/ravi-pm2-stdin`, written by the daemon at start). Replacing the package
 * removes it, and PM2 then fails to spawn with ENOENT while still reporting the process online
 * without a pid. A registration whose interpreter is an absolute path that is gone cannot start
 * anything and has to be recreated, not restarted. Bare names (`bun`, `node`) resolve through
 * PATH and are not judged here.
 */
export function pm2RegistrationLauncherMissing(
  process: Pick<Pm2Process, "interpreter">,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const interpreter = process.interpreter?.trim();
  if (!interpreter || !interpreter.startsWith("/")) return false;
  return !exists(interpreter);
}

/**
 * The interpreter of the daemon registration this release writes (`buildDaemonPm2StartArgs`): PM2
 * spawns `/bin/sh`, which execs Bun on the bundle with an inert stdin. The path of this interpreter
 * must never contain "bun": PM2 treats any such interpreter as Bun and runs its own process container,
 * which makes the bundle no longer the process entry and the state boundary refuses the daemon.
 */
export const DAEMON_PM2_INTERPRETER = "/bin/sh";

/**
 * A `ravi` registration this release did not write, and that therefore has to be recreated, never
 * restarted or adopted: its launcher is gone, or it names another interpreter. Releases before the
 * `/bin/sh` launcher registered the package's own `ravi-pm2-stdin` wrapper, whose path contains
 * `bun`; restarting that registration runs the new bundle inside PM2's Bun container and the daemon
 * refuses the real state on every start. Recreating it is what `ravi update` already does.
 */
export function daemonRegistrationNeedsRecreate(
  process: Pick<Pm2Process, "interpreter">,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const interpreter = process.interpreter?.trim();
  // PM2 always records the interpreter; a snapshot without one is not judged, as with the launcher check.
  if (!interpreter) return false;
  return pm2RegistrationLauncherMissing(process, exists) || interpreter !== DAEMON_PM2_INTERPRETER;
}

export type StaleDaemonRegistration = Pick<
  Pm2Process,
  "name" | "pm_id" | "interpreter" | "execPath" | "args" | "cwd" | "version" | "pathEnv" | "namespace"
> & { pid?: number };

/**
 * Why a stale registration was left in place, or what went wrong removing it: PM2 refused the removal, the caller may
 * not remove it (inside the daemon tree, or a state written before the thread fence that only an upgrade restart
 * adopts), more than one `ravi` entry exists, the entry changed between the judgement and the removal (or a
 * process's name or namespace equals its id, which `pm2 delete <id>` would also match), the delete left the judged
 * entry listed (it resolved something else), or the removal took another process with it.
 */
export type StaleDaemonRegistrationRefusal =
  | "remove_refused"
  | "inside_daemon"
  | "pre_fence_state"
  | "not_ready"
  | "duplicate"
  | "changed"
  | "not_removed"
  | "collateral";

export type StaleDaemonRegistrationOutcome =
  | { replaced: false; failed: false }
  | {
      replaced: true;
      failed: false;
      interpreter: string | null;
      backup: string | null;
      /** PATH the removed process ran with, for the registration that replaces it. */
      pathEnv: string | null;
    }
  | {
      replaced: false;
      failed: true;
      cause: StaleDaemonRegistrationRefusal;
      interpreter: string | null;
      backup: string | null;
      /** `collateral`: the processes (name and id) that disappeared with the removal. */
      missing?: string[];
    };

/**
 * The same registration, by what stays stable across its restarts: id, name, namespace, interpreter and script. Not
 * the pid: the registration this removal exists for crash-loops (the state boundary refuses it on every start), so
 * its pid changes between two reads. A reused id comes with the official registration's `/bin/sh` interpreter.
 */
const sameRegistration = (a: StaleDaemonRegistration, b: StaleDaemonRegistration) =>
  a.pm_id === b.pm_id &&
  a.name === b.name &&
  (a.namespace ?? null) === (b.namespace ?? null) &&
  (a.interpreter ?? null) === (b.interpreter ?? null) &&
  (a.execPath ?? null) === (b.execPath ?? null);

/**
 * Removes the `ravi` registration when this release did not write it (`daemonRegistrationNeedsRecreate`),
 * so the caller creates the official one in its place. `pm2 start` cannot do it: over an online entry
 * of the same name PM2 answers "already launched" and keeps the old interpreter.
 *
 * The removal names the judged entry by its `pm_id`, never by name: `pm2 delete ravi` also removes a
 * duplicate entry and, with no process of that name, every process in a namespace called `ravi`. With
 * more than one `ravi` entry nothing is removed (an official one among them means a supervised restart
 * is in flight; only stale ones is a state the operator settles). `refuseRemoval` is asked before anything
 * changes (a caller inside the daemon tree would kill itself with the removal; a state written before the thread fence
 * is adopted only by the upgrade restart, which stops the channel runner first). Right before the removal
 * the list is read again: the judged entry must be the same registration (id, name, namespace, interpreter,
 * script; not the pid, which changes while it crash-loops; PM2 reuses ids), and no process may be named or namespaced as that id. Right after, every other process must
 * still be there. The entry's identifying fields are offered to `backup` first; its environment never is,
 * because it holds secrets.
 */
export function removeStaleDaemonRegistration(host: {
  list(): StaleDaemonRegistration[];
  remove(pmId: number): number;
  backup?(entry: StaleDaemonRegistration): string | null;
  exists?(path: string): boolean;
  /** Why this caller may not remove the registration now, if it may not; asked before anything changes. */
  refuseRemoval?(): "inside_daemon" | "pre_fence_state" | "not_ready" | null;
}): StaleDaemonRegistrationOutcome {
  const entries = host.list().filter((entry) => entry.name === PM2_PROCESS_NAME);
  const stale = entries.filter((entry) => daemonRegistrationNeedsRecreate(entry, host.exists));
  if (stale.length === 0) return { replaced: false, failed: false };
  const registered = stale[0]!;
  const interpreter = registered.interpreter ?? null;
  const refused = (cause: StaleDaemonRegistrationRefusal, backup: string | null = null, missing?: string[]) =>
    ({ replaced: false, failed: true, cause, interpreter, backup, ...(missing ? { missing } : {}) }) as const;
  if (entries.length > 1)
    // An official entry beside it is a supervised restart in flight: leave both to it.
    return stale.length < entries.length ? { replaced: false, failed: false } : refused("duplicate");
  const refusal = host.refuseRemoval?.() ?? null;
  if (refusal) return refused(refusal);
  const before = host.list();
  const id = String(registered.pm_id);
  if (
    !before.some((entry) => sameRegistration(entry, registered)) ||
    before.some((entry) => entry.pm_id !== registered.pm_id && (entry.name === id || entry.namespace === id))
  )
    return refused("changed");
  const backup = host.backup?.(registered) ?? null;
  if (host.remove(registered.pm_id) !== 0) return refused("remove_refused", backup);
  const after = host.list();
  // The delete reported success but the judged id and name are still listed: it removed something else.
  if (after.some((entry) => entry.pm_id === registered.pm_id && entry.name === registered.name))
    return refused("not_removed", backup);
  const missing = before
    .filter((entry) => entry.pm_id !== registered.pm_id)
    .filter((entry) => !after.some((left) => left.pm_id === entry.pm_id && left.name === entry.name))
    .map((entry) => `${entry.name} (id ${entry.pm_id})`);
  if (missing.length > 0) return refused("collateral", backup, missing);
  return { replaced: true, failed: false, interpreter, backup, pathEnv: registered.pathEnv ?? null };
}

/**
 * `pm2 delete <id>` with the guards of `removeStaleDaemonRegistration`: PM2 resolves a process
 * NAME or NAMESPACE equal to the number before the id, so nothing else may carry it; and after the
 * delete every other listed process must still be there (anything missing is collateral).
 */
export async function guardedPm2Delete(
  id: number,
  name: string,
  list: () => Array<Pick<Pm2Process, "pm_id" | "name" | "namespace">>,
  remove: () => Promise<boolean>,
): Promise<
  { ok: true } | { ok: false; reason: "changed" | "remove_refused" | "not_removed" | "collateral"; missing?: string[] }
> {
  const before = list();
  const key = String(id);
  if (
    !before.some((entry) => entry.pm_id === id && entry.name === name) ||
    before.some((entry) => entry.pm_id !== id && (entry.name === key || entry.namespace === key))
  )
    return { ok: false, reason: "changed" };
  if (!(await remove())) return { ok: false, reason: "remove_refused" };
  const after = list();
  if (after.some((entry) => entry.pm_id === id && entry.name === name)) return { ok: false, reason: "not_removed" };
  const missing = before
    .filter((entry) => entry.pm_id !== id)
    .filter((entry) => !after.some((left) => left.pm_id === entry.pm_id && left.name === entry.name))
    .map((entry) => `${entry.name} (id ${entry.pm_id})`);
  return missing.length ? { ok: false, reason: "collateral", missing } : { ok: true };
}

/**
 * A working directory no update replaces, for the PM2 CLI and the update supervisor. The supervisor starts in the
 * package directory of the release it installs, and a global install replaces that directory: on Linux the process
 * is then left in a deleted directory, where `getcwd()` fails and every Node CLI it starts (PM2 included) exits at
 * once with ENOENT.
 */
export function stableWorkingDirectory(
  home: () => string = homedir,
  exists: (path: string) => boolean = existsSync,
): string {
  try {
    const directory = home();
    if (directory && exists(directory)) return directory;
  } catch {
    // no-cause: The root directory always exists; it is the fallback for a host without a home directory.
  }
  return "/";
}

/** A strict read is retried once: PM2 can be slow to answer while it starts or replaces processes. */
const STRICT_PM2_READ_TIMEOUT_MS = 30_000;
const STRICT_PM2_READ_RETRY_DELAY_MS = 1_000;
const PM2_READ_TIMEOUT_MS = 10_000;
/** Bun's default of 1 MiB fails a `pm2 jlist` of many processes with large environments (ENOBUFS). */
const PM2_READ_MAX_BUFFER = 64 * 1024 * 1024;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Why a `pm2 jlist` failed, in one line, for the error the update records and prints. */
export function describePm2ReadFailure(cause: unknown, timeoutMs: number): string {
  const error = (cause ?? {}) as {
    code?: unknown;
    status?: unknown;
    signal?: unknown;
    stderr?: unknown;
    message?: unknown;
  };
  if (error.code === "ETIMEDOUT") return `pm2 jlist did not answer within ${Math.round(timeoutMs / 1000)} s`;
  if (error.code === "ENOBUFS") return "pm2 jlist printed more than the output limit";
  const stderr = (
    typeof error.stderr === "string" ? error.stderr : Buffer.isBuffer(error.stderr) ? error.stderr.toString() : ""
  )
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  // The last error line is PM2's own conclusion; earlier ones are often warnings it went past.
  const detail = (
    [...stderr].reverse().find((line) => /error|ENOENT|EACCES|failed/i.test(line)) ??
    stderr[stderr.length - 1] ??
    ""
  ).slice(0, 200);
  if (typeof error.status === "number")
    return `pm2 jlist exited with status ${error.status}${detail ? `: ${detail}` : ""}`;
  if (typeof error.signal === "string" && error.signal) return `pm2 jlist was stopped by ${error.signal}`;
  return typeof error.message === "string" && error.message ? error.message.slice(0, 200) : String(cause);
}

/** How `pm2 jlist` is run: a strict read waits longer; both read from a directory no update replaces. */
export function pm2JlistOptions(strict: boolean) {
  return {
    encoding: "utf-8" as const,
    stdio: ["pipe", "pipe", "pipe"] as ["pipe", "pipe", "pipe"],
    timeout: strict ? STRICT_PM2_READ_TIMEOUT_MS : PM2_READ_TIMEOUT_MS,
    maxBuffer: PM2_READ_MAX_BUFFER,
    cwd: stableWorkingDirectory(),
    env: pm2ReadEnv(),
  };
}

function readPm2Jlist(strict: boolean, timeoutMs?: number): Pm2Process[] {
  const options = pm2JlistOptions(strict);
  const raw = execSync("pm2 jlist", timeoutMs === undefined ? options : { ...options, timeout: timeoutMs }).trim();
  if (!raw) throw new Error("pm2 jlist printed nothing");
  return parsePm2Processes(raw);
}

/** A strict read ran out of the time its caller had left (the update's cutover deadline). */
export class Pm2DeadlineError extends Error {
  readonly code = "PM2_DEADLINE";
}

/**
 * A strict `pm2 jlist`: retried once after a failure. With `deadlineAt`, every attempt waits at most what is left
 * before it (never more than its own 30 s), the retry runs only if time is left for it, and an answer that arrives
 * after the deadline is refused: a slow PM2 can never carry the caller past its deadline. `now`, `jlist` and `sleep`
 * are seams for tests.
 */
export function readStrictPm2Within(
  input: {
    deadlineAt?: number;
    now?: () => number;
    jlist?: (timeoutMs: number) => Pm2Process[];
    sleep?: (ms: number) => void;
  } = {},
): Pm2Process[] {
  const now = input.now ?? Date.now;
  const jlist = input.jlist ?? ((timeoutMs: number) => readPm2Jlist(true, timeoutMs));
  const sleep = input.sleep ?? sleepSync;
  const { deadlineAt } = input;
  const left = () => (deadlineAt === undefined ? Number.POSITIVE_INFINITY : deadlineAt - now());
  const outOfTime = (cause?: unknown) =>
    new Pm2DeadlineError(
      "The update's time for this step ran out before PM2 answered `pm2 jlist`; runtime reconciliation cannot be verified.",
      cause === undefined ? undefined : { cause },
    );
  let lastCause: unknown;
  let lastTimeoutMs = STRICT_PM2_READ_TIMEOUT_MS;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt > 0) {
      if (left() <= STRICT_PM2_READ_RETRY_DELAY_MS) throw outOfTime(lastCause);
      sleep(STRICT_PM2_READ_RETRY_DELAY_MS);
    }
    const timeoutMs = Math.min(STRICT_PM2_READ_TIMEOUT_MS, left());
    if (timeoutMs <= 0) throw outOfTime(lastCause);
    let processes: Pm2Process[];
    try {
      processes = jlist(timeoutMs);
    } catch (cause) {
      // no-cause: One failure is retried; the last one is reported with its own cause.
      lastCause = cause;
      lastTimeoutMs = timeoutMs;
      continue;
    }
    if (left() < 0) throw outOfTime();
    return processes;
  }
  // The last attempt was shortened by the deadline: the time ran out, not PM2's own 30 s.
  if (lastTimeoutMs < STRICT_PM2_READ_TIMEOUT_MS) throw outOfTime(lastCause);
  throw new Error(
    `Unable to read the managed PM2 processes (${describePm2ReadFailure(lastCause, lastTimeoutMs)}); ` +
      "runtime reconciliation cannot be verified.",
    { cause: lastCause },
  );
}

function parsePm2List(strict = false, once = false, deadlineAt?: number): Pm2Process[] {
  // B15: a pre-flight read (`once`) runs `pm2 jlist` exactly one time: a failure is reported, never retried.
  if (once) return readPm2Jlist(true);
  if (!strict) {
    try {
      return readPm2Jlist(false);
    } catch {
      // no-cause: A display read shows no processes when PM2 cannot be read; strict reads report the reason.
      return [];
    }
  }
  return readStrictPm2Within({ deadlineAt });
}

/**
 * Check if the ravi process is running in PM2.
 */
export function isRaviRunning(): boolean {
  return isPm2ProcessRunning(PM2_PROCESS_NAME);
}

/**
 * Get the PID of the ravi PM2 process.
 */
export function getRaviPid(): number | null {
  return getPm2Process(PM2_PROCESS_NAME)?.pid ?? null;
}

/**
 * Get all PM2 processes (for status display).
 */
export function getPm2Processes(options: { strict?: boolean; once?: boolean; deadlineAt?: number } = {}): Pm2Process[] {
  return parsePm2List(options.strict, options.once, options.deadlineAt);
}

export function getPm2Process(name: string): Pm2Process | undefined {
  return parsePm2List().find((p) => p.name === name);
}

export function isPm2ProcessRunning(name: string): boolean {
  return getPm2Process(name)?.status === "online";
}
