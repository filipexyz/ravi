import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";

import { NO_PLATFORM_OPERATORS, isPlatformOperator, setPlatformOperatorsServiceForTests } from "@/server/console/operators";
import { syncConsoleUserIdentity, type ConsoleUserIdentity } from "@/server/console/workspace";
import { db, schema } from "@/server/db";

import { platformOperators } from "./platform-operator-module";

// The sign-in sync grants, keeps and revokes the platform-operator role through `core/platform-operators`: the
// platform module's implementation does it, and a distribution without the module cannot mint operators. Runs only
// with PLATFORM_TEST_DATABASE_URL (and DATABASE_URL) pointing at a database with the current schema, and with no
// WORKOS_API_KEY, so the User Management lookup answers `missing_api_key` and the session metadata decides. Every
// person created here is deleted afterwards.
const url = process.env.PLATFORM_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const userIds: string[] = [];

function identityFor(label: string, metadata?: Record<string, unknown>): ConsoleUserIdentity {
  return {
    provider: "workos",
    providerUserId: `user_01${label}${suffix}`,
    email: `operator-${label}-${suffix}@example.test`,
    name: label,
    avatarUrl: null,
    rawProfile: { emailVerified: true, ...(metadata ? { metadata } : {}) },
  };
}

async function signIn(identity: ConsoleUserIdentity) {
  const user = await syncConsoleUserIdentity(identity);
  if (!userIds.includes(user.id)) userIds.push(user.id);
  return user;
}

const operatorRow = async (userId: string) =>
  (await db.select().from(schema.platformOperators).where(eq(schema.platformOperators.userId, userId)))[0];

const auditActions = async (userId: string) =>
  (await db.select({ action: schema.auditEvents.action }).from(schema.auditEvents).where(and(eq(schema.auditEvents.targetType, "user"), eq(schema.auditEvents.targetId, userId))))
    .map((row) => row.action)
    .sort();

describeDb("sign-in sync and the platform-operator role", () => {
  afterEach(() => setPlatformOperatorsServiceForTests(null));

  afterAll(async () => {
    if (userIds.length === 0) return;
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, userIds));
    await db.delete(schema.users).where(inArray(schema.users.id, userIds));
  });

  test("a person whose identity carries the operator metadata is granted the role, once, with an audit event", async () => {
    setPlatformOperatorsServiceForTests(platformOperators);
    const identity = identityFor("grant", { ravi_platform_operator: true });
    const user = await signIn(identity);
    expect((await operatorRow(user.id))?.source).toBe("workos_metadata");
    expect(await isPlatformOperator(user)).toBe(true);
    await signIn(identity);
    expect(await auditActions(user.id)).toEqual(["platform_operator.granted"]);
    const [stored] = await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.userId, user.id));
    expect(stored?.rawProfileJson).toMatchObject({ metadata: { ravi_platform_operator: true } });
  });

  test("the role is revoked when the metadata is resolved and says no, and kept when it could not be resolved", async () => {
    setPlatformOperatorsServiceForTests(platformOperators);
    const granted = await signIn(identityFor("revoke", { ravi_platform_operator: true }));
    expect(await operatorRow(granted.id)).toBeDefined();

    // No metadata key and no way to ask WorkOS: unresolved, so the grant stays.
    await signIn(identityFor("revoke"));
    expect(await operatorRow(granted.id)).toBeDefined();

    // The key is there and false: resolved, so the grant goes.
    await signIn(identityFor("revoke", { ravi_platform_operator: false }));
    expect(await operatorRow(granted.id)).toBeUndefined();
    expect(await isPlatformOperator(granted)).toBe(false);
    expect(await auditActions(granted.id)).toEqual(["platform_operator.granted", "platform_operator.revoked"]);
  });

  test("the identity is enriched before it is stored, so the stored profile carries what the grant read", async () => {
    setPlatformOperatorsServiceForTests({
      ...platformOperators,
      async enrichIdentity(identity) {
        return { identity: { ...identity, rawProfile: { ...identity.rawProfile, metadata: { enrichedBeforeStore: true } } }, operatorMetadataResolved: true };
      },
    });
    const user = await signIn(identityFor("enrich"));
    const [stored] = await db.select().from(schema.authIdentities).where(eq(schema.authIdentities.userId, user.id));
    expect(stored?.rawProfileJson).toMatchObject({ metadata: { enrichedBeforeStore: true } });
  });

  test("a distribution without the platform module cannot mint an operator, whatever the identity says", async () => {
    setPlatformOperatorsServiceForTests(NO_PLATFORM_OPERATORS);
    const user = await signIn(identityFor("open", { ravi_platform_operator: true }));
    expect(await operatorRow(user.id)).toBeUndefined();
    expect(await isPlatformOperator(user)).toBe(false);
    expect(await auditActions(user.id)).toEqual([]);
  });
});
