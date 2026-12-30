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
  /** The cutover runs under the cutover deadline; the rollback and the margin are its reserve. */
  side: "cutover" | "rollback";
}

/** The limited phases of the longest run, for a stability window of `windowMs` on both sides. */
export function updateSupervisorPhases(windowMs = DEFAULT_STABILITY_WINDOW_MS): UpdatePhase[] {
  const window = Math.min(Math.max(0, windowMs), MAX_STABILITY_WINDOW_MS);
  return [
    { phase: "snapshot: stopped processes exit", ms: SNAPSHOT_EXIT_TIMEOUT_MS, side: "cutover" },
    { phase: "snapshot: state store locks", ms: SNAPSHOT_LOCK_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: successor shows up supervised", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: successor boots to ready", ms: MANAGED_RUNTIME_BOOT_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: lost successor, replacement shows up", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: replacement reaches ready", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: runner after the daemon", ms: MANAGED_RUNTIME_READY_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: PM2 shows the target", ms: TARGET_SETTLE_TIMEOUT_MS, side: "cutover" },
    { phase: "cutover: stability window", ms: window, side: "cutover" },
    { phase: "rollback: update processes exit", ms: ROLLBACK_EXIT_TIMEOUT_MS, side: "rollback" },
    { phase: "rollback: state store locks", ms: ROLLBACK_LOCK_TIMEOUT_MS, side: "rollback" },
    { phase: "rollback: previous daemon reaches ready", ms: ROLLBACK_BOOT_TIMEOUT_MS, side: "rollback" },
    {
      phase: "rollback: runner attempts and pauses",
      ms: ROLLBACK_RUNNER_TIMEOUT_MS + (ROLLBACK_RUNNER_ATTEMPTS - 1) * ROLLBACK_RUNNER_PAUSE_MS,
      side: "rollback",
    },
    { phase: "rollback: legacy runner evidence", ms: LEGACY_RUNNER_EVIDENCE_TIMEOUT_MS, side: "rollback" },
    { phase: "rollback: stability window", ms: window, side: "rollback" },
    { phase: "supervisor exit margin", ms: SUPERVISOR_EXIT_MARGIN_MS, side: "rollback" },
  ];
}

/** How long the CLI waits for its supervisor: every limited phase of the longest run, plus the restore's share. */
export function updateSupervisorWaitMs(windowMs = DEFAULT_STABILITY_WINDOW_MS): number {
  return updateSupervisorPhases(windowMs).reduce((total, phase) => total + phase.ms, 0) + UPDATE_RESTORE_SHARE_MS;
}

/**
 * What the cutover leaves untouched of the CLI's wait: the rollback's phases, the exit margin and the restore's share.
 * The supervisor ends the cutover (every wait and every PM2 read in it) this long before the CLI stops waiting, so a
 * slow cutover can never eat the time of the rollback that follows it.
 */
export function updateRollbackReserveMs(windowMs = DEFAULT_STABILITY_WINDOW_MS): number {
  return (
    updateSupervisorPhases(windowMs)
      .filter((phase) => phase.side === "rollback")
      .reduce((total, phase) => total + phase.ms, 0) + UPDATE_RESTORE_SHARE_MS
  );
}

/** The longest a wait may take: its own limit, or what is left before the deadline when there is one. */
export function withinDeadlineMs(capMs: number, deadlineMs: number | undefined, now: number): number {
  return deadlineMs === undefined ? capMs : Math.max(0, Math.min(capMs, deadlineMs - now));
}

/**
 * The closed set of progress events the supervisor writes for the CLI. The terminal shows only the CLI's own fixed
 * text for each code (`UPDATE_PROGRESS_MESSAGES`): nothing written after the code, and nothing else of the supervisor
 * log (paths of the state, subprocess output), ever reaches it.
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

/** What the terminal says for each progress code; fixed text, written here, never taken from the log. */
export const UPDATE_PROGRESS_MESSAGES: Record<UpdateProgressCode, string> = {
  "boot-wait": "waiting for the new daemon to report ready",
  "runner-wait": "waiting for the channel runner to come back",
  "rollback-start": "the update did not converge; rolling back to the previous release",
  restore: "restoring the previous release's state (do not interrupt it)",
  "rollback-daemon-start": "starting the previous release's daemon",
  "rollback-daemon-wait": "waiting for the previous release's daemon to report ready",
  "rollback-runner-start": "starting the previous release's channel runner",
};

/** One progress line for the supervisor log. Only `code` is ever read back; `text` is for the private log. */
export function formatUpdateProgress(code: UpdateProgressCode, text: string): string {
  return `${PROGRESS_PREFIX} ${code}: ${text.replace(/[\r\n]+/g, " ")}`;
}

/** The progress code of one supervisor log line, or null: the exact prefix at the start of the line, a known code. */
export function progressCodeOf(line: string): UpdateProgressCode | null {
  if (!line.startsWith(`${PROGRESS_PREFIX} `)) return null;
  const rest = line.slice(PROGRESS_PREFIX.length + 1);
  const colon = rest.indexOf(":");
  const code = colon < 0 ? rest : rest.slice(0, colon);
  return (UPDATE_PROGRESS_CODES as readonly string[]).includes(code) ? (code as UpdateProgressCode) : null;
}

/** The terminal line for a progress code: the fixed text, plus how long it has waited when it repeats. */
export function terminalProgressText(code: UpdateProgressCode, waitedMs?: number): string {
  const message = UPDATE_PROGRESS_MESSAGES[code];
  return waitedMs === undefined
    ? `ravi update: ${message}`
    : `ravi update: ${message} (still in progress, ${Math.round(waitedMs / 1000)} s)`;
}
