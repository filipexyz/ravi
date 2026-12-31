import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import {
  ANSWER_MAX_BODY,
  CALL_MAX_AGE_MS,
  DELIVERED_MAX_MS,
  endGatewayControl,
  LINK_FRESH_MS,
  lockInstallationGateway,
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
// A second installation of the same organization: a call is read only under the installation it was queued for.
const installA2 = randomUUID();
const whoami = { method: "POST" as const, path: "/api/v1/sessions/list", body: "{}" };
// An answer in the read's contract: total and items with named scalar fields only.
const listed = JSON.stringify({ total: 1, items: [{ sessionKey: "agent:main:main", agentId: "main", ephemeral: false }] });
const SENTINEL = "sentinel-third-party-text-7d1f";

async function storedBodies(): Promise<string> {
  const rows = await db
    .select({ body: schema.installationGatewayCalls.body, answer: schema.installationGatewayCalls.answerBody })
    .from(schema.installationGatewayCalls)
    .where(eq(schema.installationGatewayCalls.organizationId, orgA));
  return JSON.stringify(rows);
}

async function deliverOne(controlId: string, now: Date, call = whoami): Promise<string> {
  await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId, now });
  const { id } = await queueGatewayCall({
    organizationId: orgA,
    localInstallationId: installA,
    memberUserId: member,
    call,
    now,
  });
  const delivered = await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId, now });
  expect(delivered === "ended" ? delivered : delivered?.id).toBe(id);
  return id;
}

function read(id: string, now?: Date, localInstallationId = installA) {
  return readGatewayCall({ organizationId: orgA, localInstallationId, memberUserId: member, callId: id, now });
}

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
      { id: installA2, organizationId: orgA, name: "a2" },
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
    expect(await readGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, callId: id })).toEqual({ state: "pending" });
    const delivered = await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" });
    expect(delivered).toMatchObject({ id, controlId: "ctx_1", method: "POST", path: "/api/v1/sessions/list", member });
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_1" })).toBeNull();
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed });
    expect(await readGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, callId: id })).toEqual({
      state: "answered",
      status: 200,
      body: listed,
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
    expect(await readGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, callId: id })).toEqual({ state: "expired" });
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
    expect(await readGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, callId: id })).toEqual({ state: "expired" });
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
    await expect(readGatewayCall({ organizationId: orgB, localInstallationId: installA, memberUserId: member, callId: id })).rejects.toMatchObject({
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

  test("an answer outside the read's contract is never stored: third-party text, a message, an unnamed field", async () => {
    for (const [status, body] of [
      // chats with the last message text; the same text under a field the read does not name.
      [200, JSON.stringify({ total: 1, items: [{ chat: { id: "c1" }, lastMessage: { content: SENTINEL } }] })],
      [200, JSON.stringify({ total: 1, items: [{ sessionKey: "s", subject: SENTINEL }] })],
      // A session name can echo a group's title: it is not on the contract.
      [200, JSON.stringify({ total: 1, items: [{ sessionKey: "s", name: SENTINEL }] })],
      // A named field holding an object instead of a scalar, and extra top-level data.
      [200, JSON.stringify({ total: 1, items: [{ sessionKey: { text: SENTINEL } }] })],
      [200, JSON.stringify({ total: 1, items: [], pagination: { nextCommand: SENTINEL } })],
      // An error answer carrying a message; text that is not JSON.
      [404, JSON.stringify({ success: false, error: { code: "NOT_FOUND", message: SENTINEL } })],
      [200, SENTINEL],
    ] as const) {
      const now = new Date();
      const id = await deliverOne("ctx_contract", now);
      await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status, body, now });
      expect(await read(id, now)).toEqual({
        state: "answered",
        status: 502,
        body: JSON.stringify({ success: false, error: { code: "ANSWER_REFUSED" } }),
      });
    }
    expect(await storedBodies()).not.toContain(SENTINEL);
  });

  test("an error that keeps to the contract comes back with its code only", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_contract", now);
    const body = JSON.stringify({ success: false, error: { code: "CONSOLE_CONTROL_REFUSED" } });
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 403, body, now });
    expect(await read(id, now)).toEqual({ state: "answered", status: 403, body });
  });

  test("an answer above the shared ceiling, once escaped, ends the call with a short error", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_size", now);
    // Under the ceiling as raw bytes, over it as it travels: every quote doubles when the body is a JSON string.
    const body = JSON.stringify({ total: 1, items: [{ sessionKey: '"'.repeat(ANSWER_MAX_BODY / 2 + 10) }] });
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body, now });
    expect(await read(id, now)).toEqual({
      state: "answered",
      status: 502,
      body: JSON.stringify({ success: false, error: { code: "ANSWER_TOO_LARGE" } }),
    });
  });

  test("a call carries only its read's filters: a text search, raw data or a working directory is refused before the queue", async () => {
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_input" });
    const before = await db
      .select({ id: schema.installationGatewayCalls.id })
      .from(schema.installationGatewayCalls)
      .where(eq(schema.installationGatewayCalls.organizationId, orgA));
    for (const call of [
      { method: "POST" as const, path: "/api/v1/chats/list", body: JSON.stringify({ query: "senha: 4%" }) },
      { method: "POST" as const, path: "/api/v1/chats/list", body: JSON.stringify({ includeRaw: true }) },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: JSON.stringify({ cwd: "/tmp" }) },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: JSON.stringify({ fields: "subject" }) },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: JSON.stringify({ agent: { id: "x" } }) },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: JSON.stringify({ agent: "x".repeat(201) }) },
      { method: "POST" as const, path: "/api/v1/sessions/list", body: "[]" },
      { method: "POST" as const, path: "/api/v1/sessions/list?query=x", body: "{}" },
    ])
      await expect(
        queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call }),
      ).rejects.toMatchObject({ status: 400 });
    // Tasks and decisions left the list (their first read can migrate the task schema): refused as off the list.
    for (const path of ["/api/v1/tasks/list", "/api/v1/decisions/list"])
      await expect(
        queueGatewayCall({
          organizationId: orgA,
          localInstallationId: installA,
          memberUserId: member,
          call: { method: "POST", path, body: "{}" },
        }),
      ).rejects.toMatchObject({ status: 403 });
    const after = await db
      .select({ id: schema.installationGatewayCalls.id })
      .from(schema.installationGatewayCalls)
      .where(eq(schema.installationGatewayCalls.organizationId, orgA));
    expect(after.length).toBe(before.length);
    // The read's own filters still go.
    await expect(
      queueGatewayCall({
        organizationId: orgA,
        localInstallationId: installA,
        memberUserId: member,
        call: { method: "POST", path: "/api/v1/sessions/list", body: JSON.stringify({ agent: "main", limit: 10 }) },
      }),
    ).resolves.toMatchObject({ id: expect.any(String) });
  });

  test("a delivered call nobody answers in time ends as unknown, and a late answer is refused", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_late", now);
    expect(await read(id, new Date(now.getTime() + DELIVERED_MAX_MS - 1_000))).toEqual({ state: "pending" });
    const late = new Date(now.getTime() + DELIVERED_MAX_MS + 1_000);
    expect(await read(id, late)).toEqual({ state: "unknown" });
    await expect(
      recordGatewayAnswer({
        organizationId: orgA,
        localInstallationId: installA,
        callId: id,
        status: 200,
        body: listed,
        now: late,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await read(id, late)).toEqual({ state: "unknown" });
  });

  test("an answer at the deadline is taken; one past it is refused even before anyone reads the call", async () => {
    const now = new Date();
    const onTime = await deliverOne("ctx_edge", now);
    await recordGatewayAnswer({
      organizationId: orgA,
      localInstallationId: installA,
      callId: onTime,
      status: 200,
      body: listed,
      now: new Date(now.getTime() + DELIVERED_MAX_MS),
    });
    expect(await read(onTime, new Date(now.getTime() + DELIVERED_MAX_MS))).toMatchObject({ state: "answered" });
    const pastDeadline = await deliverOne("ctx_edge", now);
    await expect(
      recordGatewayAnswer({
        organizationId: orgA,
        localInstallationId: installA,
        callId: pastDeadline,
        status: 200,
        body: listed,
        now: new Date(now.getTime() + DELIVERED_MAX_MS + 1),
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("a delivered call of an earlier control ends as unknown when the installation polls with a new one", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_gen1", now);
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_gen2", now });
    expect(await read(id, now)).toEqual({ state: "unknown" });
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed, now }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("control off at the installation stops new calls at once and ends the ones in flight", async () => {
    const now = new Date();
    const delivered = await deliverOne("ctx_off", now);
    const { id: queued } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
      now,
    });
    await endGatewayControl({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_off" });
    await expect(
      queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call: whoami, now }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await read(queued, now)).toEqual({ state: "expired" });
    expect(await read(delivered, now)).toEqual({ state: "unknown" });
    // An earlier control's notice does not end the control the installation polls with now.
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_on_again", now });
    await endGatewayControl({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_off" });
    await expect(
      queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call: whoami, now }),
    ).resolves.toMatchObject({ id: expect.any(String) });
  });

  test("without the notice, a call queued in the last window before the link ages ends expired, never answered", async () => {
    const now = new Date();
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_quiet", now });
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
      now: new Date(now.getTime() + LINK_FRESH_MS - 1_000),
    });
    expect(await read(id, new Date(now.getTime() + LINK_FRESH_MS + CALL_MAX_AGE_MS))).toEqual({ state: "expired" });
  });

  test("a call is read only under the installation it was queued for", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_where", now);
    await expect(read(id, now, installA2)).rejects.toMatchObject({ status: 404 });
    expect(await read(id, now)).toEqual({ state: "pending" });
  });

  const chatsCall = { method: "POST" as const, path: "/api/v1/chats/list", body: "{}" };

  test("the Console checks every key at every level, and stores the validated answer serialized again, never the text sent", async () => {
    const refusedBody = JSON.stringify({ success: false, error: { code: "ANSWER_REFUSED" } });
    for (const body of [
      // A field the read does not name, holding an empty object (no leaf to check).
      JSON.stringify({ total: 1, items: [{ chat: { id: "c1" }, name: {} }] }),
      // An unknown key under a branch the read names, empty too.
      JSON.stringify({ total: 1, items: [{ chat: { id: "c1", extra: {} } }] }),
      // A literal dotted key is not the nested path.
      JSON.stringify({ total: 1, items: [{ "chat.id": "c1" }] }),
      // Third-party text as the name of an empty object.
      JSON.stringify({ total: 1, items: [{ chat: { id: "c1" }, [SENTINEL]: {} }] }),
      // A scalar where the read names a branch.
      JSON.stringify({ total: 1, items: [{ chat: SENTINEL }] }),
    ]) {
      const now = new Date();
      const id = await deliverOne("ctx_tree", now, chatsCall);
      await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body, now });
      expect([body, await read(id, now)]).toEqual([body, { state: "answered", status: 502, body: refusedBody }]);
    }
    // A repeated key: the parse keeps the last `items`, which keeps to the contract; the first, with message text, is
    // dropped, and what is stored and read back is the parsed answer serialized again.
    const duplicated = `{"total":1,"items":[{"chat":{"id":"c1"},"lastMessage":{"id":"m1","content":"${SENTINEL}"}}],"items":[{"chat":{"id":"c1"}}]}`;
    const now = new Date();
    const id = await deliverOne("ctx_tree", now, chatsCall);
    await recordGatewayAnswer({
      organizationId: orgA,
      localInstallationId: installA,
      callId: id,
      status: 200,
      body: duplicated,
      now,
    });
    expect(await read(id, now)).toEqual({
      state: "answered",
      status: 200,
      body: JSON.stringify({ total: 1, items: [{ chat: { id: "c1" } }] }),
    });
    // Nested metadata the read names comes back as it was.
    const nested = JSON.stringify({
      total: 1,
      items: [
        {
          chat: { id: "c2", chatType: "group", channel: "whatsapp" },
          messageCount: 3,
          lastMessage: { id: "m2", messageType: "text", actorType: "contact" },
        },
      ],
    });
    const second = await deliverOne("ctx_tree", now, chatsCall);
    await recordGatewayAnswer({
      organizationId: orgA,
      localInstallationId: installA,
      callId: second,
      status: 200,
      body: nested,
      now,
    });
    expect(await read(second, now)).toEqual({ state: "answered", status: 200, body: nested });
    // The column never holds the dropped text.
    expect(await storedBodies()).not.toContain(SENTINEL);
  });

  async function callCount(): Promise<number> {
    return (
      await db
        .select({ id: schema.installationGatewayCalls.id })
        .from(schema.installationGatewayCalls)
        .where(eq(schema.installationGatewayCalls.localInstallationId, installA))
    ).length;
  }

  async function linkOf(localInstallationId = installA) {
    const [link] = await db
      .select()
      .from(schema.installationGatewayLinks)
      .where(eq(schema.installationGatewayLinks.localInstallationId, localInstallationId));
    return link ?? null;
  }

  test("a poll that was waiting when control ended never brings the link back: member calls are refused, nothing is queued", async () => {
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_wait_off" })).toBeNull();
    // The owner turns control off while that poll waits; the notice arrives and is confirmed.
    await endGatewayControl({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_wait_off" });
    // The same wait wakes up and polls again for the ended control.
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_wait_off" })).toBe(
      "ended",
    );
    expect(await linkOf()).toBeNull();
    const before = await callCount();
    await expect(
      queueGatewayCall({ organizationId: orgA, localInstallationId: installA, memberUserId: member, call: whoami }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await callCount()).toBe(before);
  });

  test("a newer control replaces the link and the older one is remembered: a late poll for it changes nothing", async () => {
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_gen_old" });
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_gen_new" });
    expect(await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_gen_old" })).toBe(
      "ended",
    );
    expect((await linkOf())?.controlId).toBe("ctx_gen_new");
    const { id } = await queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
    });
    const [row] = await db
      .select({ controlId: schema.installationGatewayCalls.controlId })
      .from(schema.installationGatewayCalls)
      .where(eq(schema.installationGatewayCalls.id, id));
    expect(row?.controlId).toBe("ctx_gen_new");
    await endGatewayControl({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_gen_new" });
  });

  test("an off that lands between a member call's read of the link and its insert is seen: 409, nothing queued", async () => {
    await takeNextGatewayCall({ organizationId: orgA, localInstallationId: installA, controlId: "ctx_race_off" });
    const before = await callCount();
    let locked!: () => void;
    const lockHeld = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    // An `off` in progress: it holds the installation's lock, then ends the control.
    const off = db.transaction(async (tx) => {
      await lockInstallationGateway(tx, installA);
      locked();
      await released;
      await tx
        .insert(schema.installationGatewayEndedControls)
        .values({ localInstallationId: installA, controlId: "ctx_race_off" })
        .onConflictDoNothing();
      await tx.delete(schema.installationGatewayLinks).where(eq(schema.installationGatewayLinks.localInstallationId, installA));
    });
    await lockHeld;
    const queued = queueGatewayCall({
      organizationId: orgA,
      localInstallationId: installA,
      memberUserId: member,
      call: whoami,
    }).then(
      () => "queued",
      (error: { status?: number }) => error.status,
    );
    // The member call is now waiting on the lock; the off commits.
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();
    await off;
    expect(await queued).toBe(409);
    expect(await callCount()).toBe(before);
  });
});
