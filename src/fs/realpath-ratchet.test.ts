/**
 * No `realpath` on a path a caller can choose.
 *
 * Under Bun `realpathSync` / `realpath` BLOCK the process on a named pipe, so one `mkfifo` placed
 * by a held turn parks the daemon (see `safe-realpath.ts`). Every call to the native `realpath` in
 * `src/` must be either gone (use `safeRealpathSync` / `safeRealpath`) or listed in
 * `realpath-baseline.json` with the reason NO caller path reaches it (a binary the process runs,
 * its own state directory or database, an operator-only CLI flag). Counted per file with ZERO
 * slack: a new call, a removed call that was not taken out of the baseline, or an entry without a
 * reason fails. The baseline only goes down.
 *
 * What this does NOT see: a `realpath` reached through an alias or a re-export, and a plain
 * `open`/`readFile` on a pipe (those are covered per read by `src/cli/caller-file-read-ratchet`
 * and by `readRegularFileSync`).
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

const SRC_DIR = join(import.meta.dir, "..");
const BASELINE_PATH = join(import.meta.dir, "realpath-baseline.json");
const HELPER = "fs/safe-realpath.ts";

type Baseline = Record<string, { count: number; reason: string }>;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      if (entry === "node_modules" || entry === "test") continue;
      out.push(...sourceFiles(full));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

const NATIVE_NAMES = new Set(["realpath", "realpathSync"]);

/**
 * Count the calls to the native `realpath` / `realpathSync` / `realpathSync.native`, bare or through any object
 * (`fs.realpathSync(`, `require("node:fs").realpathSync(`, `fsPromises.realpath(`). Syntax-aware on purpose: a text
 * scan cannot tell a backtick inside a regex literal from a template delimiter and loses the call that follows it.
 */
export function countNativeRealpath(source: string): number {
  const file = ts.createSourceFile("scan.ts", source, ts.ScriptTarget.Latest, true);
  let count = 0;
  const calleeName = (node: ts.Expression): string | null =>
    ts.isIdentifier(node)
      ? node.text
      : ts.isPropertyAccessExpression(node)
        ? node.name.text
        : // fs["realpathSync"](p): a literal key is the same call
          ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : null;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = calleeName(callee);
      const viaNative =
        name === "native" &&
        ts.isPropertyAccessExpression(callee) &&
        NATIVE_NAMES.has(calleeName(callee.expression) ?? "");
      if ((name !== null && NATIVE_NAMES.has(name)) || viaNative) count += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return count;
}

function scan(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const file of sourceFiles(SRC_DIR)) {
    const name = relative(SRC_DIR, file);
    if (name === HELPER) continue;
    const count = countNativeRealpath(readFileSync(file, "utf8"));
    if (count > 0) counts[name] = count;
  }
  return counts;
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline;

describe("native realpath ratchet", () => {
  it("no new realpath call: a path a caller can choose goes through safeRealpathSync / safeRealpath", () => {
    const counts = scan();
    const grown = Object.entries(counts).filter(([file, count]) => count > (baseline[file]?.count ?? 0));
    expect(grown).toEqual([]);
  });

  it("zero slack: the baseline is today's count, file by file", () => {
    const counts = scan();
    const stale = Object.entries(baseline)
      .filter(([file, entry]) => (counts[file] ?? 0) !== entry.count)
      .map(([file, entry]) => `${file}: baseline ${entry.count}, found ${counts[file] ?? 0}`);
    expect(stale).toEqual([]);
  });

  it("every entry says why no caller path reaches it", () => {
    const missing = Object.entries(baseline)
      .filter(([, entry]) => entry.reason.trim().length < 12)
      .map(([file]) => file);
    expect(missing).toEqual([]);
  });
});

describe("native realpath ratchet (self-tests)", () => {
  it("counts the calls that park on a pipe", () => {
    expect(countNativeRealpath(`const a = realpathSync(p);`)).toBe(1);
    expect(countNativeRealpath(`const a = realpathSync.native(p);`)).toBe(1);
    expect(countNativeRealpath(`const a = await realpath(p);`)).toBe(1);
    expect(countNativeRealpath(`const a = await fsPromises.realpath(p);`)).toBe(1);
    expect(countNativeRealpath(`const a = fs.realpathSync(p);`)).toBe(1);
    expect(countNativeRealpath(`const a = require("node:fs").realpathSync(p);`)).toBe(1);
  });

  it("counts a call through a literal bracket key", () => {
    expect(countNativeRealpath('const a = fs["realpathSync"](p);')).toBe(1);
    expect(countNativeRealpath("const a = fs['realpathSync'].native(p);")).toBe(1);
    expect(countNativeRealpath('const a = fs["readFileSync"](p);')).toBe(0);
  });

  it("counts a call inside a template interpolation", () => {
    expect(countNativeRealpath("const text = `" + "$" + "{fs.realpathSync(p)}`;")).toBe(1);
  });

  it("a backtick inside a regex literal does not hide the call that follows it", () => {
    expect(countNativeRealpath("const marker = /[`]/; realpathSync(p); const label = `x`;")).toBe(1);
    expect(countNativeRealpath("const re = /`/g; const a = fs.realpathSync.native(p); const b = `y`;")).toBe(1);
  });

  it("does not count the safe helpers, comments or strings", () => {
    expect(countNativeRealpath(`const a = safeRealpathSync(p); const b = await safeRealpath(p);`)).toBe(0);
    expect(countNativeRealpath(`// realpathSync(p)\nconst a = 1;`)).toBe(0);
    expect(countNativeRealpath(`/* realpathSync(p) */ const a = "realpathSync(p)";`)).toBe(0);
    expect(countNativeRealpath("const a = `realpathSync(" + "$" + "{p})`;")).toBe(0);
  });
});
