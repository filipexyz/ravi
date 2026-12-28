// Durable one-time reservation of a Page room run (SPEC "Room entry"): atomic across concurrent Console instances,
// capacity budget per host, transitions only forward, startup reconcile closes a host's runs.
// Runs only with SALAS_TEST_DATABASE_URL (and DATABASE_URL) pointing at a migrated Console database.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import { db, schema } from "@/server/db";
import { reconcileHost, reportRun, reservationFor, reserveRun } from "./reservations";

const url = process.env.SALAS_TEST_DATABASE_URL;
const describeDb = url ? describe : describe.skip;
const suffix = randomUUID().slice(0, 8);
const org = randomUUID(), project = randomUUID(), site = randomUUID(), user = randomUUID();
const HOST = `https://host-${suffix}.example.test`;
const OTHER = `https://other-${suffix}.example.test`;
const requests: string[] = [];

async function newRequest() {
  const id = randomUUID();
  await db.insert(schema.salasRoomRequests).values({ id, organizationId: org, projectId: project, pageSiteId: site,
    requestedByUserId: user, title: "t" });
  requests.push(id);
  return { requestId: id, organizationId: org, projectId: project, pageSiteId: site };
}

describeDb("salas page room reservations", () => {
  beforeAll(async () => {
    await db.insert(schema.users).values({ id: user, primaryEmail: `r-${suffix}@example.test`, displayName: "r" });
    await db.insert(schema.organizations).values({ id: org, slug: `salas-res-${suffix}`, name: "Salas reservations" });
    await db.insert(schema.projects).values({ id: project, organizationId: org, slug: `salas-res-${suffix}`, name: "p" });
  });
  afterAll(async () => {
    await db.delete(schema.salasRoomRequests).where(inArray(schema.salasRoomRequests.id, requests));
    await db.delete(schema.projects).where(inArray(schema.projects.id, [project]));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, [org]));
    await db.delete(schema.users).where(inArray(schema.users.id, [user]));
  });

  test("two Console instances opening the same request at once get one run, reserved once", async () => {
    const scope = await newRequest();
    const results = await Promise.all(Array.from({ length: 8 }, () => reserveRun(scope, HOST, 50)));
    const kinds = results.map((r) => r.kind).sort();
    expect(kinds.filter((k) => k === "new")).toHaveLength(1);
    expect(kinds.filter((k) => k === "existing")).toHaveLength(7);
    const runIds = new Set(results.map((r) => (r.kind === "full" ? null : r.reservation.runId)));
    expect(runIds.size).toBe(1);
    expect((await reservationFor(scope.requestId))?.status).toBe("starting");
  });

  test("a request whose run is over keeps that run: reserving again returns it, never a new one", async () => {
    const scope = await newRequest();
    const first = await reserveRun(scope, HOST, 50);
    if (first.kind !== "new") throw new Error("expected new");
    expect(await reportRun(HOST, first.reservation.runId, "live")).toBe(true);
    expect(await reportRun(HOST, first.reservation.runId, "ended")).toBe(true);
    const again = await reserveRun(scope, HOST, 50);
    expect(again.kind).toBe("existing");
    if (again.kind === "existing") {
      expect(again.reservation.runId).toBe(first.reservation.runId);
      expect(again.reservation.status).toBe("ended");
    }
  });

  test("capacity counts starting, live and uncertain runs of the host, and refuses past it under concurrency", async () => {
    const host = `https://cap-${suffix}.example.test`;
    const scopes = await Promise.all(Array.from({ length: 5 }, () => newRequest()));
    const results = await Promise.all(scopes.map((s) => reserveRun(s, host, 3)));
    expect(results.filter((r) => r.kind === "new")).toHaveLength(3);
    expect(results.filter((r) => r.kind === "full")).toHaveLength(2);
    const runs = results.flatMap((r) => (r.kind === "new" ? [r.reservation.runId] : []));
    await reportRun(host, runs[0]!, "uncertain");
    const extra = await newRequest();
    expect((await reserveRun(extra, host, 3)).kind).toBe("full");
    await reportRun(host, runs[0]!, "ended");
    expect((await reserveRun(extra, host, 3)).kind).toBe("new");
  });

  test("a start that never began (failed) keeps the request retired and frees the capacity without a restart (B6)", async () => {
    const host = `https://b6-${suffix}.example.test`;
    const first = await newRequest();
    const r = await reserveRun(first, host, 1);
    if (r.kind !== "new") throw new Error("expected new");
    const other = await newRequest();
    expect((await reserveRun(other, host, 1)).kind).toBe("full");
    expect(await reportRun(host, r.reservation.runId, "failed")).toBe(true);
    // The old request keeps its terminal run: the Console refuses it (client.ts accepts only starting or live).
    const again = await reserveRun(first, host, 1);
    expect(again.kind).toBe("existing");
    if (again.kind === "existing") expect(again.reservation.status).toBe("failed");
    // The slot is free again, no restart needed.
    expect((await reserveRun(other, host, 1)).kind).toBe("new");
  });

  test("transitions only move forward, terminal states never change, and only the owning host reports", async () => {
    const scope = await newRequest();
    const r = await reserveRun(scope, HOST, 50);
    if (r.kind !== "new") throw new Error("expected new");
    const run = r.reservation.runId;
    expect(await reportRun(OTHER, run, "live")).toBe(false);
    expect(await reportRun(HOST, randomUUID(), "live")).toBe(false);
    expect(await reportRun(HOST, run, "live")).toBe(true);
    expect(await reportRun(HOST, run, "live")).toBe(true);
    expect(await reportRun(HOST, run, "failed")).toBe(false);
    expect(await reportRun(HOST, run, "uncertain")).toBe(true);
    expect(await reportRun(HOST, run, "live")).toBe(false);
    expect(await reportRun(HOST, run, "ended")).toBe(true);
    expect(await reportRun(HOST, run, "live")).toBe(false);
    expect(await reportRun(HOST, run, "uncertain")).toBe(false);
    expect((await reservationFor(scope.requestId))?.status).toBe("ended");
  });

  test("startup reconcile ends every active run of that host and no other", async () => {
    const host = `https://reconcile-${suffix}.example.test`;
    const [a, b, c, d] = await Promise.all(Array.from({ length: 4 }, () => newRequest()));
    const ra = await reserveRun(a!, host, 50);
    const rb = await reserveRun(b!, host, 50);
    const rc = await reserveRun(c!, host, 50);
    const rd = await reserveRun(d!, OTHER, 50);
    if (ra.kind !== "new" || rb.kind !== "new" || rc.kind !== "new" || rd.kind !== "new") throw new Error("expected new");
    await reportRun(host, rb.reservation.runId, "live");
    await reportRun(host, rc.reservation.runId, "uncertain");
    expect(await reconcileHost(host)).toBe(3);
    for (const s of [a!, b!, c!]) expect((await reservationFor(s.requestId))?.status).toBe("ended");
    expect((await reservationFor(d!.requestId))?.status).toBe("starting");
    expect(await reconcileHost(host)).toBe(0);
  });
});
