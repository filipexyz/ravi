import {
  assertRuntimeMaintenanceInactive,
  processExitState,
  runtimeReplacementReadiness,
} from "./runtime-maintenance.js";
import { spawn } from "node:child_process";
import { which } from "bun";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isInsideDaemonProcessTree } from "./cli/daemon-process-tree.js";
import { MANAGED_RUNTIME_READY_TIMEOUT_MS } from "./db/state-boundary.js";
import {
  compareRaviVersions,
  readPreparedStateRelease,
  requiredFenceAdoptionWaypoint,
  UPDATE_WAYPOINT_REQUIRED,
  UpdateWaypointRequiredError,
} from "./update-preflight.js";
import { hopThroughWaypoint, type WaypointHopDependencies, type WaypointHopOutcome } from "./update-waypoint.js";
import { setTimeout as delay } from "node:timers/promises";
import { buildRunnerPm2Env } from "./channels/pm2-env.js";
import {
  readChannelsStoppedForUpgrade,
  recordChannelsStoppedForUpgrade,
  settleThreadFenceLeftovers,
} from "./threads/fence-adoption.js";
import { getRaviStateDir } from "./utils/paths.js";
import { redactDiagnosticText } from "./utils/error-diagnostic.js";
import {
  buildManagedRuntimeIdentity,
  managedRuntimeMatchesTarget,
  managedRuntimeBundlePath,
  normalizeRuntimePath,
  resolveManagedRuntimeTargetFromPackageRoot,
  type ManagedRuntimeProcessSnapshot,
  type ManagedRuntimeTarget,
} from "./managed-runtime.js";
import { buildChannelsPm2Env, buildChannelsPm2StartArgs, buildDaemonPm2StartArgs } from "./daemon-stdin.js";
import { readDaemonSchemaPhase } from "./db/daemon-schema-owner.js";
import { acquireSchemaFileLock, SchemaLockBusyError } from "./db/schema-lock.js";
import { observeStableManagedRuntime } from "./runtime-stability.js";
import { performSupervisedDaemonRestart, type ManagedDaemonProcess } from "./cli/daemon-restart-supervision.js";
import {
  buildPm2Env,
  CHANNELS_PM2_PROCESS_NAME,
  getPm2Processes,
  PM2_PROCESS_NAME,
  type Pm2Process,
  runVerifiedPm2Action,
  stableWorkingDirectory,
} from "./pm2.js";
import {
  acquireStateStoreOwnership,
  planUpdateSnapshot,
  takeUpdateSnapshot,
  UPDATE_SNAPSHOT_SPACE,
  updateSnapshotsDir,
  updateStorePaths,
  type UpdateSnapshotManifest,
  type UpdateSnapshotPlan,
} from "./update-snapshot.js";
import {
  type ManagedProcessIdentity,
  managedProcessIdentity,
  readUpdateSupervisorResult,
  recordUpdateSupervisorResult,
  type UpdateRecovery,
  globalInstallMethodOf,
  isRaviRelease,
  type GlobalInstallMethod,
  type ReleaseAvailability,
  releaseInRegistry,
  resolveUnreceiptedRollbackPlan,
  UPDATE_PREVIOUS_RELEASE_UNAVAILABLE,
  UpdatePreviousReleaseUnavailableError,
  legacyServiceFiles,
  readHaltedUpdate,
  recordHaltedUpdate,
  recoveryRunbookPath,
  resolveHaltedUpdate,
  resolveUpdateRollbackPlan,
  UPDATE_LEGACY_SERVICE,
  UpdateLegacyServiceError,
  superviseOperatorRollback,
  UPDATE_ROLLBACK_UNAVAILABLE,
  type OperatorRollbackSupervisorDependencies,
  type UpdateRollbackPlan,
  type UpdateSupervisorResult,
} from "./update-rollback.js";

export { observeStableManagedRuntime } from "./runtime-stability.js";

export const MANAGED_RUNTIME_REBIND_ENV = "RAVI_INTERNAL_UPDATE_RUNTIME_REBIND";
/**
 * How long the CLI that started the supervisor waits for it, in ms. A CLI that
 * predates the stability window sets nothing, and its wait is short: 30 s up to
 * 3.261113.2, 90 s from 3.261113.3. Such a CLI gets no
 * window (`supervisorStabilityPlan`).
 */
export const MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV = "RAVI_UPDATE_SUPERVISOR_BUDGET_MS";
/** Kept after the window for the supervisor to exit and the CLI to verify. */
export const SUPERVISOR_EXIT_MARGIN_MS = 10_000;
/** How long the replaced runtime must stay unchanged before the update claims success. */
export const MANAGED_RUNTIME_STABILITY_WINDOW_ENV = "RAVI_UPDATE_STABILITY_WINDOW_MS";
export const DEFAULT_STABILITY_WINDOW_MS = 30_000;
/**
 * How long the CLI waits for the supervisor: the rebind, the stability window
 * and, when the target does not converge, the automatic rollback (which
 * reinstalls a release). CLIs before the window declare no wait and give up
 * after 30 s (up to 3.261113.2) or 90 s (3.261113.3 on); they get no window,
 * and the supervisor records its result for them.
 *
 * A fixed 15 minutes, as the update spec says, not a sum: the reinstall has no
 * timeout of its own, so any share left for it would be calibrated, not
 * measured. What it must always cover is asserted from the phases that do have
 * limits (`state-boundary.test.ts`), so a longer state-guard bound fails there
 * instead of eating the reinstall's share.
 */
export const MANAGED_RUNTIME_REBIND_TIMEOUT_MS = 900_000;
/** How long the rebind waits for the channels runner after the daemon: the ready window, as every supervisor. */
export const MANAGED_RUNTIME_CHANNELS_WAIT_MS = MANAGED_RUNTIME_READY_TIMEOUT_MS;
const MAX_STABILITY_WINDOW_MS = 300_000;

type RunResult = {
  success: boolean;
  output: string;
};

type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stream?: boolean;
};

export type ManagedRuntimeRebindStep =
  | {
      action: "delete";
      processName: typeof PM2_PROCESS_NAME | typeof CHANNELS_PM2_PROCESS_NAME;
      args: string[];
    }
  | {
      action: "start";
      processName: typeof PM2_PROCESS_NAME | typeof CHANNELS_PM2_PROCESS_NAME;
      args: string[];
      cwd: string;
    }
  | { action: "save"; args: string[] };

type ManagedRuntimeRebindRequest = {
  /**
   * 1: a rebind on the target (an update). 2: a rollback, and only a rollback: a supervisor from before
   * `ravi update --rollback` accepts schema 1 alone, so it refuses a rollback instead of reading it as a rebind.
   */
  schemaVersion: 1 | 2;
  target: ManagedRuntimeTarget;
  previousProcesses: ManagedRuntimeProcessSnapshot[];
  /** `ravi update --running-release`: the release the running daemon was started with, when it wrote no boot record. */
  declaredRunningRelease?: string;
  /** `ravi update --rollback --execute`: the supervisor rolls back to the snapshot the preview named, no rebind. */
  rollback?: { snapshotId: string };
};

type ManagedRuntimeRebindDependencies = {
  stateDir?: string;
  run?: (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
  getProcesses?: () => Pm2Process[];
  runnerEnv?: () => Record<string, string>;
  bunPath?: string;
  schemaPhase?: (process: ManagedDaemonProcess) => "waiting" | "owned" | "ready" | null;
  pidAlive?: (pid: number) => boolean;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  readyTimeoutMs?: number;
  /** `adopt-on-start`: pre-fence database; every legacy writer stops before the daemon starts. */
  assertPrepared?: () => Promise<"ready" | "adopt-on-start"> | "ready" | "adopt-on-start";
  /** Release that last prepared the state (its readiness markers); null when it predates them. */
  preparedStateRelease?: () => string | null;
  /** Overrides `RAVI_UPDATE_STABILITY_WINDOW_MS` (default 30 s). */
  stabilityWindowMs?: number;
  /** The window ends by this time (`now()` clock): the CLI waiting for the supervisor stops soon after. */
  stabilityDeadlineMs?: number;
  /** Whether this update can roll back (`resolveUpdateRollbackPlan`); null keeps it without a snapshot. */
  rollbackPlan?: (input: {
    target: ManagedRuntimeTarget;
    processes: Pm2Process[];
    stateDir: string;
  }) => UpdateRollbackPlan | null;
  planSnapshot?: (input: {
    stateDir: string;
    stores: string[];
    keep?: string | readonly string[] | null;
  }) => UpdateSnapshotPlan;
  takeSnapshot?: typeof takeUpdateSnapshot;
  acquireOwnership?: (stateDir: string, stores: string[], timeoutMs: number) => { release(): void };
  /**
   * The window the waypoint must hold before it counts. Defaults to the configured window
   * (`RAVI_UPDATE_STABILITY_WINDOW_MS`, 30 s).
   */
  rollbackStabilityWindowMs?: number;
  /** The waypoint hop (`update-waypoint.ts`; tests). */
  hopThroughWaypoint?: (dependencies: WaypointHopDependencies) => Promise<WaypointHopOutcome>;
  /** Set on the update that follows a waypoint: a second waypoint means the first did not prepare the state. */
  afterWaypoint?: boolean;
  /** The release the operator says the running daemon was started with (`ravi update --running-release`). */
  declaredRunningRelease?: string | null;
  /** `resolveUnreceiptedRollbackPlan` (tests). */
  unreceiptedRollbackPlan?: typeof resolveUnreceiptedRollbackPlan;
  /** Whether the release a rollback would install again is in the registry (`releaseInRegistry`; tests). */
  releaseAvailable?: (release: string, method: GlobalInstallMethod) => Promise<ReleaseAvailability>;
  storePaths?: (stateDir: string) => string[];
  /** Set on the update that follows a waypoint: what the first pass noted, recorded with this pass's result. */
  carriedWarnings?: string[];
  /**
   * Set on the update that follows a waypoint: the snapshot taken before the waypoint, of the state of the release
   * that wrote it. Kept when this pass takes its own, so the way back to that release survives until the next update.
   */
  keptSnapshot?: UpdateSnapshotManifest;
  /**
   * Set on the update that follows a waypoint: the way back to the release that ran before the update began. A
   * failure of that pass rolls back there, never to the waypoint: the waypoint was a step of this update, not a
   * release the host ran, and its own state is one the update produced.
   */
  originalRollback?: OriginalRollback;
  /** The pre-PM2 service files present (`legacyServiceFiles`; tests). */
  legacyServices?: () => string[];
  /** The release the channel runner's boot record names (`channelRunnerBootRelease`; tests). */
  runnerBootRelease?: typeof channelRunnerBootRelease;
};

/** The release, snapshot and processes from before an update that took a waypoint. */
export type OriginalRollback = {
  plan: UpdateRollbackPlan;
  manifest: UpdateSnapshotManifest;
  previousProcesses: ManagedRuntimeProcessSnapshot[];
  /** The waypoint the second pass starts from: its daemon's boot record must name it. */
  waypoint: string;
  /** For the recovery record: when the update began, the release that had prepared the state then, the processes
   * measured before the first stop and what the first pass removed. */
  startedAt: number;
  preparedRelease: string | null;
  inventory: Pm2Process[];
  removed: string[];
};

/** After a waypoint, PM2 no longer runs the waypoint's processes when the update to the target is about to stop them. */
export class WaypointHandoffChangedError extends Error {
  constructor(
    waypoint: string,
    running: string | null,
    processes: Pm2Process[],
    member: "daemon" | "channel runner" = "daemon",
  ) {
    super(
      `the ${member}'s boot record names ${running ? `Ravi ${running}` : "no release this update can verify"}, not ` +
        `the waypoint Ravi ${waypoint}; PM2 lists ${describeManagedListing(processes)}`,
    );
    this.name = "WaypointHandoffChangedError";
  }
}

/** The Ravi entries PM2 lists, for a result: name, pm_id, pid and status of each. */
function describeManagedListing(processes: Pm2Process[]): string {
  const listed = processes
    .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
    .map((process) => `${process.name} pm_id ${process.pm_id} pid ${process.pid} ${process.status}`)
    .join(", ");
  return listed || "no Ravi process";
}

/** The release the channel runner's boot record names, when PM2 lists exactly one runner online with a verified one. */
function channelRunnerBootRelease(input: {
  target: ManagedRuntimeTarget;
  processes: Pm2Process[];
  stateDir: string;
}): string | null {
  if (input.processes.filter((process) => process.name === CHANNELS_PM2_PROCESS_NAME).length !== 1) return null;
  const channels = buildManagedRuntimeIdentity(input.processes, input.target.bundlePath, -1, {
    stateDir: input.stateDir,
  }).channels;
  return channels.online && channels.identityVerified ? channels.runningVersion : null;
}

/** Records a supervisor result; a record that cannot be written is said on stderr, never thrown. */
function recordUpdateSupervisorResultSafely(
  stateDir: string,
  result: Parameters<typeof recordUpdateSupervisorResult>[1],
): void {
  console.error(`ravi update: ${result.message}`);
  try {
    recordUpdateSupervisorResult(stateDir, result);
  } catch (cause) {
    console.error(`ravi update: could not record the supervisor result: ${(cause as Error).message}`);
  }
}

/** The stability window from `RAVI_UPDATE_STABILITY_WINDOW_MS` (at most 300 s), or 30 s. */
export function configuredStabilityWindowMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[MANAGED_RUNTIME_STABILITY_WINDOW_ENV]?.trim();
  if (raw && /^\d+$/.test(raw)) return Math.min(Number(raw), MAX_STABILITY_WINDOW_MS);
  return DEFAULT_STABILITY_WINDOW_MS;
}

function resolveStabilityWindowMs(dependencies: ManagedRuntimeRebindDependencies): number {
  if (dependencies.stabilityWindowMs !== undefined) return Math.max(0, dependencies.stabilityWindowMs);
  return configuredStabilityWindowMs();
}

/** The configured window, shortened to end by the deadline. */
export function boundedStabilityWindowMs(input: { windowMs: number; deadlineMs?: number; now: number }): number {
  if (input.deadlineMs === undefined) return input.windowMs;
  return Math.max(0, Math.min(input.windowMs, input.deadlineMs - input.now));
}

export type SupervisorStabilityPlan = Pick<
  ManagedRuntimeRebindDependencies,
  "stabilityWindowMs" | "stabilityDeadlineMs"
>;

/**
 * The stability window a supervisor may run, from the wait the CLI that started it declared
 * (`RAVI_UPDATE_SUPERVISOR_BUDGET_MS`). A declared wait gets the window, ending `SUPERVISOR_EXIT_MARGIN_MS` before
 * that wait runs out. No declaration means a CLI that predates the window, whose wait can be as short as 30 s
 * (up to 3.261113.2): it gets no window, so the supervisor answers as before this change and a
 * converged update is never reported as a failure.
 */
export function supervisorStabilityPlan(
  declaredBudget: string | undefined,
  startedAt: number,
): SupervisorStabilityPlan {
  const value = declaredBudget?.trim();
  if (!value || !/^\d+$/.test(value)) return { stabilityWindowMs: 0 };
  const budgetMs = Math.min(Number(value), MANAGED_RUNTIME_REBIND_TIMEOUT_MS * 5);
  return { stabilityDeadlineMs: startedAt + budgetMs - SUPERVISOR_EXIT_MARGIN_MS };
}

/** Runs a command and collects its output; the rollback and `ravi update --rollback` use it too. */
export function runManagedRuntimeCommand(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return runCommand(command, args, options);
}

function runCommand(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      const executable = which(command, { PATH: process.env.PATH });
      if (!executable) throw new Error(`${command} executable is unavailable in the caller PATH`);
      child = spawn(executable, args, {
        cwd: options.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...(options.env ?? process.env), FORCE_COLOR: options.stream === false ? "0" : "1" },
      });
    } catch (error) {
      resolve({ success: false, output: error instanceof Error ? error.message : String(error) });
      return;
    }

    const output: string[] = [];
    child.stdout?.on("data", (data) => output.push(data.toString()));
    child.stderr?.on("data", (data) => output.push(data.toString()));
    child.once("close", (code) => resolve({ success: code === 0, output: output.join("") }));
    child.once("error", (error) => resolve({ success: false, output: error.message }));
  });
}

export function managedRuntimeSnapshot(processes: Pm2Process[]): ManagedRuntimeProcessSnapshot[] {
  return processes
    .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
    .map(({ name, status, pid, createdAt }) => ({ name, status, pid, createdAt: createdAt ?? null }));
}

export function buildManagedRuntimeRebindPlan(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  target: ManagedRuntimeTarget,
  bunPath = process.execPath,
  processes: Pm2Process[] = [],
): ManagedRuntimeRebindStep[] {
  const daemon = previousProcesses.find((process) => process.name === PM2_PROCESS_NAME);
  const channels = previousProcesses.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  const plan: ManagedRuntimeRebindStep[] = [];

  // Stop intake before replacing the daemon so both processes always use one bundle.
  if (channels) {
    plan.push({
      action: "delete",
      processName: CHANNELS_PM2_PROCESS_NAME,
      args: ["delete", CHANNELS_PM2_PROCESS_NAME],
    });
  }
  if (daemon) {
    plan.push({ action: "delete", processName: PM2_PROCESS_NAME, args: ["delete", PM2_PROCESS_NAME] });
  }
  if (daemon?.status === "online") {
    plan.push({
      action: "start",
      processName: PM2_PROCESS_NAME,
      args: buildDaemonPm2StartArgs({ bundlePath: target.bundlePath }),
      cwd: target.cwd,
    });
  }
  if (channels?.status === "online") {
    plan.push({
      action: "start",
      processName: CHANNELS_PM2_PROCESS_NAME,
      args: buildChannelsPm2StartArgs({ bundlePath: target.bundlePath, bunPath, processes }),
      cwd: target.cwd,
    });
  }
  if (daemon || channels) plan.push({ action: "save", args: ["save", "--force"] });
  return plan;
}

function encodeManagedRuntimeRebindRequest(request: ManagedRuntimeRebindRequest): string {
  return Buffer.from(JSON.stringify(request), "utf8").toString("base64url");
}

export function decodeManagedRuntimeRebindRequest(encoded: string): ManagedRuntimeRebindRequest {
  if (!encoded || encoded.length > 32_768) throw new Error("Invalid managed runtime rebind request");
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid managed runtime rebind request");
  }
  if (!parsed || typeof parsed !== "object") throw new Error("Invalid managed runtime rebind request");
  const input = parsed as Partial<ManagedRuntimeRebindRequest>;
  if (
    (input.schemaVersion !== 1 && input.schemaVersion !== 2) ||
    !input.target ||
    !Array.isArray(input.previousProcesses)
  ) {
    throw new Error("Invalid managed runtime rebind request");
  }

  const target = resolveManagedRuntimeTargetFromPackageRoot(input.target.cwd);
  if (
    !target ||
    normalizeRuntimePath(target.bundlePath) !== normalizeRuntimePath(input.target.bundlePath) ||
    target.version !== input.target.version
  ) {
    throw new Error("Managed runtime rebind target is not the requested Ravi bundle");
  }

  const seen = new Set<string>();
  const previousProcesses = input.previousProcesses.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("Invalid managed runtime process snapshot");
    if (entry.name !== PM2_PROCESS_NAME && entry.name !== CHANNELS_PM2_PROCESS_NAME) {
      throw new Error("Invalid managed runtime process name");
    }
    if (seen.has(entry.name)) throw new Error("Duplicate managed runtime process snapshot");
    seen.add(entry.name);
    if (
      typeof entry.status !== "string" ||
      typeof entry.pid !== "number" ||
      (entry.createdAt !== null && typeof entry.createdAt !== "number")
    ) {
      throw new Error("Invalid managed runtime process snapshot");
    }
    return { name: entry.name, status: entry.status, pid: entry.pid, createdAt: entry.createdAt };
  });

  const declared = input.declaredRunningRelease;
  if (declared !== undefined && (typeof declared !== "string" || !isRaviRelease(declared))) {
    throw new Error("Invalid managed runtime rebind request");
  }
  const rollback = input.rollback;
  // Schema 2 is a rollback and a rollback is schema 2: read as schema 1, it would be a rebind on the running release.
  if (
    (input.schemaVersion === 2) !== (rollback !== undefined) ||
    (rollback !== undefined &&
      (!rollback ||
        typeof rollback !== "object" ||
        typeof rollback.snapshotId !== "string" ||
        !/^\d{8}T\d{6}Z-[0-9a-f]{6}$/.test(rollback.snapshotId)))
  ) {
    throw new Error("Invalid managed runtime rebind request");
  }
  if (rollback) return { schemaVersion: 2, target, previousProcesses, rollback: { snapshotId: rollback.snapshotId } };
  return { schemaVersion: 1, target, previousProcesses, ...(declared ? { declaredRunningRelease: declared } : {}) };
}

async function waitForManagedRuntimeTarget(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  target: ManagedRuntimeTarget,
  getProcesses: () => Pm2Process[],
  timeoutMs = 10_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (managedRuntimeMatchesTarget(previousProcesses, getProcesses(), target)) return true;
    await delay(250);
  }
  return managedRuntimeMatchesTarget(previousProcesses, getProcesses(), target);
}

/** The ready daemon consumes the intent and starts the runner; this waits for both. */
async function waitForChannelsAfterUpgrade(
  stateDir: string,
  getProcesses: () => Pm2Process[],
  dependencies: ManagedRuntimeRebindDependencies,
): Promise<boolean> {
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.wait ?? ((ms: number) => delay(ms));
  const deadline = now() + (dependencies.readyTimeoutMs ?? MANAGED_RUNTIME_CHANNELS_WAIT_MS);
  for (;;) {
    const online = getProcesses().some(
      (process) => process.name === CHANNELS_PM2_PROCESS_NAME && process.status === "online",
    );
    if (online && !readChannelsStoppedForUpgrade(stateDir)) return true;
    if (now() >= deadline) return false;
    await wait(250);
  }
}

export async function rebindManagedRuntimeProcesses(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  target: ManagedRuntimeTarget,
  dependencies: ManagedRuntimeRebindDependencies = {},
): Promise<boolean> {
  const stateDir = dependencies.stateDir ?? getRaviStateDir();
  // Leftovers of an interrupted upgrade settle here, so the update reaches the daemon entry.
  settleThreadFenceLeftovers(stateDir);
  assertRuntimeMaintenanceInactive(stateDir);
  if (previousProcesses.length === 0) return true;
  const readiness = await (dependencies.assertPrepared ?? runtimeReplacementReadiness)();
  // Before any stop: a pre-fence state the adoption cannot read needs a waypoint. The update takes it by itself
  // when it can roll back to the release that wrote the state (below); otherwise it refuses here, with the
  // running release still serving.
  const preparedRelease =
    readiness === "adopt-on-start"
      ? (dependencies.preparedStateRelease ?? (() => readPreparedStateRelease(stateDir)))()
      : null;
  /** The release that had prepared the state when the update began, for the recovery record. */
  const preparedAtStart = (() => {
    if (readiness === "adopt-on-start") return preparedRelease;
    try {
      return (dependencies.preparedStateRelease ?? (() => readPreparedStateRelease(stateDir)))();
    } catch {
      // no-cause: Unknown is recorded as null; the recovery then asks for a snapshot.
      return null;
    }
  })();
  const waypoint = requiredFenceAdoptionWaypoint({ readiness, preparedRelease });
  const sourceCheckout = existsSync(join(target.cwd, ".git")) ? target.cwd : null;
  const refuseWaypoint = (runningReleaseUnknown: { reason: string; askOperator: boolean } | null = null): never => {
    throw new UpdateWaypointRequiredError(preparedRelease, target.version, sourceCheckout, runningReleaseUnknown);
  };
  // Refused at once, before PM2 is read: a checkout is switched by its operator, only a global install can be rolled
  // back, and a second waypoint means the first did not prepare the state.
  if (waypoint && (sourceCheckout || dependencies.afterWaypoint || !globalInstallMethodOf(target.cwd)))
    refuseWaypoint();
  const run = dependencies.run ?? runCommand;
  const getProcesses = dependencies.getProcesses ?? (() => getPm2Processes({ strict: true }));
  const bunPath = dependencies.bunPath ?? process.execPath;
  const phase = dependencies.schemaPhase ?? readDaemonSchemaPhase;
  const daemon = previousProcesses.find((process) => process.name === PM2_PROCESS_NAME);
  const channels = previousProcesses.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  if (channels?.status === "online" && daemon?.status !== "online") return false;

  const updateStartedAt = (dependencies.now ?? Date.now)();
  // A halted update's snapshot is its way back: no later attempt prunes it until an update converges.
  const haltedSnapshot = readHaltedUpdate(stateDir)?.recovery.snapshotId ?? null;
  const keptSnapshots = [dependencies.keptSnapshot?.id ?? null, haltedSnapshot].filter(
    (id): id is string => typeof id === "string",
  );
  const initial = getProcesses();
  if (changedManagedProcesses(previousProcesses, initial)) return false;

  // Before any stop: whether this update can roll back, and room on the disk for its snapshot.
  let rollbackPlan = (dependencies.rollbackPlan ?? resolveUpdateRollbackPlan)({
    target,
    processes: initial,
    stateDir,
  });
  // Only on the first pass: after the waypoint, the flag has done its part and the waypoint's receipt decides.
  if (dependencies.declaredRunningRelease && rollbackPlan && !dependencies.afterWaypoint)
    console.error(
      `ravi update: --running-release ${dependencies.declaredRunningRelease} is not used: the daemon has a boot ` +
        `record for Ravi ${rollbackPlan.previousRelease}, which decides`,
    );
  // After a waypoint, this pass starts only from the waypoint's own processes: a daemon PM2 started again meanwhile
  // (from the target just installed, say) or one with no verifiable identity has no plan back to the waypoint, and
  // this pass would replace it with no snapshot. Nothing has stopped yet.
  const original = dependencies.originalRollback;
  if (original && rollbackPlan?.previousRelease !== original.waypoint)
    throw new WaypointHandoffChangedError(original.waypoint, rollbackPlan?.previousRelease ?? null, initial);
  // A daemon with no boot receipt, for the waypoint only: PM2's record of it, or the operator's --running-release,
  // each behind its guards. Whatever fails refuses with the reason (fail closed).
  let runningReleaseUnknown: { reason: string; askOperator: boolean } | null = null;
  if (waypoint && !rollbackPlan) {
    const unreceipted = (dependencies.unreceiptedRollbackPlan ?? resolveUnreceiptedRollbackPlan)({
      target,
      processes: initial,
      stateDir,
      declaredRelease: dependencies.declaredRunningRelease ?? null,
    });
    if (unreceipted && "plan" in unreceipted) {
      rollbackPlan = unreceipted.plan;
      console.error(
        `ravi update: the running daemon wrote no boot record; taking its release as Ravi ${rollbackPlan.previousRelease} ` +
          `from ${rollbackPlan.evidence === "declared" ? "--running-release" : "the version PM2 recorded when it launched it"}`,
      );
    } else if (unreceipted) runningReleaseUnknown = unreceipted;
  }
  // The waypoint is taken by the update only with a rollback to the release that wrote this state, and never as a
  // downgrade of that release.
  const hop =
    waypoint && rollbackPlan && compareRaviVersions(rollbackPlan.previousRelease, waypoint) < 0 ? waypoint : null;
  if (waypoint && !hop) refuseWaypoint(runningReleaseUnknown);
  // The waypoint runs its own `ravi daemon start`, which stops and deletes a pre-PM2 service: refused before any stop.
  if (hop) {
    const legacy = (dependencies.legacyServices ?? legacyServiceFiles)();
    if (legacy.length > 0) throw new UpdateLegacyServiceError(legacy, `The waypoint Ravi ${hop}`);
  }
  // The release a rollback would install again must be in the registry before any stop: found out after it (a
  // release that does not exist, a typo in --running-release), the host stays down. `ravi update --rollback` too.
  if (rollbackPlan) {
    const available = await (dependencies.releaseAvailable ?? releaseInRegistry)(
      rollbackPlan.previousRelease,
      rollbackPlan.method,
    );
    if (!available.ok)
      throw new UpdatePreviousReleaseUnavailableError(
        {
          reason: available.reason,
          previousRelease: rollbackPlan.previousRelease,
          targetVersion: target.version,
          declared: rollbackPlan.evidence === "declared",
        },
        { cause: available.cause },
      );
    // The probe can wait 15 s. A daemon PM2 started again meanwhile runs the installed package, the target, and
    // writes the state, which the snapshot would then keep as the previous release's: the same check again. A PM2
    // read that fails once is tried once more before the update gives up (nothing has stopped).
    let afterProbe: Pm2Process[];
    try {
      afterProbe = getProcesses();
    } catch {
      // no-cause: A second failure throws its own error below; one transient failure is not a reason to stop.
      await (dependencies.wait ?? ((ms: number) => delay(ms)))(1_000);
      afterProbe = getProcesses();
    }
    const changed = changedManagedProcesses(previousProcesses, afterProbe);
    if (changed) throw new UpdateRuntimeChangedError(changed, target.version, rollbackPlan.previousRelease);
  }
  const stores = rollbackPlan ? (dependencies.storePaths ?? updateStorePaths)(stateDir) : [];
  const snapshotPlan = rollbackPlan
    ? (dependencies.planSnapshot ?? planUpdateSnapshot)({
        stateDir,
        stores,
        keep: keptSnapshots,
      })
    : null;
  const gone = (pid: number): boolean =>
    dependencies.pidAlive ? !dependencies.pidAlive(pid) : processExitState(pid) === "exited";

  // Prepare launch arguments and runner settings before any PM2 mutation.
  const plan = buildManagedRuntimeRebindPlan(previousProcesses, target, bunPath, initial);
  // The successors keep the PATH of the processes they replace: this supervisor runs with the environment of the
  // shell that ran the update, and a non-interactive one lacks the directories a login shell adds (~/.bun/bin).
  const predecessorPath = (name: string): string | null =>
    initial.find((process) => process.name === name)?.pathEnv ?? null;
  const runtimeEnv = buildPm2Env(
    {
      RAVI_BUNDLE: target.bundlePath,
      RAVI_DAEMON_CWD: target.cwd,
      RAVI_PM2_EXECUTABLE: bunPath,
    },
    { inheritPath: predecessorPath(PM2_PROCESS_NAME) },
  );
  runtimeEnv[MANAGED_RUNTIME_REBIND_ENV] = "";
  runtimeEnv.RAVI_REPO = existsSync(join(target.cwd, ".git")) ? target.cwd : "";
  const runnerEnv = { ...(dependencies.runnerEnv ?? buildRunnerPm2Env)(), ...buildChannelsPm2Env(bunPath) };
  /** PM2's answer to the last command it refused, for the result: `delete 3: connect EACCES`. */
  let lastPm2Refusal: string | null = null;
  const pm2Answer = (output: string): string =>
    // PM2's own tags go before the redaction, which would take them for opaque tokens.
    redactDiagnosticText(output.replace(/\[PM2\](\[[A-Z]+\])?\s*/g, "").trim()).slice(-300);
  const pm2 = async (args: string[], env = runtimeEnv, cwd?: string) => {
    assertRuntimeMaintenanceInactive(stateDir);
    const result = await run("pm2", args, { cwd, env, stream: false });
    if (!result.success) lastPm2Refusal = `${args.slice(0, 2).join(" ")}: ${pm2Answer(result.output) || "no answer"}`;
    return result;
  };
  const execute = async (args: string[], env = runtimeEnv, cwd?: string): Promise<number> =>
    (await pm2(args, env, cwd)).success ? 0 : 1;
  const save = () => execute(["save", "--force"]);
  /**
   * Removes every PM2 entry named `name`, or says why one could not go. With `expected`, an entry that is not one of
   * those (same pm_id and pid: PM2 started it again, or another process took the name) is left alone and named in
   * the reason, before anything is deleted. An entry that is no longer listed after a failed delete (gone between the
   * read and the delete) is gone, as wanted.
   */
  /** What this update's own deletes removed (confirmed), and whether one may have run without confirmation. */
  const removed: string[] = [];
  let removalUnconfirmed = false;
  const removeAll = async (name: string, expected?: Pm2Process[]): Promise<string | null> => {
    let entries: Pm2Process[];
    try {
      entries = getProcesses().filter((entry) => entry.name === name);
    } catch (cause) {
      return `PM2 could not be read (${(cause as Error).message})`;
    }
    if (expected) {
      const stranger = entries.find(
        (entry) => !expected.some((known) => known.pm_id === entry.pm_id && known.pid === entry.pid),
      );
      if (stranger)
        return (
          `PM2 lists ${name} pm_id ${stranger.pm_id} pid ${stranger.pid}, not a process this update checked ` +
          "(PM2 started it again, or another process took the name); it was left alone"
        );
    }
    for (const entry of entries) {
      // Verified: the incarnation measured (or just read), no homonym of its pm_id, nothing else removed with it.
      const measured = expected?.find((known) => known.pm_id === entry.pm_id) ?? entry;
      const outcome = await runVerifiedPm2Action({
        action: "delete",
        expected: measured,
        list: getProcesses,
        run: (args) => pm2(args),
      });
      // A removal that happened counts, also when something else changed with it.
      if (outcome.status === "done") removed.push(`${name} (pm_id ${entry.pm_id})`);
      if (outcome.collateral.length > 0)
        return `PM2 also removed ${outcome.collateral.join(", ")} while removing ${name} (pm_id ${entry.pm_id})`;
      if (outcome.status === "done") continue;
      if (outcome.status === "absent") continue;
      if (outcome.status === "unknown") removalUnconfirmed = true;
      return outcome.reason ?? `PM2 could not remove ${name} (pm_id ${entry.pm_id})`;
    }
    return null;
  };
  const asManaged = (process: Pm2Process): ManagedDaemonProcess => ({
    name: process.name,
    pmId: process.pm_id,
    pid: process.pid,
    status: process.status,
    startedAt: process.startedAt ?? undefined,
  });
  const predecessor = initial.find((process) => process.name === PM2_PROCESS_NAME);
  // A pre-fence database is adopted by the new daemon at its entry, which refuses while a
  // legacy writer runs: no overlap, the predecessors are removed before it starts.
  // An update that can roll back stops both first too: the snapshot needs a moment with no
  // owner, after the predecessor's last write and before the target's first.
  const coordinated =
    !rollbackPlan &&
    readiness === "ready" &&
    predecessor?.status === "online" &&
    phase(asManaged(predecessor)) === "ready";
  let readyDaemon: ManagedDaemonProcess | undefined;
  const daemonStillReady = (processes: Pm2Process[]): boolean => {
    const expected = readyDaemon;
    if (!expected) return daemon?.status !== "online";
    const current = processes.find(
      (process) =>
        process.name === PM2_PROCESS_NAME &&
        process.pm_id === expected.pmId &&
        process.pid === expected.pid &&
        (process.startedAt ?? undefined) === expected.startedAt,
    );
    return Boolean(
      current &&
        current.status === "online" &&
        phase(asManaged(current)) === "ready" &&
        managedRuntimeMatchesTarget([daemon!], processes, target),
    );
  };

  // Legacy owners do not hold the schema lock. They cannot coexist with a new
  // writer, even while PM2 reports both processes online.
  // On a pre-fence database the runner comes back through the ready daemon that adopted,
  // whichever start that is: the intent is written before its registration goes.
  const channelsViaDaemon = readiness === "adopt-on-start" && channels?.status === "online";
  if (channelsViaDaemon) recordChannelsStoppedForUpgrade(stateDir, "update");
  // A stop that fails part way may already have removed the runner: what it stopped is read back, never assumed.
  let stopFailure: { reason: string; stopped: string | null } | null = null;
  if (!coordinated) {
    const reason =
      (await removeAll(CHANNELS_PM2_PROCESS_NAME, initial)) ?? (await removeAll(PM2_PROCESS_NAME, initial));
    if (reason)
      stopFailure = {
        reason,
        // What this update removed, never what PM2 changed by itself; a delete that may have run counts as unknown.
        stopped: removed.length
          ? removed.join(" and ") + (removalUnconfirmed ? " (and maybe more: PM2 could not be read afterwards)" : "")
          : removalUnconfirmed
            ? "an unknown part of them (PM2 could not be read afterwards)"
            : null,
      };
  }

  const warnings: string[] = [...(dependencies.carriedWarnings ?? [])];
  const stoppedPids = initial
    .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
    .map((process) => process.pid);
  // Nothing owns the state and the target has not started: the snapshot is the previous release's state.
  const snapshot =
    rollbackPlan && snapshotPlan && !stopFailure
      ? await snapshotStoppedState({
          stateDir,
          stores,
          plan: snapshotPlan,
          rollbackPlan,
          target,
          pids: stoppedPids,
          gone,
          warnings,
          dependencies,
          keep: keptSnapshots,
        })
      : null;

  /** Why `replace` returned false, for the result an update with no rollback records. */
  let replaceFailure: string | null = null;
  /** What PM2 listed right before the coordinated restart's own start, and the one entry that start registered. */
  let listedBeforeStart: Pm2Process[] | null = null;
  let startedByUpdate: Pm2Process | null = null;
  const replaceFailed = (reason: string): false => {
    replaceFailure ??= reason;
    return false;
  };
  const replace = async (): Promise<boolean> => {
    const daemonStart = plan.find((step) => step.action === "start" && step.processName === PM2_PROCESS_NAME);
    if (daemonStart) {
      const result = await performSupervisedDaemonRestart({
        list: () =>
          getProcesses()
            .filter((process) => process.name === PM2_PROCESS_NAME)
            .map(asManaged),
        start: async ({ force }) => {
          // What PM2 listed right before this start: an entry not in it arrived after, and may be this start's.
          try {
            listedBeforeStart = getProcesses();
          } catch (cause) {
            replaceFailed(`PM2 could not be read before starting the daemon (${(cause as Error).message})`);
            return 1;
          }
          const args = [...daemonStart.args];
          if (force) args.splice(args.indexOf("--"), 0, "--force");
          const status = await execute(args, runtimeEnv, target.cwd);
          // The one entry this start registered, read right after it: its identity (pm_id, pid, start) is what any
          // later removal of a non-measured entry must match. None, or more than one, is an ambiguity.
          try {
            const arrived = getProcesses().filter(
              (process) =>
                process.name === PM2_PROCESS_NAME &&
                !listedBeforeStart!.some((before) => before.pm_id === process.pm_id),
            );
            startedByUpdate = arrived.length === 1 ? arrived[0]! : null;
          } catch {
            // no-cause: Unread after the start, nothing this start registered can be told apart: none is removed.
            startedByUpdate = null;
          }
          return status;
        },
        freezeOnAmbiguity: true,
        // Every delete is verified (`runVerifiedPm2Action`): a predecessor only as the incarnation this update measured,
        // anything else only as the one entry this restart's own start registered (same pm_id, pid and start).
        // Whatever else is listed stays, and the restart stops there.
        deletePmId: async (pmId) => {
          let measured = initial.find((process) => process.pm_id === pmId);
          if (!measured) {
            if (!startedByUpdate || startedByUpdate.pm_id !== pmId) {
              replaceFailed(
                `PM2 lists pm_id ${pmId}, which neither this update measured nor its own start registered; it was ` +
                  "left alone",
              );
              return 1;
            }
            measured = startedByUpdate;
          }
          const outcome = await runVerifiedPm2Action({
            action: "delete",
            expected: measured,
            list: getProcesses,
            run: (args) => pm2(args),
          });
          if (outcome.collateral.length > 0) {
            replaceFailed(`PM2 also removed ${outcome.collateral.join(", ")} while removing pm_id ${pmId}`);
            return 1;
          }
          if (outcome.status === "done") {
            removed.push(`${measured.name} (pm_id ${pmId})`);
            return 0;
          }
          if (outcome.status === "absent") return 0;
          if (outcome.status === "unknown") removalUnconfirmed = true;
          replaceFailed(outcome.reason ?? `PM2 could not remove pm_id ${pmId}`);
          return 1;
        },
        save,
        beforePredecessorStop: async () => {
          const reason = await removeAll(CHANNELS_PM2_PROCESS_NAME, initial);
          if (reason) replaceFailed(reason);
          return reason ? 1 : 0;
        },
        pidAlive:
          dependencies.pidAlive ??
          ((pid) => {
            try {
              process.kill(pid, 0);
              return true;
            } catch {
              // no-cause: A failed liveness probe cannot prove a supervised successor, so preserve the predecessor.
              return false;
            }
          }),
        schemaPhase: (candidate) => {
          const current = getProcesses().find(
            (process) => process.pm_id === candidate.pmId && process.pid === candidate.pid,
          );
          if (
            !current ||
            normalizeRuntimePath(managedRuntimeBundlePath(current)) !== normalizeRuntimePath(target.bundlePath)
          )
            return null;
          return phase(candidate);
        },
        now: dependencies.now,
        wait: dependencies.wait,
        readyTimeoutMs: dependencies.readyTimeoutMs,
      });
      if (!result.ok || !result.readySuccessor) {
        const cause = replaceFailure ?? (lastPm2Refusal ? `PM2 answered ${lastPm2Refusal}` : null);
        replaceFailure = `${result.ok ? "the new daemon did not get ready" : result.message}${cause ? ` (${cause})` : ""}`;
        return false;
      }
      readyDaemon = result.readySuccessor;
      if (!daemonStillReady(getProcesses())) return replaceFailed("the new daemon did not stay ready");
    }

    const channelStart = plan.find((step) => step.action === "start" && step.processName === CHANNELS_PM2_PROCESS_NAME);
    if (channelsViaDaemon) {
      if (!(await waitForChannelsAfterUpgrade(stateDir, getProcesses, dependencies)))
        return replaceFailed("the channel runner did not come back through the new daemon");
    } else if (
      channelStart &&
      (await execute(
        channelStart.args,
        buildPm2Env({ ...runtimeEnv, ...runnerEnv }, { inheritPath: predecessorPath(CHANNELS_PM2_PROCESS_NAME) }),
        target.cwd,
      )) !== 0
    )
      return replaceFailed(`PM2 could not start the channel runner (${lastPm2Refusal ?? "no answer"})`);
    if (!(await waitForManagedRuntimeTarget(previousProcesses, target, getProcesses)))
      return replaceFailed(`the processes did not converge on Ravi ${target.version}`);
    if (!daemonStillReady(getProcesses())) return replaceFailed("the new daemon did not stay ready");
    if ((await save()) !== 0)
      return replaceFailed(`PM2 could not save its process list (${lastPm2Refusal ?? "no answer"})`);
    const converged = (processes: Pm2Process[]) =>
      daemonStillReady(processes) && managedRuntimeMatchesTarget(previousProcesses, processes, target);
    if (!converged(getProcesses())) return replaceFailed(`the processes did not converge on Ravi ${target.version}`);
    const clock = dependencies.now ?? Date.now;
    const stable = await observeStableManagedRuntime({
      getProcesses,
      isConverged: converged,
      windowMs: boundedStabilityWindowMs({
        windowMs: resolveStabilityWindowMs(dependencies),
        deadlineMs: dependencies.stabilityDeadlineMs,
        now: clock(),
      }),
      now: clock,
      wait: dependencies.wait ?? ((ms: number) => delay(ms)),
    });
    return stable || replaceFailed("the processes did not stay up for the stability window");
  };

  if (!rollbackPlan) {
    // No rollback: every end but convergence is recorded, with what PM2 lists now and what it said.
    const recordWithoutRollback = (what: string) => {
      let listing: string;
      try {
        listing = `PM2 lists ${describeManagedListing(getProcesses())}`;
      } catch (cause) {
        listing = `PM2 could not be read (${(cause as Error).message})`;
      }
      recordUpdateSupervisorResultSafely(stateDir, {
        outcome: "failed",
        targetRelease: target.version,
        previousRelease: null,
        snapshotId: null,
        snapshotAt: null,
        restoredAt: null,
        candidateDir: null,
        message:
          `The update to Ravi ${target.version} ${what}. This update cannot roll back. ${listing}. Check what runs, ` +
          "start what is missing, then run the update again.",
        commands: [
          "pm2 jlist",
          "ravi daemon status",
          "ravi channels status",
          `ravi update --version ${target.version}`,
        ],
        warnings: [],
      });
    };
    if (stopFailure) {
      recordWithoutRollback(
        `could not stop the running processes (${stopFailure.reason})` +
          (stopFailure.stopped
            ? ` after it had stopped ${stopFailure.stopped}`
            : "; nothing was stopped and the running release keeps serving from memory, but the installed package " +
              `is already Ravi ${target.version}`),
      );
      return false;
    }
    let converged: boolean;
    try {
      converged = await replace();
    } catch (error) {
      recordWithoutRollback(`failed while replacing the processes (${(error as Error).message})`);
      throw error;
    }
    if (!converged) recordWithoutRollback(`did not finish (${replaceFailure ?? "it did not converge"})`);
    return converged;
  }
  /** Where the update is, for the recovery record of an update that stops part way. */
  let phase_: UpdateRecovery["phase"] = "stop";
  let pendingExitPids: number[] = [];
  const recovery = (): UpdateRecovery | undefined => {
    const basis = original
      ? { plan: original.plan, manifest: original.manifest }
      : { plan: rollbackPlan, manifest: snapshot };
    const method = basis.plan.method;
    if (!method) return undefined;
    let listedAtHalt: ManagedProcessIdentity[] | null;
    try {
      listedAtHalt = getProcesses()
        .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
        .map(managedProcessIdentity);
    } catch {
      // no-cause: What runs could not be read when the update stopped; the recovery reads it again and asks.
      listedAtHalt = null;
    }
    return {
      phase: phase_,
      previousRelease: basis.plan.previousRelease,
      method,
      packageRoot: basis.plan.packageRoot,
      channelsOnline: basis.plan.channelsOnline,
      snapshotId: basis.manifest?.id ?? null,
      startedAt: original?.startedAt ?? updateStartedAt,
      preparedRelease: original ? original.preparedRelease : preparedAtStart,
      inventory: (original?.inventory ?? initial)
        .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
        .map(managedProcessIdentity),
      removed: [...(original?.removed ?? []), ...removed],
      listedAtHalt,
      ...(pendingExitPids.length ? { pendingExitPids } : {}),
    };
  };
  const record = (
    outcome: UpdateSupervisorResult["outcome"],
    message: string,
    extra: Partial<Pick<UpdateSupervisorResult, "commands">> = {},
  ) => {
    console.error(`ravi update: ${message}`);
    const recordedSnapshot = original ? original.manifest : snapshot;
    const haltRecord = outcome === "failed" ? recovery() : undefined;
    // Once anything changed (a process removed, or the waypoint taken), the record of how to get back outlives any later
    // supervisor result: the first one is kept as it is, later ones are appended (`halted.json`, `RECOVERY.txt`).
    if (haltRecord && (original || removed.length > 0 || removalUnconfirmed || phase_ !== "stop")) {
      try {
        recordHaltedUpdate(stateDir, {
          at: new Date().toISOString(),
          targetRelease: target.version,
          message,
          recovery: haltRecord,
        });
        console.error(`ravi update: the steps to recover by hand are in ${recoveryRunbookPath(stateDir)}`);
      } catch (cause) {
        console.error(`ravi update: could not record the halted update: ${(cause as Error).message}`);
      }
    }
    try {
      recordUpdateSupervisorResult(stateDir, {
        outcome,
        targetRelease: target.version,
        previousRelease: original?.plan.previousRelease ?? rollbackPlan.previousRelease,
        snapshotId: recordedSnapshot?.id ?? null,
        snapshotAt: recordedSnapshot?.createdAt ?? null,
        restoredAt: null,
        candidateDir: null,
        message,
        commands: extra.commands ?? [],
        warnings,
        ...(haltRecord ? { recovery: haltRecord } : {}),
      });
    } catch (cause) {
      console.error(`ravi update: could not record the supervisor result: ${(cause as Error).message}`);
    }
  };
  /**
   * The update stopped part way. It never rolls back by itself: nothing else is stopped, removed, restored or started
   * here. The result records what runs, what was removed and the snapshot to go back to; `ravi update --rollback`
   * recovers from it once the operator has looked.
   */
  const halt = (headline: string): void => {
    const basis = original?.plan ?? rollbackPlan;
    const manifest = original ? original.manifest : snapshot;
    record(
      "failed",
      `${headline}. The update stopped there and changed nothing more: it does not roll back by itself. ` +
        (manifest
          ? `The snapshot of Ravi ${basis.previousRelease}'s state (${manifest.createdAt}) is kept; `
          : `No snapshot was taken, and Ravi ${target.version} never started on the state; `) +
        `The way back to Ravi ${basis.previousRelease} is by hand: \`ravi update --status\` prints the steps, also ` +
        `kept in ${recoveryRunbookPath(stateDir)}.`,
      { commands: ["ravi update --status", `cat ${recoveryRunbookPath(stateDir)}`] },
    );
  };
  // A stop that failed: with nothing stopped, the running release keeps serving and the result says so; with anything
  // stopped (or unknown), the update halts there and the result says what stopped. Without a snapshot nothing new
  // starts on the state (neither a waypoint nor the target, on any pass): the update halts.
  if (stopFailure) {
    if (!stopFailure.stopped) {
      record(
        "failed",
        `The update to Ravi ${target.version} could not stop the running processes (${stopFailure.reason}). ` +
          `Nothing was stopped: ${original ? `the waypoint Ravi ${original.waypoint}` : `Ravi ${rollbackPlan.previousRelease}`} ` +
          `still runs on its state, from memory: the installed package is already Ravi ${target.version}, and a ` +
          "restart now would start it on a state with no snapshot. Check it, fix what PM2 says, then run the " +
          "update again.",
        { commands: ["pm2 jlist", "ravi daemon status", `ravi update --version ${target.version}`] },
      );
      return false;
    }
    halt(
      `The update to Ravi ${target.version} could not stop the running processes (${stopFailure.reason}) after it ` +
        `had stopped ${stopFailure.stopped}, so Ravi ${target.version} was not started`,
    );
    return false;
  }
  phase_ = "snapshot";
  if (!snapshot) {
    halt(
      (hop ? `The state needs the waypoint Ravi ${hop}, but no` : "No") +
        ` snapshot of Ravi ${rollbackPlan.previousRelease}'s state could be taken ` +
        `(${warnings.join("; ") || "unknown reason"}), so ${hop ? "neither the waypoint nor " : ""}Ravi ` +
        `${target.version} was ${hop ? "" : "not "}started`,
    );
    return false;
  }

  if (hop) {
    phase_ = "waypoint";
    let outcome: WaypointHopOutcome;
    try {
      outcome = await (dependencies.hopThroughWaypoint ?? hopThroughWaypoint)({
        stateDir,
        waypoint: hop,
        target,
        method: rollbackPlan.method,
        packageRoot: rollbackPlan.packageRoot,
        bunPath,
        run,
        getProcesses,
        now: dependencies.now,
        wait: dependencies.wait,
        schemaPhase: phase,
        stabilityWindowMs: dependencies.rollbackStabilityWindowMs ?? resolveStabilityWindowMs({}),
      });
    } catch (cause) {
      outcome = { ok: false, step: "unknown", message: (cause as Error).message };
    }
    // A runner that was stopped goes up for the waypoint's boot record, once the hop gets that far.
    if (channels?.status !== "online") {
      const step = outcome.ok ? null : outcome.step;
      const ran = outcome.ok || step === "prepare" || step === "reinstall-target";
      if (ran || step === "start" || step === "unknown")
        warnings.push(
          `the channel runner was stopped; the waypoint Ravi ${hop} ${ran ? "ran" : "may have run"} it for its boot ` +
            "record, and while it ran it could process queued inbound and outbound messages",
        );
    }
    if (!outcome.ok) {
      if (outcome.step === "reinstall-target") {
        // The waypoint runs from memory on the state it prepared; the install holds what the message says.
        record(
          "failed",
          `Ravi ${hop} prepared the state and runs on it, but Ravi ${target.version} could not be installed ` +
            `again (${outcome.message}). Install it with the first command, then run the update again.`,
          {
            commands: [
              `${rollbackPlan.method} install -g ravi.bot@${target.version}`,
              "ravi daemon status",
              `ravi update --version ${target.version}`,
            ],
          },
        );
        return false;
      }
      halt(`The waypoint Ravi ${hop} failed at ${outcome.step}: ${outcome.message}`);
      return false;
    }
    console.error(`ravi update: Ravi ${hop} prepared the state; updating it to Ravi ${target.version}`);
    const afterWaypoint = (reason: string) =>
      record(
        "failed",
        `Ravi ${hop} prepared the state and runs on it, but the update to Ravi ${target.version} stopped before ` +
          `it began (${reason}). Nothing else changed; run the update again.`,
        { commands: ["ravi daemon status", `ravi update --version ${target.version}`] },
      );
    // Two ends where "runs on it, nothing else changed" is not true: no daemon is up, or a process PM2 no longer
    // lists is still alive.
    const noDaemonAfterWaypoint = () =>
      record(
        "failed",
        `Ravi ${hop} prepared the state, but PM2 shows no daemon online, so the update to Ravi ` +
          `${target.version} did not begin (a channel runner may still be up). The installed package is already Ravi ${target.version}, which adopts ` +
          "the state the waypoint prepared: start the daemon, check it, and run the update again.",
        { commands: ["ravi daemon start", "ravi daemon status", `ravi update --version ${target.version}`] },
      );
    const runnerLeftAfterWaypoint = (pids: number[]) => {
      pendingExitPids = pids;
      record(
        "failed",
        `Ravi ${hop} prepared the state and its daemon runs on it, but its channel runner (pid ${pids.join(", ")}) ` +
          `did not exit after PM2 removed it, so the update to Ravi ${target.version} did not begin. PM2 no ` +
          "longer lists that process and the next update would not see it: confirm it is gone before running the " +
          "update again.",
        {
          commands: [`ps -p ${pids.join(",")}`, "ravi daemon status", `ravi update --version ${target.version}`],
        },
      );
    };
    const secondPassAt = Date.now();
    try {
      // Before anything after the waypoint stops a process: the daemon PM2 lists is the waypoint's (its boot record
      // names the waypoint), or nothing is stopped and the result says what runs.
      const handoff = getProcesses();
      if (!handoff.some((process) => process.name === PM2_PROCESS_NAME && process.status === "online")) {
        noDaemonAfterWaypoint();
        return false;
      }
      const handoffPlan = (dependencies.rollbackPlan ?? resolveUpdateRollbackPlan)({
        target,
        processes: handoff,
        stateDir,
      });
      if (handoffPlan?.previousRelease !== hop)
        throw new WaypointHandoffChangedError(hop, handoffPlan?.previousRelease ?? null, handoff);
      // The waypoint started the runner only for its boot record: one that was stopped before stays stopped. Only
      // the waypoint's own runner goes (one entry, its boot record naming the waypoint); removed is not gone: the
      // next pass takes its snapshot only once that runner's process has exited too.
      // Any runner PM2 lists now is the waypoint's (one entry, its boot record naming the waypoint), whether it was
      // stopped before the update or not: a substitute never becomes a process the next pass may remove.
      const runners = handoff.filter((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
      if (runners.length > 0) {
        const runnerRelease = (dependencies.runnerBootRelease ?? channelRunnerBootRelease)({
          target,
          processes: handoff,
          stateDir,
        });
        if (runnerRelease !== hop) throw new WaypointHandoffChangedError(hop, runnerRelease, handoff, "channel runner");
      }
      if (channels?.status !== "online") {
        const runnerPids = runners.filter((process) => process.pid > 0).map((process) => process.pid);
        const removal = await removeAll(CHANNELS_PM2_PROCESS_NAME, runners);
        if (removal) {
          record(
            "failed",
            `Ravi ${hop} prepared the state and runs on it, but its channel runner, which was stopped before the ` +
              `update and ran only for the waypoint's boot record, could not be removed (${removal}), so the update ` +
              `to Ravi ${target.version} did not begin. That runner may still process queued messages: remove it, ` +
              "then run the update again.",
            {
              commands: [
                "pm2 jlist",
                "ravi channels stop",
                "ravi daemon status",
                `ravi update --version ${target.version}`,
              ],
            },
          );
          return false;
        }
        const clock = dependencies.now ?? Date.now;
        const pause = dependencies.wait ?? ((ms: number) => delay(ms));
        const deadline = clock() + 30_000;
        while (!runnerPids.every(gone) && clock() < deadline) {
          const before = clock();
          await pause(250);
          if (clock() <= before) break;
        }
        if (!runnerPids.every(gone)) {
          runnerLeftAfterWaypoint(runnerPids);
          return false;
        }
      }
      // The update to the target replaces the waypoint's daemon: with none online (its registration gone, PM2 back
      // with an empty list), that pass would have nothing to stop and would return at once without the target.
      const waypointProcesses = getProcesses();
      if (!waypointProcesses.some((process) => process.name === PM2_PROCESS_NAME && process.status === "online")) {
        noDaemonAfterWaypoint();
        return false;
      }
      const converged = await rebindManagedRuntimeProcesses(managedRuntimeSnapshot(waypointProcesses), target, {
        ...dependencies,
        afterWaypoint: true,
        carriedWarnings: warnings,
        keptSnapshot: snapshot,
        originalRollback: {
          plan: rollbackPlan,
          manifest: snapshot,
          previousProcesses,
          waypoint: hop,
          startedAt: updateStartedAt,
          preparedRelease: preparedAtStart,
          inventory: initial,
          removed: [...removed],
        },
      });
      // Every end of that pass is recorded, also one that returned before it could roll back.
      if (!converged && !readUpdateSupervisorResult(secondPassAt, stateDir))
        afterWaypoint("PM2 changed before it could stop the waypoint's processes");
      return converged;
    } catch (cause) {
      // A pass that recorded its own end (its rollback, say) keeps it.
      if (readUpdateSupervisorResult(secondPassAt, stateDir)) return false;
      if (cause instanceof WaypointHandoffChangedError) {
        record(
          "failed",
          `Ravi ${hop} prepared the state, but before the update to Ravi ${target.version} began PM2 no longer ran ` +
            `the waypoint's processes (${cause.message}). Nothing was stopped by that update. Check what runs, ` +
            "then run the update again.",
          { commands: ["pm2 jlist", "ravi daemon status", `ravi update --version ${target.version}`] },
        );
        return false;
      }
      afterWaypoint((cause as Error).message);
      return false;
    }
  }

  phase_ = original ? "second-pass" : "target";
  let converged: boolean;
  try {
    converged = await replace();
  } catch (error) {
    halt(`Ravi ${target.version} did not converge (the rebind failed: ${(error as Error).message})`);
    throw error;
  }
  if (converged) {
    try {
      resolveHaltedUpdate(stateDir);
    } catch (cause) {
      console.error(`ravi update: could not set the earlier halted update aside: ${(cause as Error).message}`);
    }
    record(
      "converged",
      `Ravi ${target.version} converged and stayed up for the stability window.` +
        (snapshot
          ? ` The snapshot of Ravi ${rollbackPlan.previousRelease}'s state is kept in ${join(updateSnapshotsDir(stateDir), snapshot.id)} until the next update.`
          : "") +
        (dependencies.keptSnapshot
          ? ` So is the one taken before the waypoint, of Ravi ${dependencies.keptSnapshot.previousRelease}'s state, in ` +
            `${join(updateSnapshotsDir(stateDir), dependencies.keptSnapshot.id)}.`
          : ""),
    );
    return true;
  }
  halt(
    `Ravi ${target.version} did not converge (${replaceFailure ?? "it did not converge, or did not stay up for the stability window"})`,
  );
  return false;
}

/**
 * The predecessors are gone and no daemon owns the stores: copy them. A
 * snapshot that cannot be taken says why, and the update starts nothing new on
 * that state: the release that wrote it comes back on it, untouched.
 */
async function snapshotStoppedState(input: {
  stateDir: string;
  stores: string[];
  plan: UpdateSnapshotPlan;
  rollbackPlan: UpdateRollbackPlan;
  target: ManagedRuntimeTarget;
  pids: number[];
  gone: (pid: number) => boolean;
  warnings: string[];
  dependencies: ManagedRuntimeRebindDependencies;
  keep: string[];
}): Promise<UpdateSnapshotManifest | null> {
  const now = input.dependencies.now ?? Date.now;
  const wait = input.dependencies.wait ?? ((ms: number) => delay(ms));
  const pids = input.pids.filter((pid) => pid > 0);
  const deadline = now() + 30_000;
  while (!pids.every(input.gone) && now() < deadline) {
    const before = now();
    await wait(250);
    if (now() <= before) break;
  }
  if (!pids.every(input.gone)) {
    input.warnings.push("a stopped process did not exit, so no snapshot was taken");
    return null;
  }
  let ownership: { release(): void };
  try {
    ownership = (input.dependencies.acquireOwnership ?? acquireStateStoreOwnership)(
      input.stateDir,
      input.stores,
      30_000,
    );
  } catch (cause) {
    input.warnings.push(
      `a process still owns the state stores (${(cause as Error).message}), so no snapshot was taken`,
    );
    return null;
  }
  try {
    const snapshot = (input.dependencies.takeSnapshot ?? takeUpdateSnapshot)({
      stateDir: input.stateDir,
      stores: input.stores,
      method: input.plan.method,
      previousRelease: input.rollbackPlan.previousRelease,
      targetRelease: input.target.version,
      keep: input.keep,
    });
    console.error(
      `ravi update: snapshot ${snapshot.id} of Ravi ${input.rollbackPlan.previousRelease}'s state taken (${input.plan.method})`,
    );
    return snapshot;
  } catch (cause) {
    input.warnings.push(`the snapshot failed (${(cause as Error).message})`);
    return null;
  } finally {
    ownership.release();
  }
}

export function buildManagedRuntimeRebindSupervisorInvocation(
  target: ManagedRuntimeTarget,
  processes: Pm2Process[],
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { declaredRunningRelease?: string | null; rollback?: { snapshotId: string } } = {},
): { command: string; args: string[]; cwd: string; env: Record<string, string> } {
  // A rollback goes as schema 2: a supervisor from before `ravi update --rollback` refuses it, stopping nothing.
  const request: ManagedRuntimeRebindRequest = options.rollback
    ? { schemaVersion: 2, target, previousProcesses: managedRuntimeSnapshot(processes), rollback: options.rollback }
    : {
        schemaVersion: 1,
        target,
        previousProcesses: managedRuntimeSnapshot(processes),
        ...(options.declaredRunningRelease ? { declaredRunningRelease: options.declaredRunningRelease } : {}),
      };
  const env = buildPm2Env({
    ...(baseEnv as Record<string, string>),
    RAVI_BUNDLE: target.bundlePath,
    RAVI_DAEMON_CWD: target.cwd,
  });
  if (existsSync(join(target.cwd, ".git"))) env.RAVI_REPO = target.cwd;
  else delete env.RAVI_REPO;
  env[MANAGED_RUNTIME_REBIND_ENV] = encodeManagedRuntimeRebindRequest(request);
  env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = String(MANAGED_RUNTIME_REBIND_TIMEOUT_MS);
  // Bun reads a `.env` from the directory it starts in: the package directory has none. The supervisor leaves it at
  // once (`runUpdateSupervisorEntry`), since the update replaces it.
  return { command: process.execPath, args: [target.bundlePath], cwd: target.cwd, env };
}

export const UPDATE_SUPERVISOR_IN_DAEMON_TREE = "UPDATE_REFUSED_IN_DAEMON_TREE";

/**
 * The rebind deletes `ravi`, and PM2 tree-kills every descendant of the daemon.
 * A supervisor started by a CLI inside that tree (an agent tool, a cron shell
 * job) would die between the stop and the start and leave PM2 without either
 * process. Refuse before touching PM2: the predecessors keep running. Current
 * CLIs detach before starting a supervisor, so only an older installed CLI
 * reaches this; running the update again uses the CLI it just installed.
 */
export function refuseRebindInsideDaemonTree(
  insideDaemonTree: () => boolean,
  stateDir: string = getRaviStateDir(),
): void {
  // An unreadable PM2 is an unknown position: refused like "inside", never taken for "outside".
  let readFailure: unknown;
  try {
    if (!insideDaemonTree()) return;
  } catch (cause) {
    readFailure = cause;
  }
  const where =
    readFailure === undefined
      ? "was started inside the daemon's process tree"
      : `could not read PM2 to tell whether it runs inside the daemon's process tree (${
          readFailure instanceof Error ? readFailure.message : String(readFailure)
        })`;
  const message =
    `${UPDATE_SUPERVISOR_IN_DAEMON_TREE}: the update supervisor ${where}, ` +
    "where stopping the daemon would kill it before the new runtime starts. Nothing was stopped. " +
    "Run ravi update again: the CLI it installed detaches first.";
  throw recordSupervisorRefusal(UPDATE_SUPERVISOR_IN_DAEMON_TREE, message, stateDir, readFailure);
}

const SUPERVISOR_REFUSAL_FILE = "supervisor-refused.json";

export type SupervisorRefusal = { code: string; pid: number; at: string; message: string };

/**
 * A supervisor's stdout/stderr may go nowhere (older CLIs ignore them), so a
 * refusal before any stop is also left on disk for whoever started it.
 */
export function recordSupervisorRefusal(
  code: string,
  message: string,
  stateDir: string = getRaviStateDir(),
  cause?: unknown,
): Error {
  try {
    const dir = join(stateDir, "updates");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const refusal: SupervisorRefusal = { code, pid: process.pid, at: new Date().toISOString(), message };
    writeFileSync(join(dir, SUPERVISOR_REFUSAL_FILE), `${JSON.stringify(refusal, null, 2)}\n`, { mode: 0o600 });
  } catch (writeFailure) {
    return new Error(message, { cause: writeFailure });
  }
  return cause === undefined ? new Error(message) : new Error(message, { cause });
}

/** The refusal a supervisor recorded at or after `sinceMs`, if any. */
export function readSupervisorRefusal(sinceMs: number, stateDir: string = getRaviStateDir()): SupervisorRefusal | null {
  try {
    const refusal = JSON.parse(
      readFileSync(join(stateDir, "updates", SUPERVISOR_REFUSAL_FILE), "utf8"),
    ) as Partial<SupervisorRefusal>;
    const at = typeof refusal.at === "string" ? Date.parse(refusal.at) : Number.NaN;
    if (!Number.isFinite(at) || at < sinceMs || typeof refusal.message !== "string") return null;
    return {
      code: String(refusal.code),
      pid: Number(refusal.pid),
      at: refusal.at as string,
      message: refusal.message,
    };
  } catch {
    // no-cause: No refusal file (or an unreadable one) means the supervisor recorded no refusal.
    return null;
  }
}

/**
 * The CLI starts the supervisor in the package directory of the release it installed (every release does, older ones
 * included), which the waypoint's and the rollback's installs replace: on Linux the supervisor is then left in a
 * deleted directory and every PM2 read and command after that fails. The CLI entry leaves it before the supervisor
 * reads PM2 (`runUpdateSupervisorEntry`, from `cli/index.ts`).
 */
export function leaveReplaceableWorkingDirectory(
  chdir: (directory: string) => void = (directory) => process.chdir(directory),
): void {
  const directory = stableWorkingDirectory();
  try {
    chdir(directory);
  } catch (cause) {
    // no-cause: The PM2 reads and installs pass their own working directory; this only covers the commands that do not.
    console.error(`ravi update: could not change the working directory to ${directory}: ${(cause as Error).message}`);
  }
}

/**
 * The CLI entry of the update supervisor: it leaves the replaceable package directory before anything reads PM2, then
 * runs the supervisor when the environment asks for one. Returns whether it ran.
 */
export async function runUpdateSupervisorEntry(
  env: NodeJS.ProcessEnv = process.env,
  leave: () => void = leaveReplaceableWorkingDirectory,
  run: () => Promise<boolean> = () => maybeRunManagedRuntimeRebindFromEnv(),
): Promise<boolean> {
  if (env[MANAGED_RUNTIME_REBIND_ENV]) leave();
  return run();
}

export async function maybeRunManagedRuntimeRebindFromEnv(
  insideDaemonTree: () => boolean = () => isInsideDaemonProcessTree({ strict: true }),
  rebind: typeof rebindManagedRuntimeProcesses = rebindManagedRuntimeProcesses,
  /** The operator rollback's PM2 reads and rollback (tests). */
  rollbackOverrides: Partial<OperatorRollbackSupervisorDependencies> = {},
): Promise<boolean> {
  const encoded = process.env[MANAGED_RUNTIME_REBIND_ENV];
  if (!encoded) return false;
  delete process.env[MANAGED_RUNTIME_REBIND_ENV];
  const declaredBudget = process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
  delete process.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV];
  refuseRebindInsideDaemonTree(insideDaemonTree);
  const lock = acquireUpdateSupervisorLock();
  try {
    const request = decodeManagedRuntimeRebindRequest(encoded);
    if (request.rollback) {
      let rolledBack: boolean;
      try {
        rolledBack = await superviseOperatorRollback({
          stateDir: getRaviStateDir(),
          snapshotId: request.rollback.snapshotId,
          getProcesses: () => getPm2Processes({ strict: true }),
          run: runManagedRuntimeCommand,
          bunPath: process.execPath,
          pidAlive: (pid) => processExitState(pid) !== "exited",
          env: process.env,
          stabilityWindowMs: configuredStabilityWindowMs(process.env),
          installMethod: globalInstallMethodOf(request.target.cwd),
          ...rollbackOverrides,
        });
      } catch (error) {
        // Refused under the lock, before any stop: the reason reaches the CLI.
        if ((error as { code?: unknown } | null)?.code === UPDATE_ROLLBACK_UNAVAILABLE)
          throw recordSupervisorRefusal(UPDATE_ROLLBACK_UNAVAILABLE, (error as Error).message);
        throw error;
      }
      if (!rolledBack) throw new Error("ravi update --rollback did not bring the previous release back");
      return true;
    }
    // The CLI started waiting when it spawned this process.
    const plan = supervisorStabilityPlan(declaredBudget, Date.now() - process.uptime() * 1000);
    let converged: boolean;
    try {
      converged = await rebind(
        request.previousProcesses,
        request.target,
        request.declaredRunningRelease ? { ...plan, declaredRunningRelease: request.declaredRunningRelease } : plan,
      );
    } catch (error) {
      // Refusals before any stop: the running release keeps serving, and the reason reaches the CLI.
      const code = (error as { code?: unknown } | null)?.code;
      if (
        code === UPDATE_WAYPOINT_REQUIRED ||
        code === UPDATE_SNAPSHOT_SPACE ||
        code === UPDATE_PREVIOUS_RELEASE_UNAVAILABLE ||
        code === UPDATE_RUNTIME_CHANGED ||
        code === UPDATE_LEGACY_SERVICE
      ) {
        throw recordSupervisorRefusal(code, (error as Error).message);
      }
      throw error;
    }
    if (!converged) throw new Error("Managed Ravi runtime did not converge on the updated bundle");
    return true;
  } finally {
    lock.release();
  }
}

export const UPDATE_IN_PROGRESS = "UPDATE_IN_PROGRESS";
export const UPDATE_RUNTIME_CHANGED = "UPDATE_RUNTIME_CHANGED";

/**
 * How the managed processes differ from the ones the update started from (`ravi pid 10 -> 99`), or null when each one
 * is still the same incarnation: one entry by that name, same pid, same start time.
 */
export function changedManagedProcesses(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  processes: Pm2Process[],
): string | null {
  for (const previous of previousProcesses) {
    const matches = processes.filter((process) => process.name === previous.name);
    if (matches.length !== 1) return `${previous.name} is listed ${matches.length} times, not once`;
    if (matches[0]!.pid !== previous.pid) return `${previous.name} pid ${previous.pid} -> ${matches[0]!.pid}`;
    if (previous.createdAt !== null && matches[0]!.createdAt !== previous.createdAt)
      return `${previous.name} started again with the same pid ${previous.pid}`;
  }
  return null;
}

/** PM2 started a managed process again while the update checked, before any stop or snapshot. */
export class UpdateRuntimeChangedError extends Error {
  readonly code = UPDATE_RUNTIME_CHANGED;
  constructor(changed: string, targetVersion: string, previousRelease: string) {
    super(
      `${UPDATE_RUNTIME_CHANGED}: PM2 started Ravi again while the update checked the registry (${changed}). A ` +
        `process started now runs the installed package, Ravi ${targetVersion}, and may already write the state, ` +
        `which a snapshot would keep as Ravi ${previousRelease}'s. Nothing was stopped and no snapshot was taken. ` +
        "Run `ravi daemon status` to see what runs, then the same `ravi update` again.",
    );
    this.name = "UpdateRuntimeChangedError";
  }
}

/**
 * One update supervisor per state directory, for its whole life: a second one would prune the first one's
 * snapshot and stop processes under it. The lock goes with the process, so a crash leaves nothing behind.
 */
/**
 * Whether another process's update supervisor holds `<state>/updates/update.lock` now. A probe: it records no
 * refusal (the running supervisor's own command reads those), creates nothing where no update ever ran, and any
 * error but a busy lock is thrown.
 */
export function updateSupervisorRunning(stateDir: string = getRaviStateDir()): boolean {
  const path = join(stateDir, "updates", "update.lock");
  // No lock file: no supervisor ever ran here, and the probe creates nothing.
  if (!existsSync(path)) return false;
  let lock: { release(): void };
  try {
    lock = acquireSchemaFileLock(path, 0);
  } catch (cause) {
    if (cause instanceof SchemaLockBusyError) return true;
    throw cause;
  }
  lock.release();
  return false;
}

export function acquireUpdateSupervisorLock(stateDir: string = getRaviStateDir()): { release(): void } {
  try {
    return acquireSchemaFileLock(join(stateDir, "updates", "update.lock"), 0);
  } catch (cause) {
    throw recordSupervisorRefusal(
      UPDATE_IN_PROGRESS,
      `${UPDATE_IN_PROGRESS}: another update supervisor holds ${join(stateDir, "updates", "update.lock")} ` +
        `(${(cause as Error).message}). Nothing was stopped. Wait for it to finish (its outcome goes to ` +
        `${join(stateDir, "updates", "supervisor-result.json")}), then run ravi update again if it is still needed.`,
      stateDir,
      cause,
    );
  }
}

const SUPERVISOR_LOG_FILE = "supervisor.log";

export type ManagedRuntimeSupervisorOutcome = {
  converged: boolean;
  /** What the supervisor recorded when it refused before stopping anything. */
  refusal: SupervisorRefusal | null;
  /** What a supervisor that could roll back recorded: converged, rolled back, or why not. */
  result: UpdateSupervisorResult | null;
  /** The supervisor's stdout and stderr (last run only); null when it could not be opened. */
  logPath: string | null;
};

function openSupervisorLog(stateDir: string): { fd: number; path: string } | null {
  const path = join(stateDir, "updates", SUPERVISOR_LOG_FILE);
  try {
    mkdirSync(join(stateDir, "updates"), { recursive: true, mode: 0o700 });
    return { fd: openSync(path, "w", 0o600), path };
  } catch (cause) {
    // no-cause: Without a log file the supervisor runs as before, output ignored; a refusal still reaches the CLI through its file.
    console.error(`ravi update: supervisor log unavailable at ${path}: ${(cause as Error).message}`);
    return null;
  }
}

export async function runManagedRuntimeRebindSupervisor(
  target: ManagedRuntimeTarget,
  processes: Pm2Process[],
  stateDir: string = getRaviStateDir(),
  /**
   * `declaredRunningRelease`: `ravi update --running-release`; `rollback`: run `ravi update --rollback --execute` in
   * the supervisor; `env`: the supervisor's environment.
   */
  options: {
    declaredRunningRelease?: string | null;
    rollback?: { snapshotId: string };
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ManagedRuntimeSupervisorOutcome> {
  const startedAt = Date.now();
  const log = openSupervisorLog(stateDir);
  const converged = await superviseManagedRuntimeRebind(target, processes, log?.fd, options);
  return {
    converged,
    // A refusal is recorded before any stop, so only an unconverged run can carry one.
    refusal: converged ? null : readSupervisorRefusal(startedAt, stateDir),
    result: readUpdateSupervisorResult(startedAt, stateDir),
    logPath: log?.path ?? null,
  };
}

function superviseManagedRuntimeRebind(
  target: ManagedRuntimeTarget,
  processes: Pm2Process[],
  logFd: number | undefined,
  options: { declaredRunningRelease?: string | null; rollback?: { snapshotId: string }; env?: NodeJS.ProcessEnv },
): Promise<boolean> {
  const invocation = buildManagedRuntimeRebindSupervisorInvocation(target, processes, options.env ?? process.env, {
    declaredRunningRelease: options.declaredRunningRelease,
    rollback: options.rollback,
  });
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env: invocation.env,
        detached: true,
        stdio: logFd === undefined ? "ignore" : ["ignore", logFd, logFd],
      });
    } catch (cause) {
      // no-cause: A supervisor that cannot start reaches the CLI as a run that did not converge; the update fails on that result.
      console.error(`ravi update: could not start the update supervisor: ${(cause as Error).message}`);
      resolve(false);
      return;
    } finally {
      // The child holds its own copy of the descriptor.
      if (logFd !== undefined) closeSync(logFd);
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (success: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.unref();
      resolve(success);
    };
    timer = setTimeout(() => finish(false), MANAGED_RUNTIME_REBIND_TIMEOUT_MS);
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
  });
}
