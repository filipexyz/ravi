/**
 * Ratchet for daemon-side file reads (spec cli/context): a command handler that reads a path runs in the daemon
 * with the daemon's own filesystem authority, so a read of a path the caller named must pass through
 * `resolveCallerPath` / `assertCallerFileAccess` (caller-cwd.ts). The scan is an AST scan and counts per READ, not
 * per file: every uncovered read is frozen in `caller-file-read-baseline.json` with the reason no turn reaches it,
 * counted per `<file>::<function>`. A new uncovered read, more reads in a listed function, a stale entry (the baseline
 * must equal today's count: zero slack) or an entry without a reason fails. The baseline only goes down, with
 * `UPDATE_CALLER_READ_BASELINE=1 bun test src/cli/caller-file-read-ratchet.test.ts` (it refuses to raise a number).
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { countUncovered, scanFileReads } from "./caller-file-read-scan.js";

const COMMANDS_DIR = join(import.meta.dir, "commands");
const BASELINE_PATH = join(import.meta.dir, "caller-file-read-baseline.json");

interface Baseline {
  readonly version: 1;
  readonly method: string;
  readonly reads: Record<string, { readonly count: number; readonly reason: string }>;
}

function scanCommands(): Record<string, number> {
  const reads = readdirSync(COMMANDS_DIR)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort()
    .flatMap((name) => scanFileReads(name, readFileSync(join(COMMANDS_DIR, name), "utf8")));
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
    const aliasCheck = `import { resolveCallerPath as guard } from "../caller-cwd.js";\nfunction a(p: string) { guard(p); return readFileSync(p); }`;
    expect(countUncovered(scanFileReads("x.ts", `${imports}${aliasCheck}`))).toEqual({});
    const aliasRead = `import { readFileSync as rd } from "node:fs";\nfunction a(p: string) { return rd(p); }`;
    expect(countUncovered(scanFileReads("x.ts", aliasRead))).toEqual({ "x.ts::a": 1 });
    expect(uncovered(`const send = (p: string) => readFileSync(p);`)).toEqual({ "x.ts::send": 1 });
  });
});
