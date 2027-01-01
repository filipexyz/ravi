import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getMiddlewareMatchers } from "next/dist/build/analysis/get-page-static-info";
import { getMiddlewareRouteMatcher } from "next/dist/shared/lib/router/utils/middleware-route-matcher";
import * as route from "./route";

const appDir = join(import.meta.dir, "..");

describe("/favicon.ico", () => {
  test("answers 204, empty and cacheable", async () => {
    const response = route.GET();
    expect(response.status).toBe(204);
    expect(response.body).toBeNull();
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400, immutable");
  });

  // Prerendering (force-static) stores the 204 as an empty byte body, and Next serves it back with
  // new Response(bytes, { status: 204 }), which Node's Response rejects. Keep the route dynamic.
  test("is not prerendered", () => {
    expect("dynamic" in route).toBe(false);
    expect("revalidate" in route).toBe(false);
  });

  test("the handler imports nothing, so it never reaches the AuthKit session", () => {
    const code = readFileSync(join(import.meta.dir, "route.ts"), "utf8").replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bimport\b|require\(/);
    expect(code).not.toMatch(/withAuth|getSession/);
  });

  test("the route sits at the app root, so it serves exactly /favicon.ico", () => {
    expect(existsSync(join(appDir, "favicon.ico", "route.ts"))).toBe(true);
  });

  test("the proxy, as Next compiles its matcher, skips /favicon.ico and still runs on org pages", () => {
    const source = readFileSync(join(appDir, "..", "proxy.ts"), "utf8");
    const found = /matcher:\s*(\[[^\]]*\])/.exec(source);
    if (!found) throw new Error("no matcher in src/proxy.ts");
    const matcher = JSON.parse(found[1]) as string[];
    const runsProxy = getMiddlewareRouteMatcher(getMiddlewareMatchers(matcher, {} as never));
    const at = (pathname: string) => runsProxy(pathname, {} as never, {} as never);
    expect(at("/favicon.ico")).toBe(false);
    expect(at("/acme")).toBe(true);
    expect(at("/acme/settings")).toBe(true);
    expect(at("/apple-touch-icon.png")).toBe(true);
  });
});
