import { sql } from "drizzle-orm";

import { db } from "@/server/db";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const WAIT_STEP_MS = 25;
// Below the 5 s default timeout of `bun test`: a test that never gets its INSERT blocked fails with this helper's own
// message, not with a timeout that leaves the held transaction open for the test that follows.
const WAIT_LIMIT_MS = 3_000;

/**
 * Runs `run` while a unique violation is guaranteed to happen inside it, with the real error that Postgres raises
 * and Drizzle wraps, and without a timing race.
 *
 * `hold` inserts, in a transaction that stays open, the row `run` is about to insert too. `run` does not see that row
 * (it is not committed), so a check-then-insert in the code under test passes its check; its INSERT then waits for the
 * open transaction, and committing it makes the INSERT fail with `23505`. That is the race of two requests on the same
 * key, stopped at the moment it matters.
 *
 * The helper waits for a backend blocked BY the held transaction, not for any backend that waits on any lock, so a lock
 * wait of someone else in the same database cannot stand in for the INSERT. If `run` ends without ever blocking on the
 * held row, the helper throws and says how `run` ended.
 */
export async function runAgainstHeldConflict<T>(hold: (tx: Tx) => Promise<void>, run: () => Promise<T>): Promise<PromiseSettledResult<T>> {
  let commit!: () => void;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let held!: () => void;
  const isHeld = new Promise<void>((resolve) => {
    held = resolve;
  });
  let holderPid = 0;
  const holder = db.transaction(async (tx) => {
    const rows = await tx.execute<{ pid: number }>(sql`select pg_backend_pid()::int as pid`);
    holderPid = Number(rows[0]?.pid);
    await hold(tx);
    held();
    await committed;
  });
  // A failure of `hold` itself must surface, not hang the test.
  const holderFailed = holder.then(() => null, (error: unknown) => error);
  await Promise.race([isHeld, holderFailed.then((error) => (error ? Promise.reject(error) : undefined))]);

  // `run` may throw before its first await: start it from a promise so that becomes a rejection, not an escape.
  const settled = Promise.resolve()
    .then(run)
    .then(
      (value): PromiseSettledResult<T> => ({ status: "fulfilled", value }),
      (reason: unknown): PromiseSettledResult<T> => ({ status: "rejected", reason }),
    );
  try {
    await waitForBlockedByHolder(settled, holderPid);
  } finally {
    commit();
    await holder;
  }
  return settled;
}

/** Polls until a backend of this database is blocked by the held transaction (the INSERT held by the conflict). */
async function waitForBlockedByHolder(settled: Promise<PromiseSettledResult<unknown>>, holderPid: number) {
  let ended: PromiseSettledResult<unknown> | null = null;
  void settled.then((result) => {
    ended = result;
  });
  for (let waited = 0; waited < WAIT_LIMIT_MS; waited += WAIT_STEP_MS) {
    const rows = await db.execute<{ blocked: number }>(sql`
      select count(*)::int as blocked
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'
        and ${holderPid}::int = any(pg_blocking_pids(pid))
    `);
    if (Number(rows[0]?.blocked ?? 0) > 0) return;
    if (ended) {
      const outcome = (ended as PromiseSettledResult<unknown>).status === "fulfilled" ? "returned" : "threw";
      throw new Error(`the code under test ${outcome} without blocking on the held conflict: it never reached the INSERT`);
    }
    await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
  }
  throw new Error("the code under test never blocked on the held conflict");
}
