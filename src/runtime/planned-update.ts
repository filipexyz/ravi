import { withRestartReasonLock } from "./restart-checkpoint.js";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Only the update supervisor knows both the stop and the launch. Pair its
 * exclusive, single-use checkpoint with a nonce supplied only to the new
 * daemon. Neither PM2's persisted environment nor a reason string suffices.
 * The old daemon already preserves a fully specified epoch on shutdown.
 */
export const UPDATE_EPOCH_ENV = "RAVI_UPDATE_RESTART_EPOCH";
// The CLI imports this before applying the state environment. Consume the
// launch fact once, before the entry point can start any child process.
export const launchUpdateEpoch = process.env[UPDATE_EPOCH_ENV];
delete process.env[UPDATE_EPOCH_ENV];

export function planUpdateRestart(stateDir: string, predecessorPid: number) {
  const restartEpoch = `update_${randomUUID()}`;
  const path = join(stateDir, "restart-reason.txt");
  let owned: string | undefined;
  return {
    restartEpoch,
    beforeStop() {
      return withRestartReasonLock(path, () => {
        const record = { reason: "supervised_restart", restartEpoch, createdAt: Date.now(), predecessorPid };
        try {
          const contents = JSON.stringify(record);
          writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
          owned = contents;
        } catch (error) {
          // A caller already owns this restart. Never replace its intent.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      });
    },
    /** Only after PM2 confirms that the same predecessor is still online. */
    cancelFailedStop() {
      if (!owned) return;
      return withRestartReasonLock(path, () => {
        try {
          if (readFileSync(path, "utf8") === owned) unlinkSync(path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      });
    },
  };
}

export function plannedUpdatePredecessor(
  record: { restartEpoch?: string; reason?: string; createdAt?: number; predecessorPid?: number; sessionName?: string },
  launchEpoch: string | undefined,
  now: number,
): number | undefined {
  if (
    !launchEpoch ||
    !/^update_[0-9a-f-]{36}$/.test(launchEpoch) ||
    record.restartEpoch !== launchEpoch ||
    record.reason !== "supervised_restart" ||
    record.sessionName !== undefined ||
    !Number.isSafeInteger(record.createdAt) ||
    record.createdAt! > now ||
    now - record.createdAt! > 3_600_000 ||
    !Number.isSafeInteger(record.predecessorPid) ||
    record.predecessorPid! <= 0
  )
    return undefined;
  return record.predecessorPid;
}
