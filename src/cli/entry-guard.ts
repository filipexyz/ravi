import { guardedEntry } from "../distribution/journal.js";
import type { Pm2Process } from "../pm2.js";
import type { RuntimeBootObservation } from "../runtime-process-identity.js";
import { assertRuntimeMaintenanceInactive } from "../runtime-maintenance.js";

/** What the entry guard calls, so a test can replace one of the two checks and prove the suite notices. */
export type EntryGuardChecks = {
  guardedEntry: typeof guardedEntry;
  assertMaintenanceInactive: (stateDir: string) => void;
};

const defaultChecks: EntryGuardChecks = { guardedEntry, assertMaintenanceInactive: assertRuntimeMaintenanceInactive };

/**
 * The release guard of a daemon or channel-runner entry, over the state directories the entry can be said to run in.
 *
 * `launcherState` is the directory the process was started with, read BEFORE the managed `.env` is applied. That `.env`
 * may select another `RAVI_STATE_DIR` (the contract is older than the release guard and customers rely on it), so
 * `effectiveState` is the one read AFTER it, and the one the runtime will actually use. When they are the same this is
 * one guard, as before. When they differ BOTH are guarded and the entry fails closed if either has a pending
 * transaction journal that does not admit this bundle, or (launcher only; the effective one is checked by the caller
 * through `admitDaemonEntry`/`assertRuntimeMaintenanceInactive`, which also admit the authorized successor) a pending
 * runtime maintenance (thread fence) record. A `.env` can therefore never be used to step out of a guarded directory.
 */
export function guardEntryStates(
  input: {
    launcherState: string;
    effectiveState: string;
    /** The state directory in force now: it must still be `effectiveState` when the guard runs again. */
    currentState: () => string;
    boot: RuntimeBootObservation;
    pid: number;
    registration: () => Pm2Process | undefined | null;
  },
  checks: EntryGuardChecks = defaultChecks,
): void {
  if (input.effectiveState !== input.currentState()) throw new Error("Runtime state directory changed at entry");
  const states =
    input.launcherState === input.effectiveState ? [input.effectiveState] : [input.effectiveState, input.launcherState];
  for (const state of states) checks.guardedEntry(state, input.boot, input.pid, input.registration);
  if (states.length > 1) checks.assertMaintenanceInactive(input.launcherState);
}
