import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { eq, inArray, sql } from "drizzle-orm";
import { createLocalJWKSet, jwtVerify } from "jose";

import { roleIdFor, withRoleIds } from "@/server/console/authorization/test-helpers";
import { db, schema } from "@/server/db";

import {
  AUTHORITY_ISSUER,
  AUTHORITY_MEMORY_MAX_AGE_MS,
  AUTHORITY_RESIGN_BELOW_MS,
  issueAuthorityDocument,
  issueAuthorityDocumentFromMemory,
  resetAuthorityMemoryForTests,
} from "./document";
import { AUTHORITY_SIGNING_KEY_ENV, authorityJwks, loadAuthorityKeys, resetAuthorityKeysForTests } from "./keys";

// The authority document read from a real database (spec console/authority): who is in it, when its version moves, and
// that the signed copy verifies for its installation. Runs only with AUTHORITY_TEST_DATABASE_URL (and DATABASE_URL) on
// a migrated database.
const url = process.env.AUTHORITY_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgId = randomUUID();
const otherOrgId = randomUUID();
const users = { owner: randomUUID(), dev: randomUUID(), viewer: randomUUID(), removed: randomUUID(), outsider: randomUUID() };
const installation = randomUUID();
const otherInstallation = randomUUID();
const bindings = { owner: randomUUID(), dev: randomUUID(), viewer: randomUUID(), removed: randomUUID(), outsider: randomUUID() };

const { privateKey } = generateKeyPairSync("ed25519");
const keyEnv = { [AUTHORITY_SIGNING_KEY_ENV]: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") };

async function issue(now = new Date()) {
  return issueAuthorityDocument({ installation: { id: installation, organizationId: orgId }, now, keys: loadAuthorityKeys(keyEnv) });
}

async function payloadOf(jws: string, now = new Date(), audience = installation) {
  const jwks = createLocalJWKSet(await authorityJwks(loadAuthorityKeys(keyEnv)));
  const { payload } = await jwtVerify(jws, jwks, { issuer: AUTHORITY_ISSUER, audience, currentDate: now });
  return payload as { ver: number; epoch: number; doc: { people: Array<{ contactId: string; actions: string[] }> } };
}

describeDb("authority document", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgId, slug: `authority-${suffix}`, name: `Authority ${suffix}` },
      { id: otherOrgId, slug: `authority-other-${suffix}`, name: `Authority other ${suffix}` },
    ]);
    await db.insert(schema.users).values(
      Object.entries(users).map(([name, id]) => ({ id, primaryEmail: `authority-${name}-${suffix}@example.test` })),
    );
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: orgId, userId: users.owner, role: "owner" },
        { organizationId: orgId, userId: users.dev, role: "developer" },
        { organizationId: orgId, userId: users.viewer, role: "viewer" },
        { organizationId: orgId, userId: users.removed, role: "developer", status: "removed" as const },
        { organizationId: otherOrgId, userId: users.outsider, role: "admin" },
      ]),
    );
    await db.insert(schema.localInstallations).values([
      { id: installation, name: "daemon", organizationId: orgId, userId: users.owner },
      { id: otherInstallation, name: "other daemon", organizationId: orgId, userId: users.owner },
    ]);
    await db.insert(schema.raviActorBindings).values([
      { id: bindings.owner, installationId: installation, organizationId: orgId, consoleUserId: users.owner, contactId: "c-owner", linkedBy: users.owner },
      { id: bindings.dev, installationId: installation, organizationId: orgId, consoleUserId: users.dev, contactId: "c-dev", linkedBy: users.dev },
      { id: bindings.viewer, installationId: installation, organizationId: orgId, consoleUserId: users.viewer, contactId: "c-viewer", linkedBy: users.viewer },
      { id: bindings.removed, installationId: installation, organizationId: orgId, consoleUserId: users.removed, contactId: "c-removed", linkedBy: users.removed },
      // Linked on another installation of the same organization: not in this one's document.
      { id: bindings.outsider, installationId: otherInstallation, organizationId: orgId, consoleUserId: users.dev, contactId: "c-elsewhere", linkedBy: users.dev },
    ]);
  });

  beforeEach(() => {
    resetAuthorityKeysForTests();
    resetAuthorityMemoryForTests();
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [orgId, otherOrgId]));
    await db.delete(schema.users).where(inArray(schema.users.id, Object.values(users)));
  });

  test("lists the linked active members of the organization with the Ravi actions of their role", async () => {
    const document = await issue();
    const payload = await payloadOf(document.jws);
    expect(payload.doc.people.map((person) => [person.contactId, person.actions])).toEqual([
      ["c-dev", ["ravi.exec", "ravi.sessions.manage", "ravi.automation.manage", "ravi.apps.use"]],
      [
        "c-owner",
        ["ravi.exec", "ravi.sessions.manage", "ravi.automation.manage", "ravi.agents.manage", "ravi.channels.manage", "ravi.apps.use", "ravi.apps.manage", "ravi.admin"],
      ],
      // Linked, with no Ravi action: known to the daemon, acts with nothing.
      ["c-viewer", []],
    ]);
    expect(payload.ver).toBe(document.version);
  });

  test("the same state keeps the version and the signed copy", async () => {
    const first = await issue();
    const second = await issue();
    expect(second.version).toBe(first.version);
    expect(second.etag).toBe(first.etag);
  });

  test("a role change moves the version, and the next read shows it", async () => {
    const before = await issue();
    await db
      .update(schema.organizationMemberships)
      .set({ roleId: await roleIdFor(orgId, "admin") })
      .where(eq(schema.organizationMemberships.userId, users.viewer));
    const after = await issue();
    expect(after.version).toBeGreaterThan(before.version);
    const viewer = (await payloadOf(after.jws)).doc.people.find((person) => person.contactId === "c-viewer");
    expect(viewer?.actions).toContain("ravi.admin");
    await db
      .update(schema.organizationMemberships)
      .set({ roleId: await roleIdFor(orgId, "viewer") })
      .where(eq(schema.organizationMemberships.userId, users.viewer));
  });

  test("a revoked link leaves the document at the next read", async () => {
    await db.update(schema.raviActorBindings).set({ status: "revoked", revokedAt: new Date() }).where(eq(schema.raviActorBindings.id, bindings.dev));
    const document = await issue();
    expect((await payloadOf(document.jws)).doc.people.map((person) => person.contactId)).not.toContain("c-dev");
    await db.update(schema.raviActorBindings).set({ status: "active", revokedAt: null }).where(eq(schema.raviActorBindings.id, bindings.dev));
  });

  test("a suspended member leaves the document at the next read", async () => {
    await db.update(schema.organizationMemberships).set({ status: "suspended" }).where(eq(schema.organizationMemberships.userId, users.owner));
    const document = await issue();
    expect((await payloadOf(document.jws)).doc.people.map((person) => person.contactId)).not.toContain("c-owner");
    await db.update(schema.organizationMemberships).set({ status: "active" }).where(eq(schema.organizationMemberships.userId, users.owner));
  });

  test("a signed copy near its expiry is signed again with the same version", async () => {
    const now = new Date();
    const first = await issue(now);
    const later = new Date(first.expiresAt.getTime() - AUTHORITY_RESIGN_BELOW_MS + 1000);
    const second = await issue(later);
    expect(second.version).toBe(first.version);
    expect(second.etag).not.toBe(first.etag);
    expect(second.expiresAt.getTime()).toBeGreaterThan(first.expiresAt.getTime());
  });

  test("the copy this process served is handed out unchanged for 10 minutes after its last read, then never", async () => {
    const now = new Date();
    const built = await issue(now);
    const soon = issueAuthorityDocumentFromMemory({ installationId: installation, now: new Date(now.getTime() + 5 * 60 * 1000) });
    expect(soon?.fromMemory).toBe(true);
    // The same signed bytes and the same expiry: a copy is never signed again with a fresh one.
    expect(soon?.etag).toBe(built.etag);
    expect(soon?.expiresAt.getTime()).toBe(built.expiresAt.getTime());
    const late = new Date(now.getTime() + AUTHORITY_MEMORY_MAX_AGE_MS + 1000);
    expect(issueAuthorityDocumentFromMemory({ installationId: installation, now: late })).toBeNull();
    expect(issueAuthorityDocumentFromMemory({ installationId: otherInstallation, now })).toBeNull();
  });

  test("a ravi login session gets only its own entry, and it is never kept as the installation's copy", async () => {
    const document = await issueAuthorityDocument({
      installation: { id: installation, organizationId: orgId },
      subject: { consoleUserId: users.dev },
      keys: loadAuthorityKeys(keyEnv),
    });
    const payload = (await payloadOf(document.jws)) as Awaited<ReturnType<typeof payloadOf>> & { doc: { subject?: string } };
    expect(payload.doc.subject).toBe(users.dev);
    expect(payload.doc.people.map((person) => person.contactId)).toEqual(["c-dev"]);
    expect(issueAuthorityDocumentFromMemory({ installationId: installation })).toBeNull();
  });

  test("a reader holding facts from before a revocation never stores them over a newer document", async () => {
    const keys = loadAuthorityKeys(keyEnv);
    const target = { id: installation, organizationId: orgId };
    let second: Promise<unknown> | null = null;
    await issueAuthorityDocument({
      installation: target,
      keys,
      hooks: {
        // This reader has read its facts (the viewer still linked). Now the link is revoked and another reader starts.
        afterFacts: async () => {
          await db
            .update(schema.raviActorBindings)
            .set({ status: "revoked", revokedAt: new Date() })
            .where(eq(schema.raviActorBindings.id, bindings.viewer));
          second = issueAuthorityDocument({ installation: target, keys });
          await new Promise((resolve) => setTimeout(resolve, 300));
        },
      },
    });
    await second;
    const [row] = await db.select().from(schema.authorityDocuments).where(eq(schema.authorityDocuments.installationId, installation));
    const people = (row?.content as { people: Array<{ contactId: string }> }).people.map((person) => person.contactId);
    expect(people).not.toContain("c-viewer");
    await db.update(schema.raviActorBindings).set({ status: "active", revokedAt: null }).where(eq(schema.raviActorBindings.id, bindings.viewer));
  });

  // The restore of the standalone Console (deploy/standalone/restore.sh) runs this file on the restored database before
  // the Console starts. The daemon holds the newest document it saw; a restored database serves an older version, which
  // the daemon accepts only with a higher epoch (src/cloud-auth/authority-document.ts, compareWithHeld).
  const RAISE_EPOCH_SQL = join(import.meta.dir, "../../../../deploy/standalone/raise-authority-epoch.sql");
  async function raiseEpoch(floor: number) {
    const text = readFileSync(RAISE_EPOCH_SQL, "utf8").replaceAll("__EPOCH_FLOOR__", String(floor));
    await db.execute(sql.raw(text));
  }
  // The file also raises the column default; the other tests (and other suites on the same database) expect the schema's.
  async function resetEpochDefault() {
    await db.execute(sql.raw("ALTER TABLE authority_documents ALTER COLUMN epoch SET DEFAULT 1"));
  }

  test("a restore from backup serves the backup's lower version with a higher epoch, re-signed, and again on a second restore", async () => {
    const atBackup = await issue();
    const [backupRow] = await db.select().from(schema.authorityDocuments).where(eq(schema.authorityDocuments.installationId, installation));
    // After the backup the viewer becomes admin: the daemon now holds the newer version.
    await db.update(schema.organizationMemberships).set({ roleId: await roleIdFor(orgId, "admin") }).where(eq(schema.organizationMemberships.userId, users.viewer));
    const held = await payloadOf((await issue()).jws);
    expect(held.ver).toBeGreaterThan(atBackup.version);

    // The restore puts back the facts and the document row of the backup.
    await db.update(schema.organizationMemberships).set({ roleId: await roleIdFor(orgId, "viewer") }).where(eq(schema.organizationMemberships.userId, users.viewer));
    const restoreRow = async () =>
      db.update(schema.authorityDocuments).set({ ...backupRow!, installationId: undefined }).where(eq(schema.authorityDocuments.installationId, installation));
    await restoreRow();

    // Without the raise, the restored Console serves the backup's version at the same epoch: the daemon refuses it.
    resetAuthorityMemoryForTests();
    const unraised = await payloadOf((await issue()).jws);
    expect(unraised.ver).toBeLessThan(held.ver);
    expect(unraised.epoch).toBe(held.epoch);

    await restoreRow();
    await raiseEpoch(0);
    resetAuthorityMemoryForTests();
    const restored = await issue();
    const first = await payloadOf(restored.jws);
    expect(first.ver).toBe(atBackup.version);
    expect(first.ver).toBeLessThan(held.ver);
    expect(first.epoch).toBeGreaterThan(held.epoch);
    // Signed again: never the JWS stored at backup time, which carries the old epoch.
    expect(restored.jws).not.toBe(backupRow!.signedJws);

    // The same archive restored a second time: the floor is the epoch read before it, so the epoch rises again.
    await restoreRow();
    await raiseEpoch(first.epoch);
    resetAuthorityMemoryForTests();
    const second = await payloadOf((await issue()).jws);
    expect(second.epoch).toBeGreaterThan(first.epoch);
    await resetEpochDefault();
  });

  test("a restore also raises the epoch of a document the backup did not hold yet", async () => {
    // The backup holds this installation but no document for it; its daemon asks for one only after the backup.
    const late = randomUUID();
    await db.insert(schema.localInstallations).values({ id: late, name: "late daemon", organizationId: orgId, userId: users.owner });
    await db.insert(schema.raviActorBindings).values({
      id: randomUUID(), installationId: late, organizationId: orgId, consoleUserId: users.owner, contactId: "c-late", linkedBy: users.owner,
    });
    const issueLate = () => issueAuthorityDocument({ installation: { id: late, organizationId: orgId }, keys: loadAuthorityKeys(keyEnv) });
    try {
      await resetEpochDefault();
      const held = await payloadOf((await issueLate()).jws, new Date(), late);
      // The restore puts back a database without that row, and raises with the highest epoch the installation served.
      await db.delete(schema.authorityDocuments).where(eq(schema.authorityDocuments.installationId, late));
      await raiseEpoch(held.epoch);
      resetAuthorityMemoryForTests();
      const recreated = await payloadOf((await issueLate()).jws, new Date(), late);
      // Created again from the restored database: without the raised default it would carry the schema's epoch 1.
      expect(recreated.epoch).toBeGreaterThan(held.epoch);
    } finally {
      await resetEpochDefault();
      await db.delete(schema.localInstallations).where(eq(schema.localInstallations.id, late));
    }
  });
});
