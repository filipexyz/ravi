import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { and, eq, inArray } from "drizzle-orm";
import { NextRequest } from "next/server";
import postgres from "postgres";

import { POST as submitRoute } from "@/app/api/credential-intakes/submit/route";
import type { ConsoleAuthState } from "@/lib/auth/session";
import type { CliAuthContext } from "@/server/cli/auth";
import { testRole, withRoleIds } from "@/server/console/authorization/test-helpers";
import { NO_PLATFORM_OPERATORS, setPlatformOperatorsServiceForTests } from "@/server/console/operators";
import { replaceConnectorGateDepsForTests } from "@/server/connectors/internal-api";
import { db, schema } from "@/server/db";

import {
  completeCredentialIntake,
  createCredentialIntake,
  credentialKeyFingerprint,
  CredentialSubmitError,
  getCredentialPageState,
  purgeStaleCredentialIntakes,
  submitCredentialEnvelope,
  takeCredentialIntake,
} from "./intakes";
import { credentialPageForViewer } from "./viewer";

// Runs only with CONNECTORS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database.
const url = process.env.CONNECTORS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const orgId = randomUUID();
const installationId = randomUUID();
const otherInstallationId = randomUUID();
const ownerId = randomUUID();
const memberId = randomUUID();
const strangerId = randomUUID();
// A member who signs in with WorkOS and whose membership the organization removes.
const leaverId = randomUUID();
const leaverWorkosUserId = `user_test_${randomUUID().replace(/-/g, "")}`;
const workosOrgId = `org_test${randomUUID().replace(/-/g, "")}`;
const suffix = randomUUID().slice(0, 8);
const PUBLIC_KEY = `B${"A".repeat(86)}`;
const ENVELOPE = { epk: `B${"Q".repeat(86)}`, iv: "AAAAAAAAAAAAAAAA", ct: "Y2lwaGVydGV4dC1ieXRlcy10YWc" };

function cliAuth(input: { installation?: string; userId?: string } = {}): CliAuthContext {
  return {
    accessTokenJti: randomUUID(),
    cliSession: { expiresAt: new Date(Date.now() + 60_000), id: randomUUID(), lastUsedAt: null, status: "active" },
    localInstallation: {
      hostname: "mac-do-dono",
      id: input.installation ?? installationId,
      lastSeenAt: new Date(),
      name: "laptop",
      platform: "darwin",
      raviVersion: "test",
      status: "active",
    },
    membership: { id: randomUUID(), role: testRole("owner"), status: "active" },
    organization: { id: orgId, name: "Intake test org", slug: `intake-${suffix}`, status: "active" },
    scopes: [],
    user: {
      avatarUrl: null,
      displayName: "Dono",
      id: input.userId ?? ownerId,
      primaryEmail: `owner-${suffix}@example.test`,
      status: "active",
    },
  } as CliAuthContext;
}

function body(extra: Record<string, unknown> = {}) {
  return {
    requestId: randomUUID(),
    target: "connection:omie:cliente-4-pedidos",
    reason: "Ler pedidos do Omie",
    fields: [
      { name: "app_key", label: "App Key" },
      { name: "app_secret", label: "App Secret" },
    ],
    publicKey: PUBLIC_KEY,
    recipientConsoleUserId: ownerId,
    agentId: "cliente-4-omie",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    ...extra,
  };
}

const tokenFrom = (value: string) => value.split("/credential/")[1]!;

describeDb("credential intakes by link", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values([
      { id: ownerId, primaryEmail: `owner-${suffix}@example.test`, displayName: "Dono" },
      { id: memberId, primaryEmail: `member-${suffix}@example.test`, displayName: "Membro" },
      { id: strangerId, primaryEmail: `stranger-${suffix}@example.test`, displayName: "Estranho" },
    ] as never);
    await db.insert(schema.organizations).values({ id: orgId, name: "Intake test org", slug: `intake-${suffix}` } as never);
    await db.insert(schema.organizationMemberships).values(
      await withRoleIds([
        { organizationId: orgId, userId: ownerId, role: "owner", status: "active" as const },
        { organizationId: orgId, userId: memberId, role: "developer", status: "active" as const },
      ]),
    );
    await db.insert(schema.localInstallations).values([
      { id: installationId, organizationId: orgId, name: "laptop", hostname: "mac-do-dono", machineFingerprintHash: `fp-${suffix}` },
      { id: otherInstallationId, organizationId: orgId, name: "outra", machineFingerprintHash: `fp2-${suffix}` },
    ] as never);
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
    await db.delete(schema.users).where(inArray(schema.users.id, [ownerId, memberId, strangerId, leaverId]));
  });

  test("goes only to the installation's own account: a request for another member is refused", async () => {
    await expect(createCredentialIntake({ auth: cliAuth(), body: body({ recipientConsoleUserId: memberId }) })).rejects.toMatchObject({
      code: "ORG_ACCESS_DENIED",
    });
    // A member's installation asking for the owner is the attack: refused too.
    await expect(
      createCredentialIntake({ auth: cliAuth({ installation: otherInstallationId, userId: memberId }), body: body() }),
    ).rejects.toMatchObject({ code: "ORG_ACCESS_DENIED" });
  });

  test("the page names who asked, the machine, the agent and the key fingerprint, and accepts one submission", async () => {
    const request = body();
    const created = await createCredentialIntake({ auth: cliAuth(), body: request });
    expect(created.keyFingerprint).toBe(credentialKeyFingerprint(PUBLIC_KEY));
    const token = tokenFrom(created.url);
    expect((await getCredentialPageState({ token, viewerUserId: memberId })).kind).toBe("wrong_person");
    const page = await getCredentialPageState({ token, viewerUserId: ownerId });
    expect(page).toMatchObject({
      kind: "form",
      requester: { name: "Dono", installation: "laptop / mac-do-dono", agent: "cliente-4-omie" },
      keyFingerprint: created.keyFingerprint,
    });
    expect((await takeCredentialIntake({ auth: cliAuth(), requestId: request.requestId })).status).toBe("open");
    await expect(submitCredentialEnvelope({ token, viewerUserId: strangerId, envelope: ENVELOPE })).rejects.toBeInstanceOf(
      CredentialSubmitError,
    );
    await submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE });
    await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE })).rejects.toMatchObject({
      code: "used",
    });
  });

  test("another installation cannot read or close a request", async () => {
    const request = body();
    await createCredentialIntake({ auth: cliAuth(), body: request });
    const other = cliAuth({ installation: otherInstallationId, userId: memberId });
    await expect(takeCredentialIntake({ auth: other, requestId: request.requestId })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      completeCredentialIntake({ auth: other, requestId: request.requestId, body: { status: "stored" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("the envelope is taken once and erased; completion only after it was taken", async () => {
    const request = body();
    const created = await createCredentialIntake({ auth: cliAuth(), body: request });
    const token = tokenFrom(created.url);
    // Closing before anything was taken is refused (it would erase an envelope nobody read).
    await expect(
      completeCredentialIntake({ auth: cliAuth(), requestId: request.requestId, body: { status: "stored" } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE });
    expect(await takeCredentialIntake({ auth: cliAuth(), requestId: request.requestId })).toEqual({
      status: "submitted",
      envelope: ENVELOPE,
      submittedByConsoleUserId: ownerId,
    });
    expect((await takeCredentialIntake({ auth: cliAuth(), requestId: request.requestId })).status).toBe("consumed");
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.envelopeJson).toBeNull();
    await completeCredentialIntake({ auth: cliAuth(), requestId: request.requestId, body: { status: "stored" } });
    expect((await getCredentialPageState({ token, viewerUserId: ownerId })).kind).toBe("used");
  });

  test("past its deadline the page is expired and a submission is refused", async () => {
    const request = body({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
    const created = await createCredentialIntake({ auth: cliAuth(), body: request });
    const token = tokenFrom(created.url);
    const later = new Date(Date.now() + 2 * 60_000);
    expect((await getCredentialPageState({ token, viewerUserId: ownerId, now: later })).kind).toBe("expired");
    await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE, now: later })).rejects.toMatchObject({
      code: "expired",
    });
  });

  test("a recipient whose membership was suspended after the request can no longer submit", async () => {
    const created = await createCredentialIntake({ auth: cliAuth(), body: body() });
    const token = tokenFrom(created.url);
    const membership = and(
      eq(schema.organizationMemberships.organizationId, orgId),
      eq(schema.organizationMemberships.userId, ownerId),
    );
    await db.update(schema.organizationMemberships).set({ status: "suspended" }).where(membership);
    try {
      expect((await getCredentialPageState({ token, viewerUserId: ownerId })).kind).toBe("wrong_person");
      await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE })).rejects.toMatchObject({
        code: "wrong_person",
      });
    } finally {
      await db.update(schema.organizationMemberships).set({ status: "active" }).where(membership);
    }
  });

  test("a deadline inside the clock tolerance is stored and returned as ten minutes", async () => {
    const now = new Date();
    const tenMinutes = new Date(now.getTime() + 10 * 60_000);
    const request = body({ expiresAt: new Date(tenMinutes.getTime() + 30_000).toISOString() });
    const created = await createCredentialIntake({ auth: cliAuth(), body: request, now });
    expect(created.expiresAt).toBe(tenMinutes.toISOString());
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.expiresAt.toISOString()).toBe(tenMinutes.toISOString());
    // Exactly ten minutes is kept as asked.
    const exact = body({ expiresAt: tenMinutes.toISOString() });
    expect((await createCredentialIntake({ auth: cliAuth(), body: exact, now })).expiresAt).toBe(tenMinutes.toISOString());
  });

  test("a submission that started in time but reaches the write after the deadline is refused as expired", async () => {
    const request = body();
    const deadline = new Date(request.expiresAt as string).getTime();
    const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
    // The page-state read happens 1 ms before the deadline; the write happens at the deadline.
    const readings = [deadline - 1, deadline, deadline + 1];
    const clock = () => new Date(readings.length > 1 ? readings.shift()! : readings[0]!);
    await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE, clock })).rejects.toMatchObject({
      code: "expired",
    });
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.status).toBe("open");
    expect(row?.envelopeJson).toBeNull();
    expect(row?.submittedAt).toBeNull();
  });

  test("control: the same timing one millisecond earlier is accepted", async () => {
    const request = body();
    const deadline = new Date(request.expiresAt as string).getTime();
    const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
    const readings = [deadline - 2, deadline - 1];
    const clock = () => new Date(readings.length > 1 ? readings.shift()! : readings[0]!);
    const before = Date.now();
    await submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE, clock });
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.status).toBe("submitted");
    // The instant recorded is the database clock read under the row's lock.
    expect(row?.submittedAt?.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(row?.submittedAt?.getTime()).toBeLessThan(deadline);
  });

  test("the database clock judges the deadline at the write, whatever the server clock says", async () => {
    // Deadline 5 minutes after a moment 10 minutes ago: already past for the database, still ahead for the injected clock.
    const opened = new Date(Date.now() - 10 * 60_000);
    const request = body({ expiresAt: new Date(opened.getTime() + 5 * 60_000).toISOString() });
    const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request, now: opened })).url);
    const beforeDeadline = () => new Date(opened.getTime() + 60_000);
    expect((await getCredentialPageState({ token, viewerUserId: ownerId, now: beforeDeadline() })).kind).toBe("form");
    await expect(
      submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE, clock: beforeDeadline }),
    ).rejects.toMatchObject({ code: "expired" });
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.status).toBe("open");
    expect(row?.envelopeJson).toBeNull();
  });

  describe("another connection holds the row while the submission waits", () => {
    // A second, real connection writes the request row and keeps its lock, then rolls back: the case where
    // PostgreSQL would otherwise write a row it qualified before waiting. Real waits, synthetic data.
    let other: ReturnType<typeof postgres> | null = null;
    const ROLLBACK = new Error("rollback on purpose");

    beforeAll(() => {
      other = postgres(process.env.DATABASE_URL!, { max: 1, prepare: false });
    });

    afterAll(async () => {
      await other?.end({ timeout: 5 });
    });

    /**
     * Locks the row from the other connection; resolves once it holds it. `released` settles after the rollback,
     * or after the commit when `submitsFirst` (the other connection is a competing submission that wins).
     */
    async function holdRow(requestId: string, holdMs: number, options: { submitsFirst?: boolean } = {}) {
      let locked!: () => void;
      const holding = new Promise<void>((resolve) => (locked = resolve));
      const released = other!
        .begin(async (sql) => {
          if (options.submitsFirst) {
            await sql`update credential_intakes set status = 'submitted', envelope_json = ${sql.json(ENVELOPE)},
              submitted_by_user_id = ${ownerId}, submitted_at = now(), updated_at = now() where request_id = ${requestId}`;
          } else {
            await sql`update credential_intakes set updated_at = now() where request_id = ${requestId}`;
          }
          locked();
          await new Promise((resolve) => setTimeout(resolve, holdMs));
          if (!options.submitsFirst) throw ROLLBACK;
        })
        .catch((error) => {
          if (error !== ROLLBACK) throw error;
        });
      await holding;
      // In an object: an async function returning the promise itself would make the caller wait for the rollback.
      return { released };
    }

    async function rowOf(requestId: string) {
      const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, requestId));
      return row!;
    }

    test(
      "the deadline passes while waiting for the row: refused as expired, nothing written",
      async () => {
        const opened = Date.now();
        // A deadline two seconds away (created as if opened nine and a half minutes ago, inside the ten-minute limit).
        const request = body({ expiresAt: new Date(opened + 2_000).toISOString() });
        const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request, now: new Date(opened - 570_000) })).url);
        const { released } = await holdRow(request.requestId, 3_500);
        const started = Date.now();
        await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE })).rejects.toMatchObject({
          code: "expired",
        });
        // It really waited for the other connection, past the deadline.
        expect(Date.now() - started).toBeGreaterThanOrEqual(2_500);
        expect(Date.now()).toBeGreaterThan(opened + 2_000);
        await released;
        const row = await rowOf(request.requestId);
        expect(row.status).toBe("open");
        expect(row.envelopeJson).toBeNull();
        expect(row.submittedAt).toBeNull();
        expect(row.submittedByUserId).toBeNull();
      },
      20_000,
    );

    test(
      "control: the row is released before the deadline: accepted once, at the instant read under the lock",
      async () => {
        const request = body({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
        const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
        const { released } = await holdRow(request.requestId, 1_500);
        const started = Date.now();
        await submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE });
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
        await released;
        const row = await rowOf(request.requestId);
        expect(row.status).toBe("submitted");
        expect(row.envelopeJson).toEqual(ENVELOPE);
        expect(row.submittedAt!.getTime()).toBeGreaterThanOrEqual(started + 1_000);
        expect(row.submittedAt!.getTime()).toBeLessThan(row.expiresAt.getTime());
        // Still one use only.
        await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE })).rejects.toMatchObject({
          code: "used",
        });
      },
      20_000,
    );

    test(
      "the membership is removed while the submission waits for the row: refused, nothing written",
      async () => {
        const request = body({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
        const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
        const membership = and(
          eq(schema.organizationMemberships.organizationId, orgId),
          eq(schema.organizationMemberships.userId, ownerId),
        );
        const { released } = await holdRow(request.requestId, 1_500);
        try {
          // The page-state check passes now; the submission then waits for the row.
          const submitting = submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: ENVELOPE });
          const outcome = submitting.then(
            () => null,
            (error: unknown) => error,
          );
          await new Promise((resolve) => setTimeout(resolve, 500));
          await db.update(schema.organizationMemberships).set({ status: "removed" }).where(membership);
          expect(await outcome).toMatchObject({ code: "wrong_person" });
          await released;
          const row = await rowOf(request.requestId);
          expect(row.status).toBe("open");
          expect(row.envelopeJson).toBeNull();
          expect(row.submittedAt).toBeNull();
        } finally {
          await db.update(schema.organizationMemberships).set({ status: "active" }).where(membership);
        }
      },
      20_000,
    );

    test(
      "a competing submission wins while this one waits for the row: this one is refused as used",
      async () => {
        const request = body({ expiresAt: new Date(Date.now() + 60_000).toISOString() });
        const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
        const { released } = await holdRow(request.requestId, 1_500, { submitsFirst: true });
        const other = { epk: `B${"R".repeat(86)}`, iv: "BBBBBBBBBBBBBBBB", ct: "b3V0cm8tY2lwaGVydGV4dC10YWc" };
        await expect(submitCredentialEnvelope({ token, viewerUserId: ownerId, envelope: other })).rejects.toMatchObject({
          code: "used",
        });
        await released;
        const row = await rowOf(request.requestId);
        expect(row.status).toBe("submitted");
        expect(row.envelopeJson).toEqual(ENVELOPE);
      },
      20_000,
    );
  });

  test("a request the purge expired still reads as expired, not as used", async () => {
    const request = body();
    const token = tokenFrom((await createCredentialIntake({ auth: cliAuth(), body: request })).url);
    const afterRetention = new Date(new Date(request.expiresAt as string).getTime() + 60 * 60_000 + 1);
    await purgeStaleCredentialIntakes(afterRetention);
    const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, request.requestId));
    expect(row?.status).toBe("expired");
    expect((await getCredentialPageState({ token, viewerUserId: ownerId })).kind).toBe("expired");
  });

  test("refuses a request longer than ten minutes", async () => {
    await expect(
      createCredentialIntake({ auth: cliAuth(), body: body({ expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }) }),
    ).rejects.toMatchObject({ code: "PAYLOAD_INVALID" });
  });

  describe("a removed member whose sign-in session is still valid", () => {
    // Synthetic WorkOS session for `leaver`: what getConsoleAuthState returns while the session cookie is valid.
    const session = {
      mode: "workos",
      initialAuth: {
        user: { id: leaverWorkosUserId, email: `leaver-${suffix}@example.test`, emailVerified: true },
        organizationId: workosOrgId,
        role: "member",
      },
      viewer: { name: "Saiu", email: `leaver-${suffix}@example.test`, mark: "S" },
    } as unknown as ConsoleAuthState;
    const leaverMembership = and(
      eq(schema.organizationMemberships.organizationId, orgId),
      eq(schema.organizationMemberships.userId, leaverId),
    );
    const leaverInstallation = (extra: Record<string, unknown> = {}) => body({ recipientConsoleUserId: leaverId, ...extra });
    const leaverAuth = () => cliAuth({ userId: leaverId });
    let restoreGate: (() => void) | null = null;

    async function membershipStatus() {
      const [row] = await db
        .select({ status: schema.organizationMemberships.status })
        .from(schema.organizationMemberships)
        .where(leaverMembership);
      return row?.status ?? null;
    }

    async function intakeRow(requestId: string) {
      const [row] = await db.select().from(schema.credentialIntakes).where(eq(schema.credentialIntakes.requestId, requestId));
      return row!;
    }

    async function setMembership(status: "active" | "removed" | "suspended") {
      await db.update(schema.organizationMemberships).set({ status }).where(leaverMembership);
    }

    function submit(token: string) {
      return submitRoute(
        new NextRequest("https://console.example.test/api/credential-intakes/submit", {
          method: "POST",
          headers: { "content-type": "application/json", "sec-fetch-site": "same-origin" },
          body: JSON.stringify({ token, envelope: ENVELOPE }),
        }),
      );
    }

    beforeAll(async () => {
      setPlatformOperatorsServiceForTests(NO_PLATFORM_OPERATORS);
      restoreGate = replaceConnectorGateDepsForTests({ authState: async () => session });
      await db.insert(schema.users).values({ id: leaverId, primaryEmail: `leaver-${suffix}@example.test`, displayName: "Saiu" } as never);
      await db.insert(schema.authIdentities).values({
        provider: "workos",
        providerUserId: leaverWorkosUserId,
        userId: leaverId,
        email: `leaver-${suffix}@example.test`,
      } as never);
      // The organization is linked to the WorkOS organization: the sign-in sync resolves it.
      await db.insert(schema.authOrganizationLinks).values({ provider: "workos", providerOrganizationId: workosOrgId, organizationId: orgId } as never);
      await db.insert(schema.organizationMemberships).values(
        await withRoleIds({ organizationId: orgId, userId: leaverId, role: "developer", status: "active" as const }),
      );
    });

    afterAll(() => {
      restoreGate?.();
      setPlatformOperatorsServiceForTests(null);
    });

    test("removed before opening: the page and the submission refuse, and the membership stays removed", async () => {
      await setMembership("active");
      const request = leaverInstallation();
      const token = tokenFrom((await createCredentialIntake({ auth: leaverAuth(), body: request })).url);
      await setMembership("removed");
      expect((await credentialPageForViewer({ auth: session, token })).kind).toBe("wrong_person");
      expect(await membershipStatus()).toBe("removed");
      const response = await submit(token);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("wrong_person");
      expect(await membershipStatus()).toBe("removed");
      const row = await intakeRow(request.requestId);
      expect(row.status).toBe("open");
      expect(row.envelopeJson).toBeNull();
    });

    test("removed between opening and sending: the submission refuses and nothing is restored", async () => {
      await setMembership("active");
      const request = leaverInstallation();
      const token = tokenFrom((await createCredentialIntake({ auth: leaverAuth(), body: request })).url);
      expect((await credentialPageForViewer({ auth: session, token })).kind).toBe("form");
      await setMembership("removed");
      const response = await submit(token);
      expect(response.status).toBe(409);
      expect((await response.json()).code).toBe("wrong_person");
      expect(await membershipStatus()).toBe("removed");
      expect((await intakeRow(request.requestId)).status).toBe("open");
    });

    test("positive control: the same session with an active membership opens the form and submits once", async () => {
      await setMembership("active");
      const request = leaverInstallation();
      const token = tokenFrom((await createCredentialIntake({ auth: leaverAuth(), body: request })).url);
      expect((await credentialPageForViewer({ auth: session, token })).kind).toBe("form");
      const response = await submit(token);
      expect(response.status).toBe(200);
      expect((await intakeRow(request.requestId)).status).toBe("submitted");
      expect((await submit(token)).status).toBe(409);
      expect(await membershipStatus()).toBe("active");
    });
  });
});
