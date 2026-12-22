import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import * as entry from "./index";

/**
 * Why this test exists: workerd refuses to start a Worker whose entry module exports anything but the default handler, classes
 * and functions ("Incorrect type for map entry 'X': the provided value is not of type 'function or ExportedHandler'"). Two
 * exported numbers in `index.ts` once passed every unit test, the typecheck and `wrangler deploy --dry-run`, and would have
 * taken mcp.borda.example.test down at deploy. Constants, types and helpers belong in other modules; `bun run mcp:worker:start-check`
 * starts the entry in workerd for real.
 */
describe("the Worker's entry module", () => {
  it("exports only the default handler, classes and functions", () => {
    const refused = Object.entries(entry)
      .filter(([name, value]) => (name === "default" ? !isExportedHandler(value) : typeof value !== "function"))
      .map(([name, value]) => `${name} (${typeof value})`);
    expect(refused).toEqual([]);
  });

  it("exports as classes the Durable Objects the Worker binds", () => {
    // The public list of bindings ships with the Worker; a full deployment configuration, where one is present,
    // must bind exactly the same classes.
    const classNamesIn = (text: string) => [...text.matchAll(/^class_name = "([A-Za-z0-9_]+)"$/gm)].map((match) => match[1]!);
    const classNames = classNamesIn(readFileSync(join(import.meta.dir, "..", "durable-objects.toml"), "utf8"));
    expect(classNames).toEqual(["BridgeRateLimitDO", "ClientRateLimitDO"]);
    const deployment = join(import.meta.dir, "..", "..", "..", "wrangler.mcp.toml");
    if (existsSync(deployment)) expect(classNamesIn(readFileSync(deployment, "utf8"))).toEqual(classNames);
    for (const name of classNames) {
      const value = (entry as Record<string, unknown>)[name];
      expect(typeof value).toBe("function");
      expect(Function.prototype.toString.call(value).startsWith("class ")).toBe(true);
    }
  });
});

/** An `ExportedHandler`: an object whose handlers (`fetch`, `scheduled`, …) are functions, with at least `fetch`. */
function isExportedHandler(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const handlers = Object.values(value as Record<string, unknown>);
  return typeof (value as { fetch?: unknown }).fetch === "function" && handlers.every((handler) => typeof handler === "function");
}
