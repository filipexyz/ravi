import { describe, expect, test } from "bun:test";

import { trimRuns, trimTrailingRuns } from "./trim-runs";

describe("trimRuns", () => {
  test("removes runs on both edges and keeps inner runs", () => {
    expect(trimRuns("--a--b--", "-")).toBe("a--b");
    expect(trimRuns("----", "-")).toBe("");
    expect(trimRuns("", "-")).toBe("");
    expect(trimRuns("abc", "-")).toBe("abc");
  });

  test("matches the regex it replaces", () => {
    for (const input of ["-x-", "x", "---x", "x---", "-", "a-b", "--a-b--"]) {
      expect(trimRuns(input, "-")).toBe(input.replace(/^-+|-+$/g, ""));
    }
  });

  test("stays linear on a long inner run", () => {
    const input = `a${"-".repeat(200_000)}b`;
    const started = performance.now();
    expect(trimRuns(input, "-")).toBe(input);
    expect(performance.now() - started).toBeLessThan(250);
  });
});

describe("trimTrailingRuns", () => {
  test("removes only the trailing run", () => {
    expect(trimTrailingRuns("/a//b//", "/")).toBe("/a//b");
    expect(trimTrailingRuns("///", "/")).toBe("");
    for (const input of ["/", "a/", "a//b", "//a//", ""]) {
      expect(trimTrailingRuns(input, "/")).toBe(input.replace(/\/+$/, ""));
    }
  });

  test("stays linear on a long inner run", () => {
    const input = `${"/".repeat(200_000)}a`;
    const started = performance.now();
    expect(trimTrailingRuns(input, "/")).toBe(input);
    expect(performance.now() - started).toBeLessThan(250);
  });
});
