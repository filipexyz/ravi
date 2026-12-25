import { aggregateUsage, purgeExpiredConsoleState, type McpDb } from "./db";

/**
 * The 03:00 UTC cron (`wrangler.mcp.toml`, the `scheduled` handler of `index.ts`): yesterday's usage rollup, and the purge of
 * expired Console MCP state (task rows and spent confirmations). Each runs whatever the other does; a failure is logged with
 * its name only (its text can quote row values) and rethrown once both are done.
 */
export async function runDailyJobs(db: McpDb, now: Date = new Date()) {
  const day = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const results = await Promise.allSettled([aggregateUsage(db, day), purgeExpiredConsoleState(db)]);
  const failed = results.flatMap((result, index) => (result.status === "rejected" ? [{ job: index === 0 ? "usage_rollup" : "purge", error: result.reason }] : []));
  for (const failure of failed) {
    console.error("mcp daily job failed", { job: failure.job, error: failure.error instanceof Error ? failure.error.name : "unknown" });
  }
  if (failed.length > 0) throw new Error(`mcp daily jobs failed: ${failed.map((failure) => failure.job).join(", ")}`);
}
