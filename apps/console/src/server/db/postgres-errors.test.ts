import { describe, expect, test } from "bun:test";

import { isDatabaseUnavailable, isUniqueViolation, MAX_CAUSE_DEPTH, postgresErrorCode, postgresErrorConstraint } from "./postgres-errors";

// A driver error, and what Drizzle makes of it: a wrapper whose own `code` is null and whose `cause` is the driver error.
const driver = (code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error("driver"), { code, ...extra });
const wrapped = (cause: unknown) => Object.assign(new Error("Failed query"), { name: "DrizzleQueryError", code: null, cause });

describe("isUniqueViolation", () => {
  test("is true for the driver error itself", () => {
    expect(isUniqueViolation(driver("23505"))).toBe(true);
  });

  test("is true when the driver error is the cause of a wrapper, one level or two", () => {
    expect(isUniqueViolation(wrapped(driver("23505")))).toBe(true);
    expect(isUniqueViolation(wrapped(wrapped(driver("23505"))))).toBe(true);
  });

  test("reads the violation even when a wrapper above it carries a code of its own", () => {
    expect(isUniqueViolation(Object.assign(new Error("wrapper"), { code: "EPERM", cause: driver("23505") }))).toBe(true);
  });

  test("is false for another SQLSTATE, with or without a wrapper", () => {
    expect(isUniqueViolation(driver("23503"))).toBe(false);
    expect(isUniqueViolation(wrapped(driver("40001")))).toBe(false);
  });

  test("is false for values that are not errors with a code", () => {
    for (const value of [null, undefined, "23505", 23505, true, [], {}, new Error("plain"), wrapped(null), wrapped("23505")]) {
      expect(isUniqueViolation(value)).toBe(false);
    }
  });

  test("ends on a cyclic cause, and finds nothing in it", () => {
    const a: Record<string, unknown> = { code: null };
    const b: Record<string, unknown> = { code: null, cause: a };
    a.cause = b;
    expect(isUniqueViolation(a)).toBe(false);
  });

  test("still finds the violation inside a cycle that contains it", () => {
    const a: Record<string, unknown> = { code: null };
    const b: Record<string, unknown> = { code: "23505", cause: a };
    a.cause = b;
    expect(isUniqueViolation(a)).toBe(true);
  });

  test("reads only MAX_CAUSE_DEPTH errors of a chain", () => {
    const chain = (violationAt: number) => {
      let error: unknown = driver("23505");
      for (let level = violationAt; level > 0; level -= 1) error = wrapped(error);
      return error;
    };
    // The violation is `violationAt` wrappers deep: the last depth that is read is MAX_CAUSE_DEPTH - 1.
    expect(isUniqueViolation(chain(MAX_CAUSE_DEPTH - 1))).toBe(true);
    expect(isUniqueViolation(chain(MAX_CAUSE_DEPTH))).toBe(false);
  });
});

describe("postgresErrorCode", () => {
  test("returns the SQLSTATE of the driver error, wrapped or not", () => {
    expect(postgresErrorCode(driver("57014"))).toBe("57014");
    expect(postgresErrorCode(wrapped(driver("57014")))).toBe("57014");
    expect(postgresErrorCode(wrapped(wrapped(driver("22P05"))))).toBe("22P05");
  });

  test("ignores codes that are not a SQLSTATE and values that are not errors", () => {
    expect(postgresErrorCode(driver("ECONNRESET"))).toBeNull();
    expect(postgresErrorCode(wrapped(driver("ENOENT")))).toBeNull();
    for (const value of [null, undefined, "57014", 5, {}, new Error("plain")]) expect(postgresErrorCode(value)).toBeNull();
  });

  test("ends on a cyclic cause", () => {
    const a: Record<string, unknown> = {};
    a.cause = a;
    expect(postgresErrorCode(a)).toBeNull();
  });
});

describe("postgresErrorConstraint", () => {
  // `postgres-js`, the runtime driver, puts the name in `constraint_name`; `node-postgres` uses `constraint`. The real
  // error of the runtime driver is asserted against a database in postgres-errors.db.test.ts.
  test("reads constraint_name of the runtime driver, wrapped or not", () => {
    expect(postgresErrorConstraint(driver("23505", { constraint_name: "projects_org_slug_unique" }))).toBe("projects_org_slug_unique");
    expect(postgresErrorConstraint(wrapped(driver("23505", { constraint_name: "projects_org_slug_unique" })))).toBe("projects_org_slug_unique");
  });

  test("also reads the constraint field of node-postgres", () => {
    expect(postgresErrorConstraint(wrapped(driver("23505", { constraint: "projects_org_slug_unique" })))).toBe("projects_org_slug_unique");
  });

  test("is null without a constraint, with an empty one, or for values that are not errors", () => {
    expect(postgresErrorConstraint(driver("23505"))).toBeNull();
    expect(postgresErrorConstraint(driver("23505", { constraint_name: "", constraint: "" }))).toBeNull();
    for (const value of [null, undefined, "x", 1, {}]) expect(postgresErrorConstraint(value)).toBeNull();
  });
});

describe("isDatabaseUnavailable", () => {
  const wrapped = (code: string) => Object.assign(new Error("Failed query"), { code: null, cause: Object.assign(new Error("driver"), { code }) });

  test("is true for unreachable, closed or refusing databases, under a Drizzle wrapper", () => {
    for (const code of ["ECONNREFUSED", "ETIMEDOUT", "CONNECT_TIMEOUT", "CONNECTION_CLOSED", "08006", "08001", "57P01", "57P03", "53300"]) {
      expect({ code, unavailable: isDatabaseUnavailable(wrapped(code)) }).toEqual({ code, unavailable: true });
    }
  });

  test("is false for an answer about a query, and for errors with no code", () => {
    for (const code of ["23505", "42P01", "42501", "40001"]) {
      expect({ code, unavailable: isDatabaseUnavailable(wrapped(code)) }).toEqual({ code, unavailable: false });
    }
    expect(isDatabaseUnavailable(new TypeError("bug"))).toBe(false);
    expect(isDatabaseUnavailable(null)).toBe(false);
  });
});
