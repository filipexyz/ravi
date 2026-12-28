import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { serve } from "bun";
import { ConsoleApiClient } from "../cloud-auth/client.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { pushTraceExportBatch } from "../session-trace/cloud-trace-export.js";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { ConsoleSyncBridge, LOGIN_WAIT_NEXT_STEP } from "./console-bridge.js";
import { readCloudLoginLost } from "../cloud-auth/login-lost.js";
import { getCloudAuthDir, writeCloudCredentials } from "../cloud-auth/storage.js";
import { isRefreshUncertain, recordUncertainRefresh, uncertainRefreshPath } from "../cloud-auth/refresh-uncertain.js";
import {
  resetCloudLoginOwnerAlertForTests,
  runCloudLoginOwnerAlert,
} from "../signals/watch/cloud-login-owner-alert.js";
import {
  enqueueSyncEvent,
  inspectSyncRecord,
  listPendingOutboxBatch,
  markOutboxAcked,
  markOutboxFailed,
} from "./db.js";

/**
 * A Console that takes longer than the client's wait to answer, reaching the two automatic outboxes the daemon's sync
 * runner drives (`bridge.push` and `pushTraceExportBatch`). The Console stores each event id once, so an upload it
 * already applied comes back as a duplicate: repeating is the contract of these outboxes, and a timeout must leave the
 * batch retryable with its ids, not dead.
 */

interface FakeConsole {
  url: string;
  /** Wait this long before answering (0 = answer at once). */
  delayMs: number;
  /** Every request that reached the Console, by path. */
  requests: Array<{ path: string; ids: string[] }>;
  /** Ids the Console has stored (once each). */
  stored: Set<string>;
  /** Refuse every upload with 401 AUTH_EXPIRED (the access token expired), so the client has to renew the login. */
  expireUploads: boolean;
  /** With `expireUploads`: the 401 sends its headers and the start of its body, then stalls past the client's deadline. */
  slowExpiredBody: boolean;
  /** With `expireUploads`: only the upload requests from this number on (1 based) are refused; null = all. */
  refuseFrom: number | null;
  /** Upload requests seen so far (refused or not). */
  uploadCount: number;
  /** How long the login renewal takes to answer. */
  refreshDelayMs: number;
  /** Renewals that reached the Console. */
  refreshes: number;
  stop: () => Promise<void>;
}

function startFakeConsole(): FakeConsole {
  const fake: FakeConsole = {
    url: "",
    delayMs: 0,
    requests: [],
    stored: new Set(),
    expireUploads: false,
    slowExpiredBody: false,
    refuseFrom: null,
    uploadCount: 0,
    refreshDelayMs: 0,
    refreshes: 0,
    stop: async () => {},
  };
  const server = serve({
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === "/api/cli/auth/refresh") {
        fake.refreshes += 1;
        if (fake.refreshDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, fake.refreshDelayMs));
        return Response.json({
          accessToken: "access-2",
          refreshToken: "refresh-2",
          accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
          installationId: "install_1",
        });
      }
      const staleToken = request.headers.get("authorization") === "Bearer access";
      const isUpload = path === "/api/cli/sync/events" || path === "/api/cli/runtime-traces/events";
      if (isUpload) fake.uploadCount += 1;
      if (
        fake.expireUploads &&
        staleToken &&
        isUpload &&
        (fake.refuseFrom === null || fake.uploadCount >= fake.refuseFrom)
      ) {
        fake.requests.push({ path, ids: [] });
        if (fake.slowExpiredBody) {
          return new Response(
            new ReadableStream({
              async start(controller) {
                controller.enqueue(new TextEncoder().encode("{"));
                await new Promise((resolve) => setTimeout(resolve, 600));
                controller.close();
              },
            }),
            { status: 401 },
          );
        }
        return Response.json({ error: { code: "AUTH_EXPIRED", message: "expired" } }, { status: 401 });
      }
      const body = (await request.json()) as {
        events?: Array<{ eventId: string }>;
        eventId?: string;
        id?: string;
      };
      const ids =
        path === "/api/cli/sync/events"
          ? (body.events ?? []).map((event) => event.eventId)
          : [String(body.eventId ?? body.id ?? "trace")];
      fake.requests.push({ path, ids });
      const duplicates = new Set(ids.filter((id) => fake.stored.has(id)));
      for (const id of ids) fake.stored.add(id);
      if (fake.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, fake.delayMs));
      if (path === "/api/cli/sync/events") {
        return Response.json({
          version: 1,
          accepted: ids.length - duplicates.size,
          duplicates: duplicates.size,
          events: ids.map((id, index) => ({
            eventId: id,
            accepted: !duplicates.has(id),
            duplicate: duplicates.has(id),
            sequence: String(index + 1),
          })),
        });
      }
      return Response.json({ ok: true });
    },
  });
  fake.url = `http://127.0.0.1:${server.port}`;
  fake.stop = async () => {
    await server.stop(true);
  };
  return fake;
}

let stateDir: string;
let fake: FakeConsole;
/** The saved login: a new `ravi login` (or another process saving one) replaces it. */
let savedLogin = { access: "access", refresh: "refresh" };

beforeEach(async () => {
  savedLogin = { access: "access", refresh: "refresh" };
  stateDir = await createIsolatedRaviState("ravi-sync-timeout-test-");
  fake = startFakeConsole();
});

afterEach(async () => {
  await fake.stop();
  await cleanupIsolatedRaviState(stateDir);
});

function credentials(): CloudCredentials {
  return {
    version: 1,
    consoleUrl: fake.url,
    installationId: "install_1",
    accessToken: savedLogin.access,
    refreshToken: savedLogin.refresh,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scopes: [],
    user: { id: "user-1", email: "owner@example.test", name: "Owner" },
    organization: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

function bridge(): ConsoleSyncBridge {
  return new ConsoleSyncBridge({
    readCredentials: () => credentials(),
    createClient: (creds) =>
      new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
  });
}

/** The backoff is minutes long: move the rows' retry time to now, the way the clock would. */
function letBackoffPass(): void {
  getDb().prepare("UPDATE sync_outbox SET next_attempt_at = 0 WHERE status = 'failed'").run();
}

describe("a Console timeout in the automatic outboxes", () => {
  it("keeps a timed-out sync batch retryable with its ids, then delivers it once", async () => {
    const events = ["one", "two"].map(
      (entity) =>
        enqueueSyncEvent({
          domain: "crm",
          eventType: "crm.test",
          entityType: "item",
          entityId: entity,
          idempotencyKey: entity,
          payload: { entity },
        })!,
    );
    const ids = events.map((event) => event.id);
    const eventIds = events.map((event) => event.eventId).sort();
    fake.delayMs = 500;

    const first = await bridge().push();

    expect(first).toMatchObject({ status: "failed", failed: 2, errorCode: "CONSOLE_REQUEST_TIMEOUT" });
    for (const id of ids) {
      const record = inspectSyncRecord(id)!.record as { status: string; nextAttemptAt: number; lastErrorCode: string };
      // Retryable with backoff: failed (not dead), and not due again right now.
      expect(record.status).toBe("failed");
      expect(record.nextAttemptAt).toBeGreaterThan(Date.now());
      expect(record.lastErrorCode).toBe("CONSOLE_REQUEST_TIMEOUT");
    }

    fake.delayMs = 0;
    letBackoffPass();
    const second = await bridge().push();

    expect(second).toMatchObject({ status: "uploaded", acked: 2, failed: 0 });
    for (const id of ids) expect(inspectSyncRecord(id)!.record.status).toBe("acked");
    // The Console got the same ids on both attempts and stored each once: the repeat is a duplicate, not a second copy.
    expect([...fake.stored].sort()).toEqual(eventIds);
    expect(fake.requests.map((request) => request.ids.slice().sort())).toEqual([eventIds, eventIds]);
  });

  it("keeps a timed-out trace export retryable, then delivers it once", async () => {
    const row = enqueueSyncEvent({
      domain: "runtime_trace",
      eventType: "runtime.trace.export",
      entityType: "trace_batch",
      entityId: "batch-1",
      idempotencyKey: "batch-1",
      payload: { eventId: "trace-batch-1", events: [{ n: 1 }] },
    })!;
    fake.delayMs = 500;

    const first = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });

    expect(first).toMatchObject({ status: "failed", attempted: 1, failed: 1 });
    expect(inspectSyncRecord(row.id)!.record.status).toBe("failed");

    fake.delayMs = 0;
    letBackoffPass();
    const second = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });

    expect(second).toMatchObject({ status: "uploaded", acked: 1, failed: 0 });
    expect(inspectSyncRecord(row.id)!.record.status).toBe("acked");
    expect(fake.requests.filter((request) => request.path === "/api/cli/runtime-traces/events")).toHaveLength(2);
    expect(fake.stored.size).toBe(1);
  });

  it("still sends a pages-style mutation once: the repeat contract is declared per call, not global", async () => {
    // The bridge declares its idempotent uploads repeatable; a plain client call does not get that.
    const client = new ConsoleApiClient({ consoleUrl: fake.url, timeoutMs: 150, actorContact: () => null });
    fake.delayMs = 500;

    const error = await client.requestJson("POST", "/api/cli/sync/events", { events: [] }, "access").then(
      () => null,
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", mayHaveRun: true, retryable: false });
  });

  it("keeps a sync batch failed when the login renewal after a 401 is slow, and does not renew twice in one attempt", async () => {
    const events = ["a", "b"].map(
      (entity) =>
        enqueueSyncEvent({
          domain: "crm",
          eventType: "crm.test",
          entityType: "item",
          entityId: entity,
          idempotencyKey: `r-${entity}`,
          payload: { entity },
        })!,
    );
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;

    const first = await bridge().push();

    expect(first).toMatchObject({ status: "failed", failed: 2 });
    for (const event of events) {
      const record = inspectSyncRecord(event.id)!.record as { status: string; nextAttemptAt: number };
      expect(record.status).toBe("failed");
      expect(record.nextAttemptAt).toBeGreaterThan(Date.now());
    }
    // One refused upload and one renewal, nothing repeated inside the attempt; the batch never reached storage.
    expect(fake.requests).toHaveLength(1);
    expect(fake.refreshes).toBe(1);
    expect(fake.stored.size).toBe(0);

    fake.expireUploads = false;
    fake.refreshDelayMs = 0;
    letBackoffPass();
    const second = await bridge().push();

    expect(second).toMatchObject({ status: "uploaded", acked: 2, failed: 0 });
    expect([...fake.stored].sort()).toEqual(events.map((event) => event.eventId).sort());
  });

  it("keeps a trace export failed when the login renewal after a 401 is slow", async () => {
    const row = enqueueSyncEvent({
      domain: "runtime_trace",
      eventType: "runtime.trace.export",
      entityType: "trace_batch",
      entityId: "batch-r",
      idempotencyKey: "batch-r",
      payload: { eventId: "trace-batch-r", events: [{ n: 1 }] },
    })!;
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;

    const first = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });

    expect(first).toMatchObject({ status: "failed", attempted: 1, failed: 1 });
    expect(inspectSyncRecord(row.id)!.record.status).toBe("failed");
    expect(fake.refreshes).toBe(1);
    expect(fake.stored.size).toBe(0);

    fake.expireUploads = false;
    fake.refreshDelayMs = 0;
    letBackoffPass();
    const second = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });

    expect(second).toMatchObject({ status: "uploaded", acked: 1, failed: 0 });
    expect(inspectSyncRecord(row.id)!.record.status).toBe("acked");
    expect(fake.stored.size).toBe(1);
  });

  it("does not send the same login renewal again, in the pass or later, and keeps both batches until a new login", async () => {
    const syncEvent = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "pass",
      idempotencyKey: "pass-1",
      payload: { entity: "pass" },
    })!;
    const traceRow = enqueueSyncEvent({
      domain: "runtime_trace",
      eventType: "runtime.trace.export",
      entityType: "trace_batch",
      entityId: "batch-pass",
      idempotencyKey: "batch-pass",
      payload: { eventId: "trace-batch-pass", events: [{ n: 1 }] },
    })!;
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;
    // The login the renewal is about is a saved one (an unfinished renewal of a login that is not saved tells nobody).
    writeCloudCredentials(credentials());

    // One command, both queues, in the order of `ravi sync push --traces`: traces first, then the sync batch.
    const traces = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });
    const sync = await bridge().push();

    expect(traces).toMatchObject({ status: "failed" });
    expect(sync).toMatchObject({ status: "failed", failed: 1 });
    // Both results say why they wait and what to do, not only a timeout code (a plain slow upload says neither).
    expect(traces).toMatchObject({ awaitingLogin: true, nextStep: LOGIN_WAIT_NEXT_STEP });
    expect(sync).toMatchObject({ awaitingLogin: true, nextStep: LOGIN_WAIT_NEXT_STEP });
    expect(LOGIN_WAIT_NEXT_STEP).toContain("ravi login");
    // The renewal went out once. The second queue found the first one unfinished and did not send it again.
    expect(fake.refreshes).toBe(1);
    expect(isRefreshUncertain("refresh")).toBe(true);
    // The owner is told: the unfinished renewal is a lost login (one record, the account, no token), and the daemon
    // sweep sends the approval link in the chat, with no terminal in the message.
    expect(readCloudLoginLost()).toMatchObject({ code: "CONSOLE_REQUEST_TIMEOUT", userEmail: "owner@example.test" });
    resetCloudLoginOwnerAlertForTests();
    const told: string[] = [];
    const alert = await runCloudLoginOwnerAlert({
      execute: true,
      startRelogin: async () => ({
        authUrl: "https://console.example.test/device?code=ABCD",
        userCode: "ABCD",
        validMinutes: 15,
        outcome: new Promise(() => {}),
      }),
      notifyOwner: async (text: string) => {
        told.push(text);
        return true;
      },
    });
    expect(alert).toMatchObject({ notified: true, withLink: true });
    expect(told[0]).toContain("https://console.example.test/device?code=ABCD");
    expect(told[0]).toContain("não terminou");
    expect(told[0]).not.toContain("terminal");
    expect(told[0]).not.toContain("ravi login");
    expect(inspectSyncRecord(traceRow.id)!.record.status).toBe("failed");
    expect(inspectSyncRecord(syncEvent.id)!.record.status).toBe("failed");
    expect(fake.stored.size).toBe(0);

    // Far beyond the 2 minutes the Console allows for a reused refresh token (and more passes than the eight attempts):
    // the same refresh token is never sent again, and nothing is spent or lost while the batches wait for a login.
    for (let pass = 0; pass < 10; pass += 1) {
      letBackoffPass();
      await pushTraceExportBatch({ bridge: bridge(), limit: 1 });
      await bridge().push();
    }
    expect(fake.refreshes).toBe(1);
    // Counted apart: the two uploads of the first pass and one of each queue in each of the ten passes were sent and
    // refused (the batches try again); the renewal went out once, and nothing was stored (so nothing was applied twice).
    expect(fake.uploadCount).toBe(2 + 10 * 2);
    expect(fake.stored.size).toBe(0);
    for (const id of [traceRow.id, syncEvent.id]) {
      const record = inspectSyncRecord(id)!.record as { status: string; attemptCount: number };
      expect(record.status).toBe("failed");
      expect(record.attemptCount).toBeLessThanOrEqual(1);
    }
    expect(fake.stored.size).toBe(0);

    // A new login: no renewal is needed, and the same ids go through once.
    savedLogin = { access: "access-b", refresh: "refresh-b" };
    fake.refreshDelayMs = 0;
    letBackoffPass();
    const nextSync = await bridge().push();
    const nextTraces = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });

    expect(nextSync).toMatchObject({ status: "uploaded", acked: 1 });
    expect(nextTraces).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(fake.stored.has(syncEvent.eventId)).toBe(true);
    expect(fake.stored.size).toBe(2);
  });

  it("keeps every trace item of a lease waiting for the new login, not only the first, and spends none of their attempts", async () => {
    const base = Date.now() - 60_000;
    const rows = ["t1", "t2", "t3"].map(
      (entity, index) =>
        enqueueSyncEvent({
          now: base + index,
          domain: "runtime_trace",
          eventType: "runtime.trace.export",
          entityType: "trace_batch",
          entityId: `batch-${entity}`,
          idempotencyKey: `batch-${entity}`,
          payload: { eventId: `trace-${entity}`, events: [{ n: 1 }] },
        })!,
    );
    // The last item of the lease is already on its seventh attempt: the next failure that counts would be final.
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(rows[2]!.id);
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;

    for (let pass = 0; pass < 4; pass += 1) {
      letBackoffPass();
      await pushTraceExportBatch({ bridge: bridge(), limit: 3 });
    }

    const waiting = rows.map((row) => inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number });
    expect(waiting.map((record) => record.status)).toEqual(["failed", "failed", "failed"]);
    // None of them spent an attempt (the tail used to be leased again at every pass, one attempt more each time).
    expect(waiting.map((record) => record.attemptCount)).toEqual([0, 0, 7]);
    expect(fake.refreshes).toBe(1);

    savedLogin = { access: "access-b", refresh: "refresh-b" };
    letBackoffPass();
    const sent = await pushTraceExportBatch({ bridge: bridge(), limit: 3 });
    expect(sent).toMatchObject({ status: "uploaded", acked: 3, failed: 0 });
    expect(fake.stored.size).toBe(3);
  });

  it("does not send a batch on its last attempt to the dead letters while it waits for a new login", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "last",
      idempotencyKey: "last-1",
      payload: { entity: "last" },
    })!;
    // Seven attempts already spent: the next lease is the eighth, where any other failure is final.
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;

    await bridge().push();
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      await bridge().push();
    }

    const waiting = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
    expect(waiting.status).toBe("failed");
    expect(waiting.attemptCount).toBe(7);
    expect(fake.refreshes).toBe(1);

    savedLogin = { access: "access-b", refresh: "refresh-b" };
    letBackoffPass();
    const delivered = await bridge().push();
    expect(delivered).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.stored.has(event.eventId)).toBe(true);
  });

  it("B14: a 401 whose body does not come renews and delivers in the same attempt, as if the body had arrived: no attempt lost, no dead letter", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "slow-401",
      idempotencyKey: "slow-401-1",
      payload: { entity: "slow-401" },
    })!;
    // The last attempt: before this fix a 401 whose body did not come was a plain timeout and would have gone to the dead letters.
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    fake.slowExpiredBody = true;
    savedLogin = { access: "access", refresh: "refresh" };

    const result = await bridge().push();
    expect(result).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(fake.stored.has(event.eventId)).toBe(true);
    const record = inspectSyncRecord(event.id)!.record as { status: string };
    expect(record.status).not.toBe("dead");
  });

  it("B13 (Codex): a renewal the Console accepted that cannot be stored yet does not spend the attempt of the batch behind it: the last attempt is not dead-lettered, and the kept renewal is stored by the next try (one renewal in all)", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "unstored",
      idempotencyKey: "unstored-1",
      payload: { entity: "unstored" },
    })!;
    // The last attempt: reserving it for this push makes it the eighth.
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    // The saved login is a real one in the isolated state: the renewal is stored over it, inside the store's lock.
    writeCloudCredentials(credentials());
    let storeBusy = true;
    const busyBridge = () =>
      new ConsoleSyncBridge({
        readCredentials: () => credentials(),
        writeCredentials: ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, options?: object) => {
          if (storeBusy) throw new CloudAuthError("SERVER_UNAVAILABLE", "store busy", { retryable: true });
          writeCloudCredentials(renewed, env, options);
          savedLogin = { access: renewed.accessToken, refresh: renewed.refreshToken };
        }) as never,
        createClient: (creds) =>
          new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
      });
    const first = await busyBridge().push();
    expect(first).toMatchObject({ status: "failed" });
    expect(fake.refreshes).toBe(1);
    const record = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
    expect(record.status).toBe("failed");
    expect(record.attemptCount).toBe(7);
    // The store frees: the kept renewal is stored by the next try, with no second renewal at the Console, and the batch is delivered.
    storeBusy = false;
    letBackoffPass();
    const second = await busyBridge().push();
    expect(second).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(savedLogin.refresh).toBe("refresh-2");
  });

  it("COR-N2 (B13, second try): two busy stores in a row, the second while the kept renewal is stored again, still spend no attempt: the last attempt is neither spent nor dead-lettered, and it recovers once the store writes again", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "unstored-twice",
      idempotencyKey: "unstored-twice-1",
      payload: { entity: "unstored-twice" },
    })!;
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    writeCloudCredentials(credentials());
    let storeBusy = true;
    const busyBridge = () =>
      new ConsoleSyncBridge({
        readCredentials: () => credentials(),
        writeCredentials: ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, options?: object) => {
          if (storeBusy) throw new CloudAuthError("SERVER_UNAVAILABLE", "store busy", { retryable: true });
          writeCloudCredentials(renewed, env, options);
          savedLogin = { access: renewed.accessToken, refresh: renewed.refreshToken };
        }) as never,
        createClient: (creds) =>
          new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
      });
    // First try: the renewal is accepted by the Console and cannot be stored. Second and third: the kept renewal is applied
    // again and cannot be stored either. None of the three spends an attempt.
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      const failed = await busyBridge().push();
      expect(failed).toMatchObject({ status: "failed" });
      const record = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
      expect(record.status).toBe("failed");
      expect(record.attemptCount).toBe(7);
    }
    expect(fake.refreshes).toBe(1);
    storeBusy = false;
    letBackoffPass();
    expect(await busyBridge().push()).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(savedLogin.refresh).toBe("refresh-2");
  });

  it("COR-N2 (traces): the consumer of traces, with two busy stores in a row (the second while the kept renewal is applied again), spends no attempt of the last-attempt batch and recovers once the store writes again", async () => {
    const row = enqueueSyncEvent({
      now: Date.now() - 60_000,
      domain: "runtime_trace",
      eventType: "runtime.trace.export",
      entityType: "trace_batch",
      entityId: "batch-unstored",
      idempotencyKey: "batch-unstored",
      payload: { eventId: "trace-unstored", events: [{ n: 1 }] },
    })!;
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(row.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    writeCloudCredentials(credentials());
    let storeBusy = true;
    const busyBridge = () =>
      new ConsoleSyncBridge({
        readCredentials: () => credentials(),
        writeCredentials: ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, options?: object) => {
          if (storeBusy) throw new CloudAuthError("SERVER_UNAVAILABLE", "store busy", { retryable: true });
          writeCloudCredentials(renewed, env, options);
          savedLogin = { access: renewed.accessToken, refresh: renewed.refreshToken };
        }) as never,
        createClient: (creds) =>
          new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
      });
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      const failed = await pushTraceExportBatch({ bridge: busyBridge(), limit: 25 });
      expect(failed).toMatchObject({ status: "failed" });
      const record = inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number };
      expect(record.status).toBe("failed");
      expect(record.attemptCount).toBe(7);
    }
    expect(fake.refreshes).toBe(1);
    storeBusy = false;
    letBackoffPass();
    expect(await pushTraceExportBatch({ bridge: busyBridge(), limit: 25 })).toMatchObject({
      status: "uploaded",
      acked: 1,
    });
    expect(fake.refreshes).toBe(1);
    expect(savedLogin.refresh).toBe("refresh-2");
  });

  /** A directory where the lock file of the saved logins should be: it cannot be opened, while the credentials are readable. */
  function breakLockFile(): () => void {
    const lockPath = join(getCloudAuthDir(), "store.lock");
    rmSync(lockPath, { recursive: true, force: true });
    mkdirSync(lockPath);
    return () => rmSync(lockPath, { recursive: true, force: true });
  }
  /** Set to break the lock file at the moment of the write, i.e. AFTER the renewal was sent and accepted. */
  let breakAtWrite = false;
  let fixAfterWrite: () => void = () => {};
  const realStoreBridge = () =>
    new ConsoleSyncBridge({
      readCredentials: () => credentials(),
      // The store's own writer, no stand-in: the lock file that cannot be opened is the real failure.
      writeCredentials: ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, options?: object) => {
        if (breakAtWrite) fixAfterWrite = breakLockFile();
        writeCloudCredentials(renewed, env, options);
        savedLogin = { access: renewed.accessToken, refresh: renewed.refreshToken };
      }) as never,
      createClient: (creds) =>
        new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
    });

  it("CDX-B13 (lock file, sync): a lock file that cannot be opened AFTER the Console accepted the renewal keeps the last attempt (7) through three tries, dead-letters nothing, and delivers once the lock opens (one renewal in all)", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "lockfile-sync",
      idempotencyKey: "lockfile-sync-1",
      payload: { entity: "lockfile-sync" },
    })!;
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    writeCloudCredentials(credentials());
    // The lock file opens when the renewal is sent and stops opening by the time its result is written.
    breakAtWrite = true;
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      const failed = await realStoreBridge().push();
      expect(failed).toMatchObject({ status: "failed" });
      const record = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
      expect(record.status).toBe("failed");
      expect(record.attemptCount).toBe(7);
    }
    // One renewal at the Console only (the kept one is applied again, never asked for twice), and the mark of the consumed token is on disk.
    expect(fake.refreshes).toBe(1);
    // The mark of the consumed token reached the DISK without the lock (another process reads the file, not this memory).
    expect(isRefreshUncertain("refresh")).toBe(true);
    expect(existsSync(uncertainRefreshPath())).toBe(true);
    expect(deadLetters()).toBe(0);
    breakAtWrite = false;
    fixAfterWrite();
    letBackoffPass();
    expect(await realStoreBridge().push()).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(savedLogin.refresh).toBe("refresh-2");
  });

  it("CDX-B13 (lock file, traces): the consumer of traces keeps the last attempt of the item that met the wall and gives back the whole tail, through three tries, then delivers both once the lock opens", async () => {
    const base = Date.now() - 60_000;
    const rows = ["t1", "t2"].map(
      (name, index) =>
        enqueueSyncEvent({
          now: base + index,
          domain: "runtime_trace",
          eventType: "runtime.trace.export",
          entityType: "trace_batch",
          entityId: `batch-lockfile-${name}`,
          idempotencyKey: `batch-lockfile-${name}`,
          payload: { eventId: `trace-lockfile-${name}`, events: [{ n: index }] },
        })!,
    );
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(rows[0]!.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    writeCloudCredentials(credentials());
    breakAtWrite = true;
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      const failed = await pushTraceExportBatch({ bridge: realStoreBridge(), limit: 25 });
      expect(failed).toMatchObject({ status: "failed" });
      const states = rows.map((row) => inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number });
      expect(states.map((record) => record.status)).toEqual(["failed", "failed"]);
      // The item at 7 stays at 7 (not the 8th, never dead) and the tail behind it spends nothing.
      expect(states.map((record) => record.attemptCount)).toEqual([7, 0]);
    }
    expect(fake.refreshes).toBe(1);
    // The mark of the consumed token is on the DISK here too, and nothing was dead-lettered.
    expect(existsSync(uncertainRefreshPath())).toBe(true);
    expect(deadLetters()).toBe(0);
    breakAtWrite = false;
    fixAfterWrite();
    letBackoffPass();
    expect(await pushTraceExportBatch({ bridge: realStoreBridge(), limit: 25 })).toMatchObject({
      status: "uploaded",
      acked: 2,
    });
    expect(fake.refreshes).toBe(1);
  });

  it("COR-N5 (sync): a lock file that cannot be opened BEFORE the renewal is sent: nothing is sent, the last attempt (7) is kept, nothing is marked or reported as lost, and once the lock opens one renewal delivers", async () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "lockfile-before-send",
      idempotencyKey: "lockfile-before-send-1",
      payload: { entity: "lockfile-before-send" },
    })!;
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
    fake.expireUploads = true;
    savedLogin = { access: "access", refresh: "refresh" };
    writeCloudCredentials(credentials());
    breakAtWrite = false;
    const fixLockFile = breakLockFile();
    for (let pass = 0; pass < 3; pass += 1) {
      letBackoffPass();
      expect(await realStoreBridge().push()).toMatchObject({ status: "failed" });
      const record = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
      expect(record.status).toBe("failed");
      expect(record.attemptCount).toBe(7);
    }
    // Not sent, so nothing was rotated: no renewal at the Console, no mark of a consumed token, no lost login.
    expect(fake.refreshes).toBe(0);
    expect(isRefreshUncertain("refresh")).toBe(false);
    expect(readCloudLoginLost()).toBeNull();
    fixLockFile();
    letBackoffPass();
    expect(await realStoreBridge().push()).toMatchObject({ status: "uploaded", acked: 1 });
    expect(fake.refreshes).toBe(1);
    expect(savedLogin.refresh).toBe("refresh-2");
  });

  /** A bridge whose writer follows a script: "ok" stores for real, "eio" is a native failure of the file, "busy" the retryable busy store. */
  type WriteStep = "ok" | "eio" | "busy";
  function scriptedBridge(script: WriteStep[]): ConsoleSyncBridge {
    return new ConsoleSyncBridge({
      readCredentials: () => credentials(),
      writeCredentials: ((renewed: CloudCredentials, env?: NodeJS.ProcessEnv, options?: object) => {
        const step = script.shift() ?? "ok";
        if (step === "eio") throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
        if (step === "busy") throw new CloudAuthError("SERVER_UNAVAILABLE", "store busy", { retryable: true });
        writeCloudCredentials(renewed, env, options);
        savedLogin = { access: renewed.accessToken, refresh: renewed.refreshToken };
      }) as never,
      createClient: (creds) =>
        new ConsoleApiClient({ consoleUrl: creds.consoleUrl, timeoutMs: 150, actorContact: () => null }),
    });
  }
  const deadLetters = (): number =>
    Number((getDb().prepare("SELECT COUNT(*) AS n FROM sync_dead_letters").get() as { n: number }).n);

  for (const [name, firstSteps] of [
    ["the first write of the accepted renewal fails natively (EIO)", ["eio", "ok"] as WriteStep[]],
    [
      "the first write is busy and the kept renewal then fails natively when it is applied again (EIO)",
      ["busy", "eio", "ok"] as WriteStep[],
    ],
  ] as const) {
    it(`CDX-B16 (sync): ${name}: the last attempt (7) is kept, nothing is dead-lettered, one renewal at the Console, and the next try delivers`, async () => {
      const event = enqueueSyncEvent({
        domain: "crm",
        eventType: "crm.test",
        entityType: "item",
        entityId: `eio-sync-${firstSteps.length}`,
        idempotencyKey: `eio-sync-${firstSteps.length}`,
        payload: { entity: "eio-sync" },
      })!;
      getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(event.id);
      fake.expireUploads = true;
      savedLogin = { access: "access", refresh: "refresh" };
      writeCloudCredentials(credentials());
      const script = [...firstSteps];
      // Every step but the last one fails: the batch keeps 7 each time.
      for (let pass = 0; pass < firstSteps.length - 1; pass += 1) {
        letBackoffPass();
        expect(await scriptedBridge(script).push()).toMatchObject({ status: "failed" });
        const record = inspectSyncRecord(event.id)!.record as { status: string; attemptCount: number };
        expect(record.status).toBe("failed");
        expect(record.attemptCount).toBe(7);
        expect(deadLetters()).toBe(0);
      }
      expect(fake.refreshes).toBe(1);
      letBackoffPass();
      expect(await scriptedBridge(script).push()).toMatchObject({ status: "uploaded", acked: 1 });
      expect(fake.refreshes).toBe(1);
      expect(savedLogin.refresh).toBe("refresh-2");
      expect(deadLetters()).toBe(0);
    });

    it(`CDX-B16 (traces): ${name}: the item at 7 stays at 7, the tail behind it spends nothing, nothing is dead-lettered, and the next try delivers both`, async () => {
      const base = Date.now() - 60_000;
      const rows = ["e1", "e2"].map(
        (entry, index) =>
          enqueueSyncEvent({
            now: base + index,
            domain: "runtime_trace",
            eventType: "runtime.trace.export",
            entityType: "trace_batch",
            entityId: `batch-eio-${firstSteps.length}-${entry}`,
            idempotencyKey: `batch-eio-${firstSteps.length}-${entry}`,
            payload: { eventId: `trace-eio-${firstSteps.length}-${entry}`, events: [{ n: index }] },
          })!,
      );
      getDb().prepare("UPDATE sync_outbox SET attempt_count = 7 WHERE id = ?").run(rows[0]!.id);
      fake.expireUploads = true;
      savedLogin = { access: "access", refresh: "refresh" };
      writeCloudCredentials(credentials());
      const script = [...firstSteps];
      for (let pass = 0; pass < firstSteps.length - 1; pass += 1) {
        letBackoffPass();
        expect(await pushTraceExportBatch({ bridge: scriptedBridge(script), limit: 25 })).toMatchObject({
          status: "failed",
        });
        const states = rows.map((row) => inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number });
        expect(states.map((record) => record.status)).toEqual(["failed", "failed"]);
        expect(states.map((record) => record.attemptCount)).toEqual([7, 0]);
        expect(deadLetters()).toBe(0);
      }
      expect(fake.refreshes).toBe(1);
      letBackoffPass();
      expect(await pushTraceExportBatch({ bridge: scriptedBridge(script), limit: 25 })).toMatchObject({
        status: "uploaded",
        acked: 2,
      });
      expect(fake.refreshes).toBe(1);
      expect(deadLetters()).toBe(0);
    });
  }

  it("says it waits for a new login in a pull too, and a plain slow upload says nothing of the kind", async () => {
    fake.expireUploads = true;
    fake.refreshDelayMs = 500;
    const pull = await bridge().pull({ domain: "crm" });
    expect(pull).toMatchObject({ status: "failed", awaitingLogin: true, nextStep: LOGIN_WAIT_NEXT_STEP });
    const held = await bridge().pull({ domain: "crm" });
    expect(held).toMatchObject({ status: "failed", awaitingLogin: true });
    expect(fake.refreshes).toBe(1);
  });

  it("does not call a slow upload a wait for a login", async () => {
    enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "slow",
      idempotencyKey: "slow-1",
      payload: { entity: "slow" },
    });
    fake.delayMs = 400;
    const result = await bridge().push();
    expect(result).toMatchObject({ status: "failed", errorCode: "CONSOLE_REQUEST_TIMEOUT" });
    expect(result.awaitingLogin).toBeUndefined();
    expect(result.nextStep).toBeUndefined();
  });

  it("keeps the whole lease waiting when the login wall is met in the middle: the first is acked, the rest spend nothing", async () => {
    const base = Date.now() - 60_000;
    const rows = Array.from(
      { length: 5 },
      (_, index) =>
        enqueueSyncEvent({
          now: base + index,
          domain: "runtime_trace",
          eventType: "runtime.trace.export",
          entityType: "trace_batch",
          entityId: `batch-m${index}`,
          idempotencyKey: `batch-m${index}`,
          payload: { eventId: `trace-m${index}`, events: [{ n: index }] },
        })!,
    );
    // The first upload is accepted, the second meets an expired access and the renewal does not finish.
    getDb().prepare("UPDATE sync_outbox SET attempt_count = 6 WHERE id = ?").run(rows[4]!.id);
    fake.expireUploads = true;
    fake.refuseFrom = 2;
    fake.refreshDelayMs = 500;

    const result = await pushTraceExportBatch({ bridge: bridge(), limit: 25 });

    expect(result).toMatchObject({ status: "failed", attempted: 2, acked: 1, failed: 4, awaitingLogin: true });
    const states = rows.map((row) => inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number });
    expect(states[0]!.status).toBe("acked");
    expect(states.slice(1).map((record) => record.status)).toEqual(["failed", "failed", "failed", "failed"]);
    // The attempt every lease took is given back (0, 0, 0) and the one at six stays six, not seven.
    expect(states.slice(1).map((record) => record.attemptCount)).toEqual([0, 0, 0, 6]);

    savedLogin = { access: "access-b", refresh: "refresh-b" };
    letBackoffPass();
    const rest = await pushTraceExportBatch({ bridge: bridge(), limit: 25 });
    expect(rest).toMatchObject({ status: "uploaded", acked: 4, failed: 0 });
    expect(fake.stored.size).toBe(5);
  });

  it("B7: a failure of a lease that ran out touches neither a row another sender acked nor one it holds", () => {
    const rows = ["l1", "l2", "l3"].map(
      (entity, index) =>
        enqueueSyncEvent({
          now: Date.now() - 60_000 + index,
          domain: "runtime_trace",
          eventType: "runtime.trace.export",
          entityType: "trace_batch",
          entityId: `batch-${entity}`,
          idempotencyKey: `batch-${entity}`,
          payload: { eventId: `trace-${entity}`, events: [{ n: 1 }] },
        })!,
    );
    // Sender 1 takes the three; its reservation runs out; sender 2 takes them again and acks the second.
    const first = listPendingOutboxBatch({ domain: "runtime_trace", limit: 3 });
    expect(first.items).toHaveLength(3);
    getDb().prepare("UPDATE sync_outbox SET leased_until = 1 WHERE status = 'leased'").run();
    const second = listPendingOutboxBatch({ domain: "runtime_trace", limit: 3 });
    expect(second.items).toHaveLength(3);
    markOutboxAcked([rows[1]!.id]);

    // Sender 1 wakes up and fails what it had (the second and the third) under its own, old lease.
    const changed = markOutboxFailed({
      ids: [rows[1]!.id, rows[2]!.id],
      errorCode: "CONSOLE_REQUEST_TIMEOUT",
      retryable: true,
      awaitingLogin: true,
      leaseId: first.leaseId,
    });

    expect(changed).toBe(0);
    const states = rows.map((row) => inspectSyncRecord(row.id)!.record as { status: string; attemptCount: number });
    // The acked one stays acked; the third is still sender 2's reservation, attempts intact (2 leases took it).
    expect(states.map((record) => record.status)).toEqual(["leased", "acked", "leased"]);
    expect(states[2]!.attemptCount).toBe(2);
    // Under its own lease the same call still works.
    expect(
      markOutboxFailed({
        ids: [rows[2]!.id],
        errorCode: "CONSOLE_REQUEST_TIMEOUT",
        retryable: true,
        awaitingLogin: true,
        leaseId: second.leaseId,
      }),
    ).toBe(1);
    expect((inspectSyncRecord(rows[2]!.id)!.record as { status: string }).status).toBe("failed");
  });

  it("holds a renewal only for the refresh token that did not finish, and not for the next login", () => {
    recordUncertainRefresh("refresh-a", Date.now());
    expect(isRefreshUncertain("refresh-a")).toBe(true);
    expect(isRefreshUncertain("refresh-b")).toBe(false);
  });
});
