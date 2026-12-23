import { withRestartReasonLock } from "./restart-checkpoint.js";
import { processExitState } from "../runtime-maintenance.js";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export { UPDATE_EPOCH_ENV, launchUpdateEpoch } from "./update-epoch.js";

/**
 * Only the update supervisor knows both the stop and the launch. Pair its
 * exclusive, single-use checkpoint with a nonce supplied only to the new
 * daemon. Neither PM2's persisted environment nor a reason string suffices.
 * The old daemon already preserves a fully specified epoch on shutdown.
 */
export function planUpdateRestart(stateDir: string, predecessorPid: number, predecessorStartedAt?: number) {
  const restartEpoch = `update_${randomUUID()}`;
  const path = join(stateDir, "restart-reason.txt");
  let owned: string | undefined;
  return {
    restartEpoch,
    beforeStop() {
      return withRestartReasonLock(path, () => {
        const record = {
          reason: "supervised_restart",
          restartEpoch,
          createdAt: Date.now(),
          predecessorPid,
          predecessorStartedAt,
          supervisorPid: process.pid,
        };
        try {
          const contents = JSON.stringify(record);
          writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
          owned = contents;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const raw = readFileSync(path, "utf8");
          let prior;
          try {
            prior = JSON.parse(raw);
          } catch (parseError) {
            if (parseError instanceof SyntaxError) return;
            throw parseError;
          }
          // Manual intents retain precedence. Only reclaim another update
          // when its supervisor is gone and this predecessor is unchanged.
          if (!isUpdateCheckpoint(prior)) return;
          if (
            prior.predecessorPid !== predecessorPid ||
            prior.predecessorStartedAt !== predecessorStartedAt ||
            !Number.isSafeInteger(prior.supervisorPid) ||
            prior.supervisorPid <= 0 ||
            processExitState(prior.supervisorPid) !== "exited"
          )
            throw new Error("Unresolved update checkpoint owner", { cause: error });
          const contents = JSON.stringify(record);
          unlinkSync(path);
          writeFileSync(path, contents, { flag: "wx", mode: 0o600 });
          owned = contents;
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

function isUpdateCheckpoint(
  record: { reason?: string; restartEpoch?: string; sessionName?: string; predecessorPid?: number } | null,
) {
  return (
    record?.reason === "supervised_restart" &&
    record.sessionName === undefined &&
    /^update_[0-9a-f-]{36}$/.test(record.restartEpoch ?? "") &&
    Number.isSafeInteger(record.predecessorPid) &&
    record.predecessorPid! > 0
  );
}

export function isOutgoingUpdate(
  record: Parameters<typeof isUpdateCheckpoint>[0],
  pid: number,
  launchEpoch: string | undefined,
) {
  return isUpdateCheckpoint(record) && record?.predecessorPid === pid && record.restartEpoch !== launchEpoch;
}
