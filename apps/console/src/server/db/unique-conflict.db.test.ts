import { afterAll, describe, expect, test } from "bun:test";
import { randomInt, randomUUID } from "node:crypto";

import { eq, inArray, sql } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { isUniqueViolation, postgresErrorConstraint } from "./postgres-errors";
import { runAgainstHeldConflict } from "./unique-conflict.test-helpers";

// The helper the unique-violation suites stand on. It must produce the real violation, and it must fail loudly, not
// pass quietly, when the code under test never reaches the INSERT it is meant to hold. Runs only with
// CORE_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes its own fixtures.
const url = process.env.CORE_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const created: string[] = [];

const heldOrganization = (slug: string) => async (tx: Parameters<Parameters<typeof runAgainstHeldConflict>[0]>[0]) => {
  const id = randomUUID();
  created.push(id);
  await tx.insert(schema.organizations).values({ id, slug, name: "Held" });
};

describeDb("runAgainstHeldConflict", () => {
  afterAll(async () => {
    if (created.length) await db.delete(schema.organizations).where(inArray(schema.organizations.id, created));
  });

  test("hands the code under test the real violation, wrapped by Drizzle", async () => {
    const slug = `held-real-${suffix}`;
    const settled = await runAgainstHeldConflict(heldOrganization(slug), async () => {
      const id = randomUUID();
      created.push(id);
      await db.insert(schema.organizations).values({ id, slug, name: "Loser" });
    });

    expect(settled.status).toBe("rejected");
    const reason = (settled as PromiseRejectedResult).reason;
    expect(isUniqueViolation(reason)).toBe(true);
    expect(postgresErrorConstraint(reason)).toBe("organizations_slug_unique");
  });

  test("throws, and says how the code ended, when it never blocks on the held row", async () => {
    await expect(runAgainstHeldConflict(heldOrganization(`held-none-${suffix}`), async () => "no insert")).rejects.toThrow(
      "returned without blocking on the held conflict",
    );
  });

  test("a code under test that throws before its first await is a result of the run, and the held transaction still ends", async () => {
    const slug = `held-sync-${suffix}`;
    await expect(
      runAgainstHeldConflict(heldOrganization(slug), () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("threw without blocking on the held conflict");
    // The held transaction was committed on the way out, so the row is there and nothing is left open.
    expect(await db.select({ id: schema.organizations.id }).from(schema.organizations).where(eq(schema.organizations.slug, slug))).toHaveLength(1);
  });

  test("a lock wait of someone else in the database does not stand in for the INSERT", async () => {
    // Two other transactions: A holds an advisory lock, B waits for it. B is a backend waiting on a lock, but not on the
    // held row; the helper must not take it for the INSERT it is waiting for.
    const key = randomInt(1, 2 ** 30);
    let releaseA!: () => void;
    const aMayEnd = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let aIsHolding!: () => void;
    const aHolding = new Promise<void>((resolve) => {
      aIsHolding = resolve;
    });
    const a = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
      aIsHolding();
      await aMayEnd;
    });
    await aHolding;
    const b = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${key})`);
    });
    try {
      for (let waited = 0; waited < 2_000; waited += 25) {
        const rows = await db.execute<{ waiting: number }>(sql`select count(*)::int as waiting from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event = 'advisory'`);
        if (Number(rows[0]?.waiting) > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await expect(runAgainstHeldConflict(heldOrganization(`held-foreign-${suffix}`), async () => "no insert")).rejects.toThrow(
        "returned without blocking on the held conflict",
      );
    } finally {
      releaseA();
      await a;
      await b;
    }
  });
});
