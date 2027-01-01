import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import { eq, inArray } from "drizzle-orm";

import { db, schema } from "@/server/db";

import {
  claimRuntimeLease,
  generateRuntimeLeaseToken,
  hashRuntimeToken,
  ingestManagedRuntimeEvents,
  revokeRuntimeLease,
  validateRuntimeLease,
} from "./managed-runtime";

// The lease lifecycle against a real database: claim, validate, event batches and revocation act on the lease row under
// its lock, so a revocation, an expiry or a first sandbox binding that lands meanwhile is seen, not overwritten. Runs only
// with MANAGED_RUNTIME_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database; creates and deletes
// its own fixtures.
const url = process.env.MANAGED_RUNTIME_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const org = { id: randomUUID(), slug: `lease-${suffix}` };
let imageId = "";
let hostId = "";

async function newLease(overrides: Partial<typeof schema.runtimeLeases.$inferInsert> = {}) {
  const token = generateRuntimeLeaseToken();
  const [lease] = await db
    .insert(schema.runtimeLeases)
    .values({
      organizationId: org.id,
      runtimeProvider: "codex",
      imageId,
      leaseTokenHash: hashRuntimeToken(token),
      leaseExpiresAt: new Date(Date.now() + 3_600_000),
      ...overrides,
    })
    .returning();
  return { token, lease: lease! };
}

const leaseRow = async (id: string) =>
  (await db.select().from(schema.runtimeLeases).where(eq(schema.runtimeLeases.id, id)).limit(1))[0]!;
const sessionRow = async (leaseId: string) =>
  (await db.select().from(schema.managedRuntimeSessions).where(eq(schema.managedRuntimeSessions.leaseId, leaseId)).limit(1))[0];
const eventCount = async (leaseId: string) =>
  (await db.select({ id: schema.managedRuntimeEvents.id }).from(schema.managedRuntimeEvents).where(eq(schema.managedRuntimeEvents.leaseId, leaseId))).length;

const event = (sequence: number, overrides: Record<string, unknown> = {}) => ({
  eventType: "turn.started",
  sequence,
  sourceEventId: `src-${sequence}-${randomUUID().slice(0, 6)}`,
  ...overrides,
});
const events = (leaseToken: string, list: Array<ReturnType<typeof event>>, sandboxId?: string) => ({
  body: { leaseToken, events: list, ...(sandboxId ? { sandboxId } : {}) },
  requestId: `req-${randomUUID()}`,
});
const rejection = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error as { status?: number; code?: string };
  }
  throw new Error("expected a refusal");
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Holds the row lock of a lease until `release()`, the way a concurrent writer in another transaction would. */
async function holdLeaseLock(leaseId: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: () => void;
  const lockTaken = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const transaction = db.transaction(async (tx) => {
    await tx.select().from(schema.runtimeLeases).where(eq(schema.runtimeLeases.id, leaseId)).for("update");
    locked();
    await released;
  });
  await lockTaken;
  return { release, done: transaction };
}

describeDb("the managed runtime lease lifecycle (db)", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values({ id: org.id, slug: org.slug, name: "Lease lifecycle" });
    const [image] = await db
      .insert(schema.runtimeImages)
      .values({ name: `lease-image-${suffix}`, version: "1", architecture: "x86_64", baseOs: "linux", kernelRef: "kernel", rootfsRef: "rootfs", digest: `sha256:lease-${suffix}` })
      .returning({ id: schema.runtimeImages.id });
    imageId = image!.id;
    const [host] = await db
      .insert(schema.runtimeHosts)
      .values({ provider: "test", displayName: `host-${suffix}`, hostname: `host-${suffix}.example.test`, status: "active" })
      .returning({ id: schema.runtimeHosts.id });
    hostId = host!.id;
  });

  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, org.id));
    await db.delete(schema.runtimeHosts).where(eq(schema.runtimeHosts.id, hostId));
    await db.delete(schema.runtimeImages).where(eq(schema.runtimeImages.id, imageId));
  });

  test("two first claims with different sandboxes: one binds, the other is refused, and the first binding stays", async () => {
    const { token, lease } = await newLease();
    const results = await Promise.allSettled(
      ["sbx-a", "sbx-b"].map((sandboxId) => claimRuntimeLease({ body: { hostId, leaseToken: token, sandboxId }, requestId: randomUUID() })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toMatchObject({ status: 409, code: "runtime_lease_sandbox_mismatch" });
    const stored = (await leaseRow(lease.id)).sandboxId as string;
    expect(["sbx-a", "sbx-b"]).toContain(stored);
    // The same sandbox again, or none, keeps the binding; another one is still refused.
    await claimRuntimeLease({ body: { hostId, leaseToken: token, sandboxId: stored }, requestId: randomUUID() });
    await claimRuntimeLease({ body: { hostId, leaseToken: token }, requestId: randomUUID() });
    expect((await leaseRow(lease.id)).sandboxId).toBe(stored);
    expect(await rejection(claimRuntimeLease({ body: { hostId, leaseToken: token, sandboxId: "sbx-c" }, requestId: randomUUID() }))).toMatchObject({ status: 409 });
  });

  test("an event batch that reads no sandbox while a validation binds one leaves the session and the events on that sandbox", async () => {
    const { token, lease } = await newLease();
    const held = await holdLeaseLock(lease.id);
    const batch = ingestManagedRuntimeEvents(events(token, [event(1)]));
    await sleep(150);
    const validation = validateRuntimeLease({ body: { leaseToken: token, sandboxId: "sbx-first" }, requestId: randomUUID() });
    await sleep(150);
    held.release();
    await held.done;
    await Promise.all([batch, validation]);
    const session = await sessionRow(lease.id);
    expect(session?.sandboxId).toBe("sbx-first");
    const recorded = await db.select({ sandboxId: schema.managedRuntimeEvents.sandboxId }).from(schema.managedRuntimeEvents).where(eq(schema.managedRuntimeEvents.leaseId, lease.id));
    expect(recorded.length).toBe(1);
    expect(recorded[0]?.sandboxId ?? "sbx-first").toBe("sbx-first");
    expect((await leaseRow(lease.id)).sandboxId).toBe("sbx-first");
  });

  test("a revocation that lands before an event batch: the batch records nothing and the session stays interrupted", async () => {
    const { token, lease } = await newLease({ status: "running", startedAt: new Date() });
    await validateRuntimeLease({ body: { leaseToken: token, sandboxId: "sbx-r" }, requestId: randomUUID() });
    const held = await holdLeaseLock(lease.id);
    const revocation = revokeRuntimeLease({ body: { leaseId: lease.id, failureCode: "test" }, requestId: randomUUID() });
    await sleep(150);
    const batch = rejection(ingestManagedRuntimeEvents(events(token, [event(1)], "sbx-r")));
    await sleep(150);
    held.release();
    await held.done;
    await revocation;
    expect(await batch).toMatchObject({ status: 409, code: "runtime_lease_revoked" });
    expect(await eventCount(lease.id)).toBe(0);
    expect((await leaseRow(lease.id)).status).toBe("revoked");
    expect((await sessionRow(lease.id))?.status).toBe("interrupted");
  });

  test("revoked, expired and past-expiry leases take nothing, late events included", async () => {
    const revoked = await newLease({ status: "revoked" });
    const expired = await newLease({ status: "expired" });
    const lapsed = await newLease({ status: "running", leaseExpiresAt: new Date(Date.now() - 1000) });
    expect(await rejection(ingestManagedRuntimeEvents(events(revoked.token, [event(1)])))).toMatchObject({ status: 409, code: "runtime_lease_revoked" });
    expect(await rejection(ingestManagedRuntimeEvents(events(expired.token, [event(1)])))).toMatchObject({ code: "runtime_lease_expired" });
    expect(await rejection(ingestManagedRuntimeEvents(events(lapsed.token, [event(1)])))).toMatchObject({ status: 401, code: "runtime_lease_expired" });
    expect((await leaseRow(lapsed.lease.id)).status).toBe("expired");
    for (const { lease } of [revoked, expired, lapsed]) expect(await eventCount(lease.id)).toBe(0);
  });

  test("a finished lease takes only repeats of events it already has, and keeps the status it finished with", async () => {
    const { token, lease } = await newLease({ status: "running", startedAt: new Date() });
    const first = event(1, { eventType: "turn.complete" });
    const done = await ingestManagedRuntimeEvents(events(token, [first]));
    expect(done).toMatchObject({ accepted: 1, duplicates: 0 });
    expect((await leaseRow(lease.id)).status).toBe("completed");
    expect((await sessionRow(lease.id))?.status).toBe("completed");

    expect(await ingestManagedRuntimeEvents(events(token, [first]))).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(await rejection(ingestManagedRuntimeEvents(events(token, [event(2)])))).toMatchObject({ status: 409, code: "runtime_lease_completed" });
    expect(await rejection(ingestManagedRuntimeEvents(events(token, [event(3, { sourceEventId: null })])))).toMatchObject({ status: 409 });
    expect(await rejection(ingestManagedRuntimeEvents(events(token, [event(4, { eventType: "runtime.failed" })])))).toMatchObject({ status: 409 });
    expect(await eventCount(lease.id)).toBe(1);
    expect((await leaseRow(lease.id)).status).toBe("completed");
  });

  test("the final status comes from the terminal event a call inserted, not from one it only repeated", async () => {
    const { token, lease } = await newLease({ status: "running", startedAt: new Date() });
    const terminal = event(1, { eventType: "runtime.failed" });
    await ingestManagedRuntimeEvents(events(token, [terminal]));
    expect((await leaseRow(lease.id)).status).toBe("failed");
    const other = await newLease({ status: "running", startedAt: new Date() });
    const before = event(1);
    await ingestManagedRuntimeEvents(events(other.token, [before]));
    // A batch that only repeats a known event and ends the lease with nothing new does not finish it.
    const repeated = await ingestManagedRuntimeEvents(events(other.token, [before, event(2, { eventType: "turn.complete", sourceEventId: before.sourceEventId })]));
    expect(repeated.accepted).toBe(0);
    expect((await leaseRow(other.lease.id)).status).toBe("running");
  });

  test("a revocation does not reopen a finished lease and repeats on a revoked one unchanged", async () => {
    const { token, lease } = await newLease({ status: "running", startedAt: new Date() });
    await ingestManagedRuntimeEvents(events(token, [event(1, { eventType: "turn.complete" })]));
    expect(await rejection(revokeRuntimeLease({ body: { leaseId: lease.id }, requestId: randomUUID() }))).toMatchObject({ status: 409, code: "runtime_lease_completed" });
    expect((await leaseRow(lease.id)).status).toBe("completed");

    const live = await newLease({ status: "running", startedAt: new Date() });
    await revokeRuntimeLease({ body: { leaseId: live.lease.id, failureCode: "once" }, requestId: randomUUID() });
    const again = await revokeRuntimeLease({ body: { leaseId: live.lease.id, failureCode: "twice" }, requestId: randomUUID() });
    expect(again.lease.status).toBe("revoked");
    expect((await leaseRow(live.lease.id)).failureCode).toBe("once");
    expect(await rejection(revokeRuntimeLease({ body: { leaseId: randomUUID() }, requestId: randomUUID() }))).toMatchObject({ status: 404 });
  });
});
