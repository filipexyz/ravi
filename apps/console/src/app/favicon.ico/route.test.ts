import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GET } from "./route";

describe("/favicon.ico", () => {
  test("answers 204, empty and cacheable, without authentication", async () => {
    const response = GET();
    expect(response.status).toBe(204);
    expect(await response.text()).toBe("");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=86400, immutable");
  });

  test("the handler imports nothing, so it never reaches the AuthKit session", () => {
    const source = readFileSync(join(import.meta.dir, "route.ts"), "utf8");
    const code = source.replace(/^\s*\/\/.*$/gm, "");
    expect(code).not.toMatch(/\bimport\b|require\(/);
    expect(code).not.toMatch(/withAuth|getSession/);
  });

  test("the proxy keeps skipping /favicon.ico, which is why this route must stay public", () => {
    const proxy = readFileSync(join(import.meta.dir, "..", "..", "proxy.ts"), "utf8");
    expect(proxy).toContain("favicon.ico");
  });
});
