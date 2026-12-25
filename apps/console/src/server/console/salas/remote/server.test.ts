import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type { Reserve } from "@/server/console/salas/hosted/channel";
import { CHECK_LEASE_MS, RECONCILE_PATH, REPORT_PATH, leasedDecision, roomHost } from "./server";

const consoleKeys = generateKeyPairSync("ed25519");
const hostKeys = generateKeyPairSync("ed25519");
const OWNER = randomUUID();
const caller = { organizationId: "o", projectId: "p", userId: OWNER, surface: "page" as const, requestId: "http-1",
  pageSiteId: "site", pagesSessionId: "s" };
const tick = () => new Promise((r) => setTimeout(r, 5));

/** A Resenha worker double speaking the channel protocol; `lose()` drops the pipes without a terminal frame. */
function fakeWorkers() {
  const runs = new Map<string, { lose(): void; released: boolean[] }>();
  let failStart = false;
  const reserve = (roomIdFor: (requestId: string) => string | undefined): Reserve => async (scope) => {
    const roomId = roomIdFor(scope.requestId);
    if (!roomId) throw new Error("no run");
    if (failStart) throw new Error("spawn failed");
    const fromWorker = new PassThrough(), toWorker = new PassThrough();
    const released: boolean[] = [];
    const say = (m: object) => fromWorker.write(JSON.stringify({ runId: roomId, ...m }) + "\n");
    createInterface({ input: toWorker }).on("line", (line) => {
      const m = JSON.parse(line);
      if (m.command === "start") say({ rpc: m.rpc, ok: true });
      else if (m.command === "close") { say({ ended: true, ok: true }); fromWorker.end(); }
    });
    runs.set(roomId, { released, lose() { fromWorker.end(); } });
    return { roomId, fromWorker, toWorker, async release(confirmed: boolean) { released.push(confirmed); } };
  };
  return { reserve, runs, failNextStart() { failStart = true; } };
}

function fakeConsole(now: () => number) {
  const reports: Array<{ runId: string; status: string }> = [];
  let reconciled = 0;
  let checkDelay = 0;
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body));
    if (path === REPORT_PATH) { reports.push(body); return Response.json({ ok: true }); }
    if (path === RECONCILE_PATH) { reconciled++; return Response.json({ ok: true, ended: 0 }); }
    if (checkDelay) await new Promise((r) => setTimeout(r, checkDelay));
    return Response.json({ decision: { ...body.scope, releaseId: "rel", requestedByUserId: OWNER, expiresAt: now() + 60_000 } });
  }) as typeof globalThis.fetch;
  return { fetch, reports, reconciled: () => reconciled, setCheckDelay(ms: number) { checkDelay = ms; } };
}

/**
 * A Console that keeps the run's reservation state and answers checks like `checkRoomFromRef`: the opening scope
 * (runId null) only while the run is `starting`, the run scope while `starting` or `live`. `reportDelayMs` < 0 applies
 * a report before answering it; >= 0 applies it that many ms later (the other completion order).
 */
function statefulConsole(now: () => number, runId: string, options: { reportDelayMs: number; failFirstCheck?: boolean }) {
  const transitions: Record<string, string[]> = {
    starting: ["live", "uncertain", "ended", "failed"], live: ["uncertain", "ended"], uncertain: ["ended", "failed"],
    ended: [], failed: [],
  };
  const state = { status: "starting", checks: 0 };
  const apply = (status: string) => { if (transitions[state.status]!.includes(status)) state.status = status; };
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = JSON.parse(String(init?.body));
    if (path === REPORT_PATH) {
      if (body.runId === runId) {
        if (options.reportDelayMs < 0) apply(body.status);
        else setTimeout(() => apply(body.status), options.reportDelayMs);
      }
      return Response.json({ ok: true });
    }
    if (path === RECONCILE_PATH) return Response.json({ ok: true, ended: 0 });
    state.checks++;
    if (options.failFirstCheck && state.checks === 1) return Response.json({ ok: false }, { status: 503 });
    const scopeRun = body.scope.runId as string | null;
    const admitted = scopeRun === null ? state.status === "starting"
      : scopeRun === runId && (state.status === "starting" || state.status === "live");
    if (!admitted) return Response.json({ decision: null });
    return Response.json({ decision: { ...body.scope, releaseId: "rel", requestedByUserId: OWNER, expiresAt: now() + 60_000 } });
  }) as typeof globalThis.fetch;
  return { fetch, state };
}

function statefulSetup(runId: string, options: { reportDelayMs: number; failFirstCheck?: boolean }) {
  const now = () => Date.now();
  const workers = fakeWorkers();
  const consoleDouble = statefulConsole(now, runId, options);
  const media = fakeMedia();
  const host = roomHost({ consoleUrl: "https://console.example.test", orderPublicKey: consoleKeys.publicKey,
    identityKey: hostKeys.privateKey, media, reserve: workers.reserve, fetch: consoleDouble.fetch, now, retryMs: 5 });
  return { host, workers, consoleDouble, media };
}

function fakeMedia(initial: string[] = []) {
  const rooms = new Set(initial);
  let removable = true;
  return {
    rooms,
    block(v: boolean) { removable = !v; },
    // Like the real admin client: only UUID-named run rooms.
    async runRooms(names?: string[]) {
      return [...rooms].filter((r) => /^[0-9a-f-]{36}$/.test(r) && (!names || names.includes(r)));
    },
    async remove(name: string) { if (removable) rooms.delete(name); return !rooms.has(name); },
  };
}

function setup(initialRooms: string[] = []) {
  const clock = { now: Date.now() };
  const now = () => clock.now;
  const workers = fakeWorkers();
  const consoleDouble = fakeConsole(now);
  const media = fakeMedia(initialRooms);
  const host = roomHost({ consoleUrl: "https://console.example.test", orderPublicKey: consoleKeys.publicKey,
    identityKey: hostKeys.privateKey, media, reserve: workers.reserve, fetch: consoleDouble.fetch, now, retryMs: 5 });
  return { host, workers, consoleDouble, media, clock };
}

const enter = (requestId: string, runId: string, start: boolean) =>
  ({ caller, input: { requestId }, run: { runId, start }, check: "ref-a", owner: "ref-o" });

describe("room host runs", () => {
  test("starts nothing until it proved no run room survived and the Console closed its runs", async () => {
    const leftover = randomUUID();
    const { host, consoleDouble, media } = setup([leftover, "resenha"]);
    await expect(host.handle("/v1/enter", enter(randomUUID(), randomUUID(), true))).rejects.toThrow("unavailable");
    await host.start();
    expect(media.rooms.has(leftover)).toBe(false);
    expect(media.rooms.has("resenha")).toBe(true);
    expect(consoleDouble.reconciled()).toBe(1);
  });

  test("refuses to start when a leftover room cannot be removed", async () => {
    const { host, media, consoleDouble } = setup([randomUUID()]);
    media.block(true);
    await expect(host.start()).rejects.toThrow();
    expect(consoleDouble.reconciled()).toBe(0);
  });

  test("opens only the run the Console reserved, reports live and ended, and never reopens it", async () => {
    const { host, consoleDouble } = setup();
    await host.start();
    const requestId = randomUUID(), runId = randomUUID();
    const admission = await host.handle("/v1/enter", enter(requestId, runId, true)) as { runId: string };
    expect(admission.runId).toBe(runId);
    await tick();
    expect(consoleDouble.reports).toContainEqual({ runId, status: "live" });
    expect(await host.handle("/v1/end", { caller, input: { requestId, runId }, check: "ref-a" })).toEqual({ runId, closed: true });
    await tick();
    expect(consoleDouble.reports).toContainEqual({ runId, status: "ended" });
    await expect(host.handle("/v1/enter", enter(requestId, runId, false))).rejects.toThrow("not_found");
  });

  test("after a restart, a run the Console still lists as active is not restarted", async () => {
    const { host } = setup();
    await host.start();
    await expect(host.handle("/v1/enter", enter(randomUUID(), randomUUID(), false))).rejects.toThrow("not_found");
  });

  test("a lost channel keeps the run uncertain and counted until the media room is proven gone", async () => {
    const { host, workers, consoleDouble, media } = setup();
    await host.start();
    const requestId = randomUUID(), runId = randomUUID();
    await host.handle("/v1/enter", enter(requestId, runId, true));
    media.rooms.add(runId);
    media.block(true);
    workers.runs.get(runId)!.lose();
    await tick(); await tick();
    expect(consoleDouble.reports).toContainEqual({ runId, status: "uncertain" });
    expect(host.state().uncertain).toContain(runId);
    expect(consoleDouble.reports).not.toContainEqual({ runId, status: "ended" });
    media.block(false);
    for (let i = 0; i < 20 && host.state().uncertain.length; i++) await tick();
    expect(host.state().uncertain).toEqual([]);
    expect(consoleDouble.reports).toContainEqual({ runId, status: "ended" });
  });

  test("a failed start reports failed only after the media room is gone", async () => {
    const { host, workers, consoleDouble } = setup();
    await host.start();
    workers.failNextStart();
    const runId = randomUUID();
    await expect(host.handle("/v1/enter", enter(randomUUID(), runId, true))).rejects.toThrow();
    await tick();
    expect(consoleDouble.reports).toContainEqual({ runId, status: "failed" });
  });

  test("shutdown with a run whose room cannot be removed reports failure, not a clean stop", async () => {
    const { host, workers, media } = setup();
    await host.start();
    const runId = randomUUID();
    await host.handle("/v1/enter", enter(randomUUID(), runId, true));
    media.rooms.add(runId);
    media.block(true);
    workers.runs.get(runId)!.lose();
    await tick();
    await expect(host.shutdown()).rejects.toThrow("runs left uncertain");
  });
});

describe("opening order against a Console that applies the reported state (B5)", () => {
  for (const reportDelayMs of [-1, 0, 30]) {
    test(`the first admission opens one process and the run becomes live (report applied ${reportDelayMs < 0 ? "before answering" : `after ${reportDelayMs} ms`})`, async () => {
      const runId = randomUUID(), requestId = randomUUID();
      const { host, workers, consoleDouble } = statefulSetup(runId, { reportDelayMs });
      await host.start();
      const admission = await host.handle("/v1/enter", enter(requestId, runId, true)) as { runId: string };
      expect(admission.runId).toBe(runId);
      expect(workers.runs.size).toBe(1);
      for (let i = 0; i < 20 && consoleDouble.state.status !== "live"; i++) await tick();
      expect(consoleDouble.state.status).toBe("live");
      expect(workers.runs.get(runId)!.released).toEqual([]);
    });
  }
});

describe("a start order that ends before any process start (B6)", () => {
  test("reports failed (terminal), starts nothing, and the host keeps serving new runs without a restart", async () => {
    const runId = randomUUID();
    const { host, workers, consoleDouble } = statefulSetup(runId, { reportDelayMs: -1, failFirstCheck: true });
    await host.start();
    await expect(host.handle("/v1/enter", enter(randomUUID(), runId, true))).rejects.toThrow();
    await tick();
    expect(workers.runs.size).toBe(0);
    expect(consoleDouble.state.status).toBe("failed");
    expect(host.state().uncertain).toEqual([]);
  });

  test("a check lost after the process really started is not called failed: the room closes and ends", async () => {
    const runId = randomUUID(), requestId = randomUUID();
    const { workers, consoleDouble } = setup();
    // The first check passes; every later check fails, so the opening's post-start checks deny it.
    let calls = 0;
    const base = consoleDouble.fetch;
    const hostWithFailingChecks = roomHost({ consoleUrl: "https://console.example.test",
      orderPublicKey: consoleKeys.publicKey, identityKey: hostKeys.privateKey, media: fakeMedia(),
      reserve: workers.reserve, now: Date.now, retryMs: 5,
      fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input)).pathname;
        if (path !== REPORT_PATH && path !== RECONCILE_PATH && ++calls > 1) {
          return Response.json({ ok: false }, { status: 503 });
        }
        return base(input, init);
      }) as typeof globalThis.fetch });
    await hostWithFailingChecks.start();
    await expect(hostWithFailingChecks.handle("/v1/enter", enter(requestId, runId, true))).rejects.toThrow();
    for (let i = 0; i < 20 && !consoleDouble.reports.some((r) => r.runId === runId && r.status === "ended"); i++) await tick();
    expect(workers.runs.size).toBe(1);
    expect(consoleDouble.reports).toContainEqual({ runId, status: "ended" });
    expect(consoleDouble.reports).not.toContainEqual({ runId, status: "failed" });
    expect(consoleDouble.reports).not.toContainEqual({ runId, status: "live" });
  });

  test("a shutdown during the cleanup of a failed start waits for it and fails while the room is not proven gone", async () => {
    const { host, workers, media } = setup();
    await host.start();
    const runId = randomUUID();
    media.rooms.add(runId);
    media.block(true);
    workers.failNextStart();
    await expect(host.handle("/v1/enter", enter(randomUUID(), runId, true))).rejects.toThrow();
    expect(host.state().uncertain).toContain(runId);
    await expect(host.shutdown()).rejects.toThrow("runs left uncertain");
  });
});

describe("decision lease (B4)", () => {
  const decision = { organizationId: "o", projectId: "p", pageSiteId: "site", pagesSessionId: "s", userId: "u",
    requestId: "q", runId: null, releaseId: "r", requestedByUserId: "u", expiresAt: 0 };
  test("caps at the time the host asked plus seven seconds, whatever the Console said", () => {
    expect(leasedDecision({ ...decision, expiresAt: 1_000_000 }, 1000, 1500)?.expiresAt).toBe(1000 + CHECK_LEASE_MS);
    expect(leasedDecision({ ...decision, expiresAt: 3000 }, 1000, 1500)?.expiresAt).toBe(3000);
  });
  test("drops a decision already over on arrival (slow way back)", () => {
    expect(leasedDecision({ ...decision, expiresAt: 1_000_000 }, 1000, 1000 + CHECK_LEASE_MS)).toBeNull();
    expect(leasedDecision({ ...decision, expiresAt: 2000 }, 1000, 2000)).toBeNull();
    expect(leasedDecision(null, 1000, 1001)).toBeNull();
  });
});
