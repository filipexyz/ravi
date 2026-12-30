import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import {
  CALL_MAX_AGE_MS,
  LINK_FRESH_MS,
  queueGatewayCall,
  readGatewayCall,
  recordGatewayAnswer,
  takeNextGatewayCall,
} from "./installation-gateway";

// Console control relay queue: delivered once, only to the installation and control id it was queued for, only while
// that installation polls. Runs only with INSTALLATION_GATEWAY_TEST_DATABASE_URL.
const url = process.env.INSTALLATION_GATEWAY_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = randomUUID();
const orgB = randomUUID();
const member = randomUUID();
const installA = randomUUID();
const installB = randomUUID();
const whoami = { method: "POST" as const, path: "/api/v1/sessions/list", body: "{}" };

describeDb("installation gateway relay queue", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA, slug: `gw-a-${suffix}`, name: "Gateway A" },
      { id: orgB, slug: `gw-b-${suffix}`, name: "Gateway B" },
    ]);
    await db.insert(schema.users).values({ id: member, primaryEmail: `gw-${suffix}@relay.test`, displayName: "M" });
    await db.insert(schema.localInstallations).values([
      { id: installA, organizationId: orgA, name: "a" },
      { id: installB, organizationId: orgB, name: "b" },
    ]);
  });
  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgA));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgB));
    await db.delete(schema.users).where(eq(schema.users.id, member));
  });

  test("nothing is queued for an installation that is not polling with control on", async () => {
    await expect(
      queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call: whoami }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT" });
  });

  test("a call reaches its installation once, for the control id it polls with, and the answer comes back", async () => {
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" })).toBeNull();
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
    });
    expect(await readGatewayCall({ organizationId: orgA, memberUserId: member, callId: id })).toEqual({ state: "pending" });
    const delivered = await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" });
    expect(delivered).toMatchObject({ id, controlId: "ctx_1", method: "POST", path: "/api/v1/sessions/list", member });
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" })).toBeNull();
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: "{}" });
    expect(await readGatewayCall({ organizationId: orgA, memberUserId: member, callId: id })).toEqual({
      state: "answered",
      status: 200,
      body: "{}",
    });
    // Answered twice, or by another installation: refused.
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: "x" }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("a new control id expires what was queued for the earlier one instead of running it", async () => {
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" });
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
    });
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_2" })).toBeNull();
    expect(await readGatewayCall({ organizationId: orgA, memberUserId: member, callId: id })).toEqual({ state: "expired" });
  });

  test("an old call never runs, and a stale link refuses new calls", async () => {
    const now = new Date();
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_3", now });
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
      now,
    });
    const later = new Date(now.getTime() + CALL_MAX_AGE_MS + 1_000);
    expect(
      await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_3", now: later }),
    ).toBeNull();
    expect(await readGatewayCall({ organizationId: orgA, memberUserId: member, callId: id })).toEqual({ state: "expired" });
    await expect(
      queueGatewayCall({
        organizationId: orgA,
        localInstallationId: installA,
        memberUserId: member,
        call: whoami,
        now: new Date(later.getTime() + LINK_FRESH_MS + 1_000),
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("another organization can neither queue for nor take from this installation", async () => {
    await takeNextGatewayCall({ organizationId: orgB, localInstallationId: installB, controlId: "ctx_b" });
    await expect(
      queueGatewayCall({ organizationId: orgA, localInstallationId: installB, memberUserId: member, call: whoami }),
    ).rejects.toMatchObject({ status: 409 });
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_a" });
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
    });
    expect(await takeNextGatewayCall({ organizationId: orgB, localInstallationId: installA, controlId: "ctx_a" })).toBeNull();
    await expect(readGatewayCall({ organizationId: orgB, memberUserId: member, callId: id })).rejects.toMatchObject({
      status: 404,
    });
  });

  test("a malformed call, a write or a refused read is refused before it is queued", async () => {
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_a" });
    for (const call of [
      { method: "POST" as const, path: "/other" },
      { method: "POST" as const, path: "/api/v1/../x" },
      { method: "GET" as never, path: "/api/v1/sessions/list" },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: "x".repeat(70_000) },
      // Read-only: a command that writes, or one the installation refuses, never waits in the queue.
      { method: "POST" as const, path: "/api/v1/sessions/send", body: "{}" },
      { method: "POST" as const, path: "/api/v1/context/credentials/list", body: "{}" },
      // Reads off the installation's short list: a bearer secret, a write, a host read.
      { method: "POST" as const, path: "/api/v1/whatsapp/group/invite", body: "{}" },
      { method: "POST" as const, path: "/api/v1/inbox/read", body: "{}" },
      { method: "POST" as const, path: "/api/v1/sessions/read", body: "{}" },
      // A read that was on an earlier, longer list and is off the short one.
      { method: "POST" as const, path: "/api/v1/cron/list", body: "{}" },
    ])
      await expect(
        queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call }),
      ).rejects.toMatchObject({ status: expect.any(Number) });
  });
});
