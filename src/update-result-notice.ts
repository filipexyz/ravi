import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The notice the next `ravi` command prints while an update waits for its operator: a halted update not recovered
 * yet, or a last result that failed, that nobody read since. Kept apart from the update code: every command reads it,
 * and it must stay cheap.
 */

/** Where `ravi update --status` records what it showed: the key of the halted record and the `at` of the result. */
export function updateSupervisorResultSeenPath(stateDir: string): string {
  return join(stateDir, "updates", "supervisor-result.seen");
}

/** What identifies what the operator has to read now: the halted record (with its attempts) and the last result. */
export function updateNoticeKeys(stateDir: string): { halted: string | null; result: string | null } {
  let halted: string | null = null;
  try {
    const record = JSON.parse(readFileSync(join(stateDir, "updates", "halted.json"), "utf8")) as {
      at?: unknown;
      attempts?: unknown;
    };
    if (typeof record.at === "string")
      halted = `${record.at}#${Array.isArray(record.attempts) ? record.attempts.length : 0}`;
  } catch {
    // no-cause: No halted record means no update waits for a recovery by hand.
  }
  let result: string | null = null;
  try {
    const record = JSON.parse(readFileSync(join(stateDir, "updates", "supervisor-result.json"), "utf8")) as {
      outcome?: unknown;
      at?: unknown;
    };
    if ((record.outcome === "failed" || record.outcome === "rollback-failed") && typeof record.at === "string")
      result = record.at;
  } catch {
    // no-cause: No result file means no supervisor recorded an outcome that needs reading.
  }
  return { halted, result };
}

/** One line for stderr, or null: nothing waits, it was read already, or any error (a notice, never a failure). */
export function pendingUpdateResultNotice(stateDir: string): string | null {
  try {
    const keys = updateNoticeKeys(stateDir);
    if (!keys.halted && !keys.result) return null;
    let seen = "";
    try {
      seen = readFileSync(updateSupervisorResultSeenPath(stateDir), "utf8");
    } catch {
      // no-cause: No seen file means nobody ran `ravi update --status` for any result yet; the notice shows.
    }
    const unread =
      (keys.halted && !seen.includes(`halted ${keys.halted}`)) ||
      (keys.result && !seen.includes(`result ${keys.result}`));
    if (!unread) return null;
    return keys.halted
      ? "ravi: an update halted part way and was not recovered yet: run `ravi update --status` for the steps."
      : "ravi: the last update did not finish: run `ravi update --status` for what happened and what to do.";
  } catch {
    // no-cause: A notice that cannot be read is not shown.
    return null;
  }
}
