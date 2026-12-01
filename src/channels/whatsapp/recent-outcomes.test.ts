import { describe, expect, it } from "bun:test";
import { RecentOutcomes } from "./recent-outcomes.js";

describe("RecentOutcomes", () => {
  it("returns what was stored under a key, and nothing for a key it never saw", () => {
    const outcomes = new RecentOutcomes<string>();

    outcomes.set("a", "first");

    expect(outcomes.get("a")).toBe("first");
    expect(outcomes.get("b")).toBeUndefined();
  });

  it("forgets an outcome after the time to live", () => {
    let now = 1_000;
    const outcomes = new RecentOutcomes<string>({ ttlMs: 500, now: () => now });
    outcomes.set("a", "first");

    now = 1_499;
    expect(outcomes.get("a")).toBe("first");
    now = 1_500;
    expect(outcomes.get("a")).toBeUndefined();
    expect(outcomes.size).toBe(0);
  });

  it("keeps only the newest entries when it is full", () => {
    const outcomes = new RecentOutcomes<number>({ maxEntries: 2 });

    outcomes.set("a", 1);
    outcomes.set("b", 2);
    outcomes.set("c", 3);

    expect(outcomes.get("a")).toBeUndefined();
    expect(outcomes.get("b")).toBe(2);
    expect(outcomes.get("c")).toBe(3);
    expect(outcomes.size).toBe(2);
  });

  it("moves a key to the newest position when it is stored again", () => {
    const outcomes = new RecentOutcomes<number>({ maxEntries: 2 });

    outcomes.set("a", 1);
    outcomes.set("b", 2);
    outcomes.set("a", 10);
    outcomes.set("c", 3);

    expect(outcomes.get("b")).toBeUndefined();
    expect(outcomes.get("a")).toBe(10);
  });
});
