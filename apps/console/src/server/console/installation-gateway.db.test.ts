import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";

import { db, schema } from "@/server/db";
import {
  activateGatewayControl,
  ANSWER_MAX_BODY,
  CALL_MAX_AGE_MS,
  DELIVERED_MAX_MS,
  endGatewayControl,
  GENERATION_MAX,
  LINK_FRESH_MS,
  lockInstallationGateway,
  queueGatewayCall,
  readGatewayCall,
  readGatewayGeneration,
  recordGatewayAnswer,
  takeNextGatewayCall,
} from "./installation-gateway";
import { MEMBER_CALL_MAX_BYTES, parseGenerationParam, readBoundedJson } from "./installation-gateway-http";
import { memberMayDriveInstallations } from "./installation-gateway-member";
import { roleIdFor, testRole } from "./authorization/test-helpers";
import { DEFAULT_CLI_SCOPES } from "@/server/cli/config";
import { signCliAccessToken } from "@/server/cli/tokens";
import { GET as stateRoute } from "@/app/api/cli/installations/gateway/state/route";
import { POST as activateRoute } from "@/app/api/cli/installations/gateway/activate/route";
import { GET as nextRoute } from "@/app/api/cli/installations/gateway/next/route";
import { POST as offRoute } from "@/app/api/cli/installations/gateway/off/route";

// Console control relay: the Console owns the order of control generations (compare-and-set on `on`), a poll serves only
// the active generation and its control id, `off` ends only the exact generation, and a call is delivered once, only to
// the generation it was queued for, only while that generation polls. Runs only with INSTALLATION_GATEWAY_TEST_DATABASE_URL.
const url = process.env.INSTALLATION_GATEWAY_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;

const suffix = randomUUID().slice(0, 8);
const orgA = randomUUID();
const orgB = randomUUID();
const member = randomUUID();
const installB = randomUUID();
let installA: string = randomUUID();
const whoami = { method: "POST" as const, path: "/api/v1/sessions/list", body: "{}" };
// An answer in the read's contract: total and items with named scalar fields only.
const listed = JSON.stringify({ total: 1, items: [{ sessionKey: "agent:main:main", agentId: "main", ephemeral: false }] });
const SENTINEL = "sentinel-third-party-text-7d1f";
const CLI_SECRET = "installation-gateway-test-secret-".padEnd(48, "x");

/** A fresh installation of organization A: every case starts from generation 0. */
async function freshInstall(): Promise<string> {
  const id: string = randomUUID();
  await db.insert(schema.localInstallations).values({ id, organizationId: orgA, name: `a-${id.slice(0, 6)}` });
  installA = id;
  return id;
}

async function storedBodies(): Promise<string> {
  const rows = await db
    .select({ body: schema.installationGatewayCalls.body, answer: schema.installationGatewayCalls.answerBody })
    .from(schema.installationGatewayCalls)
    .where(eq(schema.installationGatewayCalls.organizationId, orgA));
  return JSON.stringify(rows);
}

async function stateOf(localInstallationId: string = installA) {
  const [row] = await db
    .select()
    .from(schema.installationGatewayState)
    .where(eq(schema.installationGatewayState.localInstallationId, localInstallationId));
  return row ?? null;
}

async function callCount(localInstallationId: string = installA): Promise<number> {
  return (
    await db
      .select({ id: schema.installationGatewayCalls.id })
      .from(schema.installationGatewayCalls)
      .where(eq(schema.installationGatewayCalls.localInstallationId, localInstallationId))
  ).length;
}

const activate = (controlId: string, expected: number, localInstallationId: string = installA) =>
  activateGatewayControl({ organizationId: orgA, localInstallationId, controlId, expected });
const poll = (controlId: string, generation: number, now?: Date, localInstallationId: string = installA) =>
  takeNextGatewayCall({ organizationId: orgA, localInstallationId, controlId, generation, now });
const off = (controlId: string, generation: number, localInstallationId: string = installA) =>
  endGatewayControl({ organizationId: orgA, localInstallationId, controlId, generation });
const queue = (now?: Date, call = whoami, localInstallationId: string = installA) =>
  queueGatewayCall({ organizationId: orgA, localInstallationId, memberUserId: member, call, now });
const status = (run: Promise<unknown>) =>
  run.then(
    (value) => value,
    (error: { status?: number; code?: string }) => `${error.status} ${error.code}`,
  );

/** On a fresh installation: activate generation 1 for `controlId`, poll once, queue one call and deliver it. */
async function deliverOne(controlId: string, now: Date, call = whoami): Promise<string> {
  await freshInstall();
  const { generation } = await activate(controlId, 0);
  await poll(controlId, generation, now);
  const { id } = await queue(now, call);
  const delivered = await poll(controlId, generation, now);
  expect(delivered === "ended" ? delivered : delivered?.id).toBe(id);
  return id;
}

function read(id: string, now?: Date, localInstallationId: string = installA) {
  return readGatewayCall({ organizationId: orgA, localInstallationId, memberUserId: member, callId: id, now });
}

describeDb("installation gateway relay queue", () => {
  beforeAll(async () => {
    await db.insert(schema.organizations).values([
      { id: orgA, slug: `gw-a-${suffix}`, name: "Gateway A" },
      { id: orgB, slug: `gw-b-${suffix}`, name: "Gateway B" },
    ]);
    await db.insert(schema.users).values({ id: member, primaryEmail: `gw-${suffix}@relay.test`, displayName: "M" });
    await db.insert(schema.localInstallations).values({ id: installB, organizationId: orgB, name: "b" });
  });
  afterAll(async () => {
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgA));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgB));
    await db.delete(schema.users).where(eq(schema.users.id, member));
  });

  test("nothing is queued for an installation that never turned control on", async () => {
    await freshInstall();
    expect(await readGatewayGeneration({ organizationId: orgA, localInstallationId: installA })).toEqual({ generation: 0 });
    expect(await status(queue())).toBe("409 CONFLICT");
  });

  test("a call reaches its installation once, for the active generation, and the answer comes back", async () => {
    await freshInstall();
    expect(await activate("ctx_1", 0)).toEqual({ generation: 1 });
    expect(await poll("ctx_1", 1)).toBeNull();
    const { id } = await queue();
    expect(await read(id)).toEqual({ state: "pending" });
    expect(await poll("ctx_1", 1)).toMatchObject({ id, controlId: "ctx_1", generation: 1, path: "/api/v1/sessions/list", member });
    expect(await poll("ctx_1", 1)).toBeNull();
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed });
    expect(await read(id)).toEqual({ state: "answered", status: 200, body: listed });
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed }),
    ).rejects.toMatchObject({ status: 404 });
  });

  // A1: one winner per expected generation; the loser gets CONTROL_SUPERSEDED and nothing is written for it.
  test("A1 two activations from the same expectation: one gets g0+1, the other is refused, the state stays coherent", async () => {
    await freshInstall();
    // Both read 0 and race; whichever commits first wins.
    const results = await Promise.all([status(activate("ctx_a", 0)), status(activate("ctx_b", 0))]);
    expect(results.filter((r) => typeof r === "object")).toEqual([{ generation: 1 }]);
    expect(results.filter((r) => r === "409 CONTROL_SUPERSEDED")).toHaveLength(1);
    const winner = typeof results[0] === "object" ? "ctx_a" : "ctx_b";
    expect(await stateOf()).toMatchObject({ generation: 1, controlId: winner, active: true, lastPollAt: null });
    // The same with an existing generation, and the order inverted by holding the lock while both wait.
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    const gate = db.transaction(async (tx) => {
      await lockInstallationGateway(tx, installA);
      held();
      await released;
    });
    await holding;
    const second = status(activate("ctx_d", 1));
    await new Promise((resolve) => setTimeout(resolve, 100));
    const first = status(activate("ctx_c", 1));
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await gate;
    const pair = [await second, await first];
    expect(pair.filter((r) => typeof r === "object")).toEqual([{ generation: 2 }]);
    expect(pair.filter((r) => r === "409 CONTROL_SUPERSEDED")).toHaveLength(1);
    expect((await stateOf())?.generation).toBe(2);
  });

  // A2: the same request repeated is idempotent; a stale or new expectation never takes over by itself.
  test("A2 a repeated activation returns the same generation; a late one after a newer is refused and the newer keeps serving", async () => {
    await freshInstall();
    expect(await activate("ctx_a", 0)).toEqual({ generation: 1 });
    expect(await activate("ctx_a", 0)).toEqual({ generation: 1 });
    expect((await stateOf())?.lastPollAt).toBeNull();
    const now = new Date();
    await poll("ctx_a", 1, now);
    const pollAt = (await stateOf())?.lastPollAt?.getTime();
    // Repeating it again does not renew anything.
    expect(await activate("ctx_a", 0)).toEqual({ generation: 1 });
    expect((await stateOf())?.lastPollAt?.getTime()).toBe(pollAt);
    // B takes over from 1; A's delayed activation from 0 is refused, and so is A repeated from 0.
    expect(await activate("ctx_b", 1)).toEqual({ generation: 2 });
    await poll("ctx_b", 2, now);
    const { id } = await queue(now);
    expect(await status(activate("ctx_a", 0))).toBe("409 CONTROL_SUPERSEDED");
    expect(await poll("ctx_b", 2, now)).toMatchObject({ id, generation: 2 });
    // After off with no successor, repeating the original request is refused (nothing to repeat).
    await off("ctx_b", 2);
    expect(await status(activate("ctx_b", 1))).toBe("409 CONTROL_SUPERSEDED");
    // A new `on` from the current generation activates the next one (recovery without any manual step).
    expect(await activate("ctx_e", 2)).toEqual({ generation: 3 });
  });

  // A3: a delayed first poll of an older generation changes nothing and the newer generation keeps going.
  test("A3 a poll of a replaced generation gets ended and writes nothing; the active one renews and serves past 60 s", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_a", 0);
    await activate("ctx_b", 1);
    await poll("ctx_b", 2, now);
    const { id } = await queue(now);
    const before = JSON.stringify(await stateOf());
    // A's first poll reaches the lock only now.
    expect(await poll("ctx_a", 1, now)).toBe("ended");
    expect(JSON.stringify(await stateOf())).toBe(before);
    expect(await read(id, now)).toEqual({ state: "pending" });
    // Past the 60 s window without a poll a member call is refused; after B polls again it is taken.
    const later = new Date(now.getTime() + LINK_FRESH_MS + 1_000);
    expect(await status(queue(later))).toBe("409 CONFLICT");
    expect(await poll("ctx_b", 2, later)).toMatchObject({ id });
    const { id: second } = await queue(later);
    expect(await poll("ctx_b", 2, later)).toMatchObject({ id: second, generation: 2 });
    await recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: second, status: 200, body: listed, now: later });
    expect(await read(second, later)).toMatchObject({ state: "answered" });
  });

  // A4: off confirmed while a poll of the same generation waits: the poll is ended, nothing comes back.
  test("A4 off with a poll in flight: the next round is ended, no link comes back, member calls are refused", async () => {
    await freshInstall();
    await activate("ctx_a", 0);
    expect(await poll("ctx_a", 1)).toBeNull();
    await off("ctx_a", 1);
    expect(await poll("ctx_a", 1)).toBe("ended");
    expect(await stateOf()).toMatchObject({ generation: 1, active: false, controlId: null });
    const before = await callCount();
    expect(await status(queue())).toBe("409 CONFLICT");
    expect(await callCount()).toBe(before);
  });

  test("A4 an answer racing off loses: the call ends as unknown either way, never answered after off", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_race", now);
    await off("ctx_race", 1);
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed, now }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await read(id, now)).toEqual({ state: "unknown" });
  });

  // A5: off names the exact generation.
  test("A5 off of an older generation leaves the newer intact; off before the first poll ends it; wrong pairs are refused", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_a", 0);
    await activate("ctx_b", 1);
    // B has not polled yet: nothing is admitted.
    expect(await status(queue(now))).toBe("409 CONFLICT");
    await poll("ctx_b", 2, now);
    const { id } = await queue(now);
    await off("ctx_a", 1);
    expect(await stateOf()).toMatchObject({ generation: 2, controlId: "ctx_b", active: true });
    expect(await read(id, now)).toEqual({ state: "pending" });
    // A future generation, or the current one under another id, is refused without writing.
    expect(await status(off("ctx_b", 3))).toBe("409 CONFLICT");
    expect(await status(off("ctx_x", 2))).toBe("409 CONFLICT");
    expect(await stateOf()).toMatchObject({ generation: 2, controlId: "ctx_b", active: true });
    // C activated and ended before its first poll.
    await activate("ctx_c", 2);
    expect(await read(id, now)).toEqual({ state: "expired" });
    await off("ctx_c", 3);
    expect(await poll("ctx_c", 3, now)).toBe("ended");
    // Off repeated for the same, already ended generation is a no-op.
    await off("ctx_c", 3);
    expect(await stateOf()).toMatchObject({ generation: 3, active: false, controlId: null });
  });

  test("a newly activated generation admits nothing until its first poll, then for 60 s exactly", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_a", 0);
    expect(await status(queue(now))).toBe("409 CONFLICT");
    await poll("ctx_a", 1, now);
    expect(await queue(new Date(now.getTime() + LINK_FRESH_MS))).toMatchObject({ id: expect.any(String) });
    expect(await status(queue(new Date(now.getTime() + LINK_FRESH_MS + 1)))).toBe("409 CONFLICT");
  });

  test("a poll for a generation that was never activated, or the same one under another id, is refused and writes nothing", async () => {
    await freshInstall();
    expect(await status(poll("ctx_a", 1))).toBe("409 CONFLICT");
    expect(await stateOf()).toBeNull();
    await activate("ctx_a", 0);
    expect(await status(poll("ctx_a", 2))).toBe("409 CONFLICT");
    expect(await status(poll("ctx_x", 1))).toBe("409 CONFLICT");
    expect(await stateOf()).toMatchObject({ generation: 1, controlId: "ctx_a", lastPollAt: null });
  });

  // A6: the lock is keyed by the canonical UUID, so any spelling of the installation id waits on the same lock.
  test("A6 a member call with another spelling of the id waits for an off holding the lock, and then sees it: 409, nothing queued", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_a", 0);
    await poll("ctx_a", 1, now);
    const before = await callCount();
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let held!: () => void;
    const holding = new Promise<void>((resolve) => {
      held = resolve;
    });
    // An off in progress through the CLI route's spelling (canonical, from the session).
    const ending = db.transaction(async (tx) => {
      await lockInstallationGateway(tx, installA.toLowerCase());
      held();
      await released;
      await tx
        .update(schema.installationGatewayState)
        .set({ active: false, controlId: null })
        .where(eq(schema.installationGatewayState.localInstallationId, installA));
    });
    await holding;
    let settled = false;
    const upper = installA.toUpperCase();
    const queued = status(queue(now, whoami, upper)).then((value) => {
      settled = true;
      return value;
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    // Still waiting on the same lock: a different key would have let it read the state and insert by now.
    expect(settled).toBe(false);
    release();
    await ending;
    expect(await queued).toBe("409 CONFLICT");
    expect(await callCount()).toBe(before);
    // A mixed spelling takes the same lock too, and the canonical row is the one read.
    const mixed = installA.slice(0, 9).toUpperCase() + installA.slice(9);
    expect(await status(activate("ctx_b", 1, mixed))).toEqual({ generation: 2 });
    expect((await stateOf())?.controlId).toBe("ctx_b");
  });

  // A8: invalid generations are refused before anything is written.
  test("A8 a generation outside the domain is refused before any write, in the module and on the wire", async () => {
    await freshInstall();
    for (const g of [0, -1, 1.5, Number.NaN, GENERATION_MAX + 1])
      expect(await status(poll("ctx_a", g))).toBe("400 PAYLOAD_INVALID");
    for (const g of [-1, 1.5, GENERATION_MAX])
      expect(await status(activate("ctx_a", g))).toBe("400 PAYLOAD_INVALID");
    expect(await status(off("ctx_a", 0))).toBe("400 PAYLOAD_INVALID");
    expect(await stateOf()).toBeNull();
    const parse = (query: string) => {
      try {
        return parseGenerationParam(new URL(`https://console.test/x?${query}`));
      } catch (error) {
        return (error as { code?: string }).code;
      }
    };
    expect(parse("generation=7")).toBe(7);
    for (const query of ["", "generation=", "generation=0", "generation=07", "generation=1e3", "generation=%2B1", "generation=1.0", "generation=7&generation=7", "generation=99999999999999999"])
      expect(parse(query)).toBe("PAYLOAD_INVALID");
  });

  test("activation ends the calls of earlier generations: queued expire, delivered end as unknown", async () => {
    const now = new Date();
    const delivered = await deliverOne("ctx_old", now);
    const { id: queued } = await queue(now);
    await activate("ctx_new", 1);
    expect(await read(queued, now)).toEqual({ state: "expired" });
    expect(await read(delivered, now)).toEqual({ state: "unknown" });
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: delivered, status: 200, body: listed, now }),
    ).rejects.toMatchObject({ status: 404 });
  });

  test("an old call never runs, and a stale link refuses new calls", async () => {
    const now = new Date();
    await freshInstall();
    await activate("ctx_3", 0);
    await poll("ctx_3", 1, now);
    const { id } = await queue(now);
    const later = new Date(now.getTime() + CALL_MAX_AGE_MS + 1_000);
    expect(await poll("ctx_3", 1, later)).toBeNull();
    expect(await read(id, later)).toEqual({ state: "expired" });
    expect(await status(queue(new Date(later.getTime() + LINK_FRESH_MS + 1_000)))).toBe("409 CONFLICT");
  });

  test("another organization can neither queue for nor take from this installation", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_a", 0);
    await poll("ctx_a", 1, now);
    await expect(
      queueGatewayCall({ organizationId: orgB, localInstallationId: installA, memberUserId: member, call: whoami, now }),
    ).rejects.toMatchObject({ status: 409 });
    const { id } = await queue(now);
    expect(
      await status(takeNextGatewayCall({ organizationId: orgB, localInstallationId: installA, controlId: "ctx_a", generation: 1, now })),
    ).toBe("409 CONFLICT");
    await expect(
      readGatewayCall({ organizationId: orgB, localInstallationId: installA, memberUserId: member, callId: id, now }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await read(id, now)).toEqual({ state: "pending" });
  });

  test("a malformed call, a write or a refused read is refused before it is queued", async () => {
    await freshInstall();
    await activate("ctx_a", 0);
    await poll("ctx_a", 1);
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
    await freshInstall();
    await activate("ctx_input", 0);
    await poll("ctx_input", 1);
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

  test("a delivered call nobody answers in time ends as unknown, and a late answer is refused", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_late", now);
    expect(await read(id, new Date(now.getTime() + DELIVERED_MAX_MS - 1_000))).toEqual({ state: "pending" });
    const late = new Date(now.getTime() + DELIVERED_MAX_MS + 1_000);
    expect(await read(id, late)).toEqual({ state: "unknown" });
    await expect(
      recordGatewayAnswer({ organizationId: orgA, localInstallationId: installA, callId: id, status: 200, body: listed, now: late }),
    ).rejects.toMatchObject({ status: 404 });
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

  test("a queued call ends at 120 s exactly: pending at the limit, expired 1 ms past it", async () => {
    await freshInstall();
    const now = new Date();
    await activate("ctx_age", 0);
    await poll("ctx_age", 1, now);
    const { id } = await queue(now);
    expect(await read(id, new Date(now.getTime() + CALL_MAX_AGE_MS))).toEqual({ state: "pending" });
    expect(await read(id, new Date(now.getTime() + CALL_MAX_AGE_MS + 1))).toEqual({ state: "expired" });
  });

  test("a call is read only under the installation it was queued for", async () => {
    const now = new Date();
    const id = await deliverOne("ctx_where", now);
    const other = installA;
    const second = await freshInstall();
    await expect(read(id, now, second)).rejects.toMatchObject({ status: 404 });
    expect(await read(id, now, other)).toEqual({ state: "pending" });
  });

  test("off ends the queued and delivered calls of that generation only", async () => {
    const now = new Date();
    const delivered = await deliverOne("ctx_off", now);
    const { id: queued } = await queue(now);
    await off("ctx_off", 1);
    expect(await status(queue(now))).toBe("409 CONFLICT");
    expect(await read(queued, now)).toEqual({ state: "expired" });
    expect(await read(delivered, now)).toEqual({ state: "unknown" });
    const rows = await db
      .select({ generation: schema.installationGatewayCalls.generation })
      .from(schema.installationGatewayCalls)
      .where(and(eq(schema.installationGatewayCalls.localInstallationId, installA)));
    expect(rows.every((row) => row.generation === 1)).toBe(true);
  });


  // The CLI routes, through a real CLI session of the installation's owner (the same check every route makes).
  async function ownerSession(): Promise<{ token: string; localInstallationId: string }> {
    const userId = randomUUID();
    await db.insert(schema.users).values({ id: userId, primaryEmail: `gw-owner-${userId.slice(0, 8)}@relay.test`, displayName: "O" });
    await db.insert(schema.organizationMemberships).values({
      organizationId: orgA,
      userId,
      roleId: await roleIdFor(orgA, "owner", "organization"),
    });
    const localInstallationId = randomUUID();
    await db.insert(schema.localInstallations).values({ id: localInstallationId, organizationId: orgA, userId, name: "cli" });
    const sessionId = randomUUID();
    const signed = await signCliAccessToken({
      secret: CLI_SECRET,
      sessionId,
      localInstallationId,
      organizationId: orgA,
      userId,
      scopes: [...DEFAULT_CLI_SCOPES],
    });
    await db.insert(schema.cliSessions).values({
      id: sessionId,
      localInstallationId,
      organizationId: orgA,
      userId,
      refreshTokenHash: `gw-refresh-${randomUUID()}`,
      accessTokenJti: signed.accessTokenJti,
      scopesJson: [...DEFAULT_CLI_SCOPES],
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    return { token: signed.accessToken, localInstallationId };
  }

  const cli = (token: string, path: string, init: { method?: string; body?: unknown } = {}) =>
    new Request(`https://console.test/api/cli/installations/gateway/${path}`, {
      method: init.method ?? "GET",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-request-id": "req-gw" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }) as never;

  async function answer(response: Response): Promise<string> {
    const text = await response.text();
    const code = text ? ((JSON.parse(text) as { error?: { code?: string } }).error?.code ?? text) : "";
    return `${response.status} ${code}`.trim();
  }

  test("the CLI routes: state, activate, poll and off answer the protocol's statuses through a real session", async () => {
    process.env.RAVI_CLI_ACCESS_TOKEN_SECRET = CLI_SECRET;
    const { token, localInstallationId } = await ownerSession();
    expect(await (await stateRoute(cli(token, "state"))).json()).toEqual({ generation: 0 });
    expect(await (await activateRoute(cli(token, "activate", { method: "POST", body: { control: "ctx_r1", expected: 0 } }))).json()).toEqual({
      generation: 1,
    });
    expect(await answer(await activateRoute(cli(token, "activate", { method: "POST", body: { control: "ctx_r9", expected: 0 } })))).toBe(
      "409 CONTROL_SUPERSEDED",
    );
    // An accepted poll with nothing queued.
    expect(await answer(await nextRoute(cli(token, "next?control=ctx_r1&generation=1&wait=0")))).toBe("204");
    // The next on replaces it: a poll of the replaced generation is told it ended, never served nor written.
    expect(await (await activateRoute(cli(token, "activate", { method: "POST", body: { control: "ctx_r2", expected: 1 } }))).json()).toEqual({
      generation: 2,
    });
    const before = JSON.stringify(await stateOf(localInstallationId));
    expect(await answer(await nextRoute(cli(token, "next?control=ctx_r1&generation=1&wait=0")))).toBe("410 CONTROL_ENDED");
    expect(JSON.stringify(await stateOf(localInstallationId))).toBe(before);
    expect(await answer(await nextRoute(cli(token, "next?control=ctx_r2&generation=3&wait=0")))).toBe("409 CONFLICT");
    for (const query of ["control=ctx_r2&generation=2&generation=2", "control=ctx_r2&generation=02", "control=ctx_r2"])
      expect(await answer(await nextRoute(cli(token, `next?${query}&wait=0`)))).toBe("400 PAYLOAD_INVALID");
    // Off names the exact generation; a future one is refused; the ended generation's next poll is told it ended.
    expect(await answer(await offRoute(cli(token, "off", { method: "POST", body: { control: "ctx_r2", generation: 3 } })))).toBe(
      "409 CONFLICT",
    );
    expect(await answer(await offRoute(cli(token, "off", { method: "POST", body: { control: "ctx_r2", generation: 2 } })))).toBe("204");
    expect(await answer(await offRoute(cli(token, "off", { method: "POST", body: { control: "ctx_r2" } })))).toBe("400 PAYLOAD_INVALID");
    expect(await answer(await nextRoute(cli(token, "next?control=ctx_r2&generation=2&wait=0")))).toBe("410 CONTROL_ENDED");
  });

  test("a body past the cap is refused while it streams in: nothing beyond the cap is read", async () => {
    // A finite stream twice the cap, all whitespace: read to the end it would parse as invalid JSON (400), not 413.
    let pulled = 0;
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    const chunks = Math.ceil((2 * MEMBER_CALL_MAX_BYTES) / chunk.byteLength);
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > chunks) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const request = new Request("https://console.test/x", { method: "POST", body: oversized, duplex: "half" } as RequestInit);
    expect(await readBoundedJson(request, MEMBER_CALL_MAX_BYTES)).toEqual({ ok: false, status: 413 });
    // 420 KiB in 64 KiB chunks: the reader stops at the chunk that crosses the cap, plus at most the stream's lookahead.
    expect(pulled).toBeLessThanOrEqual(Math.ceil(MEMBER_CALL_MAX_BYTES / chunk.byteLength) + 2);
    // A declared length past the cap is refused before reading; a legal body parses.
    const declared = new Request("https://console.test/x", {
      method: "POST",
      body: "{}",
      headers: { "content-length": String(MEMBER_CALL_MAX_BYTES + 1) },
    });
    expect(await readBoundedJson(declared, MEMBER_CALL_MAX_BYTES)).toEqual({ ok: false, status: 413 });
    const legal = new Request("https://console.test/x", { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(await readBoundedJson(legal, MEMBER_CALL_MAX_BYTES)).toEqual({ ok: true, value: { a: 1 } });
    expect(await readBoundedJson(new Request("https://console.test/x", { method: "POST", body: "{" }), 1024)).toEqual({
      ok: false,
      status: 400,
    });
  });

  test("the CLI activate route refuses a body past its cap with 413 and writes nothing", async () => {
    process.env.RAVI_CLI_ACCESS_TOKEN_SECRET = CLI_SECRET;
    const { token, localInstallationId } = await ownerSession();
    const big = new Request("https://console.test/api/cli/installations/gateway/activate", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ control: "ctx_big", expected: 0, pad: "x".repeat(4096) }),
    }) as never;
    expect(await answer(await activateRoute(big))).toBe("413 PAYLOAD_INVALID");
    expect(await stateOf(localInstallationId)).toBeNull();
  });

  test("only an active member whose role holds organization.installations.control may queue calls", () => {
    expect(memberMayDriveInstallations({ status: "active", role: testRole("owner", "organization") })).toBe(true);
    for (const key of ["admin", "member", "developer"])
      expect(memberMayDriveInstallations({ status: "active", role: testRole(key, "organization") })).toBe(false);
    expect(memberMayDriveInstallations({ status: "suspended", role: testRole("owner", "organization") })).toBe(false);
    const granted = testRole("member", "organization");
    const withAction = { ...granted, actions: new Set([...granted.actions, "organization.installations.control"]) };
    expect(memberMayDriveInstallations({ status: "active", role: withAction as never })).toBe(true);
    expect(memberMayDriveInstallations({ status: "active", role: null })).toBe(false);
  });
});
