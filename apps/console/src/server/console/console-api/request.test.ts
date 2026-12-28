import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import { queryInteger, withIdempotencyHeader } from "./request";

const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
  new NextRequest(`http://localhost/api/console/${path}`, init);

describe("withIdempotencyHeader", () => {
  const withHeader = request("x", { headers: { "idempotency-key": "k1" } });

  test("without the header the body is the same object", () => {
    const body = { a: 1 };
    expect(withIdempotencyHeader(body, request("x"))).toBe(body);
  });

  test("the header becomes idempotencyKey in an object body that has none", () => {
    expect(withIdempotencyHeader({ a: 1 }, withHeader)).toEqual({ a: 1, idempotencyKey: "k1" });
  });

  test("a key already in the body wins, and a body that is not an object is left alone", () => {
    const keyed = { idempotencyKey: "own" };
    expect(withIdempotencyHeader(keyed, withHeader)).toBe(keyed);
    expect(withIdempotencyHeader([1], withHeader)).toEqual([1]);
    expect(withIdempotencyHeader(null, withHeader)).toBeNull();
    expect(withIdempotencyHeader("text", withHeader)).toBe("text");
  });
});

describe("queryInteger", () => {
  test("absent and non-integer values fall back, integers parse", () => {
    expect(queryInteger(request("x"), "n", 7)).toBe(7);
    expect(queryInteger(request("x?n=5"), "n", 7)).toBe(5);
    expect(queryInteger(request("x?n=0"), "n", 7)).toBe(0);
    expect(queryInteger(request("x?n=abc"), "n", 7)).toBe(7);
    expect(queryInteger(request("x?n=1.5"), "n", 7)).toBe(7);
  });

  test("an empty value is 0, as it always was in the root router (moved unchanged)", () => {
    expect(queryInteger(request("x?n="), "n", 7)).toBe(0);
  });
});
