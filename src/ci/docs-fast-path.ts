/**
 * The documentation-only fast path of CI, in one place.
 *
 * A pull request whose changed files are ALL matched by `.github/docs-only-paths.regex` runs `fast-checks` and
 * `docs-tests` instead of the test shards (see `changes` in `.github/workflows/ci.yml`, which reads the same file).
 * This is deliberately NARROWER than `isDocsOnlyDiff` in `quality-gate.ts`, which only decides whether the
 * coverage gate applies: any change the fast path accepts is also accepted there, never the other way around.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PATTERN_FILE = resolve(import.meta.dir, "../../.github/docs-only-paths.regex");

/** The regular expression of the allowed paths, as written in the file (one line, the shell and TypeScript agree). */
export function docsFastPathPattern(): RegExp {
  const source = readFileSync(PATTERN_FILE, "utf8").trim();
  if (source === "") throw new Error(`${PATTERN_FILE} is empty: the documentation fast path has no allowed paths`);
  return new RegExp(source);
}

/** True only when the list is non-empty and every file is an allowed documentation path (renames count by both paths). */
export function isDocsFastPathDiff(changedFiles: string[]): boolean {
  if (changedFiles.length === 0) return false;
  const pattern = docsFastPathPattern();
  return changedFiles.every((file) => pattern.test(file.replace(/\\/g, "/")));
}
