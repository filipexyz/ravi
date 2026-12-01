import { describe, expect, it } from "bun:test";

const { formatCreateThreadReceipt } = await import("./sessions.js");

const base = {
  requestId: "slack-thread:abc",
  title: "Fix the thing",
  idempotencyKey: "key-1",
  publishPending: false,
};

describe("create-thread text receipt", () => {
  it("names the request id, the state and how to follow the thread", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: false }, "queued");
    expect(text).toContain("Receipt: queued");
    expect(text).toContain("slack-thread:abc");
    expect(text).toContain('"Fix the thing"');
    expect(text).toContain("status queued");
    expect(text).toContain("key key-1");
    expect(text).toContain('ravi sessions thread-send slack-thread:abc "<instructions>"');
    expect(text).toContain("safe");
  });

  it("says duplicate, and that nothing new was created, when the repeat found the request", () => {
    const text = formatCreateThreadReceipt({ ...base, replayed: true }, "open");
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
