import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import { pageSitesRepositoryForDb } from "./pages";

// Runs only with ACCESS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a
// migrated Console database; creates and deletes its own fixtures.
const url = process.env.ACCESS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const committedOrganization = randomUUID();
const pendingOrganization = randomUUID();

describeDb("Pages site repository on the database", () => {
  afterAll(async () => {
    await db
      .delete(schema.organizations)
      .where(inArray(schema.organizations.id, [committedOrganization, pendingOrganization]));
  });

  test("reads the owner organization slug, and nothing for an organization that does not exist", async () => {
    await db
      .insert(schema.organizations)
      .values({ id: committedOrganization, name: "Pages repository", slug: `pr-${suffix}` });
    const repository = pageSitesRepositoryForDb(db);

    expect(await repository.findOrganizationSlug(committedOrganization)).toBe(`pr-${suffix}`);
    expect(await repository.findOrganizationSlug(randomUUID())).toBeUndefined();
  });

  test("reads on the executor it was given: a transaction sees an organization it has not committed", async () => {
    const rollback = new Error("roll the fixture back");

    await expect(
      db.transaction(async (tx) => {
        await tx
          .insert(schema.organizations)
          .values({ id: pendingOrganization, name: "Pages repository tx", slug: `pt-${suffix}` });

        expect(await pageSitesRepositoryForDb(tx).findOrganizationSlug(pendingOrganization)).toBe(`pt-${suffix}`);
        // Another connection cannot see it yet, which is why the lookup must stay on the transaction.
        expect(await pageSitesRepositoryForDb(db).findOrganizationSlug(pendingOrganization)).toBeUndefined();
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
