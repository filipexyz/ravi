import { Database, type DatabaseOptions } from "bun:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pm2ReadEnv } from "../pm2-env-allowlist.js";
import { parsePm2Jlist } from "../pm2-output.js";
import { registerThreadFenceConnection } from "../threads/schema-fence.js";
import { resolveAccountHome } from "../utils/account-home.js";

export class StateDatabaseError extends Error {
  readonly code = "REAL_STATE_ACCESS_REFUSED";
}

/** A store this process uses but does not prepare, and that nothing has prepared yet. */
export class StateNotPreparedError extends Error {
  readonly code = "STATE_SCHEMA_NOT_READY";
}

// Resolve existing ancestors and dangling links before SQLite can create a file.
export function canonicalStatePath(input: string, depth = 0): string {
  if (depth > 40) throw new StateDatabaseError("State path has too many symlinks");
  const path = resolve(input);
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try {
      if (lstatSync(path).isSymbolicLink()) {
        return canonicalStatePath(resolve(dirname(path), readlinkSync(path)), depth + 1);
      }
    } catch (linkError) {
      if ((linkError as NodeJS.ErrnoException).code !== "ENOENT") throw linkError;
    }
    const parent = dirname(path);
    if (parent === path) throw error;
    return join(canonicalStatePath(parent, depth + 1), relative(parent, path));
  }
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

function installedPackageRoot(modulePath: string): string | null {
  let dir = dirname(canonicalStatePath(modulePath));
  while (true) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string };
      if (pkg.name === "ravi.bot") {
        return existsSync(join(dir, "src")) || existsSync(join(dir, ".git")) ? null : dir;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export interface RegisteredRuntimeProcess {
  pid: number;
  name: string;
  pm2_env?: { pm_exec_path?: string; args?: string[] };
}

/** The `ps` read that names the parent's PM2 home, used only when PM2 has no `pm2.pid` at its default path. */
export const PM2_PARENT_CHECK_TIMEOUT_MS = 5_000;

function hasPm2Parent(): boolean {
  const pm2Home = process.env.PM2_HOME || join(homedir(), ".pm2");
  // The CLI can auto-start PM2. Check the actual parent before invoking it,
  // without trusting inherited pm_id/name or the child app's PID file.
  try {
    const managerPid = Number(readFileSync(join(pm2Home, "pm2.pid"), "utf8").trim());
    return Number.isInteger(managerPid) && managerPid > 1 && process.ppid === managerPid;
  } catch (cause) {
    // PM2 may have no default PID file (for example, PM2_PID_FILE_PATH was
    // customized). A present but unreadable/mismatched file still fails closed.
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  if (process.ppid <= 1) return false;
  const parent = spawnSync("/bin/ps", ["-ww", "-p", String(process.ppid), "-o", "args="], {
    encoding: "utf8",
    timeout: PM2_PARENT_CHECK_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
  });
  if (parent.error || parent.status !== 0) return false;
  // This is the live parent process title, not a caller-supplied env label.
  const home = /^PM2 v[^:\s]+: God Daemon \(([^\r\n]+)\)$/.exec(parent.stdout.trim())?.[1];
  if (!home || !isAbsolute(home)) return false;
  try {
    return canonicalStatePath(home) === canonicalStatePath(pm2Home);
  } catch {
    // no-cause: An unverifiable manager home cannot establish runtime identity.
    return false;
  }
}

/**
 * Per-attempt limits for `pm2 jlist`. The command takes ~1 s on an idle 1-vCPU
 * host and 2–4 s under load (a boot or an update), so a single 2 s limit
 * refused the daemon and the channels runner as if PM2 had not registered
 * them. The first attempt gets most of the budget, because the case seen in
 * the field is a slow answer, not a fast failure; the second covers a call
 * that hung while a fresh one would answer. The bound stays finite and an
 * answer that never arrives still refuses.
 */
export const PM2_JLIST_ATTEMPT_TIMEOUTS_MS = [15_000, 5_000] as const;

/**
 * The longest the `pm2 jlist` attempts can take. The guard checks the parent
 * before each attempt, and without a `pm2.pid` at the default path that check
 * is a `ps` read of up to `PM2_PARENT_CHECK_TIMEOUT_MS`: the guard's worst case
 * is this plus one such read per attempt (30 s), not this alone. The ready
 * window below still covers it with at least 15 s left for the bundle's boot.
 */
export const PM2_REGISTRY_QUERY_BOUND_MS = PM2_JLIST_ATTEMPT_TIMEOUTS_MS.reduce((total, ms) => total + ms, 0);

/**
 * How long a supervisor (restart, `ravi update`) waits for a new daemon or
 * channels runner to report in. It must cover the guard's worst case (the PM2
 * bound plus a parent check per attempt) plus the bundle's own boot, or a successor still waiting on a slow `pm2 jlist` is
 * deleted as failed before the guard answers.
 */
export const MANAGED_RUNTIME_READY_TIMEOUT_MS = PM2_REGISTRY_QUERY_BOUND_MS + 25_000;

/**
 * How long a supervisor waits for a daemon that already showed up supervised
 * (online, alive, past the schema barrier) to report `ready`. This is a
 * different wait from `MANAGED_RUNTIME_READY_TIMEOUT_MS`: the process is known
 * and watched, so a crash or a restart ends the wait at once, and only a boot
 * that is still running is given more time. On a loaded host the boot took
 * about 114 s (30/12/2026, load 89); a 45 s window rolled a healthy update back.
 */
export const MANAGED_RUNTIME_BOOT_TIMEOUT_MS = 240_000;

/**
 * The same wait for the daemon an automatic rollback brings back. Shorter than
 * the cutover's: both are spent inside the update's fixed 15 minute wait, after
 * the restore of the state (about 7 minutes on 30/12/2026).
 */
export const ROLLBACK_BOOT_TIMEOUT_MS = 150_000;

export interface Pm2JlistResult {
  stdout: string;
  status: number | null;
  error?: Error;
}

/** Runs `pm2 jlist` once with the given limit. Injectable for tests. */
export type Pm2JlistRunner = (timeoutMs: number) => Pm2JlistResult;

const runPm2Jlist: Pm2JlistRunner = (timeoutMs) =>
  spawnSync("pm2", ["jlist"], {
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    env: pm2ReadEnv(),
  });

/** PM2 did not give a usable answer: the refusal says so instead of "not registered". */
export interface Pm2RegistryOutage {
  attempts: number;
  limitsMs: number[];
  reason: "timeout" | "failed" | "missing";
}

export interface Pm2RegistryOutcome {
  processes: RegisteredRuntimeProcess[];
  outage: Pm2RegistryOutage | null;
}

/**
 * PM2's process registry, or no processes when PM2 does not answer in time.
 * Callers treat an empty registry as "not registered" and refuse access, so a
 * failure here can only refuse, never grant. `beforeAttempt` is checked before
 * every call: the CLI starts a new PM2 when it finds no manager, so it is only
 * called while the PM2 manager is still this process's parent.
 */
export function readPm2RegistryOutcome(
  run: Pm2JlistRunner = runPm2Jlist,
  beforeAttempt: () => boolean = () => true,
): Pm2RegistryOutcome {
  let attempts = 0;
  let reason: Pm2RegistryOutage["reason"] = "failed";
  for (const timeoutMs of PM2_JLIST_ATTEMPT_TIMEOUTS_MS) {
    // The manager left between attempts: what the attempts already made saw is still a PM2 that did not answer.
    if (!beforeAttempt()) {
      return { processes: [], outage: attempts > 0 ? { attempts, limitsMs: limits(attempts), reason } : null };
    }
    attempts++;
    const result = run(timeoutMs);
    if (result.error || result.status !== 0) {
      const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
      // A missing pm2 binary will not appear on retry.
      if (code === "ENOENT")
        return { processes: [], outage: { attempts, limitsMs: limits(attempts), reason: "missing" } };
      reason = code === "ETIMEDOUT" ? "timeout" : "failed";
      continue;
    }
    try {
      return { processes: parsePm2Jlist(result.stdout) as RegisteredRuntimeProcess[], outage: null };
    } catch {
      // no-cause: Unavailable PM2 identity refuses access; do not expose secret-bearing registry data.
      return { processes: [], outage: { attempts, limitsMs: limits(attempts), reason: "failed" } };
    }
  }
  return { processes: [], outage: { attempts, limitsMs: limits(attempts), reason } };
}

function limits(attempts: number): number[] {
  return PM2_JLIST_ATTEMPT_TIMEOUTS_MS.slice(0, attempts);
}

export function readPm2Registry(
  run: Pm2JlistRunner = runPm2Jlist,
  beforeAttempt?: () => boolean,
): RegisteredRuntimeProcess[] {
  return readPm2RegistryOutcome(run, beforeAttempt).processes;
}

/** Set by the last real registry query of `runtimeRole`; read by the refusal message. */
let lastRegistryOutage: Pm2RegistryOutage | null = null;

/** Set when the PM2 manager was not this process's parent before any `pm2 jlist` attempt. */
let lastParentRejected = false;

function readRegisteredProcesses(): RegisteredRuntimeProcess[] {
  // Query the process manager, not inherited pm_id/name environment variables.
  // Bounded and read-only; stdout contains env secrets, so it never gets logged: a refusal shows
  // only `pm_exec_path`, `args` and PIDs of the entries named like this runtime.
  let attempted = false;
  lastParentRejected = false;
  const outcome = readPm2RegistryOutcome(runPm2Jlist, () => {
    const parent = hasPm2Parent();
    if (!parent && !attempted) lastParentRejected = true;
    attempted = true;
    return parent;
  });
  lastRegistryOutage = outcome.outage;
  return outcome.processes;
}

/** The refusal's reason when PM2 itself did not answer, so the log names the real cause. */
export function describePm2RegistryOutage(outage: Pm2RegistryOutage): string {
  if (outage.reason === "missing")
    return (
      "The `pm2` command was not found on this process's PATH, so this process's PM2 registration could not be checked. " +
      "A PM2 restored at boot keeps the PATH of the start it saved: make `pm2` reachable from that PATH, or, from the operator's terminal where `pm2` and `bun` resolve, re-register the daemon (`pm2 delete ravi` then `ravi daemon start`) and `pm2 save`. "
    );
  const what = outage.reason === "timeout" ? "did not answer" : "failed or returned unusable output";
  return (
    `PM2 ${what} on \`pm2 jlist\` (${outage.attempts} attempt(s), limits ${outage.limitsMs.map((ms) => `${ms / 1000} s`).join(" + ")}), ` +
    "so this process's PM2 registration could not be confirmed. On a loaded host, check `pm2 jlist` latency and PM2 health before anything else. "
  );
}

export interface DatabaseBoundaryOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  /** The OS account's home, when it is not `homeDir`. Resolved by UID when neither is injected. */
  accountHome?: string | null;
  argv?: string[];
  modulePath?: string;
  pid?: number;
  registeredProcesses?: () => RegisteredRuntimeProcess[];
}

const modulePath = fileURLToPath(import.meta.url);
const packageRoot = installedPackageRoot(modulePath);

/** Code provenance only. This does not authorize a process to open real state. */
export function isInstalledRaviPackage(): boolean {
  return packageRoot !== null;
}

let verifiedRuntime: { pid: number; role: RuntimeRole } | undefined;
type RuntimeRole = "daemon" | "channels";

/**
 * Why a process started as `daemon run` or `channels run` was not accepted as that runtime.
 * Set by `runtimeRole` and read by the refusal message, so an operator whose daemon is
 * refused sees which identity check failed and how to re-register it. Never grants access.
 */
let lastRuntimeRefusal: string | null = null;

function runtimeInvocation(argv: string[]): RuntimeRole | null {
  const role = argv[2];
  return (role === "daemon" || role === "channels") && argv[3] === "run" ? role : null;
}

/** Launch arguments are shown as written, cut at 120 characters; anything that is not a string is not echoed. */
function shortArg(arg: unknown): string {
  if (typeof arg !== "string") return "(unreadable)";
  return arg.length > 120 ? `${arg.slice(0, 120)}…` : arg;
}

/** At most six launch arguments, each cut; a value PM2 did not give as a list of strings is not echoed. */
function shortArgs(args: unknown): string[] | string {
  return Array.isArray(args) ? args.slice(0, 6).map(shortArg) : "(unreadable)";
}

function describeRegistration(entry: RegisteredRuntimeProcess): string {
  // Only the launch shape, never pm2_env as a whole: the rest of it carries the process environment.
  const execPath = entry.pm2_env?.pm_exec_path;
  const shownPath = execPath === undefined ? "(none)" : shortArg(execPath);
  return `executable ${JSON.stringify(shownPath)} with arguments ${JSON.stringify(shortArgs(entry.pm2_env?.args))}`;
}

const RE_REGISTER_HINT =
  "If this process should be the daemon PM2 runs, re-register it from the operator's terminal, which writes the launch PM2 must have: `pm2 delete ravi` then `ravi daemon start` (for the channel runner: `pm2 delete ravi-channels` then `ravi channels start`). " +
  "A PM2 entry created by hand, or by a release older than this boundary, does not pass. ";

const RAN_BY_HAND_HINT =
  "If it was started by hand (a terminal, an agent session, a job or a hook running `daemon run`), do nothing to PM2: this copy cannot open the real state, and the daemon PM2 already runs is the one that does. " +
  "Never run `pm2 delete` from an agent session, a job or a hook: it stops the running daemon and the caller with it. ";

/** Process role requires installed code AND the current PID registered by PM2. */
function runtimeRole(options: DatabaseBoundaryOptions): RuntimeRole | null {
  lastRegistryOutage = null;
  lastRuntimeRefusal = null;
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  const invoked = runtimeInvocation(argv);
  const refuse = (reason: string): null => {
    // Only a process launched as a runtime role gets the reason; anything else keeps the plain refusal.
    if (invoked) lastRuntimeRefusal = reason;
    return null;
  };
  if (env.NODE_ENV === "test" || argv.some((arg) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(arg))) return null;
  const root = options.modulePath ? installedPackageRoot(options.modulePath) : packageRoot;
  if (!root)
    return refuse(
      "This code does not run from an installed ravi.bot package (a source checkout, worktree or build has `src` or `.git` beside it), so it cannot be the daemon that owns real state. Run it on an isolated state directory instead. ",
    );
  const bundle = canonicalStatePath(join(root, "dist", "bundle", "index.js"));
  const role = argv[2];
  if (
    argv.length !== 4 ||
    !argv[1] ||
    canonicalStatePath(argv[1]) !== bundle ||
    (role !== "daemon" && role !== "channels") ||
    argv[3] !== "run"
  )
    return refuse(
      (argv[1] && basename(argv[1]) === "ProcessContainerForkBun.js"
        ? `PM2 started this ${role} process through its own Bun container (${JSON.stringify(shortArg(argv[1]))}), not as \`<bun> ${bundle} ${role} run\`. ` +
          "PM2 does that when the registered interpreter's path contains \"bun\", as in the `ravi-pm2-stdin` wrapper inside the package that releases before this boundary's launcher registered. " +
          "That registration predates this release: "
        : `This ${role} process was not started as \`<bun> ${bundle} ${role} run\`: it runs ${JSON.stringify(argv.slice(1, 6).map(shortArg))}. `) +
        "PM2 must launch the installed bundle itself, not a wrapper script or PM2's own Bun container. " +
        RE_REGISTER_HINT,
    );
  const pid = options.pid ?? process.pid;
  const injectable =
    options.registeredProcesses !== undefined || options.pid !== undefined || options.modulePath !== undefined;
  if (!injectable && verifiedRuntime?.pid === pid && verifiedRuntime.role === role) return role;
  const registered = (options.registeredProcesses ?? readRegisteredProcesses)();
  const name = role === "daemon" ? "ravi" : "ravi-channels";
  const match = registered.some((entry) => {
    if (entry.pid !== pid || entry.name !== name) return false;
    const execPath = entry.pm2_env?.pm_exec_path;
    const args = entry.pm2_env?.args ?? [];
    if (!execPath) return false;
    if (role === "daemon")
      return canonicalStatePath(execPath) === bundle && args.length === 2 && args[0] === role && args[1] === "run";
    // The channels launcher registers Bun as the executable and passes the bundle
    // as its first argument. Match the running interpreter as well as the bundle.
    return (
      canonicalStatePath(execPath) === canonicalStatePath(process.execPath) &&
      args.length === 3 &&
      canonicalStatePath(args[0]) === bundle &&
      args[1] === role &&
      args[2] === "run"
    );
  });
  if (match && !injectable) verifiedRuntime = { pid, role };
  if (match) return role;
  // The reason is diagnosis only: whatever it meets in the registry, it must not turn this refusal into another error.
  try {
    const reason = registrationRefusal(options, registered, { role, name, pid, bundle });
    return reason ? refuse(reason) : null;
  } catch {
    // no-cause: a reason that cannot be built leaves the plain refusal, which still carries REAL_STATE_ACCESS_REFUSED.
    return null;
  }
}

function registrationRefusal(
  options: DatabaseBoundaryOptions,
  registered: RegisteredRuntimeProcess[],
  identity: { role: RuntimeRole; name: string; pid: number; bundle: string },
): string | null {
  const { role, name, pid, bundle } = identity;
  if (!options.registeredProcesses && lastParentRejected)
    return (
      `This ${role} process's parent (PID ${process.ppid}) is not the PM2 manager, so PM2 did not start it as the registered ${role}. ` +
      `If this process should be the ${role} PM2 runs, something between PM2 and Bun did not \`exec\`. ` +
      RE_REGISTER_HINT +
      RAN_BY_HAND_HINT
    );
  if (lastRegistryOutage) return null;
  const same = registered.find((entry) => entry.pid === pid && entry.name === name);
  if (same)
    return (
      `PM2 registers this process (PID ${pid}, name "${name}") with ${describeRegistration(same)}, not with the installed bundle ${JSON.stringify(bundle)} and arguments [${role === "daemon" ? '"daemon","run"' : '<bundle>,"channels","run"'}]. ` +
      RE_REGISTER_HINT
    );
  const named = registered
    .filter((entry) => entry.name === name)
    .map((entry) => (Number.isInteger(entry.pid) ? String(entry.pid) : "(unreadable)"));
  return named.length > 0
    ? `PM2 lists "${name}" with PID ${named.join(", ")}, not this process (PID ${pid}). ` +
        "If that process is running, leave it: this one is an extra copy. " +
        RE_REGISTER_HINT +
        RAN_BY_HAND_HINT
    : `PM2 does not list a process named "${name}" (${registered.length} process(es) registered). ` + RE_REGISTER_HINT;
}

const RUNTIME_INVOCATION_ENV = [
  "RAVI_CONTEXT_KEY",
  "RAVI_GATEWAY_URL",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_AGENT_ID",
] as const;

/** A process that carries one of these acts for a runtime context or a remote gateway, never as the operator's terminal. */
export function hasRuntimeInvocationEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return RUNTIME_INVOCATION_ENV.some((name) => Boolean(env[name]?.trim()));
}

let installedCliEntry: string | null | undefined;

/** The process entry, when it is the CLI bundle of the installed package this code belongs to. */
function installedCliBundle(root: string, entry: string | undefined, cache: boolean): boolean {
  if (!entry) return false;
  if (cache && installedCliEntry !== undefined) return installedCliEntry !== null;
  let match = false;
  try {
    match = canonicalStatePath(entry) === canonicalStatePath(join(root, "dist", "bundle", "index.js"));
  } catch {
    // no-cause: an entry that cannot be resolved is not the installed CLI.
    match = false;
  }
  if (cache) installedCliEntry = match ? entry : null;
  return match;
}

/**
 * The installed CLI run by the operator in a terminal. The process entry must
 * be the bundle of an installed package (one with no `src` or `.git` beside
 * it), so a source checkout, a worktree, a build or a test never qualifies,
 * whatever directory or environment it names. A process that carries a
 * runtime context acts for the daemon and goes through its gateway, and
 * `daemon run` / `channels run` are runtime roles with their own check.
 *
 * Such a CLI reads and writes real state. It never prepares its schema (see
 * `isSchemaConsumer`): the daemon of the same release does.
 */
export function isInstalledOperatorCli(options: DatabaseBoundaryOptions = {}): boolean {
  const env = options.env ?? process.env;
  const argv = options.argv ?? process.argv;
  // A test runner's entry is its test file, which the entry check below
  // refuses. The operator's own arguments may name anything, a test file too.
  if (env.NODE_ENV === "test") return false;
  if (hasRuntimeInvocationEnv(env)) return false;
  if ((argv[2] === "daemon" || argv[2] === "channels") && argv[3] === "run") return false;
  const root = options.modulePath ? installedPackageRoot(options.modulePath) : packageRoot;
  if (!root) return false;
  return installedCliBundle(root, argv[1], options.argv === undefined && options.modulePath === undefined);
}

function isRealStateTarget(path: string, home: string): boolean {
  const target = canonicalStatePath(path);
  return (
    within(target, canonicalStatePath(join(home, ".ravi"))) ||
    target === canonicalStatePath(join(home, "ravi", "ravi.db"))
  );
}

let processAccountHome: string | null | undefined;

/** The account's home by UID, which a `HOME` override does not move. Looked up once, and only for the operator's CLI. */
function accountHomeOf(options: DatabaseBoundaryOptions): string | null {
  if (options.accountHome !== undefined) return options.accountHome;
  if (options.homeDir !== undefined) return null;
  processAccountHome ??= resolveAccountHome();
  return processAccountHome;
}

/**
 * The operator's CLI on real state: the state directory it selected, or one
 * database it opens. Real state is `~/.ravi` under `HOME` and under the
 * account's own home, so a `HOME` override cannot turn the CLI into the one
 * that prepares the account's real state.
 */
function operatorCliUsesRealState(options: DatabaseBoundaryOptions, path?: string): boolean {
  if (!isInstalledOperatorCli(options)) return false;
  const home = options.homeDir ?? homedir();
  const selected = path ?? ((options.env ?? process.env).RAVI_STATE_DIR || join(home, ".ravi"));
  try {
    if (isRealStateTarget(selected, home)) return true;
    const accountHome = accountHomeOf(options);
    return accountHome !== null && isRealStateTarget(selected, accountHome);
  } catch {
    // no-cause: a location that cannot be resolved is treated as real state, which this CLI never prepares.
    return true;
  }
}

/**
 * Whether this process is the operator's installed CLI using real state, as
 * the boundary itself sees it. The commands that must work with no database
 * are chosen by this, so access and recovery never disagree.
 */
export function isOperatorCliOnRealState(options: DatabaseBoundaryOptions = {}): boolean {
  return operatorCliUsesRealState(options);
}

const schemaConsumerScope = new AsyncLocalStorage<true>();

/** Restricts this execution and its async work; it never grants real-state access. */
export function runAsSchemaConsumer<T>(callback: () => T): T {
  return schemaConsumerScope.run(true, callback);
}

/**
 * Whether this execution uses stores without preparing their schema. The
 * channel runner never initializes schemas, including in isolated state. The
 * operator's installed CLI never does on real state; on an isolated state
 * directory it prepares what it needs, as before.
 */
export function isSchemaConsumer(options: DatabaseBoundaryOptions = {}): boolean {
  const argv = options.argv ?? process.argv;
  return (
    schemaConsumerScope.getStore() === true ||
    (argv[2] === "channels" && argv[3] === "run") ||
    operatorCliUsesRealState(options)
  );
}

/** The same question for one database, which may be real state while the selected directory is not. */
export function isSchemaConsumerOf(path: string | null | undefined, options: DatabaseBoundaryOptions = {}): boolean {
  if (isSchemaConsumer(options)) return true;
  return !!path && path !== ":memory:" && operatorCliUsesRealState(options, path);
}

/** Must run before mkdir, legacy file moves, opening SQLite, or cached reuse. */
export function assertDatabaseTargetAllowed(path: string, options: DatabaseBoundaryOptions = {}): void {
  if (path === ":memory:" || path === "") return;
  if (path.startsWith("file:")) throw new StateDatabaseError("Use a filesystem path, not a SQLite URI");
  const home = options.homeDir ?? homedir();
  const target = canonicalStatePath(path);
  const realState = canonicalStatePath(join(home, ".ravi"));
  const legacy = target === canonicalStatePath(join(home, "ravi", "ravi.db"));
  try {
    if (statSync(target).nlink > 1) throw new StateDatabaseError(`Refusing hardlinked state database: ${target}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!within(target, realState) && !legacy) return;
  if (runtimeRole(options)) return;
  if (isInstalledOperatorCli(options)) return;
  const outage = lastRegistryOutage;
  const refusal = lastRuntimeRefusal;
  lastRegistryOutage = null;
  lastRuntimeRefusal = null;
  throw new StateDatabaseError(
    `Refusing the real Ravi state database: ${target}. ${outage ? describePm2RegistryOutage(outage) : (refusal ?? "")}Only the installed Ravi runtime may open it: the daemon registered in PM2, which prepares its schema, and the installed ravi CLI in the operator's terminal. ` +
      'A source checkout, worktree, build or test must pass an isolated state directory on that command: RAVI_STATE_DIR="$(mktemp -d)" bun <command>. ' +
      "Selecting the real directory explicitly does not authorize a worktree or test. A process that carries a runtime context uses the installed daemon gateway. No launcher setting or confirmation variable is required.",
  );
}

export function openStateDatabase(
  path: string,
  options?: DatabaseOptions,
  boundary?: DatabaseBoundaryOptions,
): Database {
  assertDatabaseTargetAllowed(path, boundary);
  const consumer = isSchemaConsumerOf(path, boundary);
  if (consumer) {
    if (!existsSync(path))
      throw new StateNotPreparedError(
        operatorCliUsesRealState(boundary ?? {}, path)
          ? `STATE_SCHEMA_NOT_READY: ${path} does not exist. The installed daemon creates the stores it serves when it starts: run \`ravi daemon start\`, then retry. The CLI never creates a store in real state; for one the daemon does not serve, select an isolated state directory with RAVI_STATE_DIR.`
          : "STATE_SCHEMA_NOT_READY: start the installed daemon first to initialize state, then start ravi-channels with the same release.",
      );
  }
  const database = new Database(
    path,
    consumer ? { readwrite: !options?.readonly, ...options, create: false } : options,
  );
  try {
    if (path !== ":memory:" && path !== "" && basename(canonicalStatePath(path)) === "ravi.db") {
      // Separate publication/console handles and schema consumers share the
      // bootstrap boundary. Registration grants no SQL lease and changes no schema.
      registerThreadFenceConnection(database, (context) => {
        const { assertThreadFenceBootstrapAuthorized } =
          require("../runtime-maintenance.js") as typeof import("../runtime-maintenance.js");
        return assertThreadFenceBootstrapAuthorized(context);
      });
    }
    return database;
  } catch (cause) {
    database.close();
    throw cause;
  }
}
