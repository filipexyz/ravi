import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { serve } from "bun";
import { ConsoleApiClient } from "../cloud-auth/client.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { pushTraceExportBatch } from "../session-trace/cloud-trace-export.js";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { ConsoleSyncBridge } from "./console-bridge.js";
import { isRefreshUncertain, recordUncertainRefresh } from "../cloud-auth/refresh-uncertain.js";
import { enqueueSyncEvent, inspectSyncRecord } from "./db.js";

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
      if (
        fake.expireUploads &&
        staleToken &&
        (path === "/api/cli/sync/events" || path === "/api/cli/runtime-traces/events")
      ) {
        fake.requests.push({ path, ids: [] });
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
    user: null,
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

    // One command, both queues, in the order of `ravi sync push --traces`: traces first, then the sync batch.
    const traces = await pushTraceExportBatch({ bridge: bridge(), limit: 1 });
    const sync = await bridge().push();

    expect(traces).toMatchObject({ status: "failed" });
    expect(sync).toMatchObject({ status: "failed", failed: 1 });
    // The renewal went out once. The second queue found the first one unfinished and did not send it again.
    expect(fake.refreshes).toBe(1);
    expect(isRefreshUncertain("refresh")).toBe(true);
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

  it("holds a renewal only for the refresh token that did not finish, and not for the next login", () => {
    recordUncertainRefresh("refresh-a", Date.now());
    expect(isRefreshUncertain("refresh-a")).toBe(true);
    expect(isRefreshUncertain("refresh-b")).toBe(false);
  });
});
