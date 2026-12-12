import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Only the update supervisor knows both the stop and the launch. Pair its
 * exclusive, single-use checkpoint with a nonce supplied only to the new
 * daemon. Neither PM2's persisted environment nor a reason string suffices.
 * The old daemon already preserves a fully specified epoch on shutdown.
 */
export const UPDATE_EPOCH_ENV = "RAVI_UPDATE_RESTART_EPOCH";

export function planUpdateRestart(stateDir: string, predecessorPid: number) {
  const restartEpoch = `update_${randomUUID()}`;
  return {
    restartEpoch,
    beforeStop() {
      const record = { reason: "supervised_restart", restartEpoch, createdAt: Date.now(), predecessorPid };
      try {
        writeFileSync(join(stateDir, "restart-reason.txt"), JSON.stringify(record), { flag: "wx", mode: 0o600 });
      } catch (error) {
        // A caller already owns this restart. Never replace its intent.
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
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
