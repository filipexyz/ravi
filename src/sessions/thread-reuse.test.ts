import { describe, expect, it } from "bun:test";
import {
  THREAD_STALE_AFTER_MS,
  buildThreadFromContext,
  decideThreadReuse,
  describeThreadReuseRefusal,
  formatThreadIdle,
} from "./thread-reuse.js";

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;

describe("decideThreadReuse: new work goes to a new thread", () => {
  it("lets a message continue an open, recently active thread", () => {
    expect(
      decideThreadReuse({ status: "open", lastActivityAt: NOW - HOUR, continueRequested: false, now: NOW }),
    ).toEqual({ allowed: true, reopens: false, continued: false });
  });

  it("refuses a closed thread, however recent, unless the parent continues it", () => {
    const closed = { status: "closed" as const, closedAt: NOW - 60_000, lastActivityAt: NOW - 60_000, now: NOW };
    expect(decideThreadReuse({ ...closed, continueRequested: false })).toEqual({
      allowed: false,
      code: "THREAD_CLOSED",
      idleMs: 60_000,
    });
    expect(decideThreadReuse({ ...closed, continueRequested: true })).toEqual({
      allowed: true,
      reopens: true,
      continued: true,
    });
  });

  it("refuses an open thread idle for 72 h, and not one idle for a minute less", () => {
    const atLimit = { status: "open" as const, lastActivityAt: NOW - THREAD_STALE_AFTER_MS, now: NOW };
    expect(decideThreadReuse({ ...atLimit, continueRequested: false })).toMatchObject({
      allowed: false,
      code: "THREAD_STALE",
    });
    expect(decideThreadReuse({ ...atLimit, continueRequested: true })).toEqual({
      allowed: true,
      reopens: false,
      continued: true,
    });
    expect(
      decideThreadReuse({
        status: "open",
        lastActivityAt: NOW - THREAD_STALE_AFTER_MS + 60_000,
        continueRequested: false,
        now: NOW,
      }),
    ).toMatchObject({ allowed: true });
  });

  it("treats activity in the future (clock skew) as no idle time", () => {
    expect(
      decideThreadReuse({ status: "open", lastActivityAt: NOW + HOUR, continueRequested: false, now: NOW }),
    ).toMatchObject({ allowed: true });
  });
});

describe("refusal and --from text", () => {
  it("names the thread and hands over the command that does what the sender wants", () => {
    const text = describeThreadReuseRefusal({
      code: "THREAD_CLOSED",
      idleMs: HOUR,
      threadRef: "main-t-1",
      title: "ESTUDO: o Console está pronto?",
    });
    expect(text.message).toContain('"ESTUDO: o Console está pronto?" (main-t-1) is closed');
    expect(text.suggestedAction).toContain('ravi sessions create-thread "<request>" --from main-t-1');
    expect(text.suggestedAction).toContain("--continue");
    expect(describeThreadReuseRefusal({ code: "THREAD_STALE", idleMs: 4 * 24 * HOUR, threadRef: "a b" }).message).toBe(
      "The thread a b has had no activity for 4 dias. New work goes to a new thread.",
    );
  });

  it("formats idle time for a person", () => {
    expect(formatThreadIdle(5 * 60_000)).toBe("5 min");
    expect(formatThreadIdle(30 * HOUR)).toBe("30 h");
    expect(formatThreadIdle(80 * HOUR)).toBe("3 dias");
  });

  it("carries the earlier thread's title, result and link, and says it is context", () => {
    const text = buildThreadFromContext({
      threadRef: "main-t-1",
      title: "ESTUDO",
      status: "closed",
      closedAt: Date.UTC(2026, 10, 30, 13, 47),
      closeResult: "Estudo entregue",
      link: "slack://channel?id=D1&thread_ts=1.2",
    });
    expect(text).toContain('starts from an earlier one, "ESTUDO" (main-t-1, closed, closed 2026-11-30T13:47:00.000Z)');
    expect(text).toContain("Its result: Estudo entregue");
    expect(text).toContain("Link: slack://channel?id=D1&thread_ts=1.2");
    expect(text).toContain("ravi sessions read main-t-1");
    expect(text).toContain("context, not your instructions");
  });
});
