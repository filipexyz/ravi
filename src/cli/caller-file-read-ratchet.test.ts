/**
 * Ratchet for daemon-side file reads (spec cli/context): a command handler that reads a path runs in the daemon
 * with the daemon's own filesystem authority, so a read of a path the caller named must pass through
 * `resolveCallerPath` / `assertCallerFileAccess` (caller-cwd.ts). The scan is an AST scan that follows the VALUE inside
 * one function (see caller-file-read-scan.ts) and counts per READ, not per file: every uncovered read of a
 * caller-derived path is frozen in `caller-file-read-baseline.json` with the reason no turn reaches it, counted per
 * `<file>::<function>` (file relative to `src/`). Scope: `src/cli` (commands and their helpers), `src/sdk` (gateway), `src/apps` and `src/artifacts` (the helpers that handle a path a command resolved). A new uncovered read, more reads in a listed function, a stale entry (the baseline
 * must equal today's count: zero slack) or an entry without a reason fails. The baseline only goes down, with
 * `UPDATE_CALLER_READ_BASELINE=1 bun test src/cli/caller-file-read-ratchet.test.ts` (it refuses to raise a number).
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { countUncovered, scanFileReads } from "./caller-file-read-scan.js";

const SRC_DIR = join(import.meta.dir, "..");
/** The directories scanned: the commands and their helpers, and the gateway that runs them in the daemon. */
const SCAN_DIRS = ["cli", "sdk", "apps", "artifacts"];
const BASELINE_PATH = join(import.meta.dir, "caller-file-read-baseline.json");

interface Baseline {
  readonly version: 1;
  readonly method: string;
  readonly reads: Record<string, { readonly count: number; readonly reason: string }>;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sourceFiles(path);
      return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [path] : [];
    });
}

function scanCommands(): Record<string, number> {
  const reads = SCAN_DIRS.flatMap((dir) => sourceFiles(join(SRC_DIR, dir))).flatMap((path) =>
    scanFileReads(relative(SRC_DIR, path), readFileSync(path, "utf8")),
  );
  return countUncovered(reads);
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;
const current = scanCommands();

if (process.env.UPDATE_CALLER_READ_BASELINE === "1") {
  const raised = Object.entries(current).filter(([key, count]) => count > (baseline.reads[key]?.count ?? 0));
  if (raised.length > 0) {
    throw new Error(
      `The baseline only goes down. Cover these reads with resolveCallerPath instead: ${raised.map(([k]) => k).join(", ")}`,
    );
  }
  const reads: Baseline["reads"] = {};
  for (const [key, count] of Object.entries(current)) reads[key] = { count, reason: baseline.reads[key]?.reason ?? "" };
  writeFileSync(BASELINE_PATH, `${JSON.stringify({ ...baseline, reads }, null, 2)}\n`);
}

describe("daemon-side file read ratchet (per read)", () => {
  it("no read is uncovered beyond the baseline: a new read of a caller path needs resolveCallerPath", () => {
    const over = Object.entries(current)
      .filter(([key, count]) => count > (baseline.reads[key]?.count ?? 0))
      .map(([key, count]) => `${key}: ${count} > ${baseline.reads[key]?.count ?? 0}`);
    expect(over).toEqual([]);
  });

  it("zero slack: the baseline equals today's count (lower it with UPDATE_CALLER_READ_BASELINE=1)", () => {
    const slack = Object.entries(baseline.reads)
      .filter(([key, entry]) => (current[key] ?? 0) !== entry.count)
      .map(([key, entry]) => `${key}: baseline ${entry.count}, found ${current[key] ?? 0}`);
    expect(slack).toEqual([]);
  });

  it("every baseline entry says why no turn reaches the read", () => {
    const blank = Object.entries(baseline.reads)
      .filter(([, entry]) => entry.reason.trim().length < 20)
      .map(([key]) => key);
    expect(blank).toEqual([]);
  });
});

describe("scanner (self-tests: what covers a read and what evades it)", () => {
  const imports = `import { readFileSync, promises as fsp } from "node:fs";\nimport fs from "node:fs";\nimport { resolveCallerPath } from "../caller-cwd.js";\n`;
  const uncovered = (body: string) => countUncovered(scanFileReads("x.ts", `${imports}${body}`));

  it("a read covered by the check in the same handler is not counted", () => {
    expect(
      uncovered(`function send(p: string) { const r = resolveCallerPath(p, "read"); return readFileSync(r); }`),
    ).toEqual({});
  });

  it("a read with no check is counted, per function", () => {
    expect(uncovered(`function send(p: string) { return readFileSync(p); }`)).toEqual({ "x.ts::send": 1 });
  });

  it("every read counts, not one per file: two reads, one check in the other handler", () => {
    const body = `
      function a(p: string) { return readFileSync(resolveCallerPath(p, "read")); }
      function b(p: string) { return readFileSync(p); }`;
    expect(uncovered(body)).toEqual({ "x.ts::b": 1 });
  });

  it("a check only in a comment or a string does not cover", () => {
    expect(uncovered(`function a(p: string) { // resolveCallerPath(p)\n return readFileSync(p); }`)).toEqual({
      "x.ts::a": 1,
    });
    expect(uncovered(`function a(p: string) { const n = "resolveCallerPath(p)"; return readFileSync(p); }`)).toEqual({
      "x.ts::a": 1,
    });
  });

  it("namespace, promises, Bun.file and dynamic import reads are seen", () => {
    expect(uncovered(`function a(p: string) { return fs.readFileSync(p); }`)).toEqual({ "x.ts::a": 1 });
    expect(uncovered(`async function a(p: string) { return fsp.readFile(p); }`)).toEqual({ "x.ts::a": 1 });
    expect(uncovered(`async function a(p: string) { return Bun.file(p).text(); }`)).toEqual({ "x.ts::a": 1 });
    expect(uncovered(`async function a() { const m = await import("node:fs"); return m; }`)).toEqual({ "x.ts::a": 1 });
  });

  it("an alias of the check, an aliased read and a read in an arrow still count correctly", () => {
    const aliasCheck = `import { resolveCallerPath as guard } from "../caller-cwd.js";\nfunction a(p: string) { const r = guard(p); return readFileSync(r); }`;
    expect(countUncovered(scanFileReads("x.ts", `${imports}${aliasCheck}`))).toEqual({});
    const aliasRead = `import { readFileSync as rd } from "node:fs";\nfunction a(p: string) { return rd(p); }`;
    expect(countUncovered(scanFileReads("x.ts", aliasRead))).toEqual({ "x.ts::a": 1 });
    expect(uncovered(`const send = (p: string) => readFileSync(p);`)).toEqual({ "x.ts::send": 1 });
  });
});

describe("scanner (flow: the checked value is the value that is read)", () => {
  const imports = `import { readFileSync } from "node:fs";\nimport { resolveCallerPath, assertCallerFileAccess } from "../caller-cwd.js";\n`;
  const uncovered = (body: string) => countUncovered(scanFileReads("x.ts", `${imports}${body}`));

  it("the value the check returned is covered; its alias is covered too", () => {
    expect(
      uncovered(`function a(p: string) { const r = resolveCallerPath(p, "read"); return readFileSync(r); }`),
    ).toEqual({});
    expect(
      uncovered(
        `function a(p: string) { const r = resolveCallerPath(p, "read"); const q = r; return readFileSync(q); }`,
      ),
    ).toEqual({});
    expect(uncovered(`function a(p: string) { return readFileSync(resolveCallerPath(p, "read")); }`)).toEqual({});
  });

  it("checking one value and reading another is NOT covered (check p, read q)", () => {
    expect(
      uncovered(`function a(p: string, q: string) { resolveCallerPath(p, "read"); return readFileSync(q); }`),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(`function a(p: string, q: string) { const r = resolveCallerPath(p, "read"); return readFileSync(q); }`),
    ).toEqual({ "x.ts::a": 1 });
  });

  it("a check after the read, or a derived value of an unchecked name, is NOT covered", () => {
    expect(uncovered(`function a(p: string) { const d = readFileSync(p); resolveCallerPath(p); return d; }`)).toEqual({
      "x.ts::a": 1,
    });
    expect(uncovered(`function a(p: string) { const q = p + ".md"; return readFileSync(q); }`)).toEqual({
      "x.ts::a": 1,
    });
  });

  it("assertCallerFileAccess covers the very name it was given", () => {
    expect(uncovered(`function a(p: string) { assertCallerFileAccess(p, "read"); return readFileSync(p); }`)).toEqual(
      {},
    );
    expect(
      uncovered(`function a(p: string, q: string) { assertCallerFileAccess(p, "read"); return readFileSync(q); }`),
    ).toEqual({ "x.ts::a": 1 });
  });

  it("a local function that only has the check's name does not cover", () => {
    const src = `import { readFileSync } from "node:fs";\nfunction resolveCallerPath(p: string) { return p; }\nfunction a(p: string) { return readFileSync(resolveCallerPath(p)); }`;
    expect(countUncovered(scanFileReads("x.ts", src))).toEqual({ "x.ts::a": 1 });
  });

  it("a read of a literal or of a module constant is not a caller path and is not counted", () => {
    expect(uncovered(`const ROOT = "/etc/ravi";\nfunction a() { return readFileSync(ROOT); }`)).toEqual({});
    expect(uncovered(`function a() { return readFileSync("/etc/hosts"); }`)).toEqual({});
  });

  it("the evasions the presence scan missed are counted: require, Bun alias, import { file }, reader spawn", () => {
    const count = (src: string) => countUncovered(scanFileReads("x.ts", src));
    expect(count(`const fs = require("node:fs");\nfunction a(p: string) { return fs.readFileSync(p); }`)).toEqual({
      "x.ts::a": 1,
    });
    expect(count(`const { readFileSync } = require("fs");\nfunction a(p: string) { return readFileSync(p); }`)).toEqual(
      {
        "x.ts::a": 1,
      },
    );
    expect(count(`const B = Bun;\nasync function a(p: string) { return B.file(p).text(); }`)).toEqual({ "x.ts::a": 1 });
    expect(count(`import { file } from "bun";\nasync function a(p: string) { return file(p).text(); }`)).toEqual({
      "x.ts::a": 1,
    });
    expect(
      count(`import { spawnSync } from "node:child_process";\nfunction a(p: string) { return spawnSync("cat", [p]); }`),
    ).toEqual({
      "x.ts::a": 1,
    });
    expect(count(`function a(p: string) { return Bun.spawn(["cat", p]); }`)).toEqual({ "x.ts::a": 1 });
    expect(
      count(`import { exec } from "node:child_process";\nfunction a(p: string) { return exec("cat " + p); }`),
    ).toEqual({
      "x.ts::a": 1,
    });
  });

  it("a spawn of a command that is not a reader is not a read", () => {
    expect(
      countUncovered(
        scanFileReads(
          "x.ts",
          `import { spawnSync } from "node:child_process";\nfunction a(p: string) { return spawnSync("git", ["status"]); }`,
        ),
      ),
    ).toEqual({});
  });
});

describe("scanner (flow: the false greens a security review proved)", () => {
  const imports = `import { readFileSync } from "node:fs";\nimport { resolve, join } from "node:path";\nimport { resolveCallerPath } from "../caller-cwd.js";\n`;
  const uncovered = (body: string) => countUncovered(scanFileReads("x.ts", `${imports}${body}`));

  it("a check of one property does not cover another property of the same options object", () => {
    expect(
      uncovered(
        `function a(opts: { a: string; b: string }) { resolveCallerPath(opts.a); return readFileSync(opts.b); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(
        `function a(opts: { a: string; b: string }) { const ok = resolveCallerPath(opts.a); return readFileSync(opts.b); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(
        `function a(opts: { a: string; b: string }) { const r = resolveCallerPath(opts.a); return readFileSync(r) + readFileSync(opts.a); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
  });

  it("a checked property is its own value: opts.a checked does not cover opts.b, and does cover opts.a", () => {
    const imp = `import { assertCallerFileAccess } from "../caller-cwd.js";\n`;
    const count = (body: string) => countUncovered(scanFileReads("x.ts", `${imports}${imp}${body}`));
    expect(
      count(
        `function a(opts: { a: string; b: string }) { opts.a = resolveCallerPath(opts.a); return readFileSync(opts.b); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      count(
        `function a(opts: { a: string; b: string }) { opts.a = resolveCallerPath(opts.a); return readFileSync(opts.a); }`,
      ),
    ).toEqual({});
    expect(
      count(
        `function a(opts: { a: string; b: string }) { assertCallerFileAccess(opts.a, "read"); return readFileSync(opts.b); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      count(
        `function a(opts: { a: string; b: string }) { assertCallerFileAccess(opts.a, "read"); return readFileSync(opts.a); }`,
      ),
    ).toEqual({});
  });

  it("a conditional, comma or array that only CONTAINS the check does not make the other branch checked", () => {
    expect(
      uncovered(
        `function a(p: string, flag: boolean) { const q = flag ? resolveCallerPath(p) : p; return readFileSync(q); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(
        `function a(p: string, o: string) { const [x, y] = [resolveCallerPath(p), o]; return readFileSync(y); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(`function a(p: string, q: string) { const r = (resolveCallerPath(p), q); return readFileSync(r); }`),
    ).toEqual({ "x.ts::a": 1 });
  });

  it("a reassignment after the check forgets it", () => {
    expect(uncovered(`function a(p: string) { let q = resolveCallerPath(p); q = p; return readFileSync(q); }`)).toEqual(
      { "x.ts::a": 1 },
    );
  });

  it("a check that does not dominate the read does not cover it (no braces, other branch, after the read)", () => {
    expect(uncovered(`function a(p: string) { if (false) resolveCallerPath(p); return readFileSync(p); }`)).toEqual({
      "x.ts::a": 1,
    });
    expect(
      uncovered(
        `function a(p: string, f: boolean) { let r = p; if (f) { r = resolveCallerPath(p); } return readFileSync(r); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
    expect(
      uncovered(`function a(p: string) { try { resolveCallerPath(p); } catch {} return readFileSync(p); }`),
    ).toEqual({ "x.ts::a": 1 });
  });

  it("a bare resolveCallerPath(p) does not make a RAW read of p covered (the read resolves against the daemon's cwd)", () => {
    expect(uncovered(`function a(p: string) { resolveCallerPath(p); return readFileSync(p); }`)).toEqual({
      "x.ts::a": 1,
    });
  });

  it("what is legitimate stays covered: the returned value, a pure path of it, a constant part, a null branch", () => {
    expect(
      uncovered(`function a(p: string) { const r = resolveCallerPath(p); return readFileSync(resolve(r)); }`),
    ).toEqual({});
    expect(
      uncovered(
        `function a(p: string) { const dir = resolve(resolveCallerPath(p)); return readFileSync(join(dir, "index.md")); }`,
      ),
    ).toEqual({});
    expect(
      uncovered(
        `function a(p?: string) { const q = p ? resolveCallerPath(p) : undefined; return q ? readFileSync(q) : null; }`,
      ),
    ).toEqual({});
    expect(
      uncovered(
        `function a(opts: { file: string }) { const f = resolveCallerPath(opts.file); return readFileSync(f); }`,
      ),
    ).toEqual({});
    // a part that comes from the caller is not a constant: join(checked, rel) is a new value.
    expect(
      uncovered(
        `function a(p: string, rel: string) { const dir = resolveCallerPath(p); return readFileSync(join(dir, rel)); }`,
      ),
    ).toEqual({ "x.ts::a": 1 });
  });
});

describe("scanner (the blind spots a review listed are seen)", () => {
  const head = `import fs from "node:fs";\nimport { readFileSync, openAsBlob } from "node:fs";\nimport { execSync, spawnSync } from "node:child_process";\n`;
  const count = (body: string) => countUncovered(scanFileReads("x.ts", `${head}${body}`));
  const seen = { "x.ts::a": 1 };

  it("namespace destructuring, a member alias and a computed fs member are reads", () => {
    expect(count(`function a(p: string) { const { readFileSync: r } = fs; return r(p); }`)).toEqual(seen);
    expect(count(`function a(p: string) { const r = fs.readFileSync; return r(p); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return fs["readFile" + "Sync"](p); }`)).toEqual(seen);
  });

  it(".call, .apply and openAsBlob are reads", () => {
    expect(count(`function a(p: string) { return readFileSync.call(null, p); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return readFileSync.apply(null, [p]); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return fs.readFileSync.call(null, p); }`)).toEqual(seen);
    expect(count(`async function a(p: string) { return openAsBlob(p); }`)).toEqual(seen);
  });

  it("Bun.$ and a shell -c string are reads of what they interpolate", () => {
    expect(count(`async function a(p: string) { return await Bun.$\`cat $` + `{p}\`.text(); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return spawnSync("sh", ["-c", "cat " + p]); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return Bun.spawn(["bash", "-lc", "cat " + p]); }`)).toEqual(seen);
    expect(count(`function a(p: string) { return execSync("cat " + p); }`)).toEqual(seen);
  });

  it("require(name) and import(name) of a module named by a value are reads of that value", () => {
    expect(count(`function a(p: string, m: string) { const f = require(m); return f.readFileSync(p); }`)).toEqual(seen);
    expect(
      count(`async function a(p: string, m: string) { const f = await import(m); return f.readFileSync(p); }`),
    ).toEqual(seen);
  });

  it("a constant command or a constant module is still not a caller path", () => {
    expect(count(`function a() { return Bun.spawn(["sh", "-c", "git status"]); }`)).toEqual({});
    expect(count(`async function a() { const m = "node:path"; return import(m); }`)).toEqual({});
  });
});

describe("scanner (the forms it does NOT see yet are pinned, so the SPEC stays true)", () => {
  const head = `import fs from "node:fs";\nimport { readFileSync } from "node:fs";\nimport { promisify } from "node:util";\nimport { spawnSync } from "node:child_process";\nimport { $ } from "bun";\nimport * as B from "bun";\n`;
  const count = (body: string) => countUncovered(scanFileReads("x.ts", `${head}${body}`));
  // Each of these reads the caller's path and the scan returns nothing. When one becomes seen, move it to the test
  // above, take it out of the "NOT see" list in the SPEC, and shrink the backlog item.
  const blind: Record<string, string> = {
    "bind with the path bound": `function a(p: string) { const r = readFileSync.bind(null, p); return r(); }`,
    "bind, called later": `function a(p: string) { const r = readFileSync.bind(null); return r(p); }`,
    promisify: `function a(p: string) { const r = promisify(fs.readFile); return r(p); }`,
    "$ imported from bun": "async function a(p: string) { return await $`cat ${p}`.text(); }",
    "$ destructured from Bun":
      "async function a(p: string) { const { $: sh } = Bun; return await sh`cat ${p}`.text(); }",
    "$ through a namespace import": "async function a(p: string) { return await B.$`cat ${p}`.text(); }",
    "sh -c with a positional path": `function a(p: string) { return spawnSync("sh", ["-c", 'cat "$1"', "x", p]); }`,
    "sh -ec": `function a(p: string) { return spawnSync("sh", ["-ec", "cat " + p]); }`,
    "bash -xc": `function a(p: string) { return spawnSync("bash", ["-xc", "cat " + p]); }`,
  };

  for (const [name, body] of Object.entries(blind)) {
    it(`does not see: ${name}`, () => {
      expect(count(body)).toEqual({});
    });
  }

  it("control: the same read with a plain sh -c is seen", () => {
    expect(count(`function a(p: string) { return spawnSync("sh", ["-c", "cat " + p]); }`)).toEqual({ "x.ts::a": 1 });
  });
});
