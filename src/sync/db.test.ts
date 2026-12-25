import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  applyInboxBatch,
  enqueueRemoteEvent,
  enqueueSyncEvent,
  getSyncCursor,
  getSyncStatusSummary,
  inspectSyncRecord,
  listPendingOutboxBatch,
  markOutboxAcked,
  markOutboxDelivered,
  markOutboxFailed,
  retryOutbox,
  setSyncCursor,
} from "./db.js";

let stateDir: string;

beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-sync-db-test-");
});

afterEach(async () => {
  await cleanupIsolatedRaviState(stateDir);
});

describe("sync db", () => {
  it("lazy-inits sync tables", () => {
    const rows = getDb()
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('sync_outbox','sync_inbox','sync_cursors','sync_dead_letters') ORDER BY name",
      )
      .all() as Array<{ name: string }>;
    expect(rows.map((row) => row.name)).toEqual(["sync_cursors", "sync_dead_letters", "sync_inbox", "sync_outbox"]);
  });

  it("enqueues outbox events idempotently", () => {
    const first = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.activity.logged",
      entityType: "activity",
      entityId: "act_1",
      idempotencyKey: "crm:act_1:1",
      payload: { note: "hello", accessToken: "secret-token" },
    });
    const second = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.activity.logged",
      entityType: "activity",
      entityId: "act_1",
      idempotencyKey: "crm:act_1:1",
      payload: { note: "ignored" },
    });

    expect(first?.id).toBe(second?.id);
    expect((first?.payload as Record<string, unknown> | undefined)?.accessToken).toBe("[REDACTED]");
    expect(getSyncStatusSummary().outbox.pending).toBe(1);
  });

  it("leases pending outbox batches by count and bytes", () => {
    for (let i = 0; i < 3; i++) {
      enqueueSyncEvent({
        domain: "crm",
        eventType: "crm.test",
        entityType: "item",
        entityId: `item_${i}`,
        idempotencyKey: `item:${i}`,
        payload: { text: "x".repeat(50) },
      });
    }

    const batch = listPendingOutboxBatch({ limit: 2, maxBytes: 4096, now: 1000 });
    expect(batch.items).toHaveLength(2);
    expect(batch.items.every((item) => item.status === "leased")).toBe(true);
    expect(getSyncStatusSummary().outbox.leased).toBe(2);
    expect(getSyncStatusSummary().outbox.pending).toBe(1);
  });

  it("tracks sent, acked, failed, dead, and retry states", () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "item_1",
      idempotencyKey: "item:1",
      payload: {},
    })!;
    markOutboxFailed({ ids: [event.id], errorCode: "server unavailable", now: 1000 });
    expect(inspectSyncRecord(event.id)?.record.status).toBe("failed");
    retryOutbox({ ids: [event.id], now: 2000 });
    expect(inspectSyncRecord(event.id)?.record.status).toBe("pending");
    markOutboxAcked([event.id], 3000);
    expect(inspectSyncRecord(event.id)?.record.status).toBe("acked");
  });

  it("5012292984: a row the Console accepted goes from leased to acked in one write, with both timestamps (never stranded as sent)", () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "item_delivered",
      idempotencyKey: "item:delivered",
      payload: {},
    })!;
    const batch = listPendingOutboxBatch({ limit: 1, maxBytes: 4096, now: 1000 });
    expect(batch.items.map((item) => item.id)).toEqual([event.id]);
    expect(markOutboxDelivered([event.id], 4000)).toBe(1);
    const record = inspectSyncRecord(event.id)?.record as
      | { status: string; sentAt: number | null; ackedAt: number | null }
      | undefined;
    expect(record?.status).toBe("acked");
    expect(record?.sentAt).toBe(4000);
    expect(record?.ackedAt).toBe(4000);
    expect(getSyncStatusSummary().outbox.leased).toBe(0);
    expect(markOutboxDelivered([], 4000)).toBe(0);
  });

  it("5012292984 (atomicity): accepting a row is ONE write of the row, never a sent write followed by an acked one", () => {
    const event = enqueueSyncEvent({
      domain: "crm",
      eventType: "crm.test",
      entityType: "item",
      entityId: "item_one_write",
      idempotencyKey: "item:one-write",
      payload: {},
    })!;
    listPendingOutboxBatch({ limit: 1, maxBytes: 4096, now: 1000 });
    const db = getDb();
    db.exec("CREATE TABLE IF NOT EXISTS zz_outbox_write_log (id TEXT, status TEXT)");
    db.exec("DELETE FROM zz_outbox_write_log");
    db.exec(`CREATE TRIGGER IF NOT EXISTS zz_outbox_write_trigger AFTER UPDATE ON sync_outbox
      BEGIN INSERT INTO zz_outbox_write_log VALUES (NEW.id, NEW.status); END`);
    try {
      markOutboxDelivered([event.id], 4000);
      const writes = db.prepare("SELECT status FROM zz_outbox_write_log WHERE id = ?").all(event.id);
      // The old sequence (sent, then acked) wrote the row twice and could stop between the two.
      expect(writes).toEqual([{ status: "acked" }]);
    } finally {
      db.exec("DROP TRIGGER IF EXISTS zz_outbox_write_trigger");
      db.exec("DROP TABLE IF EXISTS zz_outbox_write_log");
    }
  });

  it("enqueues and applies inbox events idempotently", async () => {
    const first = enqueueRemoteEvent({
      remoteSequence: 1,
      remoteEventId: "remote_1",
      domain: "crm",
      eventType: "crm.remote",
      entityType: "activity",
      entityId: "act_remote",
      payload: { note: "hello" },
    });
    const second = enqueueRemoteEvent({
      remoteSequence: 1,
      remoteEventId: "remote_1",
      domain: "crm",
      eventType: "crm.remote",
      entityType: "activity",
      entityId: "act_remote",
      payload: { note: "ignored" },
    });
    expect(first.id).toBe(second.id);

    const applied = await applyInboxBatch({
      handlers: {
        crm: () => "applied",
      },
    });
    expect(applied.applied).toBe(1);
    expect(getSyncStatusSummary().inbox.applied).toBe(1);
  });

  it("treats duplicate remote sequence as idempotent even when event id differs", () => {
    const first = enqueueRemoteEvent({
      remoteSequence: 7,
      remoteEventId: "remote_7_a",
      domain: "crm",
      eventType: "crm.remote",
      entityType: "activity",
      entityId: "act_remote",
      payload: { note: "hello" },
    });
    const second = enqueueRemoteEvent({
      remoteSequence: 7,
      remoteEventId: "remote_7_b",
      domain: "crm",
      eventType: "crm.remote",
      entityType: "activity",
      entityId: "act_remote",
      payload: { note: "ignored" },
    });

    expect(second.id).toBe(first.id);
    expect(getSyncStatusSummary().inbox.pending).toBe(1);
  });

  it("stores cursors by domain/key", () => {
    setSyncCursor("crm", "default", "42", { source: "test" }, 123);
    expect(getSyncCursor("crm", "default")).toMatchObject({
      domain: "crm",
      cursorKey: "default",
      cursorValue: "42",
      updatedAt: 123,
      meta: { source: "test" },
    });
  });
});
