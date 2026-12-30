import { migratedPredecessor, pending, recoverable, requireIdle } from "../../distribution/journal.js";
import { recoveryId, recoveryPlan } from "../../distribution/recovery.js";
import { errorDiagnostic } from "../../utils/error-diagnostic.js";
import {
  channelName,
  check,
  hostPlatform,
  operatorPolicy,
  type Pin,
  type Platform,
  type Policy,
  REPOSITORY,
  type Channel,
} from "../../distribution/artifact.js";
import { choose, currentId, releaseId, ReleaseStore } from "../../distribution/releases.js";
import { activeReleaseChannel, CatalogFetchError, fetchSignedCatalog } from "../../distribution/catalog-fetch.js";
import { legacyHopRollbackRefusal, UPDATE_INTERRUPTED } from "../../distribution/legacy-transaction.js";
import { getRuntimeBootObservation } from "../../runtime-process-identity.js";
import { BOOTSTRAP, activateFresh, planTransition, predecessor, verifiedCli } from "../../distribution/lifecycle.js";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  buildManagedRuntimeIdentity,
  findRaviPackageRoot,
  managedRuntimeBundlePath,
  managedRuntimeMatchesTarget,
  managedRuntimeWarnings,
  normalizeRuntimePath,
  readRaviVersion,
  resolveManagedRuntimeTargetFromPackageRoot,
  type ManagedRuntimeTarget,
} from "../../managed-runtime.js";
import {
  acquireUpdateSupervisorLock,
  changedManagedProcesses,
  managedRuntimeSnapshot,
  runManagedRuntimeRebindSupervisor,
  UPDATE_IN_PROGRESS,
  updateSupervisorRunning,
} from "../../managed-runtime-rebind.js";
import {
  globalInstallMethodOf,
  updateSupervisorResultPath,
  planOperatorRollback,
  isRaviRelease,
  UPDATE_LEGACY_SERVICE,
  UPDATE_NPM_UNSUPPORTED,
  UPDATE_ROLLBACK_UNAVAILABLE,
  UpdateLegacyServiceError,
  UpdateNpmUnsupportedError,
  UpdateRollbackUnavailableError,
  type OperatorRollbackPlan,
} from "../../update-rollback.js";
import { updateSnapshotsDir } from "../../update-snapshot.js";
import { CHANNELS_PM2_PROCESS_NAME, getPm2Processes, PM2_PROCESS_NAME, type Pm2Process } from "../../pm2.js";
import type { ChannelConfig } from "../../router/router-db.js";
import { getRaviStateDir } from "../../utils/paths.js";
import { CONTRACT_EXIT_USAGE, ContractError, contractDryRun, contractFail } from "../agent-contract.js";
import { pendingTurnUpdateRun, updateRunReportedPath, type UpdateOrigin } from "../../update-from-turn.js";
import {
  type DaemonTreePosition,
  locateInDaemonProcessTree,
  waitUntilOutsideDaemonProcessTree,
} from "../daemon-process-tree.js";
import { dispatchRemote, resolveContextKeyForRemote, resolveRemoteGatewayConfig } from "../remote-gateway.js";
import {
  buildDetachedUpdateEnv,
  createUpdateRunId,
  decideUpdateExecution,
  prepareUpdateRunDir,
  resolveDetachedUpdateStateDir,
  spawnDetachedUpdateProcess,
  UPDATE_HANDOFF_ENV,
  UPDATE_HANDOFF_WORKER_ENV,
  UPDATE_RUN_ID_ENV,
  updateRunPaths,
  type UpdateRunPaths,
  writeUpdateRunFile,
  type DetachedSpawn,
} from "../update-run.js";

export type UpdateChannel = "latest" | "next";
export type InstallationType = "source" | "bun" | "npm" | "unknown";
export type GlobalInstallMethod = "bun" | "npm";

export interface RaviUpdateOptions {
  next?: boolean;
  stable?: boolean;
  version?: string;
  json?: boolean;
  /** Back to the release before the last update, with its state (preview unless `execute`). */
  rollback?: boolean;
  execute?: boolean;
  /**
   * The release the running daemon was started with, when it wrote no boot record (before 3.261104.2): lets the
   * update take the waypoint with a rollback to it. Checked against PM2's record when that one is usable.
   */
  runningRelease?: string;
}

/** A global `ravi.bot` package installed through bun or npm. */
export interface RaviInstallSnapshot {
  method: GlobalInstallMethod;
  version: string | null;
  packageRoot: string | null;
}

/** What `ravi` on PATH resolves to. */
export interface PathCliSnapshot {
  path: string;
  packageRoot: string | null;
  version: string | null;
}

export interface UpdatedPathCli extends PathCliSnapshot {
  /** Whether `ravi` on PATH now runs the code this update produced. */
  updated: boolean;
}

export type UpdatedTarget =
  | { kind: "source"; sourceRoot: string; branch: string }
  | { kind: "github"; commit: string; platform: string; manifest: string }
  | { kind: "global"; methods: GlobalInstallMethod[] };

/** Where the PM2-managed daemon and channel runner are bound after the update. */
export interface ManagedRuntimeState {
  managed: boolean;
  rebound: boolean;
  bundlePath: string | null;
  cwd: string | null;
  version: string | null;
}

export interface RaviUpdateResult {
  success: true;
  package: typeof PACKAGE_NAME;
  requested: string;
  channel: UpdateChannel | null;
  previousVersion: string | null;
  currentVersion: string | null;
  installMethod: Exclude<InstallationType, "unknown"> | "github";
  restarted: boolean;
  integrityVerified: boolean;
  updated: UpdatedTarget;
  cliUpdated: boolean;
  pathCli: UpdatedPathCli | null;
  staleInstalls: RaviInstallSnapshot[];
  runtime: ManagedRuntimeState;
  warnings: string[];
}

/** Returned to a caller inside the daemon tree: the update runs in a detached worker. */
export interface RaviUpdateHandoff {
  success: true;
  mode: "handoff";
  package: typeof PACKAGE_NAME;
  requested: string;
  runId: string;
  logPath: string;
  resultPath: string;
  message: string;
}

export interface UpdateExecutionDeps {
  env?: NodeJS.ProcessEnv;
  argv?: string[];
  execPath?: string;
  cwd?: string;
  now?: () => Date;
  insideDaemonTree?: () => boolean;
  /** cwd of the running daemon, read with `insideDaemonTree` (test seam; the default reads PM2 once for both). */
  daemonCwd?: string | null;
  waitUntilDetached?: () => Promise<boolean>;
  spawnDetached?: DetachedSpawn;
  exit?: (code: number) => never;
  /** `ravi update --rollback` (tests): the PM2 reads and the rollback itself. */
  rollbackRuntime?: {
    getProcesses: () => Pm2Process[];
    /** The detached supervisor that runs the rollback (`runManagedRuntimeRebindSupervisor`). */
    supervise?: typeof runManagedRuntimeRebindSupervisor;
    /** The Ravi package this command runs from; by default the one of `process.argv[1]`. */
    ownPackageRoot?: string | null;
    /** The pre-PM2 service files present (`legacyServiceFiles`). */
    legacyServices?: () => string[];
  };
}

export interface RaviUpdateRollbackResult {
  success: true;
  mode: "rollback";
  package: string;
  from: string;
  to: string;
  snapshotAt: string | null;
  restoredAt: string | null;
  candidateDir: string | null;
  message: string;
}

export interface SourceUpdateOutcomeInput {
  sourceRoot: string;
  channel: UpdateChannel;
  pathCli: PathCliSnapshot | null;
  globalInstalls: RaviInstallSnapshot[];
}

export interface SourceUpdateOutcome {
  cliUpdated: boolean;
  pathCli: UpdatedPathCli | null;
  staleInstalls: RaviInstallSnapshot[];
  warnings: string[];
}

type RaviUpdateConfig = {
  updateChannel?: UpdateChannel;
  installMethod?: InstallationType;
};

type RunResult = {
  success: boolean;
  output: string;
};

interface CommandOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stream?: boolean;
}

export interface UpdateReporter {
  readonly json: boolean;
  line(message?: string): void;
  log(message: string): void;
  ok(message: string): void;
  warn(message: string): void;
}

const PACKAGE_NAME = "ravi.bot";
const LOCAL_BIN = join(homedir(), ".local", "bin");
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export { findRaviPackageRoot as findPackageRoot };

class UpdateFailure extends Error {
  constructor(
    message: string,
    readonly code = "UPDATE_FAILED",
    readonly exitCode = 1,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "UpdateFailure";
  }
}

function createReporter(json: boolean): UpdateReporter {
  return {
    json,
    line(message = "") {
      if (!json) console.log(message);
    },
    log(message) {
      if (!json) console.log(`> ${message}`);
    },
    ok(message) {
      if (!json) console.log(`✓ ${message}`);
    },
    warn(message) {
      if (!json) console.warn(message);
    },
  };
}

function fail(message: string, code = "UPDATE_FAILED", exitCode = 1): never {
  throw new UpdateFailure(message, code, exitCode);
}

function updateConfigPath(stateDir: string = getRaviStateDir()): string {
  return join(stateDir, "update.json");
}

function readUpdateConfig(stateDir: string = getRaviStateDir()): RaviUpdateConfig {
  // The channel comes from the active release's own manifest, not from the catalog: an expired catalog must not stop
  // the update that would renew it. The update itself re-reads the catalog in full before activating anything.
  if (currentId(stateDir)) {
    const channel = activeReleaseChannel(stateDir);
    if (!channel) throw new UpdateFailure("Could not read the channel of the active release.", "UPDATE_FAILED", 1);
    return { updateChannel: channel };
  }
  try {
    const config = JSON.parse(readFileSync(updateConfigPath(stateDir), "utf8")) as RaviUpdateConfig;
    check(config.updateChannel === undefined || channelName(config.updateChannel), "invalid saved channel");
    return config;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new UpdateFailure("Could not verify saved update settings.", "UPDATE_FAILED", 1, { cause });
  }
}

function writeUpdateConfig(config: RaviUpdateConfig): void {
  const path = updateConfigPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function runCommand(command: string, args: string[], options: CommandOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const output: string[] = [];
    const child = spawn(command, args, {
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...(options.env ?? process.env), FORCE_COLOR: options.stream === false ? "0" : "1" },
    });

    child.stdout?.on("data", (data) => {
      const text = data.toString();
      output.push(text);
      if (options.stream !== false) process.stdout.write(text);
    });

    child.stderr?.on("data", (data) => {
      const text = data.toString();
      output.push(text);
      if (options.stream !== false) process.stderr.write(text);
    });

    child.on("close", (code) => {
      resolve({ success: code === 0, output: output.join("") });
    });

    child.on("error", (error) => {
      resolve({ success: false, output: error.message });
    });
  });
}

function runCommandSilent(command: string, args: string[], cwd?: string, timeoutMs = 4000): RunResult {
  try {
    const output = execFileSync(command, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    return { success: true, output };
  } catch (error) {
    return {
      success: false,
      output: error instanceof Error ? error.message : String(error),
    };
  }
}

export function resolveUpdateChannel(
  options: { next?: boolean; stable?: boolean },
  config = readUpdateConfig(),
): UpdateChannel {
  if (options.next) return "next";
  if (options.stable) return "latest";
  return config.updateChannel ?? "latest";
}

export function persistUpdateChannel(channel: UpdateChannel): void {
  writeUpdateConfig({ ...readUpdateConfig(), updateChannel: channel });
}

export function detectFromBinaryPath(binaryPath: string): InstallationType | null {
  const normalized = binaryPath.toLowerCase();
  if (normalized.includes("/.bun/")) return "bun";
  if (normalized.includes("/node_modules/")) return "npm";
  if (binaryPath === join(LOCAL_BIN, "ravi")) return "source";
  return null;
}

function sourceRootFromPackageRoot(packageRoot: string | null): string | null {
  if (!packageRoot) return null;
  return existsSync(join(packageRoot, ".git")) ? packageRoot : null;
}

function resolveSourceRoot(): string | null {
  const configured = process.env.RAVI_REPO?.trim();
  const configuredRoot = findRaviPackageRoot(configured);
  if (configuredRoot && existsSync(join(configuredRoot, ".git"))) {
    return safeRealpath(configuredRoot);
  }
  return sourceRootFromPackageRoot(findRaviPackageRoot(process.argv[1]));
}

export function detectInstallationType(config = readUpdateConfig()): InstallationType {
  if (config.installMethod && config.installMethod !== "unknown") return config.installMethod;

  if (resolveSourceRoot()) return "source";

  const which = runCommandSilent("which", ["ravi"]);
  if (which.success) {
    const binaryPath = which.output.trim();
    const detected = detectFromBinaryPath(binaryPath) ?? detectFromBinaryPath(safeRealpath(binaryPath));
    if (detected) return detected;
  }

  const hasBun = runCommandSilent("which", ["bun"]).success;
  return hasBun ? "bun" : "npm";
}

export function packageTagForChannel(channel: UpdateChannel): string {
  return `${PACKAGE_NAME}@${channel}`;
}

export function normalizeExactVersion(value: string): string {
  const version = value.trim().replace(/^v/, "");
  if (!EXACT_VERSION_PATTERN.test(version)) {
    fail("Use an exact version such as 3.260811.2.", "USAGE_ERROR", CONTRACT_EXIT_USAGE);
  }
  return version;
}

export function packageTagForVersion(version: string): string {
  return `${PACKAGE_NAME}@${normalizeExactVersion(version)}`;
}

function whichRavi(): string | null {
  const which = runCommandSilent("which", ["ravi"]);
  if (!which.success) return null;
  return which.output.trim() || null;
}

export function detectInstalledVersion(): string | null {
  const fromPath = readRaviVersion(findRaviPackageRoot(whichRavi()));
  if (fromPath) return fromPath;
  return readRaviVersion(findRaviPackageRoot(process.argv[1]));
}

export function describePathCli(binaryPath: string | null | undefined): PathCliSnapshot | null {
  const path = binaryPath?.trim();
  if (!path) return null;
  const packageRoot = findRaviPackageRoot(path);
  return { path, packageRoot, version: readRaviVersion(packageRoot) };
}

/**
 * Reads one `bun pm ls -g` / `npm list -g ravi.bot --depth=0` listing. Both print
 * the global directory first and the installed entry as `ravi.bot@<version>`.
 */
export function parseGlobalInstallListing(method: GlobalInstallMethod, output: string): RaviInstallSnapshot | null {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const marker = `${PACKAGE_NAME}@`;
  const entry = lines.find((line) => line.includes(marker));
  if (!entry) return null;

  const version = entry.slice(entry.indexOf(marker) + marker.length).split(/\s+/)[0] || null;
  const header = lines.find((line) => line.startsWith("/")) ?? "";
  const baseDir =
    method === "bun" ? header.replace(/\s+node_modules\s+\(\d+\)$/, "") : (header.split(/\s+->\s+/)[0] ?? "");
  const packageRoot = baseDir.startsWith("/") ? join(baseDir, "node_modules", PACKAGE_NAME) : null;
  return { method, version, packageRoot };
}

function refineGlobalInstall(install: RaviInstallSnapshot): RaviInstallSnapshot {
  const candidate = install.packageRoot;
  const packageRoot = candidate && existsSync(join(candidate, "package.json")) ? findRaviPackageRoot(candidate) : null;
  return { method: install.method, packageRoot, version: readRaviVersion(packageRoot) ?? install.version };
}

export function describeGlobalInstalls(): RaviInstallSnapshot[] {
  const listings: Array<[GlobalInstallMethod, RunResult]> = [
    ["npm", runCommandSilent("npm", ["list", "-g", PACKAGE_NAME, "--depth=0"])],
    ["bun", runCommandSilent("bun", ["pm", "ls", "-g"])],
  ];
  const installs: RaviInstallSnapshot[] = [];
  for (const [method, result] of listings) {
    if (!result.success) continue;
    const parsed = parseGlobalInstallListing(method, result.output);
    if (parsed) installs.push(refineGlobalInstall(parsed));
  }
  return installs;
}

function sameRuntimePath(left: string | null | undefined, right: string | null | undefined): boolean {
  const normalizedLeft = normalizeRuntimePath(left);
  return normalizedLeft !== null && normalizedLeft === normalizeRuntimePath(right);
}

/** What to do with a bun/npm global install of Ravi: it cannot be updated from npm any more. */
const STALE_GLOBAL_INSTALL_FIX =
  "Ravi is no longer updated from npm: reinstall from a signed GitHub release (docs/start/install), or remove that install";

function channelFlag(channel: UpdateChannel): string {
  return channel === "next" ? "--next" : "--stable";
}

/**
 * A source update only rewrites the checkout. `ravi` on PATH and any bun/npm
 * global install are separate copies unless they resolve into that checkout
 * (for example through `bun link`), so anything else is reported as stale.
 */
export function buildSourceUpdateOutcome(input: SourceUpdateOutcomeInput): SourceUpdateOutcome {
  const pathCli: UpdatedPathCli | null = input.pathCli
    ? { ...input.pathCli, updated: sameRuntimePath(input.pathCli.packageRoot, input.sourceRoot) }
    : null;
  const staleInstalls = input.globalInstalls.filter(
    (install) => !sameRuntimePath(install.packageRoot, input.sourceRoot),
  );

  const warnings: string[] = [];
  if (pathCli && !pathCli.updated) {
    const install = staleInstalls.find((candidate) => sameRuntimePath(candidate.packageRoot, pathCli.packageRoot));
    const version = pathCli.version ? ` at ${pathCli.version}` : "";
    const location = install
      ? `a ${install.method} global install`
      : `a separate install (${pathCli.packageRoot ?? pathCli.path})`;
    const alternative = install ? `  (or: ${STALE_GLOBAL_INSTALL_FIX})` : "";
    warnings.push(
      `ravi on PATH (${pathCli.path}) is ${location}${version}, not this checkout; it was not updated. ` +
        `Fix: ravi update ${channelFlag(input.channel)}${alternative}`,
    );
  }
  for (const install of staleInstalls) {
    if (pathCli && sameRuntimePath(install.packageRoot, pathCli.packageRoot)) continue;
    const version = install.version ? ` at ${install.version}` : "";
    const location = install.packageRoot ? ` (${install.packageRoot})` : "";
    warnings.push(
      `${install.method} global install${version}${location} was not updated. Fix: ${STALE_GLOBAL_INSTALL_FIX}.`,
    );
  }

  return { cliUpdated: pathCli?.updated ?? false, pathCli, staleInstalls, warnings };
}

function describeManagedRuntime(processes: Pm2Process[]): Omit<ManagedRuntimeState, "rebound"> {
  const managed = managedRuntimeSnapshot(processes).length > 0;
  const member =
    processes.find((process) => process.name === PM2_PROCESS_NAME) ??
    processes.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  const bundlePath = managedRuntimeBundlePath(member);
  const identity = buildManagedRuntimeIdentity(processes, bundlePath);
  const runtime = member?.name === PM2_PROCESS_NAME ? identity.daemon : identity.channels;
  return { managed, bundlePath, cwd: runtime.cwd, version: runtime.runningVersion };
}

function readManagedProcesses(): Pm2Process[] {
  try {
    return getPm2Processes({ strict: true });
  } catch (cause) {
    throw new UpdateFailure(
      "Could not read PM2 runtime status, so Ravi cannot verify runtime reconciliation. Check `pm2 jlist` and retry.",
      "UPDATE_FAILED",
      1,
      { cause },
    );
  }
}

export function resolveUpdatedManagedRuntimeTarget(preferredPackageRoot?: string | null): ManagedRuntimeTarget | null {
  const which = runCommandSilent("which", ["ravi"]);
  const candidates = [
    preferredPackageRoot,
    which.success ? findRaviPackageRoot(which.output.trim()) : null,
    findRaviPackageRoot(process.argv[1]),
  ];
  for (const candidate of candidates) {
    const target = resolveManagedRuntimeTargetFromPackageRoot(candidate);
    if (target) return target;
  }
  return null;
}

/**
 * The rebind restarts `ravi-channels` only when it was already online, so an
 * update never starts it. Native channels (Slack) queue every reply for that
 * runner: when any is enabled and the runner was not online, say so.
 */
export function nativeChannelRunnerUpdateWarning(
  previousProcesses: Pm2Process[],
  listChannels: () => Pick<ChannelConfig, "enabled">[],
): string | null {
  let enabled: number;
  try {
    enabled = listChannels().filter((channel) => channel.enabled !== false).length;
  } catch {
    return null;
  }
  if (enabled === 0) return null;
  const runner = previousProcesses.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  if (runner?.status === "online") return null;
  return `${enabled} native channel(s) are enabled but ${CHANNELS_PM2_PROCESS_NAME} is not running, so their replies stay queued; start it with \`ravi channels start\` and check \`ravi doctor --domain channels\`.`;
}

export async function readNativeChannelRunnerUpdateWarning(previousProcesses: Pm2Process[]): Promise<string | null> {
  if (previousProcesses.some((process) => process.name === CHANNELS_PM2_PROCESS_NAME && process.status === "online"))
    return null;
  try {
    const contextKey = resolveContextKeyForRemote();
    if (!contextKey) return null;
    const config = await resolveRemoteGatewayConfig(process.env, "update", { installedOperator: true });
    if (!config) return null;
    const deadline = Date.now() + 2_000;
    let offset = 0;
    while (Date.now() < deadline) {
      const response = await dispatchRemote({
        config,
        contextKey,
        groupSegments: ["channels"],
        command: "list",
        body: { json: true, limit: "500", offset: String(offset), fields: "enabled" },
        timeoutMs: Math.max(1, deadline - Date.now()),
      });
      if (!response.ok) return null;
      const payload: unknown = JSON.parse(response.body);
      if (!payload || typeof payload !== "object" || !("items" in payload) || !Array.isArray(payload.items))
        return null;
      if (
        payload.items.some(
          (item: unknown) => item && typeof item === "object" && (!("enabled" in item) || item.enabled !== false),
        )
      )
        return `Native channels are enabled but ${CHANNELS_PM2_PROCESS_NAME} is not running, so their replies stay queued; start it with \`ravi channels start\` and check \`ravi doctor --domain channels\`.`;
      const pagination = "pagination" in payload ? payload.pagination : null;
      if (
        !pagination ||
        typeof pagination !== "object" ||
        !("nextOffset" in pagination) ||
        typeof pagination.nextOffset !== "number" ||
        !Number.isSafeInteger(pagination.nextOffset) ||
        pagination.nextOffset <= offset
      )
        return null;
      offset = pagination.nextOffset;
    }
    return null;
  } catch {
    // no-cause: Optional intake warning must not initialize local state or fail a completed update when the gateway is unavailable.
    return null;
  }
}

/**
 * The commands that finish by hand, one per line after where they are kept: one long line past 2048 characters
 * reaches the operator as "[redacted:oversize]", and a long message is cut after the pointer, not before it.
 */
function nextSteps(commands: string[], resultPath: string): string {
  return commands.length ? `\nNext, in order (also in ${resultPath}):\n${commands.join("\n")}` : "";
}

/** A recorded refusal keeps its code when it looks like one; anything else is a plain update failure. */
export function supervisorRefusalCode(code: string): string {
  return /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : "UPDATE_FAILED";
}

/** Exported for tests; `supervise` is the seam for the detached supervisor (default: the real one). */
export async function reconcileManagedRuntime(
  previousProcesses: Pm2Process[],
  target: ManagedRuntimeTarget,
  reporter: UpdateReporter,
  declaredRunningRelease: string | null = null,
  supervise: typeof runManagedRuntimeRebindSupervisor = runManagedRuntimeRebindSupervisor,
): Promise<{ restarted: boolean; runtime: ManagedRuntimeState }> {
  const current = describeManagedRuntime(previousProcesses);
  reporter.line();

  if (!current.managed) {
    reporter.line("No managed Ravi processes in PM2; nothing to rebind.");
    return { restarted: false, runtime: { ...current, rebound: false } };
  }

  reporter.log(`Rebinding managed runtime to Ravi ${target.version} (${target.cwd})`);
  const supervisor = await supervise(target, previousProcesses, undefined, {
    declaredRunningRelease,
  });
  // The supervisor refused before stopping anything: its reason is the result.
  if (supervisor.refusal) fail(supervisor.refusal.message, supervisorRefusalCode(supervisor.refusal.code));
  // The CLI stopped waiting while the supervisor still runs: it may be rolling back. Never call that an update.
  if (supervisor.timedOut && !supervisor.result) {
    fail(
      `The update to Ravi ${target.version} did not finish while this command waited: its supervisor is still ` +
        "running, converging or rolling back to the previous release. Do not start, stop or restart Ravi processes " +
        "meanwhile; check `ravi daemon status` and `ravi channels status` when it ends." +
        (supervisor.logPath ? ` Its progress is in ${supervisor.logPath}.` : ""),
      "UPDATE_STILL_RUNNING",
    );
  }
  // The target did not converge and the supervisor rolled back (or tried): that is the result.
  const result = supervisor.converged ? null : supervisor.result;
  if (result?.outcome === "rolled-back") fail(result.message, "UPDATE_ROLLED_BACK");
  // Rolled back to the previous release, whose daemon was still booting at the rollback's bound: nothing else was
  // started. Not finished yet, and not a broken rollback: wait for the daemon, then start the runner.
  if (result?.outcome === "rollback-failed" && result.rollbackStep === "boot") {
    fail(
      `${result.message}` +
        (supervisor.logPath ? ` Supervisor log: ${supervisor.logPath}.` : "") +
        nextSteps(result.commands, updateSupervisorResultPath(getRaviStateDir())),
      "UPDATE_STILL_RUNNING",
    );
  }
  if (result?.outcome === "rollback-failed") {
    fail(
      `${result.message}` +
        (supervisor.logPath ? ` Supervisor log: ${supervisor.logPath}.` : "") +
        nextSteps(result.commands, updateSupervisorResultPath(getRaviStateDir())),
      "UPDATE_ROLLBACK_FAILED",
    );
  }
  // A successfully exited bundle may not implement this supervisor protocol.
  // Independently verify the live successors before claiming convergence.
  const currentProcesses = readManagedProcesses();
  // The supervisor exited before touching PM2 (a refusal it could not record, a crash at its
  // entry): say so, and that the running installation is untouched, instead of claiming an update.
  if (
    !supervisor.converged &&
    !result &&
    !changedManagedProcesses(managedRuntimeSnapshot(previousProcesses), currentProcesses)
  ) {
    const reason = supervisorExitReason(supervisor.logPath);
    fail(
      "Update refused before any process was stopped" +
        (reason ? ": " + reason : "") +
        ". The running Ravi is untouched (same PM2 processes as before); nothing was installed in PM2." +
        (supervisor.logPath ? ` Supervisor log: ${supervisor.logPath}.` : ""),
      "UPDATE_REFUSED",
    );
  }
  if (
    !supervisor.converged ||
    !managedRuntimeMatchesTarget(managedRuntimeSnapshot(previousProcesses), currentProcesses, target)
  ) {
    const warnings = managedRuntimeWarnings(buildManagedRuntimeIdentity(currentProcesses, target.bundlePath));
    fail(
      "Ravi updated, but PM2 did not converge on the updated runtime. " +
        "Deployment remains blocked. Inspect preparation/interlock evidence and both process identities; " +
        "do not bypass this result with independent daemon/channels restarts." +
        (supervisor.logPath ? ` Supervisor log: ${supervisor.logPath}.` : "") +
        (warnings.length ? ` ${warnings.join(" ")}` : ""),
    );
  }
  reporter.ok(`Managed runtime reconciled to Ravi ${target.version} from ${target.cwd}; PM2 startup state saved`);
  return {
    restarted: managedRuntimeSnapshot(previousProcesses).some((process) => process.status === "online"),
    runtime: { managed: true, rebound: true, bundlePath: target.bundlePath, cwd: target.cwd, version: target.version },
  };
}

// Last refusal line the supervisor wrote, if any. Evidence for the message, never for a decision.
export function supervisorExitReason(logPath: string | null): string | null {
  if (!logPath || !existsSync(logPath)) return null;
  const lines = readFileSync(logPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const line = [...lines].reverse().find((entry) => /refused|failed/i.test(entry) && !entry.startsWith("Cause:"));
  return line ? line.replace(/^cli bootstrap failed:\s*/, "").slice(0, 300) : null;
}

function reportManagedRuntimeWarnings(target: ManagedRuntimeTarget, reporter: UpdateReporter): string[] {
  const warnings = managedRuntimeWarnings(buildManagedRuntimeIdentity(readManagedProcesses(), target.bundlePath));
  for (const warning of warnings) reporter.warn(`Warning: ${warning}`);
  return warnings;
}

export function detectGlobalInstalls(): Set<GlobalInstallMethod> {
  return new Set(describeGlobalInstalls().map((install) => install.method));
}

async function updateSource(sourceRoot: string, channel: UpdateChannel, reporter: UpdateReporter): Promise<string> {
  const targetBranch = channel === "next" ? "dev" : "main";
  const status = runCommandSilent("git", ["status", "--porcelain"], sourceRoot);
  if (status.success && status.output.trim()) {
    fail(`Source checkout is dirty: ${sourceRoot}. Commit or stash before running update.`);
  }

  reporter.log(`Updating source checkout ${sourceRoot} from origin/${targetBranch}`);

  for (const step of [
    ["git", ["fetch", "origin", targetBranch]],
    ["git", ["switch", targetBranch]],
    ["git", ["pull", "--ff-only", "origin", targetBranch]],
    ["bun", ["install"]],
    ["bun", ["run", "build"]],
  ] as Array<[string, string[]]>) {
    const result = await runCommand(step[0], step[1], { cwd: sourceRoot, stream: !reporter.json });
    if (!result.success) fail(`Source update failed at: ${step[0]} ${step[1].join(" ")}`);
  }

  return targetBranch;
}

function reportSourceUpdate(
  outcome: SourceUpdateOutcome,
  target: ManagedRuntimeTarget,
  branch: string,
  previousVersion: string | null,
  reporter: UpdateReporter,
): void {
  const transition =
    previousVersion && previousVersion !== target.version ? `${previousVersion} → ${target.version}` : target.version;
  reporter.line();
  reporter.ok(`Source checkout updated from ${branch}: Ravi ${transition} (${target.cwd})`);
  if (!outcome.pathCli) {
    reporter.line(`  ravi is not on PATH; this checkout runs as ${join(target.cwd, "bin", "ravi")}`);
  } else if (outcome.pathCli.updated) {
    reporter.line(`  ravi on PATH (${outcome.pathCli.path}) runs this checkout`);
  }
  if (outcome.warnings.length > 0) {
    reporter.warn("Not updated by this run:");
    for (const warning of outcome.warnings) reporter.warn(`  - ${warning}`);
  }
}

function assertUpdateSelectors(options: RaviUpdateOptions): void {
  if (options.rollback && (options.next || options.stable || options.version)) {
    fail(
      "--rollback goes back to the release before the last update; it takes no release selector.",
      "USAGE_ERROR",
      CONTRACT_EXIT_USAGE,
    );
  }
  if (options.execute && !options.rollback) {
    fail("--execute applies only to --rollback.", "USAGE_ERROR", CONTRACT_EXIT_USAGE);
  }
  if (options.runningRelease !== undefined) {
    if (options.rollback) {
      fail("--running-release applies to an update, not to --rollback.", "USAGE_ERROR", CONTRACT_EXIT_USAGE);
    }
    if (!isRaviRelease(options.runningRelease)) {
      fail(
        `--running-release takes a Ravi release such as 3.261101.3, not ${JSON.stringify(options.runningRelease)}.`,
        "USAGE_ERROR",
        CONTRACT_EXIT_USAGE,
      );
    }
  }
  const selectorCount =
    Number(Boolean(options.next)) + Number(Boolean(options.stable)) + Number(Boolean(options.version));
  if (selectorCount > 1) {
    fail("Use only one update selector: --version, --next, or --stable.", "USAGE_ERROR", CONTRACT_EXIT_USAGE);
  }
  if (options.version) normalizeExactVersion(options.version);
}

/** The same request, for the detached worker. Always JSON: the worker's output is the run log. */
export function updateCommandArgs(options: RaviUpdateOptions): string[] {
  const args = ["update"];
  if (options.version) args.push("--version", options.version);
  if (options.next) args.push("--next");
  if (options.stable) args.push("--stable");
  if (options.runningRelease) args.push("--running-release", options.runningRelease);
  args.push("--json");
  return args;
}

/** `ravi update` options as `ravi daemon update` arguments: the path a turn takes (the daemon checks who asked). */
export function daemonUpdateArgs(options: RaviUpdateOptions): string[] {
  const args: string[] = [];
  if (options.version) args.push("--version", options.version);
  if (options.next) args.push("--next");
  if (options.stable) args.push("--stable");
  if (options.runningRelease) args.push("--running-release", options.runningRelease);
  if (options.json) args.push("--json");
  return args;
}

/** `stateDir` is the directory the run will use: the saved channel is read from there, not from the caller's cwd. */
export function describeRequested(options: RaviUpdateOptions, stateDir?: string): string {
  if (options.version) return normalizeExactVersion(options.version);
  // An explicit selector needs no saved setting: nothing is read before the worker runs.
  if (options.next) return "next";
  if (options.stable) return "latest";
  return resolveUpdateChannel(options, readUpdateConfig(stateDir));
}

function envRecord(env: NodeJS.ProcessEnv): Record<string, string> {
  const record: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (value !== undefined) record[key] = value;
  return record;
}

/**
 * Caller inside the daemon tree: nothing is installed or stopped here. A
 * detached child takes the request; if it cannot be started, the update is
 * refused, never run inline.
 */
async function handOffUpdate(
  options: RaviUpdateOptions,
  deps: UpdateExecutionDeps,
  daemonCwd: string | null,
  origin?: UpdateOrigin,
): Promise<RaviUpdateHandoff> {
  assertUpdateSelectors(options);
  const env = deps.env ?? process.env;
  let stateDir: string | undefined;
  try {
    stateDir = resolveDetachedUpdateStateDir(env, daemonCwd);
  } catch (cause) {
    throw new UpdateFailure(
      "ravi update was started inside the daemon's process tree with a relative RAVI_STATE_DIR, and the daemon's " +
        "working directory could not be read, so nothing was installed or stopped. Set RAVI_STATE_DIR to an " +
        "absolute path or run ravi update from a terminal.",
      "UPDATE_DETACH_FAILED",
      1,
      { cause },
    );
  }
  const runStateDir = stateDir ?? getRaviStateDir(env);
  // The saved channel lives in the daemon's state directory, which a relative RAVI_STATE_DIR only names from the
  // daemon's cwd: read it there, not from the caller's cwd.
  const requested = describeRequested(options, runStateDir);
  // The worker installs what the caller was told: a channel resolved here is passed on, not resolved again.
  const request: RaviUpdateOptions = options.version
    ? options
    : { ...options, next: requested === "next", stable: requested === "latest" };
  const runId = createUpdateRunId(deps.now?.());
  const paths = updateRunPaths(runId, runStateDir);
  try {
    const script = (deps.argv ?? process.argv)[1];
    if (!script) throw new Error("the CLI entry point is unknown");
    prepareUpdateRunDir(paths);
    writeUpdateRunFile(paths.request, {
      runId,
      requested,
      args: updateCommandArgs(request),
      reason: origin ? "operator-turn" : "daemon-process-tree",
      createdAt: (deps.now?.() ?? new Date()).toISOString(),
      // The session that asked from a turn; the daemon tells it the outcome after the restart (update-from-turn.ts).
      ...(origin ? { origin } : {}),
    });
    await spawnDetachedUpdateProcess(
      {
        command: deps.execPath ?? process.execPath,
        args: [script, ...updateCommandArgs(request)],
        env: buildDetachedUpdateEnv(env, runId, stateDir),
        cwd: deps.cwd ?? process.cwd(),
        logPath: paths.log,
      },
      deps.spawnDetached,
    );
  } catch (cause) {
    const message =
      "ravi update was started inside the daemon's process tree and could not detach from it, so nothing was " +
      "installed or stopped. Stopping the daemon would kill this process before the new runtime starts. " +
      "Run ravi update from a terminal.";
    // A request already written must not stay "pending": it would hold off every later request from a turn until
    // the unknown limit. Close the run as failed; the caller hears the refusal now, so it is also marked reported.
    closeRunThatNeverStarted(paths, runId, message, deps.now?.() ?? new Date());
    throw new UpdateFailure(message, "UPDATE_DETACH_FAILED", 1, { cause });
  }
  return {
    success: true,
    mode: "handoff",
    package: PACKAGE_NAME,
    requested,
    runId,
    logPath: paths.log,
    resultPath: paths.result,
    message:
      "Update handed off to a worker outside the daemon's process tree. This session may be interrupted when the " +
      `daemon restarts; the outcome is written to ${paths.result}.`,
  };
}

/**
 * `ravi update` asked from an operator turn (`ravi daemon update`, through the gateway): always a detached run, never
 * inline in the daemon, with the session that asked recorded so it hears the outcome after the restart. The caller
 * has already checked that the turn is the operator's (`authorizeUpdateFromTurn`). `--rollback` stays a terminal
 * command: it stops the daemon without the worker's convergence check.
 */
export async function handOffUpdateFromTurn(
  options: RaviUpdateOptions,
  origin: UpdateOrigin,
  deps: UpdateExecutionDeps = {},
): Promise<RaviUpdateHandoff> {
  if (options.rollback || options.execute) {
    throw new ContractError(
      "ravi update",
      "USAGE_ERROR",
      "ravi update --rollback runs only from a terminal on the host.",
      CONTRACT_EXIT_USAGE,
      {
        ...errorDiagnostic("ravi update --rollback runs only from a terminal on the host.", {
          operation: "ravi update",
        }),
        retryable: false,
        suggestedAction: "Ask the operator to run ravi update --rollback in a terminal.",
      },
    );
  }
  const env = deps.env ?? process.env;
  const daemonCwd = deps.daemonCwd ?? process.cwd();
  let stateDir: string;
  try {
    stateDir = resolveDetachedUpdateStateDir(env, daemonCwd) ?? getRaviStateDir(env);
  } catch {
    // no-cause: handOffUpdate below reports the same unresolvable state directory with its own refusal and cause.
    stateDir = "";
  }
  // One update at a time: a second request while one runs is refused here, before any request is written or a
  // second worker starts (it would only fail inside and send a second, contradictory outcome).
  const pending = stateDir ? pendingTurnUpdateRun(stateDir) : null;
  if (stateDir && (pending || updateSupervisorRunning(stateDir))) {
    const message =
      `${UPDATE_IN_PROGRESS}: an update is already under way` +
      (pending
        ? ` (run ${pending}; its outcome comes back to the session that asked)`
        : " (the update supervisor holds the lock)") +
      ". Nothing was started.";
    throw new ContractError("ravi update", UPDATE_IN_PROGRESS, message, 1, {
      ...errorDiagnostic(message, { operation: "ravi update" }),
      retryable: true,
      suggestedAction: "Wait for the outcome of the update that is running, then ask again if needed.",
    });
  }
  try {
    return await handOffUpdate(options, deps, daemonCwd, origin);
  } catch (error) {
    if (!(error instanceof UpdateFailure)) throw error;
    throw new ContractError("ravi update", error.code, error.message, error.exitCode === 2 ? 2 : 1, {
      ...errorDiagnostic(error, { operation: "ravi update" }),
      retryable: false,
      suggestedAction: "Read the message; nothing was installed or stopped.",
    });
  }
}

/** A run whose worker never started: result `failed` and, when the request came from a turn, already reported. */
function closeRunThatNeverStarted(paths: UpdateRunPaths, runId: string, message: string, now: Date): void {
  if (!existsSync(paths.request)) return;
  try {
    writeUpdateRunFile(paths.result, {
      runId,
      status: "failed",
      code: "UPDATE_DETACH_FAILED",
      message,
      finishedAt: now.toISOString(),
    });
    writeUpdateRunFile(updateRunReportedPath(paths.dir), {
      runId,
      status: "failed",
      reportedAt: now.toISOString(),
      reason: "refused in the request itself",
    });
  } catch (error) {
    console.error(errorDiagnostic(error, { operation: "ravi update: close a run that never started" }));
  }
}

/** The detached child: start the worker and exit, so the worker leaves the daemon tree. */
async function reparentUpdate(deps: UpdateExecutionDeps): Promise<never> {
  const env = deps.env ?? process.env;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const paths = updateRunPaths(env[UPDATE_RUN_ID_ENV] ?? "", getRaviStateDir(env));
  prepareUpdateRunDir(paths);
  try {
    await spawnDetachedUpdateProcess(
      {
        command: deps.execPath ?? process.execPath,
        args: (deps.argv ?? process.argv).slice(1),
        env: { ...envRecord(env), [UPDATE_HANDOFF_WORKER_ENV]: "1" },
        cwd: deps.cwd ?? process.cwd(),
        logPath: paths.log,
      },
      deps.spawnDetached,
    );
  } catch (cause) {
    writeUpdateRunFile(paths.result, {
      runId: env[UPDATE_RUN_ID_ENV],
      status: "failed",
      code: "UPDATE_DETACH_FAILED",
      message: `The update worker could not be started: ${errorDiagnostic(cause, { operation: "ravi update" }).cause}`,
      finishedAt: new Date().toISOString(),
    });
    return exit(1);
  }
  return exit(0);
}

/**
 * Brings the signed catalog of the channel from the public GitHub releases before choosing the release.
 * The downloaded catalog is accepted only by installCatalog (key of the local anchor, generation, expiry).
 * Any failure, of the network or of the check, changes nothing: the update goes on with the catalog already
 * imported, so a machine without internet (or a lab with its own test key) keeps the manual import. The failure
 * is said, never silent. Returns whether the catalog in the home is the one GitHub publishes now.
 */
async function refreshSignedCatalog(
  options: RaviUpdateOptions,
  reporter: UpdateReporter,
  stateDir: string,
): Promise<{ fetched: boolean; warning: string | null }> {
  const channel: Channel | null = options.next ? "next" : options.stable ? "latest" : activeReleaseChannel(stateDir);
  if (!channel)
    return { fetched: false, warning: "Não sei o canal da release ativa; sigo com o catálogo já importado." };
  try {
    const fetched = await fetchSignedCatalog(channel, { version: options.version });
    reporter.log(
      fetched.changed
        ? `Catálogo assinado atualizado do GitHub: geração ${fetched.epoch} (${fetched.tag}).`
        : `Catálogo assinado conferido no GitHub: geração ${fetched.epoch} (${fetched.tag}), já importado.`,
    );
    return { fetched: true, warning: null };
  } catch (cause) {
    if (!(cause instanceof CatalogFetchError)) throw cause;
    const next =
      cause.kind === "durability"
        ? "Sigo com o catálogo novo, que está no disco."
        : "Sigo com o catálogo já importado.";
    return { fetched: cause.kind === "durability", warning: `${cause.message} ${next}` };
  }
}

/**
 * The catalog is fetched only by the active release, after its own identity check, and under update.lock: a CLI that
 * is not the active release, or an update while another one holds the lock, is refused before anything is
 * downloaded or written. The active release is read again once the lock is held, so an update that activated another
 * release in between makes this one refuse before any request. The identity check reads the installed catalog without judging its expiry (it confirms a
 * release this install already activated and authorizes nothing new), so an expired catalog can still be renewed.
 * Activation later re-reads the catalog in full, expiry included. A catalog installed here stays installed even if
 * the update is refused afterwards; it can only be replaced by a newer generation.
 */
export async function refreshAsActiveRelease(
  options: RaviUpdateOptions,
  reporter: UpdateReporter,
  stateDir: string,
  callerId: string | null,
  deps: {
    current?: () => string | null;
    verify?: (callerId: string) => void;
    acquire?: () => { release(): void };
    refresh?: () => Promise<{ fetched: boolean; warning: string | null }>;
  } = {},
): Promise<{ fetched: boolean; warning: string | null }> {
  const current = deps.current ?? (() => currentId(stateDir));
  check(callerId && current() === callerId, "use the active release or the authenticated bootstrap");
  const verify =
    deps.verify ??
    ((id: string) =>
      verifiedCli(
        new ReleaseStore(stateDir, undefined, () => activeIdentityPolicy()),
        id,
        process.argv[1],
        getRuntimeBootObservation(),
      ));
  verify(callerId);
  return refreshWhileStillActive(callerId, {
    acquire: deps.acquire ?? (() => acquireUpdateSupervisorLock(stateDir)),
    current,
    refresh: deps.refresh ?? (() => refreshSignedCatalog(options, reporter, stateDir)),
  });
}

/**
 * The policy the identity check of the running CLI reads: the installed catalog, signature, generation and manifest
 * checked, its expiry not judged (clock 0). It confirms a release this install already activated and authorizes
 * nothing new, so an expired catalog does not stop its own renewal.
 */
export function activeIdentityPolicy(platform: Platform = hostPlatform(), home?: string): Policy {
  return operatorPolicy(platform, 0, home);
}

/** The first hop from npm (bootstrap) imports its catalog by hand: only a normal update fetches it. */
export function refreshesCatalog(argv: readonly string[]): boolean {
  return argv[2] !== BOOTSTRAP;
}

/**
 * Runs `refresh` under update.lock only if `callerId` is still the active release once the lock is held. Another
 * update may activate a different release between the caller's identity check and the lock: re-reading the active
 * release here, before any request, keeps a CLI that is no longer active from fetching or writing the catalog.
 */
export async function refreshWhileStillActive<T>(
  callerId: string,
  hooks: { acquire: () => { release(): void }; current: () => string | null; refresh: () => Promise<T> },
): Promise<T> {
  const lock = hooks.acquire();
  try {
    check(hooks.current() === callerId, "use the active release or the authenticated bootstrap");
    return await hooks.refresh();
  } finally {
    lock.release();
  }
}

/**
 * What `ravi update` says when the selected release is already the active one. Local state only: it reads the
 * imported catalog and prints a public URL, nothing is fetched and no trust is added.
 * - A channel selection (no --version) selects the channel head, so "active" means no newer release is imported.
 * - An explicit --version says nothing about newer imports: the head may be a different, already imported release.
 * - `fetched` means the signed catalog of the channel was just fetched from GitHub and accepted: a channel selection
 *   then names that catalog as the source, never the release listing, and drops the manual import step.
 */
export function activeReleaseNotice(
  policy: Policy,
  options: { version?: string },
  selected: Pin,
  activeSha: string | undefined,
  fetched = false,
): string[] {
  if (activeSha !== selected.sha256) return [];
  const flag = selected.channel === "next" ? "next" : "stable";
  const head = policy.heads[selected.channel];
  if (options.version && head && head !== selected.version) {
    return [
      `Version ${selected.version} is already active.`,
      `The ${selected.channel} channel head is ${head}, which the imported catalog authorizes. Activate it with: ravi update --${flag}`,
    ];
  }
  if (fetched && options.version)
    return [`Version ${selected.version} is already active. To look for a newer release, run: ravi update --${flag}`];
  if (fetched)
    return [
      `No newer release: the signed catalog of the ${selected.channel} channel, fetched from GitHub, names the active release ${selected.version} as the channel head.`,
    ];
  return [
    `No newer release is imported; the active release is ${selected.version} (channel ${selected.channel}).`,
    `To update, download the new release files from https://github.com/${REPOSITORY}/releases and check them first (the attestation and sha256 checks in docs/start/install.mdx, section "Install"), then import:`,
    "  bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js <directory> --version <version>",
    `Then run again: ravi update --${flag}`,
  ];
}

/** Prints the notice through the update reporter; kept apart so a test can drive it with a fake reporter. */
export function logActiveReleaseNotice(
  reporter: Pick<UpdateReporter, "log">,
  policy: Policy,
  options: { version?: string },
  selected: Pin,
  activeSha: string | undefined,
  fetched = false,
): void {
  for (const line of activeReleaseNotice(policy, options, selected, activeSha, fetched)) reporter.log(line);
}

/** What the catalog fetch hands to the rest of `ravi update`: whether GitHub's catalog is the one in the home, and the warning to say. */
export type CatalogRefresh = { fetched: boolean; warning: string | null };

/** What activating the selected release leaves for the closing lines of `ravi update`. */
export interface GitHubActivation {
  policy: Policy;
  pin: Pin;
  activeSha: string | undefined;
  previousVersion: string | null;
  restarted: boolean;
  runtime: ManagedRuntimeState;
  path: PathCliSnapshot | null;
  cliUpdated: boolean;
  /** Warnings of the activation itself (PATH, channel runner), without the warning of the catalog fetch. */
  warnings: string[];
}

/**
 * Seams of `updateGitHub`, for tests only: production passes none. `refresh` is the catalog fetch of the active
 * release, `activate` everything after it (choose, identity check, stage, activation), `argv` the process argv.
 */
export interface UpdateGitHubDeps {
  argv?: readonly string[];
  refresh?: typeof refreshAsActiveRelease;
  activate?: (
    options: RaviUpdateOptions,
    reporter: UpdateReporter,
    stateDir: string,
    callerId: string | null,
  ) => Promise<GitHubActivation>;
}

export async function updateGitHub(
  options: RaviUpdateOptions,
  reporter: UpdateReporter,
  stateDir: string,
  callerId: string | null,
  deps: UpdateGitHubDeps = {},
): Promise<RaviUpdateResult> {
  // The first hop from npm (bootstrap) imports its catalog by hand: out of this path.
  const refreshed: CatalogRefresh = refreshesCatalog(deps.argv ?? process.argv)
    ? await (deps.refresh ?? refreshAsActiveRelease)(options, reporter, stateDir, callerId)
    : { fetched: false, warning: null };
  if (refreshed.warning) reporter.warn(refreshed.warning);
  const activation = await (deps.activate ?? activateGitHubRelease)(options, reporter, stateDir, callerId);
  const { pin } = activation;
  const warnings = [...activation.warnings];
  if (refreshed.warning) warnings.unshift(refreshed.warning);
  for (const message of warnings) if (message !== refreshed.warning) reporter.warn(message);
  logActiveReleaseNotice(reporter, activation.policy, options, pin, activation.activeSha, refreshed.fetched);
  reporter.ok(`Active release: ${pin.channel} · Ravi ${pin.version}`);
  return {
    success: true,
    package: PACKAGE_NAME,
    requested: options.version ?? pin.channel,
    channel: pin.channel,
    previousVersion: activation.previousVersion,
    currentVersion: pin.version,
    installMethod: "github",
    restarted: activation.restarted,
    integrityVerified: true,
    updated: { kind: "github", commit: pin.commit, platform: pin.platform, manifest: pin.sha256 },
    cliUpdated: activation.cliUpdated,
    pathCli: activation.path ? { ...activation.path, updated: activation.cliUpdated } : null,
    staleInstalls: [],
    runtime: activation.runtime,
    warnings,
  };
}

async function activateGitHubRelease(
  options: RaviUpdateOptions,
  reporter: UpdateReporter,
  stateDir: string,
  callerId: string | null,
): Promise<GitHubActivation> {
  const store = new ReleaseStore(stateDir);
  const active = store.current();
  const pin = choose(store.policy, active?.channel, options);
  const bootstrap =
    process.argv[2] === BOOTSTRAP &&
    callerId === process.argv[3] &&
    callerId === pin.sha256 &&
    (options.next || options.stable);
  check(
    callerId &&
      (active?.sha256 === callerId || (bootstrap && (!active || migratedPredecessor(stateDir, active.sha256)))),
    "use the active release or the authenticated bootstrap",
  );
  verifiedCli(store, callerId, process.argv[1], getRuntimeBootObservation());
  const processes = readManagedProcesses();
  const managed = managedRuntimeSnapshot(processes).length > 0;
  const previous = managed ? predecessor(store, processes) : null;
  const target = await store.stage(pin.sha256);
  reporter.log(`GitHub Releases · ${pin.channel} · Ravi ${pin.version}`);
  let restarted = false;
  let runtime: ManagedRuntimeState = { managed, rebound: false, bundlePath: null, cwd: null, version: null };
  if (!managed) {
    check(active, "use --fresh for an empty CLI-only installation");
    const lock = acquireUpdateSupervisorLock(stateDir);
    try {
      activateFresh(
        store,
        pin.sha256,
        readManagedProcesses,
        (bundle) => {
          const probe = runCommandSilent(
            process.execPath,
            ["--no-install", "--no-env-file", "--config=/dev/null", bundle, "--ravi-github-probe-v1", pin.sha256],
            target.cwd,
            30_000,
          );
          return probe.success && probe.output.trim() === pin.sha256;
        },
        active.sha256,
      );
    } finally {
      lock.release();
    }
  } else if (active?.sha256 === pin.sha256) {
    check(previous?.id === pin.sha256 && previous.root === target.cwd, "running release differs from pointer");
    runtime = { managed, rebound: false, bundlePath: target.bundlePath, cwd: target.cwd, version: pin.version };
  } else {
    check(previous, "missing verified predecessor");
    // A legacy predecessor is the user's global install, never a cached release.
    if (!previous.legacy) await store.stage(previous.id);
    planTransition(store, pin.sha256, processes);
    // Only send the supervisor its bounded descriptor, never the full file index.
    ({ restarted, runtime } = await reconcileManagedRuntime(
      processes,
      { bundlePath: target.bundlePath, version: pin.version, cwd: target.cwd },
      reporter,
    ));
  }
  requireIdle(stateDir);
  check(currentId(stateDir) === pin.sha256, "supervisor did not confirm activation");
  const path = describePathCli(whichRavi());
  const cliUpdated = path?.packageRoot === target.cwd;
  const warnings = cliUpdated ? [] : [`Use ${join(store.base, "current/bin/ravi")}. PATH points elsewhere.`];
  if (managed) {
    const runnerWarning = await readNativeChannelRunnerUpdateWarning(processes);
    if (runnerWarning) warnings.push(runnerWarning);
  }
  return {
    policy: store.policy,
    pin,
    activeSha: active?.sha256,
    previousVersion: previous?.version ?? null,
    restarted,
    runtime,
    path,
    cliUpdated,
    warnings,
  };
}

/** Code of the refusal for an install that would update from the npm registry, which Ravi no longer uses. */
const NPM_UPDATE_UNSUPPORTED = UPDATE_NPM_UNSUPPORTED;
const NPM_UPDATE_UNSUPPORTED_MESSAGE =
  "Ravi is no longer updated from npm. This install is a bun/npm global install (or none was found), so nothing " +
  "was changed. Reinstall Ravi from a signed GitHub release (see docs/start/install); after that, `ravi update` " +
  "follows the signed releases.";

async function performUpdate(options: RaviUpdateOptions, reporter: UpdateReporter): Promise<RaviUpdateResult> {
  assertUpdateSelectors(options);
  try {
    const stateDir = resolve(getRaviStateDir());
    // An interrupted update is resolved here, by the operator: there is no autonomous recovery in this version.
    const interrupted = interruptedUpdateFailure(stateDir);
    if (interrupted) throw interrupted;
    const callerId = releaseId(stateDir, findRaviPackageRoot(process.argv[1]));
    if (process.argv[2] === BOOTSTRAP || callerId || currentId(stateDir))
      return await updateGitHub(options, reporter, stateDir, callerId);
  } catch (cause) {
    if (cause instanceof UpdateFailure) throw cause;
    throw new UpdateFailure(
      "GitHub release could not be activated. Check trust, runtime and recovery evidence.",
      "UPDATE_FAILED",
      1,
      { cause },
    );
  }

  const exactVersion = options.version ? normalizeExactVersion(options.version) : null;
  const channel = exactVersion ? null : resolveUpdateChannel(options);
  const requested = exactVersion ?? (channel as UpdateChannel);

  // Ravi is not published to npm any more: a bun/npm global install (or none at all) has no registry to update
  // from, and the old registry path had no integrity check left. Refuse before reading or touching anything.
  const installType = detectInstallationType();
  if (installType !== "source") fail(NPM_UPDATE_UNSUPPORTED_MESSAGE, NPM_UPDATE_UNSUPPORTED, 1);

  const previousProcesses = readManagedProcesses();
  const sourceRoot = installType === "source" ? resolveSourceRoot() : null;
  // A source update rewrites the checkout, so "previous" must be the checkout's
  // own version rather than whatever `ravi` on PATH happens to report.
  const previousVersion = sourceRoot ? readRaviVersion(sourceRoot) : detectInstalledVersion();

  reporter.line("\nRavi update");
  reporter.line("-----------");
  reporter.line(
    exactVersion
      ? `Version: ${exactVersion}`
      : `Channel: ${channel}${channel === "next" ? " (dev builds)" : " (stable)"}`,
  );
  reporter.line(`Install: ${installType}${sourceRoot ? ` (${sourceRoot})` : ""}\n`);

  if (exactVersion) {
    fail(
      "Source checkout updates do not accept --version; use --next or --stable.",
      "USAGE_ERROR",
      CONTRACT_EXIT_USAGE,
    );
  }
  if (!sourceRoot) fail("Could not resolve Ravi source checkout. Set RAVI_REPO to a Ravi source checkout.");

  const branch = await updateSource(sourceRoot, channel as UpdateChannel, reporter);
  const target = resolveUpdatedManagedRuntimeTarget(sourceRoot);
  if (!target) fail("Source checkout updated, but its runnable bundle could not be resolved.");

  const outcome = buildSourceUpdateOutcome({
    sourceRoot: target.cwd,
    channel: channel as UpdateChannel,
    pathCli: describePathCli(whichRavi()),
    globalInstalls: describeGlobalInstalls(),
  });
  reportSourceUpdate(outcome, target, branch, previousVersion, reporter);

  const { restarted, runtime } = await reconcileManagedRuntime(
    previousProcesses,
    target,
    reporter,
    options.runningRelease ?? null,
  );
  if (runtime.rebound && outcome.pathCli && !outcome.pathCli.updated) {
    reporter.line("  The daemon now runs from this checkout; `ravi daemon status` from the PATH install reports");
    reporter.line("  drift until that install is updated too.");
  }
  if (options.next || options.stable) persistUpdateChannel(channel as UpdateChannel);
  outcome.warnings.push(...reportManagedRuntimeWarnings(target, reporter));
  const runnerWarning = await readNativeChannelRunnerUpdateWarning(previousProcesses);
  if (runnerWarning) {
    outcome.warnings.push(runnerWarning);
    reporter.warn(`Warning: ${runnerWarning}`);
  }
  return {
    success: true,
    package: PACKAGE_NAME,
    requested,
    channel,
    previousVersion,
    currentVersion: target.version,
    installMethod: installType,
    restarted,
    integrityVerified: false,
    updated: { kind: "source", sourceRoot: target.cwd, branch },
    cliUpdated: outcome.cliUpdated,
    pathCli: outcome.pathCli,
    staleInstalls: outcome.staleInstalls,
    runtime,
    warnings: outcome.warnings,
  };
}

/**
 * Clears the run markers from the environment of an inline update and returns
 * the run it records its outcome under: only the worker owns a run. Nothing
 * the update starts afterwards (installers, PM2, the supervisor, the restarted
 * services) inherits a marker, so a later update from inside the restarted
 * daemon hands off as a fresh run instead of writing over this one.
 */
function takeUpdateRun(env: NodeJS.ProcessEnv): { runId?: string; worker: boolean } {
  const worker = env[UPDATE_HANDOFF_WORKER_ENV] === "1";
  const runId = worker ? env[UPDATE_RUN_ID_ENV] : undefined;
  delete env[UPDATE_HANDOFF_ENV];
  delete env[UPDATE_HANDOFF_WORKER_ENV];
  delete env[UPDATE_RUN_ID_ENV];
  return { runId, worker };
}

function recordRunOutcome(env: NodeJS.ProcessEnv, runId: string | undefined, outcome: Record<string, unknown>): void {
  if (!runId) return;
  try {
    const paths = updateRunPaths(runId, getRaviStateDir(env));
    prepareUpdateRunDir(paths);
    writeUpdateRunFile(paths.result, {
      runId,
      ...outcome,
      finishedAt: new Date().toISOString(),
    });
  } catch (cause) {
    console.error(errorDiagnostic(cause, { operation: "ravi update: record run result" }));
  }
}

/** The next step a failed `ravi update` names in its JSON envelope (exported for tests). */
export function updateSuggestedAction(code: string): string {
  if (code === "UPDATE_DETACH_FAILED") return "Run ravi update from a terminal.";
  if (code === NPM_UPDATE_UNSUPPORTED) return "Reinstall Ravi from a signed GitHub release (docs/start/install).";
  if (code === "UPDATE_STILL_RUNNING") {
    return (
      "Do not repeat the update or start, stop or restart Ravi processes: wait for " +
      "<state>/updates/supervisor-result.json (progress in <state>/updates/supervisor.log), then act on its outcome."
    );
  }
  return "Verify the requested release and retry.";
}

function failUpdate(options: RaviUpdateOptions, error: unknown): never {
  if (!(error instanceof UpdateFailure)) throw error;
  return contractFail("ravi update", error.code, error.message, {
    ...{
      asJson: options.json,
      exitCode: error.exitCode,
      details: {
        retryable: error.code === "REGISTRY_UNAVAILABLE" || error.code === "UPDATE_FAILED",
        suggestedAction: updateSuggestedAction(error.code),
      },
    },
    diagnostic: errorDiagnostic(error, { operation: "ravi update" }),
  });
}

/**
 * Only a readable "outside" lets the update run inline: a PM2 that cannot be read refuses the update instead of
 * answering "outside". Usage errors still come first, and the run markers decide without reading PM2.
 */
/** The local diagnosis of an interrupted update (journal only; PM2 is not read). Null when there is none. */
function interruptedUpdateFailure(stateDir: string): UpdateFailure | null {
  const interrupted = pending(stateDir);
  if (!interrupted) return null;
  return new UpdateFailure(
    legacyHopRollbackRefusal(stateDir, interrupted) ??
      `${UPDATE_INTERRUPTED}: uma atualização anterior para o Ravi ${interrupted.candidate.pin.version} foi interrompida ` +
        "e não terminou. Este comando não mudou nada. Veja o que a volta faz (onde ficam as escritas da versão nova) " +
        "com `ravi update --rollback`, e volte com `ravi update --rollback --execute`; depois atualize de novo.",
    UPDATE_INTERRUPTED,
    1,
  );
}

function readDaemonTreePosition(
  options: RaviUpdateOptions,
  deps: UpdateExecutionDeps,
  env: NodeJS.ProcessEnv,
): DaemonTreePosition {
  if (env[UPDATE_HANDOFF_ENV] === "1" || env[UPDATE_HANDOFF_WORKER_ENV] === "1") {
    return { inside: false, daemonCwd: null };
  }
  assertUpdateSelectors(options);
  try {
    if (deps.insideDaemonTree) return { inside: deps.insideDaemonTree(), daemonCwd: deps.daemonCwd ?? null };
    return locateInDaemonProcessTree();
  } catch (cause) {
    throw new UpdateFailure(
      "Could not read PM2 runtime status or the process ancestry, so Ravi cannot tell whether this update runs " +
        "inside the daemon's process tree. Nothing ran. Check `pm2 jlist` and retry.",
      "UPDATE_FAILED",
      1,
      { cause },
    );
  }
}

/**
 * `ravi update --rollback`: back to the release before the last update, with its state as of that update's snapshot,
 * through the update's own rollback (`update-rollback.ts`). A preview unless `--execute`; only from a terminal,
 * because it stops the daemon; one update at a time (`<state>/updates/update.lock`).
 */
async function runOperatorRollback(
  options: RaviUpdateOptions,
  deps: UpdateExecutionDeps,
  env: NodeJS.ProcessEnv,
  position: DaemonTreePosition,
): Promise<RaviUpdateRollbackResult> {
  assertUpdateSelectors(options);
  if (position.inside) {
    throw new UpdateFailure(
      "ravi update --rollback stops the daemon, so it runs only from a terminal, outside the daemon's process " +
        "tree. Nothing was stopped.",
      UPDATE_ROLLBACK_UNAVAILABLE,
      1,
    );
  }
  // One absolute directory for the plan, the restore, the lock and the previous release's CLI: a relative value
  // would otherwise mean the operator's cwd here and the package directory once that CLI starts.
  const stateDir = resolve(getRaviStateDir(env));
  const rollbackEnv = { ...env, RAVI_STATE_DIR: stateDir };
  // N14: a first hop from a legacy install (interrupted, or committed and to be undone) is only R's to return.
  const legacyTx = recoverable(stateDir);
  const legacyRefusal = legacyTx ? legacyHopRollbackRefusal(stateDir, legacyTx) : null;
  if (legacyRefusal) throw new UpdateFailure(legacyRefusal, UPDATE_INTERRUPTED, 1);
  // A running supervisor (an update, or a rollback whose command was cut) owns the processes, and its result says
  // what happened: only without one does an empty PM2 next to an unused snapshot mean a cut rollback.
  if (updateSupervisorRunning(stateDir)) {
    const updates = join(stateDir, "updates");
    throw new UpdateFailure(
      `${UPDATE_IN_PROGRESS}: an update supervisor is running (it holds ${join(updates, "update.lock")}): an update ` +
        `or a rollback is still under way. Wait for its outcome in ${join(updates, "supervisor-result.json")}; ` +
        `${join(updates, "supervisor.log")} shows its steps. This run stopped nothing.`,
      UPDATE_IN_PROGRESS,
      1,
    );
  }
  const getProcesses = deps.rollbackRuntime?.getProcesses ?? readManagedProcesses;
  const ownRoot =
    deps.rollbackRuntime?.ownPackageRoot !== undefined
      ? deps.rollbackRuntime.ownPackageRoot
      : findRaviPackageRoot(process.argv[1] ?? "");
  const installMethod = ownRoot ? globalInstallMethodOf(ownRoot) : null;
  const processes = getProcesses();
  if (recoverable(stateDir)) {
    const store = new ReleaseStore(stateDir);
    const { tx, old, candidate, snapshot } = recoveryPlan(store, processes, rollbackEnv);
    const id = releaseId(stateDir, ownRoot);
    check(id && (id === tx.pair.from || id === tx.pair.to), "use a retained release for recovery");
    const cli = verifiedCli(store, id, process.argv[1], getRuntimeBootObservation());
    if (!options.execute) {
      contractDryRun(
        "ravi update",
        {
          action: "recover-local",
          phase: tx.phase,
          previous: old.pin,
          candidate: candidate.pin,
          snapshotId: snapshot?.id ?? null,
          snapshotAt: snapshot?.createdAt ?? null,
          candidateDir: snapshot ? join(updateSnapshotsDir(stateDir), snapshot.id, "candidate") : null,
          otherVolumes: snapshot
            ? [...new Set(snapshot.stores.map((path) => join(dirname(path), ".ravi-update-candidate-" + snapshot.id)))]
            : [],
          discarded: snapshot
            ? "Writes since the snapshot move to candidateDir or next to each store on other volumes."
            : "No further database restore.",
        },
        { asJson: options.json },
      );
    }
    check(options.execute, "recovery requires explicit execution");
    const expected = recoveryId(tx);
    const supervisor = await (deps.rollbackRuntime?.supervise ?? runManagedRuntimeRebindSupervisor)(
      { cwd: cli.cwd, version: cli.version, bundlePath: cli.bundlePath },
      processes,
      stateDir,
      { recoveryId: expected, env: rollbackEnv },
    );
    const recorded = supervisor.result;
    if (
      !supervisor.converged ||
      recorded?.recoveryId !== expected ||
      recorded.outcome !== "rolled-back" ||
      currentId(stateDir) !== old.pin.sha256
    )
      throw new UpdateFailure(
        "Offline recovery unconfirmed. Inspect the journal and supervisor-result.json.",
        "UPDATE_ROLLBACK_FAILED",
      );
    const result: RaviUpdateRollbackResult = {
      success: true,
      mode: "rollback",
      package: PACKAGE_NAME,
      from: candidate.version,
      to: old.version,
      snapshotAt: snapshot?.createdAt ?? null,
      restoredAt: recorded.restoredAt,
      candidateDir: recorded.candidateDir,
      message: recorded.message,
    };
    console.log(options.json ? JSON.stringify(result) : result.message);
    return result;
  }
  check(!currentId(stateDir), "no retained managed GitHub rollback receipt");
  let rollback: OperatorRollbackPlan;
  try {
    rollback = planOperatorRollback({
      stateDir,
      processes,
      installMethod,
      keepCommands: options.execute === true,
      legacyServices: deps.rollbackRuntime?.legacyServices,
    });
  } catch (cause) {
    if (cause instanceof UpdateNpmUnsupportedError)
      throw new UpdateFailure(cause.message, UPDATE_NPM_UNSUPPORTED, 1, { cause });
    if (cause instanceof UpdateRollbackUnavailableError)
      throw new UpdateFailure(cause.message, UPDATE_ROLLBACK_UNAVAILABLE, 1, { cause });
    // The refusal's own code reaches the contract (an unconverted error would come out as UNHANDLED_ERROR).
    if (cause instanceof UpdateLegacyServiceError)
      throw new UpdateFailure(cause.message, UPDATE_LEGACY_SERVICE, 1, { cause });
    throw cause;
  }
  const { manifest, plan } = rollback;
  // The rollback runs in the supervisor of the daemon's own install. A release from before `ravi update --rollback`
  // there would not know the request (it refuses it, schema 2, and stops nothing), so only this command's own
  // release runs it, and a preview from another install says so first.
  const target = resolveManagedRuntimeTargetFromPackageRoot(plan.packageRoot);
  if (!target)
    throw new UpdateFailure(
      `The bundle of the running Ravi in ${plan.packageRoot} could not be resolved. This run stopped nothing.`,
      UPDATE_ROLLBACK_UNAVAILABLE,
      1,
    );
  const ownRelease = readRaviVersion(ownRoot);
  if (ownRelease !== target.version || (plan.method === "github" && ownRoot !== plan.packageRoot))
    throw new UpdateFailure(
      `${UPDATE_ROLLBACK_UNAVAILABLE}: the daemon runs from ${plan.packageRoot}, which holds Ravi ${target.version}, ` +
        `and this ravi is ${ownRelease ? `Ravi ${ownRelease} from ${ownRoot}` : "not an installed Ravi"}. The ` +
        "rollback runs in the daemon's install: run `ravi update --rollback` with the ravi installed there. This run " +
        "stopped nothing.",
      UPDATE_ROLLBACK_UNAVAILABLE,
      1,
    );
  const candidateDir = join(updateSnapshotsDir(stateDir), manifest.id, "candidate");
  if (!options.execute) {
    contractDryRun(
      "ravi update",
      {
        action: "rollback",
        from: rollback.runningRelease,
        to: plan.previousRelease,
        snapshotId: manifest.id,
        snapshotAt: manifest.createdAt,
        discarded:
          `What Ravi ${manifest.targetRelease} wrote since ${manifest.createdAt} leaves the live state; its files ` +
          `are kept in ${candidateDir}.`,
        install: { source: "local", manifest: plan.distribution?.from },
        processes: rollback.previousProcesses
          .filter((process) => process.status === "online")
          .map((process) => process.name),
      },
      { asJson: options.json },
    );
  }
  // The stop, restore, reinstall and start run in the update supervisor: a detached process that holds the update
  // lock and outlives this command, so a closed terminal or a Ctrl-C does not leave the host half rolled back.
  const supervisor = await (deps.rollbackRuntime?.supervise ?? runManagedRuntimeRebindSupervisor)(
    target,
    processes,
    stateDir,
    { rollback: { snapshotId: manifest.id }, env: rollbackEnv },
  );
  if (supervisor.refusal) {
    throw new UpdateFailure(supervisor.refusal.message, supervisorRefusalCode(supervisor.refusal.code), 1);
  }
  const recorded = supervisor.result;
  if (!supervisor.converged || recorded?.outcome !== "rolled-back") {
    throw new UpdateFailure(
      recorded?.outcome === "rollback-failed"
        ? `${recorded.message}${nextSteps(recorded.commands, updateSupervisorResultPath(stateDir))}`
        : "The rollback supervisor gave no result in time; it may still be running, and it goes on without this " +
            `command. Read ${join(stateDir, "updates", "supervisor-result.json")} and \`ravi daemon status\` ` +
            `before acting${supervisor.logPath ? `; its output is in ${supervisor.logPath}` : ""}.`,
      "UPDATE_ROLLBACK_FAILED",
      1,
    );
  }
  const result: RaviUpdateRollbackResult = {
    success: true,
    mode: "rollback",
    package: PACKAGE_NAME,
    from: rollback.runningRelease,
    to: plan.previousRelease,
    snapshotAt: manifest.createdAt,
    restoredAt: recorded.restoredAt,
    candidateDir: recorded.candidateDir,
    message: recorded.message,
  };
  if (options.json) console.log(JSON.stringify(result));
  else console.log(result.message);
  return result;
}

export async function runUpdate(
  options: RaviUpdateOptions = {},
  deps: UpdateExecutionDeps = {},
): Promise<RaviUpdateResult | RaviUpdateHandoff | RaviUpdateRollbackResult> {
  const reporter = createReporter(options.json === true);
  const env = deps.env ?? process.env;
  let position: DaemonTreePosition = { inside: false, daemonCwd: null };
  const stateDir = resolve(getRaviStateDir(env));
  try {
    // B27: the LOCAL diagnosis of an interrupted update comes before PM2 is read, at both entries. An update
    // refuses here; the first hop is R's in both; a managed rollback still needs PM2 below.
    assertUpdateSelectors(options);
    if (!options.rollback) {
      const interrupted = interruptedUpdateFailure(stateDir);
      if (interrupted) throw interrupted;
    } else {
      const tx = recoverable(stateDir);
      const legacy = tx ? legacyHopRollbackRefusal(stateDir, tx) : null;
      if (legacy) throw new UpdateFailure(legacy, UPDATE_INTERRUPTED, 1);
    }
    try {
      position = readDaemonTreePosition(options, deps, env);
    } catch (error) {
      const tx = options.rollback ? pending(stateDir) : null;
      if (!tx) throw error;
      throw new UpdateFailure(
        `${UPDATE_INTERRUPTED}: há uma atualização interrompida (para o Ravi ${tx.candidate.pin.version}), mas não consegui ` +
          "ler o PM2 para saber se este comando roda dentro do daemon. Nada foi mudado. Restabeleça a leitura do PM2 " +
          "(`pm2 ping`, depois confira `pm2 jlist`) e então rode `ravi update --rollback` (prévia) e " +
          "`ravi update --rollback --execute`.",
        UPDATE_INTERRUPTED,
        1,
        { cause: error },
      );
    }
  } catch (error) {
    failUpdate(options, error);
  }
  if (options.rollback) {
    try {
      return await runOperatorRollback(options, deps, env, position);
    } catch (error) {
      failUpdate(options, error);
    }
  }
  const execution = decideUpdateExecution({
    handoffEnv: env[UPDATE_HANDOFF_ENV],
    workerEnv: env[UPDATE_HANDOFF_WORKER_ENV],
    insideDaemonTree: position.inside,
  });
  // The detached child only starts the worker; its own outcome is not the run's.
  if (execution === "reparent") return await reparentUpdate(deps);
  const run: { runId?: string; worker: boolean } = execution === "inline" ? takeUpdateRun(env) : { worker: false };
  try {
    if (execution === "handoff") {
      const handoff = await handOffUpdate(options, deps, position.daemonCwd);
      if (reporter.json) console.log(JSON.stringify(handoff));
      else reporter.ok(`${handoff.message} Log: ${handoff.logPath}`);
      return handoff;
    }
    if (run.worker && !(await (deps.waitUntilDetached ?? waitUntilOutsideDaemonProcessTree)())) {
      fail(
        "The update worker is still inside the daemon's process tree, so nothing was installed or stopped. " +
          "Run ravi update from a terminal.",
        "UPDATE_DETACH_FAILED",
      );
    }
    const result = await performUpdate(options, reporter);
    recordRunOutcome(env, run.runId, { status: "succeeded", result });
    if (reporter.json) console.log(JSON.stringify(result));
    return result;
  } catch (error) {
    recordRunOutcome(env, run.runId, {
      status: "failed",
      code: error instanceof UpdateFailure ? error.code : "UPDATE_FAILED",
      // result.json is read by whoever started the run: the message goes through the same redaction as the CLI's.
      message: errorDiagnostic(error, { operation: "ravi update" }).cause,
    });
    failUpdate(options, error);
  }
}
