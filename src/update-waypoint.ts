/**
 * The automatic waypoint of `ravi update`. A state written before the thread fence that a release older than
 * 3.261113.2 prepared cannot be adopted by the target: the update used to take it through the waypoint (3.261113.3,
 * see FENCE_ADOPTION_WAYPOINT_RELEASE) first, installing it from npm. Ravi is no longer published there, so the hop
 * refuses before touching anything; `waypointPreparedState` still reads whether a state went through the waypoint.
 */

import type { ManagedDaemonProcess } from "./cli/daemon-restart-supervision.js";
import type { ManagedRuntimeTarget } from "./managed-runtime.js";
import { CHANNELS_PM2_PROCESS_NAME, PM2_PROCESS_NAME, type Pm2Process } from "./pm2.js";
import { readLastRuntimeBootReceipt } from "./runtime-process-identity.js";
import { compareRaviVersions, readPreparedStateRelease } from "./update-preflight.js";
import { NPM_ROLLBACK_UNSUPPORTED, type GlobalInstallMethod } from "./update-rollback.js";

/** `unknown`: the hop itself threw, outside a step it tracks. */
export type WaypointHopStep = "install" | "start" | "prepare" | "reinstall-target" | "unknown";

export type WaypointHopOutcome = { ok: true } | { ok: false; step: WaypointHopStep; message: string };

type RunResult = { success: boolean; output: string };
type RunOptions = { cwd?: string; env?: NodeJS.ProcessEnv; stream?: boolean };

export type WaypointHopDependencies = {
  stateDir: string;
  /** The release the state goes through (FENCE_ADOPTION_WAYPOINT_RELEASE, 3.261113.3). */
  waypoint: string;
  /** The release the update installs after the waypoint. */
  target: ManagedRuntimeTarget;
  method: GlobalInstallMethod;
  /** The global install the target went into; the waypoint goes to the same place. */
  packageRoot: string;
  bunPath: string;
  run: (command: string, args: string[], options?: RunOptions) => Promise<RunResult>;
  getProcesses: () => Pm2Process[];
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  resolveTarget?: (packageRoot: string) => ManagedRuntimeTarget | null;
  /** Release that last prepared the state (test seam; default `readPreparedStateRelease`). */
  preparedRelease?: () => string | null;
  /** Schema phase of a daemon (`readDaemonSchemaPhase`): the waypoint's daemon counts only at `ready`. */
  schemaPhase?: (process: ManagedDaemonProcess) => "waiting" | "owned" | "ready" | null;
  startTimeoutMs?: number;
  prepareTimeoutMs?: number;
  stabilityWindowMs?: number;
};

/**
 * Whether the waypoint prepared the state the way the target's adoption reads it: readiness markers of the waypoint
 * or later, and the last boot record of both `ravi` and `ravi-channels` written by the waypoint, with its bundle.
 */
export function waypointPreparedState(
  stateDir: string,
  waypoint: string,
  preparedRelease: string | null = readPreparedStateRelease(stateDir),
): { prepared: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!preparedRelease || compareRaviVersions(preparedRelease, waypoint) < 0)
    missing.push(`readiness markers of Ravi ${waypoint} (the state shows ${preparedRelease ?? "none"})`);
  for (const name of [PM2_PROCESS_NAME, CHANNELS_PM2_PROCESS_NAME] as const) {
    const receipt = readLastRuntimeBootReceipt(name, stateDir);
    if (!receipt?.bundle || receipt.runningVersion !== waypoint)
      missing.push(`a boot record of ${name} from Ravi ${waypoint}`);
  }
  return { prepared: missing.length === 0, missing };
}

export async function hopThroughWaypoint(deps: WaypointHopDependencies): Promise<WaypointHopOutcome> {
  const log = deps.log ?? ((line: string) => console.error(`ravi update waypoint: ${line}`));
  // The waypoint is a release installed with `install -g ravi.bot@<release>` from npm, where Ravi is no longer
  // published: refused before anything is installed, stopped or started.
  log(`failed at install: ${NPM_ROLLBACK_UNSUPPORTED}`);
  return { ok: false, step: "install", message: NPM_ROLLBACK_UNSUPPORTED };
}
