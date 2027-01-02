import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

import {
  HOSTED_CONSOLE_ORIGIN,
  configuredConsoleOrigin,
  configuredConsoleOriginUrl,
  consoleLinkBase,
  consoleOriginOrHosted,
  withDefaultScheme,
} from "./console-origin-config";
import { getOidcConfig, getOidcOrigin } from "./auth/oidc-config";

const HELPER = "src/lib/console-origin-config.ts";

describe("the installation origin is read from the environment when the server runs", () => {
  test("RAVI_CONSOLE_ORIGIN wins, the name the hosted Console and the pilot set still works, blanks are skipped", () => {
    expect(configuredConsoleOrigin({})).toBeUndefined();
    expect(configuredConsoleOrigin({ NEXT_PUBLIC_CONSOLE_URL: " https://old.example.test " })).toBe("https://old.example.test");
    expect(
      configuredConsoleOrigin({ RAVI_CONSOLE_ORIGIN: "https://10.0.0.7", NEXT_PUBLIC_CONSOLE_URL: "https://old.example.test" }),
    ).toBe("https://10.0.0.7");
    expect(
      configuredConsoleOrigin({ RAVI_CONSOLE_ORIGIN: "   ", NEXT_PUBLIC_CONSOLE_URL: "https://old.example.test" }),
    ).toBe("https://old.example.test");
    expect(configuredConsoleOrigin({ RAVI_CONSOLE_ORIGIN: "", NEXT_PUBLIC_CONSOLE_URL: "" })).toBeUndefined();
  });

  test("the value is read at call time, so one process (and one image) follows the environment it is given", () => {
    const first = { RAVI_CONSOLE_ORIGIN: "https://203.0.113.10" };
    const second = { RAVI_CONSOLE_ORIGIN: "https://203.0.113.20:8443" };
    expect(consoleLinkBase(first)).toBe("https://203.0.113.10");
    expect(consoleLinkBase(second)).toBe("https://203.0.113.20:8443");
    const previous = process.env.RAVI_CONSOLE_ORIGIN;
    try {
      process.env.RAVI_CONSOLE_ORIGIN = "https://198.51.100.1";
      expect(consoleLinkBase()).toBe("https://198.51.100.1");
      process.env.RAVI_CONSOLE_ORIGIN = "https://198.51.100.2";
      expect(consoleLinkBase()).toBe("https://198.51.100.2");
    } finally {
      if (previous === undefined) delete process.env.RAVI_CONSOLE_ORIGIN;
      else process.env.RAVI_CONSOLE_ORIGIN = previous;
    }
  });

  test("links drop trailing slashes and keep a path or port the installer chose", () => {
    expect(consoleLinkBase({ RAVI_CONSOLE_ORIGIN: "https://console.example.test///" })).toBe("https://console.example.test");
    expect(consoleLinkBase({ RAVI_CONSOLE_ORIGIN: "https://203.0.113.10:8443/" })).toBe("https://203.0.113.10:8443");
  });

  test("the hosted Console is the fallback of the hosted distribution only", () => {
    expect(consoleLinkBase({})).toBe(HOSTED_CONSOLE_ORIGIN);
    expect(consoleLinkBase({ RAVI_AUTH_MODE: "workos" })).toBe(HOSTED_CONSOLE_ORIGIN);
    expect(consoleOriginOrHosted({})).toBe(HOSTED_CONSOLE_ORIGIN);
    expect(consoleOriginOrHosted({ RAVI_CONSOLE_ORIGIN: "not an origin at all %%" })).toBe(HOSTED_CONSOLE_ORIGIN);
  });

  test("a standalone installation (OIDC) with no origin fails closed and never links to the hosted Console", () => {
    const oidc = { RAVI_AUTH_MODE: "oidc" };
    expect(() => consoleLinkBase(oidc)).toThrow("RAVI_CONSOLE_ORIGIN");
    expect(() => consoleLinkBase({ ...oidc, RAVI_CONSOLE_ORIGIN: "  " })).toThrow("RAVI_CONSOLE_ORIGIN");
    expect(() => consoleOriginOrHosted(oidc)).toThrow("RAVI_CONSOLE_ORIGIN");
    expect(() => consoleOriginOrHosted({ ...oidc, RAVI_CONSOLE_ORIGIN: "not an origin at all %%" })).toThrow("RAVI_CONSOLE_ORIGIN");
    expect(consoleLinkBase({ ...oidc, RAVI_CONSOLE_ORIGIN: "https://203.0.113.10" })).toBe("https://203.0.113.10");
    expect(consoleOriginOrHosted({ ...oidc, RAVI_CONSOLE_ORIGIN: "https://203.0.113.10/x" })).toBe("https://203.0.113.10");
  });

  test("a value without a scheme is read as https, one that does not parse is no origin", () => {
    expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: "console.example.test" })).toBe("https://console.example.test");
    expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: "http://10.0.0.7:8080/a/b" })).toBe("http://10.0.0.7:8080");
    expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: "https://" })).toBeUndefined();
    expect(configuredConsoleOriginUrl({})).toBeUndefined();
  });

  test("the scheme is read in any case: HTTPS://host:8443 is that host, not a host called https", () => {
    expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: "HTTPS://console.example.test:8443" })).toBe(
      "https://console.example.test:8443",
    );
    expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: "HTTP://10.0.0.7:8080/a/b" })).toBe("http://10.0.0.7:8080");
    expect(consoleOriginOrHosted({ RAVI_CONSOLE_ORIGIN: "Https://console.example.test:8443" })).toBe(
      "https://console.example.test:8443",
    );
  });

  test("withDefaultScheme is the one scheme rule: an http(s) scheme in any case is kept, a value without one is https", () => {
    expect(withDefaultScheme("https://a.test")).toBe("https://a.test");
    expect(withDefaultScheme("HTTPS://a.test:8443")).toBe("HTTPS://a.test:8443");
    expect(withDefaultScheme("hTtP://10.0.0.7")).toBe("hTtP://10.0.0.7");
    expect(withDefaultScheme("a.test")).toBe("https://a.test");
    expect(withDefaultScheme("localhost:3000")).toBe("https://localhost:3000");
  });

  test("withDefaultScheme keeps a scheme with one slash or none, which `new URL` reads as https://host", () => {
    expect(withDefaultScheme("https:/a.test")).toBe("https:/a.test");
    expect(withDefaultScheme("HTTP:/10.0.0.7:8080")).toBe("HTTP:/10.0.0.7:8080");
    expect(withDefaultScheme("https:a.test")).toBe("https:a.test");
    expect(new URL(withDefaultScheme("https:/a.test")).origin).toBe("https://a.test");
    expect(new URL(withDefaultScheme("https:a.test")).origin).toBe("https://a.test");
  });

  test("withDefaultScheme does not take a host that only starts with http or https for a scheme", () => {
    expect(withDefaultScheme("https.example.test:8443")).toBe("https://https.example.test:8443");
    expect(withDefaultScheme("httpsfoo.test")).toBe("https://httpsfoo.test");
    expect(withDefaultScheme("http.example.test")).toBe("https://http.example.test");
  });

  // The OIDC config reads the origin with `new URL`, so it takes `https:/host` as `https://host`: login works, and the callers
  // that asked for a scheme with `//` answered `https://https`. Wherever the OIDC config accepts a value, the helper agrees.
  test("wherever the OIDC config accepts the origin, the helper gives the same one", () => {
    for (const value of [
      "https://console.example.test",
      "HTTPS://console.example.test:8443",
      "https:/console.example.test",
      "https:console.example.test",
      "Https:/console.example.test:8443",
      "https:///console.example.test",
    ]) {
      const expected = getOidcOrigin({ RAVI_CONSOLE_ORIGIN: value });
      expect(expected.startsWith("https://console.example.test")).toBe(true);
      expect(configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: value })).toBe(expected);
    }
  });

  // Search, not examples: `new URL`, which the OIDC config uses, drops the C0 control characters and spaces at both ends and every
  // tab and newline before it reads the scheme. Put each odd character a value can hold at every position of typical values;
  // wherever the OIDC config accepts the result, the helper gives the same origin. Before the helper looked at the value the same
  // way, `ht<TAB>tps://host` came out as `https://https` and `<C0>https://host` as no origin.
  test("wherever the OIDC config accepts a value, the helper gives the same origin, whatever odd character it holds", () => {
    const bases = [
      "https://console.example.test",
      "HTTPS://console.example.test:8443",
      "https:/console.example.test",
      "https:console.example.test",
      "http://10.0.0.7:8080",
      "console.example.test",
      "localhost:3000",
    ];
    const odd = ["\t", "\n", "\r", " ", "\u0001", "\u0000", " ", "​", "\\"];
    const values = new Set<string>(bases);
    for (const base of bases) {
      for (const char of odd) for (let at = 0; at <= base.length; at++) values.add(base.slice(0, at) + char + base.slice(at));
    }
    const differ: string[] = [];
    let accepted = 0;
    for (const value of values) {
      let expected: string;
      try {
        expected = getOidcOrigin({ RAVI_CONSOLE_ORIGIN: value });
      } catch {
        continue; // the OIDC config rejects it: there is no parity to hold
      }
      accepted++;
      const got = configuredConsoleOriginUrl({ RAVI_CONSOLE_ORIGIN: value });
      if (got !== expected) differ.push(`${JSON.stringify(value)}: OIDC ${expected}, helper ${got}`);
    }
    expect(differ).toEqual([]);
    expect(accepted).toBeGreaterThan(100); // the search is not empty
  });

  test("OIDC reads the installation origin from either name, the strongest first, and still rejects a bad one", () => {
    const origin = "https://203.0.113.10";
    expect(getOidcOrigin({ RAVI_CONSOLE_ORIGIN: origin })).toBe(origin);
    expect(getOidcOrigin({ NEXT_PUBLIC_CONSOLE_URL: origin })).toBe(origin);
    expect(getOidcOrigin({ RAVI_CONSOLE_ORIGIN: origin, NEXT_PUBLIC_CONSOLE_URL: "https://other.example.test" })).toBe(origin);
    for (const bad of ["", "http://203.0.113.10", `${origin}/path`, "https://user@203.0.113.10", `${origin}?x=1`]) {
      expect(() => getOidcOrigin({ RAVI_CONSOLE_ORIGIN: bad })).toThrow();
    }
    const config = getOidcConfig({
      RAVI_CONSOLE_ORIGIN: origin,
      RAVI_OIDC_ISSUER: "https://203.0.113.10:8443/realms/ravi",
      RAVI_OIDC_CLIENT_ID: "console",
      RAVI_OIDC_CLIENT_SECRET: "synthetic-test-only",
      RAVI_AUTH_SECRET: "synthetic-test-only-secret-at-least-32-characters",
      RAVI_SINGLE_TENANT_ORGANIZATION_ID: "7b0a3c39-64f4-4f5b-9a3b-2f9d3c1d9a10",
    });
    expect(config.origin).toBe(origin);
  });
});

describe("no shipped file bakes the origin into the build", () => {
  // `process.env.NEXT_PUBLIC_*` with a literal name is replaced by the bundler with the value the build saw, so an image
  // built once would keep one origin. Only the helper may name the variable, and it reads it through a computed key.
  //
  // The scan covers what the image carries and the build bundles: `src`, `scripts` and the files at the root (instrumentation,
  // Sentry, the Next and Drizzle config). `workers/` and `sites/` are other deployables and `deploy/` is not code the server
  // runs. What a scan of sources cannot see (generated or vendored code) is the job of the build probe of the CI job "Open
  // image", which looks for a probe origin in the whole `.next` output.
  const root = join(import.meta.dir, "..", "..");
  const CODE = /\.(ts|tsx|mts|js|mjs)$/;
  const TEST = /\.test\.(ts|tsx)$/;
  // A database harness, run by hand and never imported by the server, that sets the older name on purpose.
  const HARNESSES = new Set(["scripts/test-oidc-store.ts"]);

  const shippedFiles = () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (CODE.test(entry.name) && !TEST.test(entry.name)) files.push(path);
      }
    };
    for (const dir of ["src", "scripts"]) walk(join(root, dir));
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isFile() && CODE.test(entry.name) && !TEST.test(entry.name)) files.push(join(root, entry.name));
    }
    return files.map((path) => relative(root, path)).filter((path) => !HARNESSES.has(path));
  };

  test("only the helper names NEXT_PUBLIC_CONSOLE_URL outside tests", () => {
    const offenders = shippedFiles().filter((path) => readFileSync(join(root, path), "utf8").includes("NEXT_PUBLIC_CONSOLE_URL"));
    expect(offenders).toEqual([HELPER]);
  });

  // The guard of the raw reader below sees only who imports `configuredConsoleOrigin`. A file that reads
  // `process.env.RAVI_CONSOLE_ORIGIN` itself, and parses it itself, passes it: the defect the helper exists to remove.
  test("only the helper names RAVI_CONSOLE_ORIGIN outside tests", () => {
    const offenders = shippedFiles().filter((path) => /\bRAVI_CONSOLE_ORIGIN\b/.test(readFileSync(join(root, path), "utf8")));
    expect(offenders).toEqual([HELPER]);
  });

  // The helper exports the key name so a proof can set a synthetic environment without spelling the name. That export must
  // not become a way to read the raw value around the two guards above: they look for the literal name and for the helper's
  // reader, and neither sees `process.env[STANDALONE_ORIGIN_KEY]`. Only the helper names the constant, plus the declared
  // proofs below, which use it as the KEY of an object literal they write, never as a lookup.
  const KEY_WRITERS = new Set(["src/proxy.oidc.proof.ts"]);

  test("only the helper and the declared proofs name STANDALONE_ORIGIN_KEY", () => {
    const offenders = shippedFiles().filter((path) => /\bSTANDALONE_ORIGIN_KEY\b/.test(readFileSync(join(root, path), "utf8")));
    expect(offenders.sort()).toEqual([HELPER, ...KEY_WRITERS].sort());
  });

  test("no shipped file outside the helper looks the raw origin up through STANDALONE_ORIGIN_KEY", () => {
    const lookup = /\[\s*STANDALONE_ORIGIN_KEY\s*\]\s*(?!\s*:)/;
    const offenders = shippedFiles()
      .filter((path) => path !== HELPER)
      .filter((path) => lookup.test(readFileSync(join(root, path), "utf8")));
    expect(offenders).toEqual([]);
    for (const path of KEY_WRITERS) {
      const { all, allowed } = keyUses(readFileSync(join(root, path), "utf8"));
      expect(allowed).toBeGreaterThan(1); // the import and at least one write
      expect(all).toBe(allowed);
    }
  });

  // The declared writer may use the name in exactly two forms: the import, and the KEY of an object literal whose value is a
  // string literal (a write). Every other occurrence (an alias, a destructuring `{ [KEY]: origin } = process.env`, a lookup
  // through another variable) is a read around the guards and is counted as not allowed.
  const keyUses = (source: string) => ({
    all: source.match(/\bSTANDALONE_ORIGIN_KEY\b/g)?.length ?? 0,
    allowed:
      (source.match(/^import \{ STANDALONE_ORIGIN_KEY \} from "@\/lib\/console-origin-config";$/gm)?.length ?? 0) +
      (source.match(/\[STANDALONE_ORIGIN_KEY\]\s*:\s*["'`]/g)?.length ?? 0),
  });

  test("the writer check tells a write from every way of reading the key", () => {
    const head = 'import { STANDALONE_ORIGIN_KEY } from "@/lib/console-origin-config";\n';
    const ok = `${head}const env = { [STANDALONE_ORIGIN_KEY]: "https://console.example.test" };\n`;
    expect(keyUses(ok)).toEqual({ all: 2, allowed: 2 });
    const reads = [
      "const { [STANDALONE_ORIGIN_KEY]: origin } = process.env;",
      "const K = STANDALONE_ORIGIN_KEY;\nconst origin = process.env[K];",
      "const origin = process.env[STANDALONE_ORIGIN_KEY];",
      "const origin = (Bun.env as Record<string, string>)[ STANDALONE_ORIGIN_KEY ];",
      "const { [STANDALONE_ORIGIN_KEY]: origin = 'x' } = process.env;",
    ];
    for (const read of reads) {
      const { all, allowed } = keyUses(`${ok}${read}\n`);
      expect(all).toBeGreaterThan(allowed);
    }
  });

  test("the scan sees the folders it claims to", () => {
    const files = shippedFiles();
    expect(files).toContain(HELPER);
    expect(files.some((path) => path.startsWith("scripts/"))).toBe(true);
    expect(files).toContain("instrumentation.ts");
    expect(files).not.toContain("scripts/test-oidc-store.ts");
  });

  // Four callers once parsed the raw string themselves, each wrongly for an uppercase scheme or a value without one. A caller
  // that needs an origin asks the helper for it; the raw string is read by the one reader that validates it with a strict
  // schema of its own. A new reader of the raw string has to be added here on purpose, with the reason.
  test("only the OIDC config reads the raw origin string, every other caller asks for an origin", () => {
    const readers = shippedFiles().filter((path) => /\bconfiguredConsoleOrigin\b/.test(readFileSync(join(root, path), "utf8")));
    expect(readers.sort()).toEqual([HELPER, "src/lib/auth/oidc-config.ts"].sort());
  });

  test("the helper reads the names through a variable, not as a member of process.env", () => {
    const source = readFileSync(join(import.meta.dir, "console-origin-config.ts"), "utf8");
    const code = source.split("\n").filter((line) => !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*")).join("\n");
    expect(code).not.toMatch(/process\.env\.NEXT_PUBLIC_/);
    expect(code).not.toMatch(/process\.env\[\s*["'`]NEXT_PUBLIC_/);
    expect(code).toMatch(/env\[key\]/);
  });
});
