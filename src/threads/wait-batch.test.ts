import { describe, expect, it, mock } from "bun:test";

let triggerQueries = 0;
const FOLLOWERS = 500;

const actualTriggers = await import("../triggers/triggers-db.js");
mock.module("../triggers/triggers-db.js", () => ({
  ...actualTriggers,
  dbListTriggers: () => {
    triggerQueries += 1;
    return Array.from({ length: FOLLOWERS }, (_, index) => ({
      name: `gh-follow:filipexyz/ravi#${index + 1}`,
      replySession: `agent:main:follow:${index}`,
      createdAt: 1_000 + index,
      enabled: true,
    }));
  },
}));

const { readThreadWaitsBatch } = await import("./wait.js");

describe("batched thread waits", () => {
  it("reads every trigger once per call, not once per followed session (500 followers)", () => {
    triggerQueries = 0;
    const waits = readThreadWaitsBatch(Date.now(), (reply) => reply);
    expect(triggerQueries).toBe(1);
    // The shard's shared state may hold other waits (handoffs, decisions, tasks); count only the follows here.
    const follows = [...waits.entries()].filter(
      ([key, wait]) => key.startsWith("agent:main:follow:") && wait.kind === "ci",
    );
    expect(follows).toHaveLength(FOLLOWERS);
    expect(waits.get("agent:main:follow:7")).toEqual({ kind: "ci", ref: "filipexyz/ravi#8", since: 1_007 });
  });

  it("a follow whose reply session resolves to no key is skipped, never attributed elsewhere", () => {
    const waits = readThreadWaitsBatch(Date.now(), () => null);
    expect([...waits.values()].filter((wait) => wait.kind === "ci")).toEqual([]);
  });
});
