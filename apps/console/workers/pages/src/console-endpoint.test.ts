import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";

import { ConsoleEndpointOriginError, consoleEndpoint } from "./console-endpoint";

const BASE = "https://console.plataforma.example.test";

// The contract: a credential only goes to the origin of the configured base. The origin is judged after the URL is resolved
// (WHATWG), and a result carrying userinfo is refused too. The spelling of a path that stays on the origin is not judged.
describe("consoleEndpoint", () => {
  test("keeps a relative or root-relative path on the Console origin", () => {
    expect(consoleEndpoint("/api/internal/pages/resolve", BASE).toString()).toBe(`${BASE}/api/internal/pages/resolve`);
    expect(consoleEndpoint("api/internal/pages/resolve", `${BASE}/`).toString()).toBe(`${BASE}/api/internal/pages/resolve`);
  });

  const leavesTheOrigin: Record<string, string> = {
    "protocol-relative host": "//coletor.example.test/x",
    "backslash host": "\\\\coletor.example.test\\x",
    "slash then backslash host": "/\\coletor.example.test/x",
    "tab hidden inside a protocol-relative path": "/\t/coletor.example.test/x",
    "absolute URL on another host": "https://coletor.example.test/x",
    "another host reached through userinfo": "https://console.plataforma.example.test@coletor.example.test/x",
    "another port": "https://console.plataforma.example.test:8443/x",
    "another scheme": "http://console.plataforma.example.test/x",
    "javascript scheme": "javascript:alert(1)",
    "data scheme": "data:text/plain,x",
  };
  for (const [label, path] of Object.entries(leavesTheOrigin)) {
    test(`refuses ${label}`, () => {
      expect(() => consoleEndpoint(path, BASE)).toThrow(ConsoleEndpointOriginError);
    });
  }

  test("refuses userinfo on the Console origin: user alone", () => {
    expect(() => consoleEndpoint("https://user@console.plataforma.example.test/x", BASE)).toThrow(ConsoleEndpointOriginError);
  });

  test("refuses userinfo on the Console origin: user and password", () => {
    expect(() => consoleEndpoint("https://user:pw@console.plataforma.example.test/x", BASE)).toThrow(ConsoleEndpointOriginError);
  });

  test("refuses a base that carries userinfo", () => {
    expect(() => consoleEndpoint("/x", "https://user:pw@console.plataforma.example.test")).toThrow(ConsoleEndpointOriginError);
  });

  test("accepts an absolute URL on the same origin", () => {
    expect(consoleEndpoint(`${BASE}/api/x`, BASE).toString()).toBe(`${BASE}/api/x`);
  });

  test("accepts an unusual path that stays on the same origin", () => {
    expect(consoleEndpoint("/a/../b//c%2Fd?x=1#f", BASE).toString()).toBe(`${BASE}/b//c%2Fd?x=1#f`);
    expect(consoleEndpoint("//console.plataforma.example.test/x", BASE).toString()).toBe(`${BASE}/x`);
  });

  test("the copies in the three Workers are byte-identical", () => {
    const read = (worker: string) => readFileSync(new URL(`../../${worker}/src/console-endpoint.ts`, import.meta.url), "utf8");
    expect(read("mail")).toBe(read("pages"));
    expect(read("mcp")).toBe(read("pages"));
  });
});

// Structural guard: the Console base URL variables only reach a request through consoleEndpoint, and no `new URL(` takes a
// `*_PATH` variable. A line outside this list that mentions a base variable without calling consoleEndpoint fails, so a new
// call site cannot go back to `new URL(path, base)` or to concatenation unnoticed.
describe("Console base URL usage in the Workers", () => {
  const allowed: RegExp[] = [
    /^RAVI_CONSOLE_(API_URL|BASE_URL): string;$/, // env declarations
    /Pick<ChatRoomEnv, "RAVI_CONSOLE_API_URL"/, // type of pagesAuthStartUrl
    /^const consoleApiUrl = isValidConsoleApiUrl\(env\.RAVI_CONSOLE_API_URL\);$/, // mail config check
    /^if \(!env\.RAVI_CONSOLE_API_URL\) \{$/,
    /^if \(consoleApiUrl && env\.RAVI_CONSOLE_API_URL\) \{$/,
    /^issues\.push\(\{ field: "RAVI_CONSOLE_API_URL", code: "(missing|invalid)" \}\);$/,
    // Browser redirect to the Console sign-in page: it carries no token and no signature.
    /^const consoleUrl = new URL\(`\$\{input\.env\.RAVI_CONSOLE_BASE_URL\.replace\(\/\\\/\$\/, ""\)\}\/mcp\/authorize`\);$/,
    // Test fixtures.
    /^RAVI_CONSOLE_BASE_URL: "https:\/\/console\.plataforma\.example\.test",$/,
    // MCP: the prefix of the base, read to keep it in front of the route path before consoleEndpoint resolves it.
    /^const prefix = new URL\(ctx\.env\.RAVI_CONSOLE_BASE_URL\)\.pathname\.replace\(\/\\\/\+\$\/, ""\);$/,
  ];

  const sources = ["pages", "mail", "mcp"].flatMap((worker) =>
    readdirSync(new URL(`../../${worker}/src/`, import.meta.url))
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && file !== "console-endpoint.ts")
      .map((file) => ({
        name: `${worker}/src/${file}`,
        text: readFileSync(new URL(`../../${worker}/src/${file}`, import.meta.url), "utf8"),
      })),
  );

  test("every mention of a Console base variable is a call to consoleEndpoint or an allowed line", () => {
    const offenders: string[] = [];
    for (const { name, text } of sources) {
      text.split("\n").forEach((line, index) => {
        if (!/RAVI_CONSOLE_(API_URL|BASE_URL)/.test(line)) return;
        if (line.includes("consoleEndpoint(")) return;
        if (allowed.some((pattern) => pattern.test(line.trim()))) return;
        offenders.push(`${name}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("no `new URL(` takes a *_PATH variable", () => {
    const offenders: string[] = [];
    for (const { name, text } of sources) {
      text.split("\n").forEach((line, index) => {
        if (/new URL\([^)]*_PATH/.test(line)) offenders.push(`${name}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  test("the scan reads the Workers it guards", () => {
    expect(sources.some((source) => source.name === "pages/src/index.ts")).toBe(true);
    expect(sources.some((source) => source.name === "mail/src/index.ts")).toBe(true);
    expect(sources.some((source) => source.name === "mcp/src/console-mode.ts")).toBe(true);
  });
});
