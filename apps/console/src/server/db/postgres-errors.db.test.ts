import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { isUniqueViolation, postgresErrorCode, postgresErrorConstraint } from "./postgres-errors";

// The unit tests build the errors by hand. This one asks the runtime driver (`postgres-js` under Drizzle) for a real unique
// violation, so what the reader reads is what production produces: a `DrizzleQueryError` without a code, whose `cause`
// names the constraint in `constraint_name`. Runs only with CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a
// migrated Console database; creates and deletes its own fixtures.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const first = randomUUID();

describeDb("a real unique violation, as the runtime driver reports it", () => {
  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, first));
  });

  test("is wrapped by Drizzle, and the reader finds the code and the constraint on the cause", async () => {
    const slug = `real-error-${suffix}`;
    await db.insert(schema.organizations).values({ id: first, slug, name: "First" });
    const error = await db
      .insert(schema.organizations)
      .values({ id: randomUUID(), slug, name: "Second" })
      .then(
        () => null,
        (caught: unknown) => caught,
      );

    // What made the old check blind: the wrapper has no code of its own.
    expect((error as Error).constructor.name).toBe("DrizzleQueryError");
    expect((error as { code?: unknown }).code ?? null).toBeNull();
    expect((error as { cause?: Record<string, unknown> }).cause).toMatchObject({ code: "23505", constraint_name: "organizations_slug_unique" });

    expect(isUniqueViolation(error)).toBe(true);
    expect(postgresErrorCode(error)).toBe("23505");
    expect(postgresErrorConstraint(error)).toBe("organizations_slug_unique");
  });
});
