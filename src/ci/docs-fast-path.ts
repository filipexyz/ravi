/**
 * The documentation-only fast path of CI, in one place.
 *
 * A pull request whose changed files are ALL allowed by `.github/docs-only-paths.regex` (line 1) and NONE matched by
 * its second line (the paths that are never documentation: CI itself, the lockfile and scripts) runs `fast-checks` and
 * `docs-tests` instead of the test shards. The `changes` job in `.github/workflows/ci.yml` reads the same file, from the
 * BASE commit, so a pull request cannot widen its own rule. This is deliberately NARROWER than `isDocsOnlyDiff` in
 * `quality-gate.ts`, which only decides whether the coverage gate applies: any change the fast path accepts is also
 * accepted there, never the other way around.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PATTERN_FILE = resolve(import.meta.dir, "../../.github/docs-only-paths.regex");

/** The allowed paths (line 1) and the paths that are never documentation (line 2), as written in the file. */
export function docsFastPathRules(): { allowed: RegExp; never: RegExp } {
  const [allowed, never] = readFileSync(PATTERN_FILE, "utf8").split("\n");
  if (!allowed?.trim() || !never?.trim()) {
    throw new Error(
      `${PATTERN_FILE} needs two lines (allowed paths, never-documentation paths): the fast path would have no rule`,
    );
  }
  return { allowed: new RegExp(allowed.trim()), never: new RegExp(never.trim()) };
}

/** True only when the list is non-empty, every file is allowed and none is a never-documentation path (renames count by both paths). */
export function isDocsFastPathDiff(changedFiles: string[]): boolean {
  if (changedFiles.length === 0) return false;
  const { allowed, never } = docsFastPathRules();
  return changedFiles.every((file) => {
    const normalized = file.replace(/\\/g, "/");
    return allowed.test(normalized) && !never.test(normalized);
  });
}
