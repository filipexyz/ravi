import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

  // Importing Next internals here leaks router state into the screen tests that share the process,
  // so the matcher is read as the anchored regular expression its single group already is.
  test("the proxy matcher skips /favicon.ico and still runs on org pages", () => {
    const source = readFileSync(join(appDir, "..", "proxy.ts"), "utf8");
    const literal = /matcher:\s*(\[[^\]]*\])/.exec(source)?.[1];
    if (literal === undefined) throw new Error("no matcher in src/proxy.ts");
    const matcher = JSON.parse(literal) as string[];
    expect(matcher).toHaveLength(1);
    const pattern = new RegExp(`^${matcher[0]}$`);
    const at = (pathname: string) => pattern.test(pathname);
    expect(at("/favicon.ico")).toBe(false);
    expect(at("/acme")).toBe(true);
    expect(at("/acme/settings")).toBe(true);
    expect(at("/apple-touch-icon.png")).toBe(true);
  });
});
