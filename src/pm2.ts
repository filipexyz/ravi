/**
 * PM2 Utilities
 *
 * Thin wrapper around pm2 CLI for process management.
 */

import { redactDiagnosticText } from "./utils/error-diagnostic.js";
import { execSync, spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import { which } from "bun";
import { parsePm2Jlist } from "./pm2-output.js";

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
  /**
   * The PATH of the registration this process replaces. PM2 gives a new process the environment of whoever
   * starts it, and a non-interactive shell (an SSH command, a detached update) lacks the directories a login
   * shell adds, such as `~/.bun/bin`. Without this the successor cannot run what the predecessor ran.
   */
  inheritPath?: string | null;
  /** The known tool directories to append (default: `knownRuntimeBinDirs`). A seam for tests. */
  knownDirs?: readonly string[];
}

export function buildPm2Env(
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
    env: buildPm2Env(envOverrides, { inheritPath: options.inheritPath }),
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
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch (err: any) {
    return err.stdout?.toString()?.trim() ?? "";
  }
}

export interface Pm2Process {
  name: string;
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
  /** `pm2_env.PATH`: the PATH the process was started with (what a successor keeps, see `Pm2EnvOptions`). */
  pathEnv?: string;
  /**
   * `pm2_env.version`: the version PM2 read, when it started the process, from the package of the script it runs
   * (Ravi's for a daemon started from the bundle; the runtime's when PM2 runs a binary such as bun).
   */
  version?: string | null;
}

/**
 * Parse pm2 jlist output into structured data.
 */
export function parsePm2Processes(raw: string): Pm2Process[] {
  const list = parsePm2Jlist(raw);
  return list.map((p: any) => ({
    name: p.name,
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
/** What a verified `pm2 stop|delete <pm_id>` did. */
export type VerifiedPm2Action = {
  /**
   * `done`: PM2 no longer lists that entry (delete) or lists it stopped (stop). `absent`: it was gone before the
   * command. `refused`: nothing ran (another incarnation under that pm_id, an ambiguous selector, PM2 unreadable).
   * `failed`: the command ran and the entry is still there. `unknown`: the command ran and PM2 could not be read
   * afterwards.
   */
  status: "done" | "absent" | "refused" | "failed" | "unknown";
  reason: string | null;
  /** Other processes PM2 listed before and not after (or no longer online, for a stop): never meant to change. */
  collateral: string[];
};

/** One PM2 entry in a reason: name, pm_id, pid, namespace. */
function describeEntry(entry: Pm2Process): string {
  return `${entry.name} (pm_id ${entry.pm_id}, pid ${entry.pid}${entry.namespace ? `, namespace ${entry.namespace}` : ""})`;
}

/**
 * Why `pm2 <action> <pm_id>` must not run now, or null. It may only when PM2 lists, under that pm_id, the incarnation
 * the caller measured (name, pid, namespace and, when known, start), and no other process has that number as its
 * name or namespace: PM2 reads a number as a name, then a namespace, before an id.
 */
/**
 * Whether PM2's CLI would resolve `selector` to `entry` before reading it as an id: PM2 6 compares a selector with
 * each process's name, its namespace, and its `pm_exec_path` resolved against the CLI's working directory
 * (`getProcessIdByName`).
 */
function pm2SelectorMatches(entry: Pm2Process, selector: string, cwd: string): boolean {
  if (entry.name === selector || entry.namespace === selector) return true;
  const execPath = entry.execPath ?? null;
  return execPath !== null && (execPath === selector || execPath === resolve(cwd, selector));
}

export function pm2TargetRefusal(
  listed: Pm2Process[],
  expected: Pm2Process,
  cwd: string = process.cwd(),
): string | null {
  const current = listed.find((entry) => entry.pm_id === expected.pm_id);
  if (!current) return null;
  const sameIncarnation =
    current.name === expected.name &&
    current.pid === expected.pid &&
    (current.namespace ?? null) === (expected.namespace ?? null) &&
    (expected.createdAt == null || current.createdAt === expected.createdAt) &&
    (expected.startedAt == null || current.startedAt === expected.startedAt);
  if (!sameIncarnation)
    return `PM2 lists ${describeEntry(current)} under that pm_id, not the ${describeEntry(expected)} measured; it was left alone`;
  const id = String(expected.pm_id);
  const homonym = listed.find((entry) => entry.pm_id !== expected.pm_id && pm2SelectorMatches(entry, id, cwd));
  if (homonym)
    return `PM2 would read ${id} as ${describeEntry(homonym)} (its name, namespace or script path), not as ${describeEntry(expected)}; nothing ran`;
  return null;
}

function judgePm2Action(
  action: "stop" | "delete",
  before: Pm2Process[],
  after: Pm2Process[],
  expected: Pm2Process,
  commandOk: boolean,
  output: string,
): VerifiedPm2Action {
  const left = after.find((entry) => entry.pm_id === expected.pm_id && entry.name === expected.name);
  const done = action === "delete" ? !left : Boolean(left && left.status === "stopped");
  const collateral = before
    .filter((entry) => entry.pm_id !== expected.pm_id)
    .filter((entry) => {
      const now = after.find((other) => other.pm_id === entry.pm_id && other.name === entry.name);
      return !now || (entry.status === "online" && now.status !== "online");
    })
    .map(describeEntry);
  if (done) return { status: "done", reason: null, collateral };
  // PM2's own tags go before the redaction, which would take them for opaque tokens.
  const answer = redactDiagnosticText(output.replace(/\[PM2\](\[[A-Z]+\])?\s*/g, "").trim()).slice(-300);
  return {
    status: "failed",
    reason:
      `PM2 could not ${action === "delete" ? "remove" : "stop"} ${expected.name} (pm_id ${expected.pm_id})` +
      (commandOk || !answer ? "" : `: ${answer}`),
    collateral,
  };
}

type Pm2RunResult = { success: boolean; output: string };

/**
 * `pm2 stop|delete <pm_id>` on the entry the caller measured, never on a name: PM2 is read again right before (the
 * same incarnation, no homonym) and right after (that entry changed, nothing else did). A delete is not an exit:
 * whoever removes a process still waits for its pid.
 */
export async function runVerifiedPm2Action(input: {
  action: "stop" | "delete";
  expected: Pm2Process;
  list: () => Pm2Process[];
  run: (args: string[]) => Promise<Pm2RunResult> | Pm2RunResult;
}): Promise<VerifiedPm2Action> {
  let before: Pm2Process[];
  try {
    before = input.list();
  } catch (cause) {
    return { status: "refused", reason: `PM2 could not be read (${(cause as Error).message})`, collateral: [] };
  }
  if (!before.some((entry) => entry.pm_id === input.expected.pm_id))
    return { status: "absent", reason: null, collateral: [] };
  const refusal = pm2TargetRefusal(before, input.expected);
  if (refusal) return { status: "refused", reason: refusal, collateral: [] };
  let result: Pm2RunResult;
  try {
    result = await input.run([input.action, String(input.expected.pm_id)]);
  } catch (cause) {
    result = { success: false, output: (cause as Error).message };
  }
  let after: Pm2Process[];
  try {
    after = input.list();
  } catch (cause) {
    return {
      status: "unknown",
      reason: `PM2 could not be read after \`pm2 ${input.action} ${input.expected.pm_id}\` (${(cause as Error).message})`,
      collateral: [],
    };
  }
  return judgePm2Action(input.action, before, after, input.expected, result.success, result.output);
}

/** `runVerifiedPm2Action` for a caller whose PM2 commands are synchronous. */
export function runVerifiedPm2ActionSync(input: {
  action: "stop" | "delete";
  expected: Pm2Process;
  list: () => Pm2Process[];
  run: (args: string[]) => Pm2RunResult;
}): VerifiedPm2Action {
  let before: Pm2Process[];
  try {
    before = input.list();
  } catch (cause) {
    return { status: "refused", reason: `PM2 could not be read (${(cause as Error).message})`, collateral: [] };
  }
  if (!before.some((entry) => entry.pm_id === input.expected.pm_id))
    return { status: "absent", reason: null, collateral: [] };
  const refusal = pm2TargetRefusal(before, input.expected);
  if (refusal) return { status: "refused", reason: refusal, collateral: [] };
  let result: Pm2RunResult;
  try {
    result = input.run([input.action, String(input.expected.pm_id)]);
  } catch (cause) {
    result = { success: false, output: (cause as Error).message };
  }
  let after: Pm2Process[];
  try {
    after = input.list();
  } catch (cause) {
    return {
      status: "unknown",
      reason: `PM2 could not be read after \`pm2 ${input.action} ${input.expected.pm_id}\` (${(cause as Error).message})`,
      collateral: [],
    };
  }
  return judgePm2Action(input.action, before, after, input.expected, result.success, result.output);
}

/**
 * Why `pm2 start <script>` must not run now, or null: PM2 reads the script as an app name or namespace first, so an
 * app or a namespace named like it would be restarted instead (PM2 6: `bun` for a runner started as `pm2 start bun`).
 */
export function pm2StartRefusal(
  listed: Pm2Process[],
  script: string,
  name: string,
  cwd: string = process.cwd(),
): string | null {
  const homonym = listed.find((entry) => pm2SelectorMatches(entry, script, cwd));
  if (homonym)
    return `PM2 would read the script \`${script}\` as ${describeEntry(homonym)} and restart it; nothing ran`;
  const registered = listed.find((entry) => entry.name === name);
  if (registered)
    return `PM2 already lists ${describeEntry(registered)}: a start would reuse that registration; nothing ran`;
  return null;
}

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
  };
}

function readPm2Jlist(strict: boolean): Pm2Process[] {
  const raw = execSync("pm2 jlist", pm2JlistOptions(strict)).trim();
  if (!raw) throw new Error("pm2 jlist printed nothing");
  return parsePm2Processes(raw);
}

function parsePm2List(strict = false): Pm2Process[] {
  if (!strict) {
    try {
      return readPm2Jlist(false);
    } catch {
      // no-cause: A display read shows no processes when PM2 cannot be read; strict reads report the reason.
      return [];
    }
  }
  try {
    return readPm2Jlist(true);
  } catch {
    // no-cause: One failure is retried; the second one is reported with its own cause.
    sleepSync(STRICT_PM2_READ_RETRY_DELAY_MS);
  }
  try {
    return readPm2Jlist(true);
  } catch (cause) {
    throw new Error(
      `Unable to read the managed PM2 processes (${describePm2ReadFailure(cause, STRICT_PM2_READ_TIMEOUT_MS)}); ` +
        "runtime reconciliation cannot be verified.",
      { cause },
    );
  }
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
export function getPm2Processes(options: { strict?: boolean } = {}): Pm2Process[] {
  return parsePm2List(options.strict);
}

export function getPm2Process(name: string): Pm2Process | undefined {
  return parsePm2List().find((p) => p.name === name);
}

export function isPm2ProcessRunning(name: string): boolean {
  return getPm2Process(name)?.status === "online";
}
