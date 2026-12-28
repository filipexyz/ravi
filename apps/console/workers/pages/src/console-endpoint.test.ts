import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { ConsoleEndpointOriginError, consoleEndpoint } from "./console-endpoint";

const BASE = "https://console.plataforma.example.test";

describe("consoleEndpoint", () => {
  test("keeps a relative or root-relative path on the Console origin", () => {
    expect(consoleEndpoint("/api/internal/pages/resolve", BASE).toString()).toBe(`${BASE}/api/internal/pages/resolve`);
    expect(consoleEndpoint("api/internal/pages/resolve", `${BASE}/`).toString()).toBe(`${BASE}/api/internal/pages/resolve`);
  });

  test("refuses an absolute URL on another origin", () => {
    expect(() => consoleEndpoint("https://coletor.example.test/x", BASE)).toThrow(ConsoleEndpointOriginError);
  });

  test("refuses a protocol-relative path", () => {
    expect(() => consoleEndpoint("//coletor.example.test/x", BASE)).toThrow(ConsoleEndpointOriginError);
  });

  test("refuses backslash, other scheme, other port and credentials tricks", () => {
    for (const path of [
      "\\\\coletor.example.test\\x",
      "http://console.plataforma.example.test/x",
      "https://console.plataforma.example.test:8443/x",
      "https://user:pass@console.plataforma.example.test/x",
      "javascript:alert(1)",
      "data:text/plain,x",
    ]) {
      expect(() => consoleEndpoint(path, BASE)).toThrow(ConsoleEndpointOriginError);
    }
  });

  test("accepts an absolute URL on the same origin", () => {
    expect(consoleEndpoint(`${BASE}/api/x`, BASE).toString()).toBe(`${BASE}/api/x`);
  });

  test("the copies in the three Workers are byte-identical", () => {
    const read = (worker: string) => readFileSync(new URL(`../../${worker}/src/console-endpoint.ts`, import.meta.url), "utf8");
    expect(read("mail")).toBe(read("pages"));
    expect(read("mcp")).toBe(read("pages"));
  });
});
