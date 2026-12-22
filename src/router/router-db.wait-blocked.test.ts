import { afterAll, describe, expect, it } from "bun:test";
import { closeRouterDb, getDb } from "./router-db.js";

afterAll(() => {
  closeRouterDb();
});

function columns(table: string): string[] {
  return (getDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name);
}

describe("thread_wait_blocked (the blocked-wait episode of a thread)", () => {
  it("is created, empty, by opening the database, and opening it again keeps what it holds", () => {
    expect(columns("thread_wait_blocked")).toEqual([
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
    // No channel in the core's tables (S0.1 of tasks/attempts): no channel column, and no foreign key into a
    // channel's table. The request id is an opaque key the adapter mints.
    for (const table of ["thread_wait_blocked", "thread_wait_blocked_emissions"]) {
      expect(getDb().prepare(`PRAGMA foreign_key_list(${table})`).all()).toEqual([]);
      expect(columns(table).filter((name) => /slack|channel|platform|chat/i.test(name))).toEqual([]);
    }
    // The emission table carries the same opaque thread key and the addressed parent.
    expect(columns("thread_wait_blocked_emissions")).toEqual([
      "event_id",
      "request_id",
      "parent_session_key",
      "status",
      "created_at",
      "admitted_at",
    ]);
    // A thread with no channel record at all can hold an episode.
    getDb()
      .prepare(
        "INSERT INTO thread_wait_blocked (request_id, turn_id, wait_key, notices, notified_at, updated_at) VALUES ('wb-thread', 't1', 'ci:x#1', 2, 10, 11)",
      )
      .run();
    closeRouterDb();
    expect(getDb().prepare("SELECT notices FROM thread_wait_blocked WHERE request_id = 'wb-thread'").get()).toEqual({
      notices: 2,
    });
  });

  it("refuses a pending reminder number below 1", () => {
    expect(() =>
      getDb().prepare("UPDATE thread_wait_blocked SET pending_notice = 0 WHERE request_id = 'wb-thread'").run(),
    ).toThrow();
  });

  it("refuses a negative count", () => {
    expect(() =>
      getDb().prepare("UPDATE thread_wait_blocked SET notices = -1 WHERE request_id = 'wb-thread'").run(),
    ).toThrow();
  });

  it("refuses an emission status that is not one of the four", () => {
    expect(() =>
      getDb()
        .prepare(
          "INSERT INTO thread_wait_blocked_emissions (event_id, request_id, parent_session_key, status, created_at) VALUES ('e', 'wb-thread', 'p', 'sent', 1)",
        )
        .run(),
    ).toThrow();
  });
});
