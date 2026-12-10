import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The notice the next `ravi` command prints while the last update stopped part way (or its rollback failed) and nobody
 * read its result since. Kept apart from the update code: every command reads it, and it must stay cheap.
 */

/** Where `ravi update --status` records that the last result was read: the `at` of that result. */
export function updateSupervisorResultSeenPath(stateDir: string): string {
  return join(stateDir, "updates", "supervisor-result.seen");
}

/** One line for stderr, or null: no result, a result that needs nothing, one already read, or any error. */
export function pendingUpdateResultNotice(stateDir: string): string | null {
  try {
    const result = JSON.parse(readFileSync(join(stateDir, "updates", "supervisor-result.json"), "utf8")) as {
      outcome?: unknown;
      at?: unknown;
      targetRelease?: unknown;
    };
    if ((result.outcome !== "failed" && result.outcome !== "rollback-failed") || typeof result.at !== "string")
      return null;
    let seen = "";
    try {
      seen = readFileSync(updateSupervisorResultSeenPath(stateDir), "utf8").trim();
    } catch {
      // no-cause: No seen file means nobody ran `ravi update --status` for any result yet; the notice shows.
    }
    if (seen === result.at) return null;
    return (
      `ravi: the last update (to Ravi ${String(result.targetRelease)}, ${result.at}) ended as ${result.outcome} and ` +
      "needs you: run `ravi update --status` for what runs and the commands to recover."
    );
  } catch {
    // no-cause: A notice that cannot be read is not shown.
    return null;
  }
}
