/**
 * Preload for one Console database suite run by scripts/test-console-db.ts: counts the queries the Console's Postgres
 * client sends during each test, so the runner can tell a case that reaches the database from one that returns early.
 *
 * Every Console query goes through the `postgres` package (src/server/db). This preload replaces it with the same
 * package whose clients carry a `debug` callback that counts each query (keeping any `debug` the caller passed). A
 * global `beforeEach` sets the count to zero and a global `afterEach` records it, so queries a suite runs in
 * `beforeAll` (setup) do not count for any case; queries in a suite's own `beforeEach` count for the case they precede.
 * The counts, in run order, go to the JSON file named by CONSOLE_DB_PROBE_OUT after each test.
 */
import { afterAll, afterEach, beforeEach, mock } from "bun:test";
import { writeFileSync } from "node:fs";

const out = process.env.CONSOLE_DB_PROBE_OUT;
if (!out) throw new Error("console-db-probe: CONSOLE_DB_PROBE_OUT is not set");

type PostgresFactory = (...args: unknown[]) => unknown;
const resolved = Bun.resolveSync("postgres", `${process.cwd()}/`);
const real = (await import(resolved)) as { default: PostgresFactory } & Record<string, unknown>;

let current = 0;
const counts: number[] = [];

const counted: PostgresFactory = (...args) => {
  const optionsIndex = typeof args[0] === "string" || args[0] instanceof URL ? 1 : 0;
  const options = (args[optionsIndex] ?? {}) as { debug?: unknown };
  const previous = typeof options.debug === "function" ? (options.debug as (...debugArgs: unknown[]) => void) : undefined;
  const next = [...args];
  next[optionsIndex] = {
    ...options,
    debug: (...debugArgs: unknown[]) => {
      current++;
      previous?.(...debugArgs);
    },
  };
  return real.default(...next);
};
Object.assign(counted, real.default);

mock.module("postgres", () => ({ ...real, default: counted }));

beforeEach(() => {
  current = 0;
});
afterEach(() => {
  counts.push(current);
  writeFileSync(out, JSON.stringify(counts));
});
// Written after every test and once more at the end, so a run cut short still leaves what it counted.
afterAll(() => {
  writeFileSync(out, JSON.stringify(counts));
});
