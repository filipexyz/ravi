/**
 * Every wait with a limit that one `ravi update` run can spend, in one place, so the time the CLI waits for its
 * supervisor is the sum of what the code really waits and not a number written by hand. The modules that wait
 * import their limits from here (`managed-runtime-rebind.ts`, `cli/daemon-restart-supervision.ts`,
 * `update-rollback.ts`, `distribution/lifecycle.ts`), and `updateSupervisorPhases` lists them in the order of the
 * worst run: a cutover whose successor is lost and replaced, then a rollback whose daemon and runner both take the
 * longest they may. The restore and the reinstall have no limit of their own; they get `UPDATE_RESTORE_SHARE_MS`,
 * the restore measured on 30/12/2026.
 */
import {
  MANAGED_RUNTIME_BOOT_TIMEOUT_MS,
  MANAGED_RUNTIME_READY_TIMEOUT_MS,
  ROLLBACK_BOOT_TIMEOUT_MS,
} from "./db/state-boundary.js";

/** How long the replaced runtime must stay unchanged before the update claims success (default, both sides). */
export const DEFAULT_STABILITY_WINDOW_MS = 30_000;
/** The largest stability window `RAVI_UPDATE_STABILITY_WINDOW_MS` may ask for. */
export const MAX_STABILITY_WINDOW_MS = 300_000;
/** Waits for the stopped processes to exit before the snapshot, then for the state stores' locks. */
export const SNAPSHOT_EXIT_TIMEOUT_MS = 30_000;
export const SNAPSHOT_LOCK_TIMEOUT_MS = 30_000;
/** After the daemon and the runner are up, the wait for PM2 to show the whole target. */
export const TARGET_SETTLE_TIMEOUT_MS = 10_000;
/** The rollback's waits for the update's processes to exit and for the stores' locks. */
export const ROLLBACK_EXIT_TIMEOUT_MS = 30_000;
export const ROLLBACK_LOCK_TIMEOUT_MS = 30_000;
/** The rollback's runner: its whole budget, split across the attempts, with a pause between them. */
export const ROLLBACK_RUNNER_TIMEOUT_MS = 60_000;
export const ROLLBACK_RUNNER_ATTEMPTS = 3;
export const ROLLBACK_RUNNER_PAUSE_MS = 5_000;
/** The proof that a legacy runner settled (`distribution/lifecycle.ts`). */
export const LEGACY_RUNNER_EVIDENCE_TIMEOUT_MS = 30_000;
/** Kept after the last phase for the supervisor to exit and the CLI to verify. */
export const SUPERVISOR_EXIT_MARGIN_MS = 10_000;
/** The restore of the state and the reinstall, which have no limit: the restore measured on 30/12/2026. */
export const UPDATE_RESTORE_SHARE_MS = 420_000;
/** How often a long wait says it is still waiting. */
export const PROGRESS_INTERVAL_MS = 15_000;

export interface UpdatePhase {
  phase: string;
  ms: number;
}

/** The limited phases of the longest run, for a stability window of `windowMs` on both sides. */
export function updateSupervisorPhases(windowMs = DEFAULT_STABILITY_WINDOW_MS): UpdatePhase[] {
  const window = Math.min(Math.max(0, windowMs), MAX_STABILITY_WINDOW_MS);
  return [
    { phase: "snapshot: stopped processes exit", ms: SNAPSHOT_EXIT_TIMEOUT_MS },
    { phase: "snapshot: state store locks", ms: SNAPSHOT_LOCK_TIMEOUT_MS },
    { phase: "cutover: successor shows up supervised", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS },
    { phase: "cutover: successor boots to ready", ms: MANAGED_RUNTIME_BOOT_TIMEOUT_MS },
    { phase: "cutover: lost successor, replacement shows up", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS },
    { phase: "cutover: replacement reaches ready", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS },
    { phase: "cutover: runner after the daemon", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS },
    { phase: "cutover: PM2 shows the target", ms: TARGET_SETTLE_TIMEOUT_MS },
    { phase: "cutover: stability window", ms: window },
    { phase: "rollback: update processes exit", ms: ROLLBACK_EXIT_TIMEOUT_MS },
    { phase: "rollback: state store locks", ms: ROLLBACK_LOCK_TIMEOUT_MS },
    { phase: "rollback: previous daemon reaches ready", ms: ROLLBACK_BOOT_TIMEOUT_MS },
    {
      phase: "rollback: runner attempts and pauses",
      ms: ROLLBACK_RUNNER_TIMEOUT_MS + (ROLLBACK_RUNNER_ATTEMPTS - 1) * ROLLBACK_RUNNER_PAUSE_MS,
    },
    { phase: "rollback: legacy runner evidence", ms: LEGACY_RUNNER_EVIDENCE_TIMEOUT_MS },
    { phase: "rollback: stability window", ms: window },
    { phase: "supervisor exit margin", ms: SUPERVISOR_EXIT_MARGIN_MS },
  ];
}

/** How long the CLI waits for its supervisor: every limited phase of the longest run, plus the restore's share. */
export function updateSupervisorWaitMs(windowMs = DEFAULT_STABILITY_WINDOW_MS): number {
  return updateSupervisorPhases(windowMs).reduce((total, phase) => total + phase.ms, 0) + UPDATE_RESTORE_SHARE_MS;
}

/**
 * The closed set of progress events the supervisor writes for the CLI to show. Only these reach the terminal: the
 * rest of the supervisor log (paths of the state, subprocess output) stays in the private file.
 */
export const UPDATE_PROGRESS_CODES = [
  "boot-wait",
  "runner-wait",
  "rollback-start",
  "restore",
  "rollback-daemon-start",
  "rollback-daemon-wait",
  "rollback-runner-start",
] as const;
export type UpdateProgressCode = (typeof UPDATE_PROGRESS_CODES)[number];
const PROGRESS_PREFIX = "ravi update progress:";

/** One progress line for the supervisor log. `text` is built from versions, counts and seconds only. */
export function formatUpdateProgress(code: UpdateProgressCode, text: string): string {
  return `${PROGRESS_PREFIX} ${code}: ${text.replace(/[\r\n]+/g, " ")}`;
}

/**
 * The terminal line for one supervisor log line, or null: only a progress line with a known code, with anything
 * that looks like an absolute path replaced, so an event can never carry a path of the state to the terminal.
 */
export function terminalProgressLine(line: string): string | null {
  if (!line.startsWith(`${PROGRESS_PREFIX} `)) return null;
  const rest = line.slice(PROGRESS_PREFIX.length + 1);
  const colon = rest.indexOf(": ");
  if (colon < 0) return null;
  const code = rest.slice(0, colon);
  if (!(UPDATE_PROGRESS_CODES as readonly string[]).includes(code)) return null;
  const text = rest
    .slice(colon + 2)
    .replace(/(?:~|\.{0,2})\/[^\s'"`)]+/g, "<path>")
    .replace(/[\u0000-\u001f\u007f]/g, "");
  return `ravi update: ${text}`;
}
