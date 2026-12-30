import {
  assertRuntimeMaintenanceInactive,
  processExitState,
  runtimeReplacementReadiness,
} from "./runtime-maintenance.js";
import { planUpdateRestart, UPDATE_EPOCH_ENV } from "./runtime/planned-update.js";
import { spawn } from "node:child_process";
import { check } from "./distribution/artifact.js";
import { currentId, releaseId, ReleaseStore, type Transition } from "./distribution/releases.js";
import { requireRecordedPathEligible, settleFirstHopPath } from "./distribution/legacy-path.js";
import { requireStateBroker } from "./distribution/broker.js";
import {
  removalEvidence,
  begin,
  advance,
  finish,
  journalLegacyHop,
  markPathPending,
  migratedPredecessor,
  pending,
  requireIdle,
} from "./distribution/journal.js";
import {
  launchEnv,
  legacyRunnerEvidence,
  requireRecoveryCapabilities,
  rollbackPackage,
} from "./distribution/lifecycle.js";
import { spawnDetachedSupervisor } from "./distribution/detached.js";
import { checkSavedProcesses, checkSavedTopology } from "./distribution/saved-processes.js";
import { agreedStores } from "./distribution/stores.js";
import { which } from "bun";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isInsideDaemonProcessTree } from "./cli/daemon-process-tree.js";
import { MANAGED_RUNTIME_READY_TIMEOUT_MS } from "./db/state-boundary.js";
import {
  DEFAULT_STABILITY_WINDOW_MS,
  formatUpdateProgress,
  MAX_STABILITY_WINDOW_MS,
  PROGRESS_INTERVAL_MS,
  progressCodeOf,
  terminalProgressText,
  type UpdateProgressCode,
  SNAPSHOT_EXIT_TIMEOUT_MS,
  SNAPSHOT_LOCK_TIMEOUT_MS,
  SUPERVISOR_EXIT_MARGIN_MS,
  TARGET_SETTLE_TIMEOUT_MS,
  updateRollbackReserveMs,
  updateSupervisorWaitMs,
  withinDeadlineMs,
} from "./update-budget.js";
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
  completeChannelsUpgradeIntent,
  readChannelsStoppedForUpgrade,
  recordChannelsStoppedForUpgrade,
  settleThreadFenceLeftovers,
} from "./threads/fence-adoption.js";
import { getRaviStateDir } from "./utils/paths.js";
import {
  managedRuntimeMatchesTarget,
  buildManagedRuntimeIdentity,
  resolveManagedRuntimeTargetFromBundle,
  managedRuntimeBundlePath,
  normalizeRuntimePath,
  resolveManagedRuntimeTargetFromPackageRoot,
  type ManagedRuntimeProcessSnapshot,
  type ManagedRuntimeTarget,
} from "./managed-runtime.js";
import {
  buildChannelsPm2Env,
  buildChannelsPm2StartArgs,
  buildDaemonPm2StartArgs,
  daemonPm2Cwd,
} from "./daemon-stdin.js";
import { readDaemonSchemaPhase } from "./db/daemon-schema-owner.js";
import { acquireSchemaFileLock, SchemaLockBusyError } from "./db/schema-lock.js";
import { observeStableManagedRuntime } from "./runtime-stability.js";
import { updateTestCut } from "./update-test-cut.js";
import { performSupervisedDaemonRestart, type ManagedDaemonProcess } from "./cli/daemon-restart-supervision.js";
import {
  buildPm2Env,
  composeRuntimeCliEnv,
  CHANNELS_PM2_PROCESS_NAME,
  getPm2Processes,
  guardedPm2Delete,
  PM2_PROCESS_NAME,
  type Pm2Process,
  stableWorkingDirectory,
} from "./pm2.js";
import {
  acquireStateStoreOwnership,
  planUpdateSnapshot,
  SNAPSHOT_ID_PATTERN,
  takeUpdateSnapshot,
  UPDATE_SNAPSHOT_SPACE,
  updateSnapshotsDir,
  updateStorePaths,
  type UpdateSnapshotManifest,
  type UpdateSnapshotPlan,
} from "./update-snapshot.js";
import {
  readUpdateSupervisorResult,
  recordUpdateSupervisorResult,
  globalInstallMethodOf,
  isRaviRelease,
  NPM_ROLLBACK_UNSUPPORTED,
  resolveUnreceiptedRollbackPlan,
  UPDATE_PREVIOUS_RELEASE_UNAVAILABLE,
  UpdatePreviousReleaseUnavailableError,
  legacyServiceFiles,
  resolveUpdateRollbackPlan,
  rollBackUpdate,
  UPDATE_LEGACY_SERVICE,
  UPDATE_NPM_UNSUPPORTED,
  UpdateLegacyServiceError,
  superviseOperatorRollback,
  FIRST_HOP_MINIMUM_STABILITY_WINDOW_MS,
  UPDATE_ROLLBACK_UNAVAILABLE,
  type OperatorRollbackSupervisorDependencies,
  type UpdateRollbackDependencies,
  type UpdateRollbackOutcome,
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
/** Kept after the window for the supervisor to exit and the CLI to verify (`update-budget.ts`). */
export { SUPERVISOR_EXIT_MARGIN_MS };
/** How long the replaced runtime must stay unchanged before the update claims success. */
export const MANAGED_RUNTIME_STABILITY_WINDOW_ENV = "RAVI_UPDATE_STABILITY_WINDOW_MS";
export { DEFAULT_STABILITY_WINDOW_MS };
/**
 * How long the CLI waits for the supervisor with the default stability window: every limited phase of the longest
 * run (a cutover whose successor is lost and replaced, then a rollback whose daemon and runner take their whole
 * bounds) plus the restore's share, as `update-budget.ts` lists them. With another window the CLI waits
 * `updateSupervisorWaitMs(window)` instead. The restore has no limit of its own: one longer than its share outlives
 * the CLI's wait, and the CLI then says the supervisor is still running.
 */
export const MANAGED_RUNTIME_REBIND_TIMEOUT_MS = updateSupervisorWaitMs();
/** How long the rebind waits for the channels runner after the daemon: the ready window, as every supervisor. */
export const MANAGED_RUNTIME_CHANNELS_WAIT_MS = MANAGED_RUNTIME_READY_TIMEOUT_MS;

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
  schemaVersion: 1 | 2 | 3;
  recoveryId?: string;
  target: ManagedRuntimeTarget;
  previousProcesses: ManagedRuntimeProcessSnapshot[];
  /** `ravi update --running-release`: the release the running daemon was started with, when it wrote no boot record. */
  declaredRunningRelease?: string;
  /** `ravi update --rollback --execute`: the supervisor rolls back to the snapshot the preview named, no rebind. */
  rollback?: { snapshotId: string };
};

type ManagedRuntimeRebindDependencies = {
  /** Set only by the forward update supervisor under its exclusive lock. */
  plannedUpdate?: boolean;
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
  /** B5: the PATH move of a first hop (tests inject a failing one). */
  relinkPath?: (stateDir: string) => "relinked" | "absent" | "changed";
  /** The window ends by this time (`now()` clock): the CLI waiting for the supervisor stops soon after. */
  stabilityDeadlineMs?: number;
  /**
   * The cutover's deadline (`now()` clock): every wait of the cutover and every strict PM2 read in it end by then,
   * so the rollback that may follow keeps its reserve of the CLI's wait (`updateRollbackReserveMs`). Recovery and
   * the rollback themselves are never cut by it.
   */
  cutoverDeadlineMs?: number;
  /** Whether this update can roll back (`resolveUpdateRollbackPlan`); null keeps it without a snapshot. */
  rollbackPlan?: (input: {
    target: ManagedRuntimeTarget;
    processes: Pm2Process[];
    stateDir: string;
  }) => UpdateRollbackPlan | null;
  planSnapshot?: (input: {
    stateDir: string;
    stores: string[];
    keep?: string | null;
    retainPrevious?: boolean;
  }) => UpdateSnapshotPlan;
  takeSnapshot?: typeof takeUpdateSnapshot;
  acquireOwnership?: (stateDir: string, stores: string[], timeoutMs: number) => { release(): void };
  rollBack?: (dependencies: UpdateRollbackDependencies) => Promise<UpdateRollbackOutcome>;
  /** Overrides the rollback's own dependencies (tests). */
  rollbackOverrides?: Partial<UpdateRollbackDependencies>;
  /**
   * The window the restored release must hold before a rollback counts. Defaults to the configured window
   * (`RAVI_UPDATE_STABILITY_WINDOW_MS`, 30 s), also when the CLI declared no budget: that CLI reports the failure
   * anyway, and the rollback is only proven by the window.
   */
  rollbackStabilityWindowMs?: number;
  /** The pre-PM2 service files present (`legacyServiceFiles`; tests). */
  legacyServices?: () => string[];
  /** The waypoint hop (`update-waypoint.ts`; tests). */
  hopThroughWaypoint?: (dependencies: WaypointHopDependencies) => Promise<WaypointHopOutcome>;
  /** Set on the update that follows a waypoint: a second waypoint means the first did not prepare the state. */
  afterWaypoint?: boolean;
  /** The release the operator says the running daemon was started with (`ravi update --running-release`). */
  declaredRunningRelease?: string | null;
  /** `resolveUnreceiptedRollbackPlan` (tests). */
  unreceiptedRollbackPlan?: typeof resolveUnreceiptedRollbackPlan;
  storePaths?: (stateDir: string) => string[];
  /** Set on the update that follows a waypoint: what the first pass noted, recorded with this pass's result. */
  carriedWarnings?: string[];
  /**
   * Set on the update that follows a waypoint: the snapshot taken before the waypoint, of the state of the release
   * that wrote it. Kept when this pass takes its own, so the way back to that release survives until the next update.
   */
  keptSnapshot?: UpdateSnapshotManifest;
};

/** What the rebind ended with, for the result left to the CLI. */
function describeRollbackFailure(outcome: Extract<UpdateRollbackOutcome, { ok: false }>): string {
  return `the automatic rollback stopped at ${outcome.step}: ${outcome.message}`;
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
  "stabilityWindowMs" | "stabilityDeadlineMs" | "cutoverDeadlineMs"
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
  windowMs: number = configuredStabilityWindowMs(),
): SupervisorStabilityPlan {
  const value = declaredBudget?.trim();
  if (!value || !/^\d+$/.test(value)) return { stabilityWindowMs: 0 };
  const budgetMs = Math.min(Number(value), MANAGED_RUNTIME_REBIND_TIMEOUT_MS * 5);
  // A CLI that waits this release's whole budget: the cutover (its waits, its PM2 reads, its window) ends early
  // enough to leave the rollback its reserve. An older CLI declared a shorter wait that has no such reserve: its
  // supervisor keeps the window that ends by that wait, as before.
  if (budgetMs >= updateSupervisorWaitMs(windowMs)) {
    const cutoverDeadlineMs = startedAt + budgetMs - updateRollbackReserveMs(windowMs);
    return { stabilityDeadlineMs: cutoverDeadlineMs, cutoverDeadlineMs };
  }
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
    (input.schemaVersion !== 1 && input.schemaVersion !== 2 && input.schemaVersion !== 3) ||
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
  if (input.schemaVersion === 3 || input.recoveryId !== undefined) {
    check(
      input.schemaVersion === 3 &&
        typeof input.recoveryId === "string" &&
        /^[a-f0-9]{64}$/.test(input.recoveryId) &&
        !input.rollback &&
        !declared,
      "invalid recovery request",
    );
    return { schemaVersion: 3, target, previousProcesses, recoveryId: input.recoveryId };
  }
  const rollback = input.rollback;
  // Schema 2 is a rollback and a rollback is schema 2: read as schema 1, it would be a rebind on the running release.
  if (
    (input.schemaVersion === 2) !== (rollback !== undefined) ||
    (rollback !== undefined &&
      (!rollback ||
        typeof rollback !== "object" ||
        typeof rollback.snapshotId !== "string" ||
        !SNAPSHOT_ID_PATTERN.test(rollback.snapshotId)))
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
  timeoutMs = TARGET_SETTLE_TIMEOUT_MS,
): Promise<Pm2Process[] | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sample = getProcesses();
    if (managedRuntimeMatchesTarget(previousProcesses, sample, target)) return sample;
    if (Date.now() >= deadline) return null;
    await delay(250);
  }
}

/** The ready daemon consumes the intent and starts the runner; this waits for both. */
async function waitForChannelsAfterUpgrade(
  stateDir: string,
  getProcesses: () => Pm2Process[],
  dependencies: ManagedRuntimeRebindDependencies,
): Promise<boolean> {
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.wait ?? ((ms: number) => delay(ms));
  const started = now();
  const deadline =
    started +
    withinDeadlineMs(
      dependencies.readyTimeoutMs ?? MANAGED_RUNTIME_CHANNELS_WAIT_MS,
      dependencies.cutoverDeadlineMs,
      started,
    );
  let reported = started;
  for (;;) {
    const online = getProcesses().some(
      (process) => process.name === CHANNELS_PM2_PROCESS_NAME && process.status === "online",
    );
    if (online && !readChannelsStoppedForUpgrade(stateDir)) return true;
    if (now() >= deadline) return false;
    if (now() - reported >= PROGRESS_INTERVAL_MS) {
      reported = now();
      console.error(
        formatUpdateProgress(
          "runner-wait",
          `waiting for the channel runner to come back (${Math.round((reported - started) / 1000)} s so far)`,
        ),
      );
    }
    await wait(250);
  }
}

/** What the update removed of its predecessors, as its rollback's message says it (Portuguese, a full clause). */
export function describeRemovedPredecessors(removed: readonly string[]): string {
  const names = [
    ...(removed.includes(PM2_PROCESS_NAME) ? ["daemon"] : []),
    ...(removed.includes(CHANNELS_PM2_PROCESS_NAME) ? ["runner"] : []),
  ];
  // None confirmed (the predecessors left PM2 on their own after the last read, say): the update removed nothing.
  return names.length > 0
    ? `O update já tinha removido os processos anteriores do Ravi que estavam registrados no PM2 (${names.join(" e ")})`
    : "O PM2 não confirmou nenhuma remoção de processo anterior do Ravi pelo update";
}

export async function rebindManagedRuntimeProcesses(
  previousProcesses: ManagedRuntimeProcessSnapshot[],
  target: ManagedRuntimeTarget,
  dependencies: ManagedRuntimeRebindDependencies = {},
): Promise<boolean> {
  const stateDir = dependencies.stateDir ?? getRaviStateDir();
  requireIdle(stateDir);
  // Leftovers of an interrupted upgrade settle here, so the update reaches the daemon entry.
  settleThreadFenceLeftovers(stateDir);
  assertRuntimeMaintenanceInactive(stateDir);
  if (previousProcesses.length === 0) return true;
  const readiness = await (dependencies.assertPrepared ?? runtimeReplacementReadiness)();
  // Before any stop: a pre-fence state the adoption cannot read needs a waypoint. The update never takes it by
  // itself (PR #1418): it refuses below, before PM2 is read, with the running release still serving.
  const preparedRelease =
    readiness === "adopt-on-start"
      ? (dependencies.preparedStateRelease ?? (() => readPreparedStateRelease(stateDir)))()
      : null;
  const waypoint = requiredFenceAdoptionWaypoint({ readiness, preparedRelease });
  const sourceCheckout = existsSync(join(target.cwd, ".git")) ? target.cwd : null;
  const refuseWaypoint = (runningReleaseUnknown: { reason: string; askOperator: boolean } | null = null): never => {
    throw new UpdateWaypointRequiredError(preparedRelease, target.version, sourceCheckout, runningReleaseUnknown);
  };
  // Refused at once, before PM2 is read: the update no longer goes through the waypoint by itself. A target that failed
  // after it rolled back to the waypoint, not to the release running now (the incident of PR #1418); the operator
  // takes the waypoint by hand, with the steps of the refusal.
  const githubId = releaseId(stateDir, target.cwd);
  if (githubId && waypoint) {
    throw Object.assign(
      new Error("This state requires a separately authorized waypoint before migration. Nothing stopped."),
      {
        code: UPDATE_WAYPOINT_REQUIRED,
      },
    );
  }
  if (waypoint) throw new UpdateWaypointRequiredError(preparedRelease, target.version, sourceCheckout, null, true);
  const run = dependencies.run ?? runCommand;
  // The cutover's reads end by its deadline; recovery and rollback reads are never cut by it (they must finish).
  const getProcesses =
    dependencies.getProcesses ?? (() => getPm2Processes({ strict: true, deadlineAt: dependencies.cutoverDeadlineMs }));
  const recoveryGetProcesses = dependencies.getProcesses ?? (() => getPm2Processes({ strict: true }));
  const cutoverNow = dependencies.now ?? Date.now;
  const cutoverWithin = (capMs: number) => withinDeadlineMs(capMs, dependencies.cutoverDeadlineMs, cutoverNow());
  const bunPath = dependencies.bunPath ?? process.execPath;
  const phase = dependencies.schemaPhase ?? readDaemonSchemaPhase;
  const daemon = previousProcesses.find((process) => process.name === PM2_PROCESS_NAME);
  const channels = previousProcesses.find((process) => process.name === CHANNELS_PM2_PROCESS_NAME);
  if (channels?.status === "online" && daemon?.status !== "online") return false;

  const initial = getProcesses();
  if (changedManagedProcesses(previousProcesses, initial)) return false;

  // Before any stop: whether this update can roll back, and room on the disk for its snapshot.
  let rollbackPlan = (dependencies.rollbackPlan ?? resolveUpdateRollbackPlan)({
    target,
    processes: initial,
    stateDir,
  });
  if (githubId || currentId(stateDir)) {
    check(githubId && rollbackPlan?.distribution?.to === githubId, "missing authorized recovery plan");
  }
  // Only on the first pass: after the waypoint, the flag has done its part and the waypoint's receipt decides.
  if (dependencies.declaredRunningRelease && rollbackPlan && !dependencies.afterWaypoint)
    console.error(
      `ravi update: --running-release ${dependencies.declaredRunningRelease} is not used: the daemon has a boot ` +
        `record for Ravi ${rollbackPlan.previousRelease}, which decides`,
    );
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
  // Not reached since PR #1418: a state that needs the waypoint is refused above, before PM2 is read. The hop below
  // stays until its redesign (backlog), unchanged from before.
  // The waypoint is taken by the update only with a rollback to the release that wrote this state, and never as a
  // downgrade of that release.
  const hop =
    waypoint && rollbackPlan && compareRaviVersions(rollbackPlan.previousRelease, waypoint) < 0 ? waypoint : null;
  if (waypoint && !hop) refuseWaypoint(runningReleaseUnknown);
  // A rollback starts the previous release through its own `ravi daemon start`, which stops and deletes a pre-PM2
  // service: refused before any stop while one is there.
  if (rollbackPlan) {
    const legacy = (dependencies.legacyServices ?? legacyServiceFiles)();
    if (legacy.length > 0) throw new UpdateLegacyServiceError(legacy);
  }
  // A rollback of a bun/npm global install would reinstall the previous release from npm, where Ravi is no longer
  // published: refused before any stop, and `ravi update --rollback` the same.
  if (rollbackPlan) {
    if (rollbackPlan.method !== "github")
      throw new UpdatePreviousReleaseUnavailableError({
        reason: NPM_ROLLBACK_UNSUPPORTED,
        previousRelease: rollbackPlan.previousRelease,
        targetVersion: target.version,
      });
    // planTransition verified both on-disk releases under update.lock.
    // A daemon PM2 started again since the first read runs the installed package, the target, and writes the state,
    // which the snapshot would then keep as the previous release's: the same check again. A PM2 read that fails once
    // is tried once more before the update gives up (nothing has stopped).
    let latest: Pm2Process[];
    try {
      latest = getProcesses();
    } catch {
      // no-cause: A second failure throws its own error below; one transient failure is not a reason to stop.
      await (dependencies.wait ?? ((ms: number) => delay(ms)))(1_000);
      latest = getProcesses();
    }
    const changed = changedManagedProcesses(previousProcesses, latest);
    if (changed) throw new UpdateRuntimeChangedError(changed, target.version, rollbackPlan.previousRelease);
  }
  const stores = rollbackPlan ? (dependencies.storePaths ?? updateStorePaths)(stateDir) : [];
  const snapshotPlan = rollbackPlan
    ? (dependencies.planSnapshot ?? planUpdateSnapshot)({
        stateDir,
        stores,
        keep: dependencies.keptSnapshot?.id ?? null,
        retainPrevious: Boolean(rollbackPlan.distribution),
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
  const update =
    dependencies.plannedUpdate && daemon?.status === "online" && daemon.pid > 0
      ? planUpdateRestart(
          stateDir,
          daemon.pid,
          initial.find((p) => p.name === PM2_PROCESS_NAME)?.startedAt ?? undefined,
        )
      : undefined;
  const runtimeEnv = buildPm2Env(
    {
      [UPDATE_EPOCH_ENV]: update?.restartEpoch ?? "",
      ...(rollbackPlan?.distribution && { RAVI_STATE_DIR: stateDir }),
      RAVI_BUNDLE: target.bundlePath,
      RAVI_DAEMON_CWD: target.cwd,
      RAVI_PM2_EXECUTABLE: bunPath,
    },
    { inheritPath: predecessorPath(PM2_PROCESS_NAME) },
  );
  runtimeEnv[MANAGED_RUNTIME_REBIND_ENV] = "";
  runtimeEnv.RAVI_REPO = existsSync(join(target.cwd, ".git")) ? target.cwd : "";
  const runnerEnv = { ...(dependencies.runnerEnv ?? buildRunnerPm2Env)(), ...buildChannelsPm2Env(bunPath) };
  const execute = async (args: string[], env = runtimeEnv, cwd?: string): Promise<number> => {
    assertRuntimeMaintenanceInactive(stateDir);
    const result = await run("pm2", args, { cwd, env, stream: false });
    return result.success ? 0 : 1;
  };
  const save = () => execute(["save", "--force"]);
  const predecessor = initial.find((process) => process.name === PM2_PROCESS_NAME);
  const sameOwner = (pmId: number) =>
    predecessor &&
    pmId === predecessor.pm_id &&
    getProcesses().some(
      (entry) =>
        entry.name === PM2_PROCESS_NAME &&
        entry.pm_id === pmId &&
        entry.pid === predecessor.pid &&
        entry.startedAt === predecessor.startedAt &&
        entry.createdAt === predecessor.createdAt &&
        entry.status === "online",
    );
  const prepareStop = () => {
    if (!update) return true;
    if (!predecessor || !sameOwner(predecessor.pm_id)) return false;
    try {
      update.beforeStop();
      return true;
    } catch (error) {
      console.error("ravi update: cannot prepare daemon checkpoint", error);
      return false;
    }
  };
  // Every delete goes through the guarded PM2 delete (#1516). The planned update checkpoint (#1464)
  // is cancelled when the daemon it was taken for is still the same live owner after a failed delete.
  const deleteRegistration = async (pmId: number, name: string, replacingDaemon: boolean): Promise<number> => {
    const checkpoint = replacingDaemon ? update : undefined;
    if (checkpoint && !sameOwner(pmId)) {
      checkpoint.cancelFailedStop();
      return 1;
    }
    const removal = await guardedPm2Delete(
      pmId,
      name,
      getProcesses,
      async () => (await execute(["delete", String(pmId)])) === 0,
    );
    const result = removal.ok ? 0 : 1;
    if (result !== 0 && checkpoint && sameOwner(pmId)) checkpoint.cancelFailedStop();
    return result;
  };
  const remove = async (name: string, removed?: string[]): Promise<number> => {
    const registrations = getProcesses().filter((entry) => entry.name === name);
    if (update && name === PM2_PROCESS_NAME && registrations.length !== 1) {
      update.cancelFailedStop();
      return 1;
    }
    for (const process of registrations) {
      if (rollbackPlan?.distribution && removed) {
        const tx = pending(stateDir);
        check(
          tx && tx.removing.some((p) => p.pid === process.pid && p.name === process.name),
          "unknown predecessor before removal",
        );
        removalEvidence([process], tx.removing);
      }
      if ((await deleteRegistration(process.pm_id, process.name, name === PM2_PROCESS_NAME)) !== 0) return 1;
      if (removed && !removed.includes(name)) removed.push(name);
    }
    return 0;
  };
  // The predecessors this update removed, each one only after PM2 confirmed its delete: what a later rollback says.
  const removedPredecessors: string[] = [];
  const asManaged = (process: Pm2Process): ManagedDaemonProcess => ({
    name: process.name,
    pmId: process.pm_id,
    pid: process.pid,
    status: process.status,
    startedAt: process.startedAt ?? undefined,
  });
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

  // Checked again just before the stop: a pre-PM2 service that appeared since the first check refuses here, with
  // nothing stopped yet. Best effort: the PM2 reads of the removals below run after this check.
  if (rollbackPlan) {
    const legacy = (dependencies.legacyServices ?? legacyServiceFiles)();
    if (legacy.length > 0) throw new UpdateLegacyServiceError(legacy);
  }
  // Legacy owners do not hold the schema lock. They cannot coexist with a new
  // writer, even while PM2 reports both processes online.
  // On a pre-fence database the runner comes back through the ready daemon that adopted,
  // whichever start that is: the intent is written before its registration goes.
  let intakeIntent: ReturnType<typeof recordChannelsStoppedForUpgrade> | undefined;
  const channelsViaDaemon = readiness === "adopt-on-start" && channels?.status === "online";
  // Set before the runner's delete is attempted: an exception after PM2 removed it (a failed re-read) must still
  // restore intake or keep a recovery intent, even though the removal was never confirmed (B30).
  let intakeTouched = false;
  const stopIntake = async (removed?: string[]) => {
    if (!prepareStop()) return 1;
    try {
      if (channelsViaDaemon) intakeIntent = recordChannelsStoppedForUpgrade(stateDir, "update");
      intakeTouched = true;
      const result = await remove(CHANNELS_PM2_PROCESS_NAME, removed);
      if (result !== 0) update?.cancelFailedStop();
      return result;
    } catch (error) {
      update?.cancelFailedStop();
      throw error;
    }
  };
  // After a partial cut, never roll back the state or touch the replacement
  // daemon. Only a single, verified owner can tell us which runner is compatible.
  // `predecessorOnly`: after a refused cutover, only the preserved predecessor may take the runner back.
  // A successor that never proved ready must not receive intake.
  const restoreIntake = async (restoreOptions: { predecessorOnly?: boolean } = {}) => {
    if (channels?.status !== "online" || (!intakeTouched && !removedPredecessors.includes(CHANNELS_PM2_PROCESS_NAME)))
      return;
    let restored = false;
    try {
      const current = getProcesses();
      const owners = current.filter((p) => p.name === PM2_PROCESS_NAME);
      const owner = owners[0] && { ...owners[0] };
      if (owners.length !== 1 || !owner || owner.status !== "online") return;
      const bundle = managedRuntimeBundlePath(owner);
      const serving = resolveManagedRuntimeTargetFromBundle(bundle);
      if (!serving || ![managedRuntimeBundlePath(predecessor), target.bundlePath].includes(serving.bundlePath)) return;
      if (
        restoreOptions.predecessorOnly &&
        (!predecessor ||
          owner.pm_id !== predecessor.pm_id ||
          serving.bundlePath !== managedRuntimeBundlePath(predecessor))
      )
        return;
      const verified = (entries: Pm2Process[]) => {
        const active = entries.filter((p) => p.name === PM2_PROCESS_NAME);
        const live = active[0];
        if (
          active.length !== 1 ||
          !live ||
          live.pm_id !== owner.pm_id ||
          live.pid !== owner.pid ||
          live.startedAt !== owner.startedAt ||
          live.createdAt !== owner.createdAt ||
          live.status !== "online"
        )
          return false;
        const identity = buildManagedRuntimeIdentity(entries, serving.bundlePath, -1, { stateDir }).daemon;
        return identity.matchesCli === true && identity.runningVersion === serving.version;
      };
      if (!verified(current)) return;
      if (!current.some((p) => p.name === CHANNELS_PM2_PROCESS_NAME)) {
        const args = buildChannelsPm2StartArgs({ bundlePath: serving.bundlePath, bunPath, processes: current });
        const latest = getProcesses();
        if (!verified(latest) || latest.some((p) => p.name === CHANNELS_PM2_PROCESS_NAME)) return;
        if (
          (await execute(
            args,
            buildPm2Env(
              {
                ...runtimeEnv,
                ...runnerEnv,
                [UPDATE_EPOCH_ENV]: "",
                RAVI_BUNDLE: serving.bundlePath,
                RAVI_DAEMON_CWD: serving.cwd,
                RAVI_REPO: existsSync(join(serving.cwd, ".git")) ? serving.cwd : "",
              },
              { inheritPath: predecessorPath(CHANNELS_PM2_PROCESS_NAME) },
            ),
            serving.cwd,
          )) !== 0
        )
          return;
      }
      const ready = await waitForManagedRuntimeTarget([channels], serving, recoveryGetProcesses);
      const runners = ready?.filter((p) => p.name === CHANNELS_PM2_PROCESS_NAME);
      if (!runners || runners.length !== 1) return;
      const { pm_id, pid, startedAt, createdAt } = runners[0]!;
      // Validate both members in the last PM2 sample, including the runner
      // receipt. A new registration with the same name is not the one we waited for.
      const pairStillVerified = (sample: Pm2Process[]) => {
        const sampleRunners = sample.filter((p) => p.name === CHANNELS_PM2_PROCESS_NAME);
        const runner = sampleRunners[0];
        return (
          verified(sample) &&
          sampleRunners.length === 1 &&
          !!runner &&
          runner.pm_id === pm_id &&
          runner.pid === pid &&
          runner.startedAt === startedAt &&
          runner.createdAt === createdAt &&
          managedRuntimeMatchesTarget([channels], sample, serving, { stateDir })
        );
      };
      if (!pairStillVerified(getProcesses())) return;
      if ((await save()) !== 0) return;
      // A successful save does not show the verified pair is still online when it returns.
      if (!pairStillVerified(getProcesses())) return;
      if (intakeIntent) completeChannelsUpgradeIntent(stateDir, intakeIntent);
      restored = true;
    } catch (error) {
      console.error("ravi update: could not verify intake restoration", error);
    } finally {
      if (!restored) {
        try {
          recordChannelsStoppedForUpgrade(stateDir, "update-refused", { onlyIfAbsent: true });
        } catch (error) {
          console.error("ravi update: could not record intake recovery intent", error);
        }
        console.error(
          "ravi update: intake recovery unverified. Check daemon ownership and ravi-channels before retrying.",
        );
      }
    }
  };
  if (rollbackPlan?.distribution) {
    const store = new ReleaseStore(stateDir);
    launchEnv(target, stateDir, bunPath, process.env);
    requireRecoveryCapabilities(store, rollbackPlan.distribution, bunPath);
    if (store.isLegacyHop(rollbackPlan.distribution)) {
      // Before anything stops: the PATH link is this A's and replaceable (B5), and the broker the
      // runner probe uses is this installation's (B9).
      requireRecordedPathEligible(stateDir, store.legacy(rollbackPlan.distribution.from)!.root);
      requireStateBroker(stateDir, process.env.NATS_URL);
    }
    if (rollbackPlan.distribution.active === null || migratedPredecessor(stateDir, rollbackPlan.distribution.from))
      await legacyRunnerEvidence(stateDir, initial);
    check(!changedManagedProcesses(previousProcesses, getProcesses()), "processes changed before stop");
    store.reauthorize(rollbackPlan.distribution.from);
    store.reauthorize(rollbackPlan.distribution.to, true);
    agreedStores(stateDir, process.env, undefined, stores);
    begin(
      stateDir,
      rollbackPlan.distribution,
      previousProcesses,
      initial,
      undefined,
      store.isLegacyHop(rollbackPlan.distribution),
    );
  }
  // A distribution update (#1516) and a planned update checkpoint (#1464) share one stop: the intake
  // goes first and records its intent, then the daemon. A distribution failure is recovered by the
  // distribution journal, which owns both predecessors; any other failure restores the intake here.
  if (!coordinated) {
    if (rollbackPlan?.distribution) {
      try {
        updateTestCut(stateDir, "before-stop-a");
        if (
          (await stopIntake(removedPredecessors)) !== 0 ||
          (await remove(PM2_PROCESS_NAME, removedPredecessors)) !== 0
        )
          throw new Error("PM2 removal failed");
      } catch (cause) {
        const remaining = getProcesses();
        if (!changedManagedProcesses(previousProcesses, remaining)) {
          finish(stateDir, rollbackPlan.distribution.active);
        } else {
          // Recover only provable predecessors. No snapshot or target writes exist yet.
          const { recoverInterrupted } = await import("./distribution/recovery.js");
          const outcome = await recoverInterrupted(
            recoveryStoreFor(stateDir, rollbackPlan.distribution),
            pending(stateDir)!,
            {
              getProcesses: recoveryGetProcesses,
              run,
              bunPath,
              pidAlive: (pid) => !gone(pid),
              schemaPhase: phase,
              env: { ...process.env, RAVI_STATE_DIR: stateDir },
            },
          );
          if (!outcome.ok) throw new Error(outcome.message, { cause });
        }
        throw cause;
      }
    } else {
      // A runner delete can take effect before its confirmation fails: restore intake (or keep its recovery
      // intent) on a refused or thrown runner stop too, not only on a failed daemon stop (B30).
      let intakeStopped: number;
      try {
        intakeStopped = await stopIntake(removedPredecessors);
      } catch (error) {
        await restoreIntake();
        throw error;
      }
      if (intakeStopped !== 0) {
        await restoreIntake();
        return false;
      }
      let stopped = false;
      try {
        stopped = (await remove(PM2_PROCESS_NAME, removedPredecessors)) === 0;
        if (!stopped) return false;
      } catch (error) {
        console.error("ravi update: could not verify daemon stop", error);
        return false;
      } finally {
        if (!stopped) await restoreIntake();
      }
    }
  }

  // From here A is stopped. Any failure before the target starts must still bring A back, so it is
  // carried into the guarded block below (which rolls back) instead of escaping with A down.
  let earlyFailure: unknown = null;
  if (rollbackPlan?.distribution) {
    try {
      // PM2's saved list holds no Ravi while the stores are copied (the forward window): nothing it lists may
      // be resurrected on a state whose snapshot is being taken.
      check((await save()) === 0, "cannot persist stopped PM2 state before update");
      checkSavedProcesses(stateDir, [], bunPath);
      checkSavedTopology(stateDir, getProcesses(), false);
      updateTestCut(stateDir, "after-stop-a");
    } catch (cause) {
      earlyFailure = cause;
    }
  }
  const warnings: string[] = [...(dependencies.carriedWarnings ?? [])];
  const stoppedPids = initial
    .filter((process) => process.name === PM2_PROCESS_NAME || process.name === CHANNELS_PM2_PROCESS_NAME)
    .map((process) => process.pid);
  // Nothing owns the state and the target has not started: the snapshot is the previous release's state.
  const snapshot =
    !earlyFailure && rollbackPlan && snapshotPlan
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
        })
      : null;
  if (!earlyFailure && rollbackPlan?.distribution) {
    try {
      updateTestCut(stateDir, "after-snapshot");
    } catch (cause) {
      earlyFailure = cause;
    }
  }

  const replace = async (): Promise<boolean> => {
    const daemonStart = plan.find((step) => step.action === "start" && step.processName === PM2_PROCESS_NAME);
    if (daemonStart) {
      let result: Awaited<ReturnType<typeof performSupervisedDaemonRestart>>;
      try {
        result = await performSupervisedDaemonRestart({
          list: () =>
            getProcesses()
              .filter((process) => process.name === PM2_PROCESS_NAME)
              .map(asManaged),
          start: ({ force }) => {
            const args = [...daemonStart.args];
            if (force) args.splice(args.indexOf("--"), 0, "--force");
            const daemonStateDir = resolve(daemonPm2Cwd(target.bundlePath), stateDir);
            return execute(args, buildPm2Env(runtimeEnv, { daemonStateDir }), target.cwd);
          },
          deletePmId: (pmId) =>
            deleteRegistration(
              pmId,
              getProcesses().find((entry) => entry.pm_id === pmId)?.name ?? PM2_PROCESS_NAME,
              pmId === predecessor?.pm_id,
            ),
          save,
          beforePredecessorStop: () => stopIntake(removedPredecessors),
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
          deadlineMs: dependencies.cutoverDeadlineMs,
          progress: (waitedMs) =>
            console.error(
              formatUpdateProgress(
                "boot-wait",
                `waiting for Ravi ${target.version}'s daemon to report ready (${Math.round(waitedMs / 1000)} s so far)`,
              ),
            ),
        });
      } catch (error) {
        // The supervisor threw, possibly after its intake stop removed the runner (B30): the same restoration as
        // a refused cutover, under a single verified owner only, otherwise the recovery intent is kept.
        await restoreIntake({ predecessorOnly: true });
        throw error;
      }
      if (!result.ok) {
        // A refused cutover can leave intake removed while a daemon still serves. Restore it
        // only under a single verified owner; otherwise keep the recovery intent and report it.
        await restoreIntake({ predecessorOnly: true });
        return false;
      }
      if (!result.readySuccessor) return false;
      readyDaemon = result.readySuccessor;
      if (!daemonStillReady(getProcesses())) return false;
    }

    const channelStart = plan.find((step) => step.action === "start" && step.processName === CHANNELS_PM2_PROCESS_NAME);
    if (channelsViaDaemon) {
      if (!(await waitForChannelsAfterUpgrade(stateDir, getProcesses, dependencies))) return false;
    } else if (
      channelStart &&
      (await execute(
        channelStart.args,
        buildPm2Env(
          { ...runtimeEnv, ...runnerEnv, [UPDATE_EPOCH_ENV]: "" },
          { inheritPath: predecessorPath(CHANNELS_PM2_PROCESS_NAME) },
        ),
        target.cwd,
      )) !== 0
    )
      return false;
    if (
      !(await waitForManagedRuntimeTarget(
        previousProcesses,
        target,
        getProcesses,
        cutoverWithin(TARGET_SETTLE_TIMEOUT_MS),
      ))
    )
      return false;
    if (!daemonStillReady(getProcesses())) return false;
    if ((await save()) !== 0) return false;
    if (rollbackPlan?.distribution) {
      checkSavedProcesses(stateDir, getProcesses(), bunPath);
      checkSavedTopology(stateDir, getProcesses(), true);
      advance(stateDir, "saved");
    }
    const converged = (processes: Pm2Process[]) =>
      daemonStillReady(processes) && managedRuntimeMatchesTarget(previousProcesses, processes, target);
    if (!converged(getProcesses())) return false;
    if (rollbackPlan?.distribution) updateTestCut(stateDir, "after-start-b");
    const clock = dependencies.now ?? Date.now;
    const windowMs = boundedStabilityWindowMs({
      windowMs: resolveStabilityWindowMs(dependencies),
      deadlineMs: dependencies.stabilityDeadlineMs,
      now: clock(),
    });
    // B12: B is never confirmed on the first hop with a window below the floor (an env of 0 or a spent
    // budget): that is a non-converged B, which goes back to A.
    if (
      dependencies.stabilityWindowMs === undefined &&
      rollbackPlan?.distribution &&
      legacyFirstHop(stateDir, rollbackPlan.distribution) &&
      windowMs < FIRST_HOP_MINIMUM_STABILITY_WINDOW_MS
    ) {
      warnings.push(`the stability window left (${windowMs} ms) is below the first hop's floor`);
      return false;
    }
    // B12: on the first hop the window must REALLY last (a monotonic clock), whatever the reads cost.
    const firstHop =
      dependencies.stabilityWindowMs === undefined &&
      Boolean(rollbackPlan?.distribution && legacyFirstHop(stateDir, rollbackPlan.distribution));
    const startedAt = performance.now();
    const held = await observeStableManagedRuntime({
      getProcesses,
      isConverged: converged,
      windowMs,
      now: clock,
      wait: dependencies.wait ?? ((ms: number) => delay(ms)),
    });
    if (held && firstHop && performance.now() - startedAt < FIRST_HOP_MINIMUM_STABILITY_WINDOW_MS) {
      warnings.push("the stability window did not really last the first hop's floor");
      return false;
    }
    return held;
  };

  if (!rollbackPlan) return replace();
  const record = (
    outcome: UpdateSupervisorResult["outcome"],
    message: string,
    extra: Partial<Pick<UpdateSupervisorResult, "restoredAt" | "candidateDir" | "commands" | "rollbackStep">> = {},
  ) => {
    console.error(`ravi update: ${message}`);
    try {
      recordUpdateSupervisorResult(stateDir, {
        outcome,
        targetRelease: target.version,
        previousRelease: rollbackPlan.previousRelease,
        snapshotId: snapshot?.id ?? null,
        snapshotAt: snapshot?.createdAt ?? null,
        restoredAt: extra.restoredAt ?? null,
        candidateDir: extra.candidateDir ?? null,
        message,
        commands: extra.commands ?? [],
        warnings,
        ...(extra.rollbackStep ? { rollbackStep: extra.rollbackStep } : {}),
      });
    } catch (cause) {
      console.error(`ravi update: could not record the supervisor result: ${(cause as Error).message}`);
    }
  };
  /**
   * Back to the release that wrote the state: from `manifest`, or, with none, on that state untouched (the update
   * stopped both processes but took no snapshot). `headline` replaces "the target did not converge".
   */
  const rollBack = async (
    reason: string,
    manifest: UpdateSnapshotManifest | null,
    headline = `Ravi ${target.version} did not converge (${reason})`,
  ): Promise<void> => {
    let outcome: UpdateRollbackOutcome;
    try {
      outcome = await (dependencies.rollBack ?? rollBackUpdate)({
        // Its messages name only what this update removed: a runner PM2 never listed is not said to be removed.
        updateStopped: describeRemovedPredecessors(removedPredecessors),
        stateDir,
        plan: rollbackPlan,
        manifest,
        ...(manifest ? {} : { stoppedPids }),
        previousProcesses,
        bunPath,
        run,
        getProcesses: recoveryGetProcesses,
        pidAlive: (pid) => !gone(pid),
        now: dependencies.now,
        wait: dependencies.wait,
        schemaPhase: phase,
        stabilityWindowMs: dependencies.rollbackStabilityWindowMs ?? resolveStabilityWindowMs({}),
        ...dependencies.rollbackOverrides,
      });
    } catch (cause) {
      // Never an unrecorded end: the result names where to look for what the rollback did.
      const snapshotDir = manifest ? join(updateSnapshotsDir(stateDir), manifest.id) : null;
      outcome = {
        ok: false,
        step: "unknown",
        message: snapshotDir
          ? `the rollback threw (${(cause as Error).message}). Whether the state was restored is in ` +
            `${join(snapshotDir, "restore.json")}; the snapshot is in ${snapshotDir}.`
          : `bringing Ravi ${rollbackPlan.previousRelease} back threw (${(cause as Error).message}); the state is untouched.`,
        commands: snapshotDir
          ? ["ravi daemon status", "pm2 jlist", `cat ${join(snapshotDir, "restore.json")}`]
          : [
              "Inspect the verified local recovery package before restarting.",
              "ravi daemon start",
              ...(rollbackPlan.channelsOnline ? ["ravi channels start"] : []),
              "ravi daemon status",
            ],
        restoredAt: null,
        candidateDir: null,
      };
    }
    if (outcome.ok) {
      record(
        "rolled-back",
        manifest && !outcome.restoredAt
          ? // N13: nothing was copied back (the stores were byte-identical to the snapshot): say so, no nulls.
            `${headline}. The update rolled back: Ravi ${rollbackPlan.previousRelease} runs again on its own state; ` +
              `Ravi ${target.version} never wrote it, so nothing was restored or set aside.`
          : manifest
            ? `${headline}. The update rolled back: Ravi ${rollbackPlan.previousRelease} ` +
              `runs again on its state as of ${manifest.createdAt}. What Ravi ${target.version} wrote between ` +
              `${manifest.createdAt} and ${outcome.restoredAt} is not in the live state; its files are kept in ` +
              `${outcome.candidateDir}.`
            : `${headline}. Ravi ${rollbackPlan.previousRelease} runs again on its untouched state; nothing else ` +
              "changed. Run the update again once the snapshot can be taken.",
        { restoredAt: outcome.restoredAt, candidateDir: outcome.candidateDir },
      );
      return;
    }
    record("rollback-failed", `${headline}, and ${describeRollbackFailure(outcome)}`, {
      restoredAt: outcome.restoredAt,
      candidateDir: outcome.candidateDir,
      commands: outcome.commands,
      rollbackStep: outcome.step,
    });
  };
  // Both processes of the release that wrote the state are stopped. Without its snapshot nothing new starts on that
  // state (neither a waypoint nor the target, on any pass): it is untouched, and that release comes back on it by
  // itself (the installed package is the target's by now). A stopped process that never exits, or a release that
  // cannot be installed or started again, leaves the host stopped; the result names the commands.
  if (!snapshot) {
    await rollBack(
      "",
      null,
      (hop ? `The state needs the waypoint Ravi ${hop}, but no` : "No") +
        ` snapshot of Ravi ${rollbackPlan.previousRelease}'s state could be taken ` +
        `(${warnings.join("; ") || (earlyFailure ? (earlyFailure as Error).message : "unknown reason")}), so ${hop ? "neither the waypoint nor " : ""}Ravi ` +
        `${target.version} was ${hop ? "" : "not "}started`,
    );
    return false;
  }

  if (hop) {
    check(rollbackPlan.method !== "github", "manual waypoint required");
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
        getProcesses: recoveryGetProcesses,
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
              `Reinstall Ravi ${target.version} from a signed GitHub release (docs/start/install)`,
              "ravi daemon status",
              `ravi update --version ${target.version}`,
            ],
          },
        );
        return false;
      }
      await rollBack(`the waypoint Ravi ${hop} failed at ${outcome.step}: ${outcome.message}`, snapshot);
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
    const runnerLeftAfterWaypoint = (pids: number[]) =>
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
    const secondPassAt = Date.now();
    try {
      // The waypoint started the runner only for its boot record: one that was stopped before stays stopped. Removed
      // is not gone: the next pass takes its snapshot only once that runner's process has exited too.
      if (channels?.status !== "online") {
        const runnerPids = getProcesses()
          .filter((process) => process.name === CHANNELS_PM2_PROCESS_NAME && process.pid > 0)
          .map((process) => process.pid);
        if ((await remove(CHANNELS_PM2_PROCESS_NAME)) !== 0) {
          afterWaypoint("PM2 could not remove the waypoint's channel runner");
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
      });
      // Every end of that pass is recorded, also one that returned before it could roll back.
      if (!converged && !readUpdateSupervisorResult(secondPassAt, stateDir))
        afterWaypoint("PM2 changed before it could stop the waypoint's processes");
      return converged;
    } catch (cause) {
      // A pass that recorded its own end (a rollback to the waypoint, say) keeps it.
      if (!readUpdateSupervisorResult(secondPassAt, stateDir)) afterWaypoint((cause as Error).message);
      return false;
    }
  }

  let converged: boolean;
  let pathPending: string | null = null;
  try {
    if (earlyFailure) throw earlyFailure;
    if (rollbackPlan.distribution) advance(stateDir, "switching", snapshot);
    converged = await replace();
    if (converged && rollbackPlan.distribution) {
      const pair = rollbackPlan.distribution;
      const store = new ReleaseStore(stateDir);
      rollbackPackage(store, pair, rollbackPlan.previousRelease, target.version);
      advance(stateDir, "promoting");
      store.activate(pair.to, pair.active, (bundle) => {
        const processes = getProcesses();
        return (
          bundle === target.bundlePath &&
          daemonStillReady(processes) &&
          managedRuntimeMatchesTarget(previousProcesses, processes, target, { stateDir })
        );
      });
      const confirmed = getProcesses();
      check(
        daemonStillReady(confirmed) && managedRuntimeMatchesTarget(previousProcesses, confirmed, target, { stateDir }),
        "runtime lost readiness before receipt",
      );
      const closed = closeConfirmedHop(stateDir, pair, managedRuntimeSnapshot(confirmed), dependencies.relinkPath);
      if (!closed.ok) pathPending = closed.reason;
      else if (closed.pathChanged)
        warnings.push("the ravi command on PATH was changed by the operator since the hop began; left as is");
    }
  } catch (error) {
    await rollBack(`the rebind failed: ${(error as Error).message}`, snapshot);
    throw error;
  }
  if (pathPending) {
    record(
      "failed",
      `Ravi ${target.version} is up and active, but the ravi command on PATH could not be moved to it (${pathPending}). ` +
        "The update is NOT finished and nothing was rolled back. Fix the cause (disk space, permissions), then run: " +
        "bun ravi-bootstrap.js --recover --execute",
    );
    return false;
  }
  if (converged) {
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
  await rollBack("it did not converge, or did not stay up for the stability window", snapshot);
  return false;
}

/**
 * The predecessors are gone and no daemon owns the stores: copy them. A
 * snapshot that cannot be taken says why, and the update starts nothing new on
 * that state: the release that wrote it comes back on it, untouched.
 */
/** B6: a first-hop recovery reads only local facts (never the catalog); any other update keeps the catalog store. */
/**
 * The supervisor's last step of a confirmed hop. First hop: the user's `ravi` moves to B BEFORE the journal
 * closes (see legacy-path.ts); a move that fails leaves the hop pending with the mark (B5), never committed with
 * `ravi` still running A, and R's repair finishes it (first-hop-repair.ts). Every other hop closes at once.
 */
export function closeConfirmedHop(
  stateDir: string,
  pair: Transition,
  confirmed: ManagedRuntimeProcessSnapshot[],
  relinkPath?: ManagedRuntimeRebindDependencies["relinkPath"],
): { ok: true; pathChanged: boolean } | { ok: false; reason: string } {
  const path = pair.active === null ? settleFirstHopPath(stateDir, relinkPath) : null;
  if (path && !path.ok) {
    markPathPending(stateDir);
    return { ok: false, reason: path.reason };
  }
  finish(stateDir, pair.to, confirmed);
  return { ok: true, pathChanged: Boolean(path?.ok && path.outcome === "changed") };
}

export function recoveryStoreFor(stateDir: string, pair: Transition): ReleaseStore {
  return legacyFirstHop(stateDir, pair) ? ReleaseStore.recovery(stateDir) : new ReleaseStore(stateDir);
}

// The first hop from a recorded legacy global install (A outside the catalog, no managed pointer).
// V4: once the journal exists, its record (written at `begin`) decides; the legacy record file is read
// only before that, so it becoming unreadable mid-hop never switches the first hop's rules off.
export function legacyFirstHop(stateDir: string, pair: Transition | undefined): boolean {
  if (!pair || pair.active !== null) return false;
  // B21: a read that fails is never "not a legacy hop" (that would switch the first hop's rules off
  // mid-hop): the error goes up and the caller fails closed (refusal before stopping, or a return to A).
  const recorded = journalLegacyHop(stateDir, pair);
  if (recorded !== null) return recorded;
  return ReleaseStore.recovery(stateDir).isLegacyHop(pair);
}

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
}): Promise<UpdateSnapshotManifest | null> {
  const now = input.dependencies.now ?? Date.now;
  const wait = input.dependencies.wait ?? ((ms: number) => delay(ms));
  const pids = input.pids.filter((pid) => pid > 0);
  const deadline = now() + withinDeadlineMs(SNAPSHOT_EXIT_TIMEOUT_MS, input.dependencies.cutoverDeadlineMs, now());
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
      withinDeadlineMs(SNAPSHOT_LOCK_TIMEOUT_MS, input.dependencies.cutoverDeadlineMs, now()),
    );
  } catch (cause) {
    input.warnings.push(
      `a process still owns the state stores (${(cause as Error).message}), so no snapshot was taken`,
    );
    return null;
  }
  try {
    if (input.rollbackPlan.distribution) {
      const tx = pending(input.stateDir);
      check(tx, "missing snapshot transaction");
      agreedStores(input.stateDir, process.env, tx.storeHash, input.stores);
    }
    const snapshot = (input.dependencies.takeSnapshot ?? takeUpdateSnapshot)({
      stateDir: input.stateDir,
      stores: input.stores,
      method: input.plan.method,
      previousRelease: input.rollbackPlan.previousRelease,
      distribution: input.rollbackPlan.distribution,
      targetRelease: input.target.version,
      keep: input.dependencies.keptSnapshot?.id ?? null,
      legacyHop: legacyFirstHop(input.stateDir, input.rollbackPlan.distribution),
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
  options: { declaredRunningRelease?: string | null; rollback?: { snapshotId: string }; recoveryId?: string } = {},
): { command: string; args: string[]; cwd: string; env: Record<string, string> } {
  // A rollback goes as schema 2: a supervisor from before `ravi update --rollback` refuses it, stopping nothing.
  const request: ManagedRuntimeRebindRequest = options.recoveryId
    ? { schemaVersion: 3, target, previousProcesses: managedRuntimeSnapshot(processes), recoveryId: options.recoveryId }
    : options.rollback
      ? { schemaVersion: 2, target, previousProcesses: managedRuntimeSnapshot(processes), rollback: options.rollback }
      : {
          schemaVersion: 1,
          target,
          previousProcesses: managedRuntimeSnapshot(processes),
          ...(options.declaredRunningRelease ? { declaredRunningRelease: options.declaredRunningRelease } : {}),
        };
  // Resolve the caller's state before switching cwd. Pin Bun before composeRuntimeCliEnv derives PATH from it.
  const stateDir = resolve(getRaviStateDir({ ...process.env, ...baseEnv }));
  const githubId = releaseId(stateDir, target.cwd);
  let env = composeRuntimeCliEnv({
    ...(baseEnv as Record<string, string>),
    RAVI_BUNDLE: target.bundlePath,
    RAVI_DAEMON_CWD: target.cwd,
    ...(githubId && { RAVI_PM2_EXECUTABLE: process.execPath }),
  });
  if (githubId) {
    // Clean the merged environment before adding the new request. launchEnv drops any inherited request.
    env = launchEnv(target, stateDir, process.execPath, env) as Record<string, string>;
  } else {
    if (existsSync(join(target.cwd, ".git"))) env.RAVI_REPO = target.cwd;
    else delete env.RAVI_REPO;
    if (env.RAVI_STATE_DIR) env.RAVI_STATE_DIR = stateDir;
  }
  env[MANAGED_RUNTIME_REBIND_ENV] = encodeManagedRuntimeRebindRequest(request);
  // The same wait the CLI keeps (`superviseManagedRuntimeRebind`), for the window this supervisor will use.
  env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV] = String(updateSupervisorWaitMs(configuredStabilityWindowMs(env)));
  const args = githubId
    ? ["--no-install", "--no-env-file", "--config=/dev/null", target.bundlePath]
    : [target.bundlePath];
  return { command: process.execPath, args, cwd: target.cwd, env };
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
  startDirectory: string = process.cwd(),
): Promise<boolean> {
  if (env[MANAGED_RUNTIME_REBIND_ENV]) {
    // A state directory a CLI passed as relative (an older one does) means the directory this supervisor started in:
    // anchored before leaving it, so the lock, the log and the result stay the state that CLI chose.
    if (env.RAVI_STATE_DIR) env.RAVI_STATE_DIR = resolve(startDirectory, env.RAVI_STATE_DIR);
    leave();
  }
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
    if (request.recoveryId) {
      const { superviseRecovery } = await import("./distribution/recovery.js");
      const { getRuntimeBootObservation } = await import("./runtime-process-identity.js");
      const state = getRaviStateDir();
      assertRuntimeMaintenanceInactive(state);
      const outcome = await superviseRecovery(
        new ReleaseStore(state),
        request.recoveryId,
        request.target,
        getRuntimeBootObservation(),
        {
          getProcesses: () => getPm2Processes({ strict: true }),
          run: runManagedRuntimeCommand,
          bunPath: process.execPath,
          env: process.env,
          pidAlive: (pid) => processExitState(pid) !== "exited",
        },
      );
      if (!outcome.ok) throw new Error("Offline recovery did not converge");
      return true;
    }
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
        const code = (error as { code?: unknown } | null)?.code;
        if (code === UPDATE_ROLLBACK_UNAVAILABLE || code === UPDATE_LEGACY_SERVICE || code === UPDATE_NPM_UNSUPPORTED)
          throw recordSupervisorRefusal(code, (error as Error).message);
        throw error;
      }
      if (!rolledBack) throw new Error("ravi update --rollback did not bring the previous release back");
      return true;
    }
    // The CLI started waiting when it spawned this process.
    const plan = supervisorStabilityPlan(declaredBudget, Date.now() - process.uptime() * 1000);
    let converged: boolean;
    try {
      converged = await rebind(request.previousProcesses, request.target, {
        ...plan,
        plannedUpdate: true,
        ...(request.declaredRunningRelease ? { declaredRunningRelease: request.declaredRunningRelease } : {}),
      });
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

/** PM2 started a managed process again after the update read it, before any stop or snapshot. */
export class UpdateRuntimeChangedError extends Error {
  readonly code = UPDATE_RUNTIME_CHANGED;
  constructor(changed: string, targetVersion: string, previousRelease: string) {
    super(
      `${UPDATE_RUNTIME_CHANGED}: PM2 started Ravi again after the update read the managed processes (${changed}). A ` +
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
  /** The CLI's wait ended while the supervisor still ran (converging or rolling back): no result yet. */
  timedOut?: boolean;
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
    recoveryId?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<ManagedRuntimeSupervisorOutcome> {
  const startedAt = Date.now();
  // Release routing can refuse the launch before the child takes ownership of the log.
  const invocation = buildManagedRuntimeRebindSupervisorInvocation(target, processes, options.env, options);
  const log = openSupervisorLog(stateDir);
  const { converged, timedOut } = await superviseManagedRuntimeRebind(invocation, log?.fd, log?.path);
  return {
    converged,
    // The CLI stopped waiting while the supervisor still ran (it may be rolling back): not a result yet.
    timedOut,
    // A refusal is recorded before any stop, so only an unconverged run can carry one.
    refusal: converged ? null : readSupervisorRefusal(startedAt, stateDir),
    result: readUpdateSupervisorResult(startedAt, stateDir),
    logPath: log?.path ?? null,
  };
}

/**
 * Shows the supervisor's progress while the CLI waits. The terminal gets only the CLI's own fixed text: when the
 * supervisor log announces a step (a progress line with a known code, `progressCodeOf`), that step's message
 * (`terminalProgressText`); nothing written after the code and nothing else of the private log ever reaches it.
 * Every `noticeMs` this process repeats the last announced step with how long it has lasted, on its own clock, so a
 * supervisor blocked in a PM2 read does not stop the notices. Best effort and idempotent: a read error stops the
 * reading once (the notices go on), and stop closes the log once.
 */
export function followSupervisorLog(
  path: string | undefined,
  write: (text: string) => void = (text) => process.stderr.write(text),
  options: {
    pollMs?: number;
    noticeMs?: number;
    now?: () => number;
    every?: (tick: () => void, ms: number) => { clear(): void };
  } = {},
): () => void {
  if (!path) return () => {};
  const now = options.now ?? Date.now;
  const every =
    options.every ??
    ((tick: () => void, ms: number) => {
      const handle = setInterval(tick, ms);
      handle.unref?.();
      return { clear: () => clearInterval(handle) };
    });
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
  } catch {
    // no-cause: Without the log there is nothing to show; the CLI still reports the outcome and the log path.
    return () => {};
  }
  const startedAt = now();
  let offset = 0;
  let pending = "";
  let started = false;
  let current: { code: UpdateProgressCode; since: number } | null = null;
  const timers: Array<{ clear(): void }> = [];
  const closeLog = () => {
    if (fd === null) return;
    const open = fd;
    fd = null;
    try {
      closeSync(open);
    } catch {
      // no-cause: Closing a read-only descriptor of a log has nothing to undo.
    }
  };
  const emit = (final: boolean) => {
    const lines = pending.split("\n");
    pending = final ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const code = progressCodeOf(line);
      if (!code || code === current?.code) continue;
      current = { code, since: now() };
      write(`${terminalProgressText(code)}\n`);
    }
  };
  const drain = (): boolean => {
    if (fd === null) return false;
    try {
      const size = fstatSync(fd).size;
      if (offset === 0 && size > 0 && pending === "" && !started) offset = size;
      while (offset < size) {
        const buffer = Buffer.alloc(Math.min(size - offset, 64 * 1024));
        const read = readSync(fd, buffer, 0, buffer.length, offset);
        if (read <= 0) break;
        offset += read;
        pending += buffer.subarray(0, read).toString("utf8");
      }
      emit(false);
      return true;
    } catch {
      // no-cause: The echo is a convenience; the file keeps every line.
      closeLog();
      return false;
    }
  };
  // What the log already holds belongs to an earlier run: start after it.
  drain();
  started = true;
  if (fd !== null) timers.push(every(drain, options.pollMs ?? 1_000));
  timers.push(
    every(() => {
      const step = current;
      try {
        write(
          step
            ? `${terminalProgressText(step.code, now() - step.since)}\n`
            : `ravi update: waiting for the update supervisor (${Math.round((now() - startedAt) / 1000)} s)\n`,
        );
      } catch {
        // no-cause: A notice is a convenience; a terminal that cannot take it changes nothing in the update.
      }
    }, options.noticeMs ?? PROGRESS_INTERVAL_MS),
  );
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    for (const timer of timers) timer.clear();
    if (drain()) {
      try {
        emit(true);
      } catch {
        // no-cause: The last progress line is a convenience; the file keeps it.
      }
    }
    closeLog();
  };
}

/**
 * Waits for the detached supervisor at most the budget it declares (`updateSupervisorWaitMs`); a wait that ends first
 * reports `timedOut`, never convergence. Exported for tests: `deps` replaces the spawn and the clock.
 */
export function superviseManagedRuntimeRebind(
  invocation: Pick<ReturnType<typeof buildManagedRuntimeRebindSupervisorInvocation>, "env">,
  logFd: number | undefined,
  logPath?: string,
  deps: {
    spawn?: (invocation: never, logFd: number | undefined) => Pick<ReturnType<typeof spawn>, "once" | "unref">;
    setTimer?: (fire: () => void, ms: number) => ReturnType<typeof setTimeout>;
  } = {},
): Promise<{ converged: boolean; timedOut: boolean }> {
  const stopFollowing = followSupervisorLog(logPath);
  const spawnSupervisor = deps.spawn ?? spawnDetachedSupervisor;
  const setTimer = deps.setTimer ?? setTimeout;
  return new Promise((resolve) => {
    let child: Pick<ReturnType<typeof spawn>, "once" | "unref">;
    try {
      child = spawnSupervisor(invocation as never, logFd);
    } catch (cause) {
      // no-cause: A supervisor that cannot start reaches the CLI as a run that did not converge; the update fails on that result.
      console.error(`ravi update: could not start the update supervisor: ${(cause as Error).message}`);
      stopFollowing();
      resolve({ converged: false, timedOut: false });
      return;
    } finally {
      // The child holds its own copy of the descriptor.
      if (logFd !== undefined) closeSync(logFd);
    }

    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (success: boolean, timedOut = false) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stopFollowing();
      child.unref();
      resolve({ converged: success, timedOut });
    };
    const waitMs = Number(invocation.env[MANAGED_RUNTIME_SUPERVISOR_BUDGET_ENV]) || MANAGED_RUNTIME_REBIND_TIMEOUT_MS;
    timer = setTimer(() => finish(false, true), waitMs);
    child.once("error", () => finish(false));
    child.once("close", (code) => finish(code === 0));
  });
}
