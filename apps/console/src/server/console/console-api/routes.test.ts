import { describe, expect, test } from "bun:test";

import { findConsoleApiRoute } from "./routes";
import type { ConsoleApiGetRoute, ConsoleApiPostRoute, ConsoleApiRoute } from "./types";

const get = (name: string, match: (segments: string[]) => boolean): ConsoleApiGetRoute => ({
  method: "GET",
  feature: "console.managed_runtime",
  match,
  handle: async () => name,
});
const post = (name: string, match: (segments: string[]) => boolean): ConsoleApiPostRoute => ({
  method: "POST",
  feature: "console.managed_runtime",
  match,
  handle: async () => ({ status: 200, payload: name }),
});

describe("findConsoleApiRoute", () => {
  test("with no contribution no request is a route's: the root answers everything", () => {
    expect(findConsoleApiRoute("GET", ["projects", "p", "managed-runtime", "instances"], [])).toBeNull();
    expect(findConsoleApiRoute("POST", [], [[]])).toBeNull();
  });

  test("the method has to be the route's, and the match gets the segments as they are", () => {
    const seen: string[][] = [];
    const reader = get("read", (segments) => (seen.push(segments), true));
    const contributions: ConsoleApiRoute[][] = [[reader]];
    expect(findConsoleApiRoute("POST", ["a"], contributions)).toBeNull();
    expect(seen).toEqual([]);
    expect(findConsoleApiRoute("GET", ["a", "b"], contributions)).toBe(reader);
    expect(seen).toEqual([["a", "b"]]);
  });

  test("the first match wins, across the contributions in their order", () => {
    const first = get("first", (segments) => segments[0] === "x");
    const second = get("second", (segments) => segments[0] === "x" || segments[0] === "y");
    const writer = post("writer", (segments) => segments[0] === "x");
    const contributions: ConsoleApiRoute[][] = [[first], [second, writer]];
    expect(findConsoleApiRoute("GET", ["x"], contributions)).toBe(first);
    expect(findConsoleApiRoute("GET", ["y"], contributions)).toBe(second);
    expect(findConsoleApiRoute("POST", ["x"], contributions)).toBe(writer);
    expect(findConsoleApiRoute("POST", ["y"], contributions)).toBeNull();
    expect(findConsoleApiRoute("GET", ["z"], contributions)).toBeNull();
  });

  test("the route comes back typed by the method that was asked", async () => {
    const reader = get("read", () => true);
    const writer = post("write", () => true);
    const read = findConsoleApiRoute("GET", [], [[reader, writer]]);
    const write = findConsoleApiRoute("POST", [], [[reader, writer]]);
    // `handle` of a GET returns the payload, of a POST the status and the payload: the types differ, and these lines only compile if they do.
    expect(await read?.handle({} as never)).toBe("read");
    expect((await write?.handle({} as never))?.status).toBe(200);
  });
});
