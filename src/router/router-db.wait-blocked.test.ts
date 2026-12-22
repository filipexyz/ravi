import { afterAll, describe, expect, it } from "bun:test";
import { registerInboundSlackThread } from "../channels/slack/thread-lifecycle-store.js";
import { closeRouterDb, getDb } from "./router-db.js";
import { getOrCreateSession } from "./sessions.js";

afterAll(() => {
  closeRouterDb();
});

function columns(): string[] {
  return (getDb().prepare("PRAGMA table_info(slack_thread_wait_blocked)").all() as Array<{ name: string }>).map(
    (column) => column.name,
  );
}

describe("slack_thread_wait_blocked (the blocked-wait episode of a thread)", () => {
  it("is created, empty, by opening the database, and opening it again keeps what it holds", () => {
    expect(columns()).toEqual([
      "request_id",
      "turn_id",
      "wait_key",
      "notices",
      "notified_at",
      "episode_at",
      "pending_notice",
      "pending_at",
      "updated_at",
    ]);
    const db = getDb();
    getOrCreateSession("wb-parent", "main", "/tmp/ravi", { name: "wb-parent" });
    getOrCreateSession("wb-parent:thread:1.1", "main", "/tmp/ravi", { name: "wb-child" });
    registerInboundSlackThread({
      requestId: "wb-thread",
      parentSessionKey: "wb-parent",
      parentSessionName: "wb-parent",
      childSessionKey: "wb-parent:thread:1.1",
      childSessionName: "wb-child",
      accountId: "test-slack",
      instanceId: "test-slack",
      platformChatId: "C_TEST",
      threadCanonicalChatId: "chat-wb",
      providerThreadId: "1.1",
      seenAt: 1,
    });
    db.prepare(
      "INSERT INTO slack_thread_wait_blocked (request_id, turn_id, wait_key, notices, notified_at, updated_at) VALUES ('wb-thread', 't1', 'ci:x#1', 2, 10, 11)",
    ).run();
    closeRouterDb();
    expect(
      getDb().prepare("SELECT notices FROM slack_thread_wait_blocked WHERE request_id = 'wb-thread'").get(),
    ).toEqual({
      notices: 2,
    });
  });

  it("refuses a pending reminder number below 1", () => {
    expect(() =>
      getDb().prepare("UPDATE slack_thread_wait_blocked SET pending_notice = 0 WHERE request_id = 'wb-thread'").run(),
    ).toThrow();
  });

  it("refuses a negative count", () => {
    const db = getDb();
    expect(() =>
      db.prepare("UPDATE slack_thread_wait_blocked SET notices = -1 WHERE request_id = 'wb-thread'").run(),
    ).toThrow();
  });
});
