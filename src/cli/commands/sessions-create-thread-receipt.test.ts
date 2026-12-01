import { describe, expect, it } from "bun:test";

const { formatCreateThreadReceipt } = await import("./sessions.js");

const base = {
  requestId: "slack-thread:abc",
  title: "Fix the thing",
  publishPending: false,
};

describe("create-thread text receipt", () => {
  it("names the request id, the state and how to follow the thread", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: false }, "queued", "fix-origin");
    expect(text).toContain("Receipt: queued");
    expect(text).toContain("slack-thread:abc");
    expect(text).toContain('"Fix the thing"');
    expect(text).toContain("status queued");
    expect(text).toContain('ravi sessions thread-send slack-thread:abc "<instructions>"');
  });

  it("promises a safe repeat only with the key the caller passed, and prints that key", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: false }, "queued", "fix-origin");
    expect(text).toContain("--idempotency-key fix-origin");
    expect(text).toContain("returns this request instead of creating another thread");
    expect(text).not.toContain("2 minutes");
  });

  it("without a key, states the repeat window and the states it covers instead of promising safety", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: false }, "queued");
    expect(text).toContain("No --idempotency-key was passed");
    expect(text).toContain("within 2 minutes");
    expect(text).toContain("queued, root_delivered, starting or open");
    expect(text).toContain("pass --idempotency-key <key>");
    expect(text).not.toContain("is safe");
  });

  it("treats a blank key as no key", () => {
    expect(formatCreateThreadReceipt({ ...base, replayed: false }, "queued", "   ")).toContain(
      "No --idempotency-key was passed",
    );
  });

  it("never prints an outbox key: a payload key is not part of the receipt", () => {
    const text = formatCreateThreadReceipt(
      {
        ...base,
        replayed: false,
        idempotencyKey: "slack-thread:abc:slack:acct:chat:thread.create:thread.create",
      } as never,
      "queued",
    );
    expect(text).not.toContain("thread.create:thread.create");
    expect(text).not.toContain("key slack-thread");
  });

  it("says duplicate, and that nothing new was created, when the repeat found the request", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: true }, "open", "fix-origin");
    expect(text).toContain("Receipt: duplicate");
    expect(text).toContain("Nothing new was created");
    expect(text).toContain("status open");
  });

  it("tells a pending publish apart from a published one", () => {
    expect(formatCreateThreadReceipt({ ...base, publishPending: true }, "queued")).toContain("still being published");
    expect(formatCreateThreadReceipt({ ...base, publishPending: false }, "queued")).not.toContain(
      "still being published",
    );
  });

  it("does not print empty quotes when the request has no title", () => {
    const text = formatCreateThreadReceipt({ ...base, title: null }, "queued");
    expect(text).toContain("Receipt: queued.");
    expect(text).not.toContain('""');
  });
});
