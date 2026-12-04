import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

/**
 * Core never knows a channel (Luis, 23/11: "feature de core nunca presa a um canal"). `src/threads/` is core: the wait
 * rule, the fence and the thread service live here, and Slack (or any other channel) enters only as an adapter that
 * imports THIS directory, never the other way around. This test fails a production file under `src/threads/` that
 * imports `src/channels/**` or any module whose path names a channel adapter (`slack`), in every import form: static,
 * multi-line, side-effect, re-export, dynamic `import()` and `require()`.
 *
 * `ALLOWED_CHANNEL_IMPORTS` is a ratchet, not a door: it lists what already existed when the test was written and may only
 * shrink. Adding a line needs a reason in the PR; moving the code and deleting the line is the way out.
 */
export const ALLOWED_CHANNEL_IMPORTS: Record<string, readonly string[]> = {
  // The fence adoption restarts the channels runner process; it needs the runner's PM2 env, which is a process fact and
  // not a channel feature. It should move to a neutral process module and this line should go away.
  "src/threads/fence-adoption-live.ts": ["src/channels/pm2-env"],
};

const IMPORT_FORMS: readonly RegExp[] = [
  /\bfrom\s*["']([^"']+)["']/g, // import ... from "x" and export ... from "x", also across lines
  /\bimport\s*["']([^"']+)["']/g, // side-effect import
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g, // dynamic import
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

/** Strips comments so a mention in a comment is not an import; keeps strings, which is where imports live. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

export function importedSpecifiers(source: string): string[] {
  const clean = stripComments(source);
  const found = new Set<string>();
  for (const form of IMPORT_FORMS) for (const m of clean.matchAll(form)) found.add(m[1]!);
  return [...found];
}

/** The repo-relative target (no extension) of a relative import, or null for packages and node: builtins. */
function resolveTarget(root: string, file: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const abs = resolve(dirname(join(root, file)), specifier);
  return relative(root, abs)
    .split(sep)
    .join("/")
    .replace(/\.(js|ts|tsx|mjs)$/, "");
}

export function isChannelTarget(target: string): boolean {
  return target.startsWith("src/channels/") || target === "src/channels" || /(^|\/)slack([-./]|$)/.test(target);
}

function productionFiles(root: string, dir: string): string[] {
  const out: string[] = [];
  const abs = join(root, dir);
  for (const name of readdirSync(abs)) {
    const rel = `${dir}/${name}`;
    const stat = statSync(join(root, rel));
    if (stat.isDirectory()) out.push(...productionFiles(root, rel));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.(ts|tsx)$/.test(name)) out.push(rel);
  }
  return out;
}

export function channelImportsIn(root: string, dir = "src/threads"): Array<{ file: string; target: string }> {
  const hits: Array<{ file: string; target: string }> = [];
  for (const file of productionFiles(root, dir)) {
    for (const specifier of importedSpecifiers(readFileSync(join(root, file), "utf8"))) {
      const target = resolveTarget(root, file, specifier);
      if (target && isChannelTarget(target)) hits.push({ file, target });
    }
  }
  return hits;
}

function notAllowed(hits: Array<{ file: string; target: string }>): string[] {
  return hits
    .filter((h) => !(ALLOWED_CHANNEL_IMPORTS[h.file] ?? []).includes(h.target))
    .map(
      (h) =>
        `${h.file} imports ${h.target}: core (src/threads/) must not know a channel; the adapter imports core, not the reverse`,
    );
}

describe("src/threads/ never imports a channel", () => {
  it("no production file under src/threads/ imports src/channels/ or a slack module beyond the shrinking allowlist", () => {
    const root = join(import.meta.dir, "..", "..");
    expect(notAllowed(channelImportsIn(root))).toEqual([]);
  });

  it("the allowlist holds no entry the code no longer needs (it may only shrink)", () => {
    const root = join(import.meta.dir, "..", "..");
    const hits = channelImportsIn(root);
    const stale: string[] = [];
    for (const [file, targets] of Object.entries(ALLOWED_CHANNEL_IMPORTS)) {
      for (const target of targets) {
        if (!hits.some((h) => h.file === file && h.target === target)) stale.push(`${file} -> ${target}`);
      }
    }
    expect(stale).toEqual([]);
  });
});

describe("the import scanner (mutants: a forged import must fail, an unrelated one must not)", () => {
  let root: string;
  const put = (rel: string, body: string): void => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  };
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ravi-threads-arch-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const forged: Array<[string, string]> = [
    ["static", `import { x } from "../channels/slack/thread-wait.js";\n`],
    ["multi-line", `import {\n  a,\n  b,\n} from\n  "../channels/outbound.js";\n`],
    ["side-effect", `import "../channels/boot.js";\n`],
    ["re-export", `export { y } from "../channels/y.js";\n`],
    ["dynamic import", `const m = await import("../channels/z.js");\n`],
    ["require", `const m = require("../channels/w");\n`],
    ["slack module outside channels/", `import { q } from "../slack-thread-view.js";\n`],
    ["from a nested directory", `import { q } from "../../channels/q.js";\n`],
  ];
  for (const [label, body] of forged) {
    it(`fails a forged ${label} import`, () => {
      put("src/threads/ok.ts", `export const a = 1;\n`);
      put(label === "from a nested directory" ? "src/threads/sub/bad.ts" : "src/threads/bad.ts", body);
      const hits = channelImportsIn(root);
      expect(notAllowed(hits)).toHaveLength(1);
      expect(hits[0]!.file).toContain("bad.ts");
    });
  }

  it("does not fail neutral imports, packages, comments, strings that are not imports, or files outside src/threads/", () => {
    put(
      "src/threads/ok.ts",
      [
        `import { a } from "../db/state.js";`,
        `import { connect } from "nats";`,
        `import { b } from "./wait.js";`,
        `// import { x } from "../channels/slack/thread-wait.js";`,
        `/* import("../channels/z.js") */`,
        `export const doc = "see src/channels/slack for the adapter";`,
        ``,
      ].join("\n"),
    );
    put("src/other/uses-channel.ts", `import { x } from "../channels/slack/thread-wait.js";\n`);
    put("src/threads/legit.test.ts", `import { x } from "../channels/slack/thread-wait.js";\n`);
    expect(channelImportsIn(root)).toEqual([]);
  });
});
