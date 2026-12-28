import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import type { ConsoleFeatureKey } from "@/features/console/types";
import type { ConsoleWorkspace } from "@/server/console/workspace";

import { runConsoleApiRead, runConsoleApiWrite, type AssertConsoleFeature } from "./dispatch";
import type { ConsoleApiGetRoute, ConsoleApiPostRoute, ConsoleApiRead, ConsoleApiWrite } from "./types";

const workspace = { organization: { id: "org" } } as unknown as ConsoleWorkspace;
const request = new NextRequest("http://localhost/api/console/x");

function recorder() {
  const events: string[] = [];
  const assertFeature: AssertConsoleFeature = async (given, feature) => {
    expect(given).toBe(workspace);
    events.push(`assert:${feature}`);
  };
  return { events, assertFeature };
}

const readInput = (segments: string[]): ConsoleApiRead => ({ request, segments, workspace });
const writeInput = (segments: string[]): ConsoleApiWrite => ({ request, segments, workspace, requestId: "req-1", body: { a: 1 } });

describe("runConsoleApiRead", () => {
  test("asserts the route's feature once, then runs the handler with the input, and gives its payload back", async () => {
    const { events, assertFeature } = recorder();
    const input = readInput(["projects", "p", "managed-runtime", "instances"]);
    const route: ConsoleApiGetRoute = {
      method: "GET",
      feature: "console.managed_runtime",
      match: () => true,
      handle: async (given) => {
        events.push("handle");
        expect(given).toBe(input);
        return { instances: [] };
      },
    };
    expect(await runConsoleApiRead(route, input, assertFeature)).toEqual({ instances: [] });
    expect(events).toEqual(["assert:console.managed_runtime", "handle"]);
  });

  test("the feature is the route's whatever the path says: a path the core maps to no feature is still gated, and one it maps to another is not asserted twice", async () => {
    const { events, assertFeature } = recorder();
    const route: ConsoleApiGetRoute = { method: "GET", feature: "console.managed_runtime", match: () => true, handle: async () => "ok" };
    // `consoleFeatureForSegments` knows no feature for organizations/*: the route's own gate is what stops it when the feature is off.
    await runConsoleApiRead(route, readInput(["organizations", "org", "control", "installations"]), assertFeature);
    // and for a path it maps to console.pages, only the route's feature is asserted.
    await runConsoleApiRead(route, readInput(["projects", "p", "pages"]), assertFeature);
    expect(events).toEqual(["assert:console.managed_runtime", "assert:console.managed_runtime"]);
  });

  test("a feature that is off stops the request before the handler, with the error the assertion threw", async () => {
    let ran = false;
    const route: ConsoleApiGetRoute = {
      method: "GET",
      feature: "console.managed_runtime",
      match: () => true,
      handle: async () => ((ran = true), "never"),
    };
    const off = new Error("feature_unavailable");
    const assertFeature: AssertConsoleFeature = async () => {
      throw off;
    };
    await expect(runConsoleApiRead(route, readInput(["projects", "p", "managed-runtime"]), assertFeature)).rejects.toBe(off);
    expect(ran).toBe(false);
  });

  test("a null payload is passed through: it is the root's 404", async () => {
    const { assertFeature } = recorder();
    const route: ConsoleApiGetRoute = { method: "GET", feature: "console.managed_runtime", match: () => true, handle: async () => null };
    expect(await runConsoleApiRead(route, readInput(["projects", "p", "managed-runtime"]), assertFeature)).toBeNull();
  });
});

describe("runConsoleApiWrite", () => {
  test("asserts once, then runs the handler with the request id and the body the root read, and gives the status and payload back", async () => {
    const { events, assertFeature } = recorder();
    const input = writeInput(["projects", "p", "managed-runtime", "instances", "i", "operations"]);
    const route: ConsoleApiPostRoute = {
      method: "POST",
      feature: "console.managed_runtime",
      match: () => true,
      handle: async (given) => {
        events.push("handle");
        expect(given).toBe(input);
        expect(given.requestId).toBe("req-1");
        expect(given.body).toEqual({ a: 1 });
        return { status: 202, payload: { accepted: true } };
      },
    };
    expect(await runConsoleApiWrite(route, input, assertFeature)).toEqual({ status: 202, payload: { accepted: true } });
    expect(events).toEqual(["assert:console.managed_runtime", "handle"]);
  });

  test("the feature asserted is the route's, not the one the core maps the path to", async () => {
    const { events, assertFeature } = recorder();
    const feature: ConsoleFeatureKey = "console.github";
    const route: ConsoleApiPostRoute = { method: "POST", feature, match: () => true, handle: async () => ({ status: 201, payload: null }) };
    await runConsoleApiWrite(route, writeInput(["projects", "p", "managed-runtime", "instances"]), assertFeature);
    expect(events).toEqual(["assert:console.github"]);
  });

  test("a feature that is off stops the write before the handler", async () => {
    let ran = false;
    const route: ConsoleApiPostRoute = {
      method: "POST",
      feature: "console.managed_runtime",
      match: () => true,
      handle: async () => ((ran = true), { status: 200, payload: null }),
    };
    const off = new Error("feature_unavailable");
    const assertFeature: AssertConsoleFeature = async () => {
      throw off;
    };
    await expect(runConsoleApiWrite(route, writeInput(["projects", "p", "managed-runtime"]), assertFeature)).rejects.toBe(off);
    expect(ran).toBe(false);
  });
});
