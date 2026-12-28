// What a Postgres error says, however the driver and Drizzle wrapped it.
//
// `drizzle-orm` rethrows the driver's error as a `DrizzleQueryError` whose own `code` is null: the SQLSTATE
// (`23505` for a unique violation) and the `constraint` live on `error.cause`. A check that reads only `error.code`
// never sees a violation that came through a query, and the code that depends on it answers a server error where it
// meant a conflict, or skips the replay of an idempotent request.
//
// The walk is bounded so a cyclic `cause` ends, and so does a long chain of unrelated wrappers.

/** How many errors of a chain are read: the error itself and the causes below it. */
export const MAX_CAUSE_DEPTH = 4;

const SQLSTATE = /^[0-9A-Z]{5}$/;
const UNIQUE_VIOLATION = "23505";
const CONSTRAINT_FIELDS = ["constraint_name", "constraint"] as const;

function* causeChain(error: unknown): Generator<Record<string, unknown>> {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current && typeof current === "object"; depth += 1) {
    yield current as Record<string, unknown>;
    current = (current as { cause?: unknown }).cause;
  }
}

/** The first SQLSTATE found along the chain of causes, or null. */
export function postgresErrorCode(error: unknown): string | null {
  for (const link of causeChain(error)) {
    if (typeof link.code === "string" && SQLSTATE.test(link.code)) return link.code;
  }
  return null;
}

/**
 * The name of the constraint a Postgres error reports, wherever on the chain of causes it is.
 *
 * The runtime driver (`postgres-js`) names it `constraint_name`; `node-postgres` names it `constraint`. Both are read, so
 * the answer does not depend on which driver sits under Drizzle.
 */
export function postgresErrorConstraint(error: unknown): string | null {
  for (const link of causeChain(error)) {
    for (const field of CONSTRAINT_FIELDS) {
      const name = link[field];
      if (typeof name === "string" && name) return name;
    }
  }
  return null;
}

/** True when any error on the chain is a unique violation (`23505`). */
export function isUniqueViolation(error: unknown): boolean {
  for (const link of causeChain(error)) {
    if (link.code === UNIQUE_VIOLATION) return true;
  }
  return false;
}

// Codes that mean the database could not be reached or is not serving, as opposed to a query it refused: the
// connection codes of `postgres-js`, the network errors of Node, SQLSTATE class 08 (connection exception), the
// shutdown and "cannot connect now" codes of class 57P, and too many connections.
const UNAVAILABLE_CODES = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_ENDED",
  "CONNECTION_DESTROYED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "57P01",
  "57P02",
  "57P03",
  "53300",
]);

/**
 * True when any error on the chain says the database is unavailable (unreachable, shutting down, refusing
 * connections), never for an error the database answered about a query (a violation, a syntax error, a permission).
 */
export function isDatabaseUnavailable(error: unknown): boolean {
  for (const link of causeChain(error)) {
    const code = link.code;
    if (typeof code !== "string") continue;
    if (UNAVAILABLE_CODES.has(code) || /^08[0-9A-Z]{3}$/.test(code)) return true;
  }
  return false;
}
