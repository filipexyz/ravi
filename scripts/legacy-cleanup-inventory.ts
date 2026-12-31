#!/usr/bin/env bun
// Inventory of what each legacy updater deletes, read from the tags of the repository.
// The first hop accepts a legacy version only when it appears here (src/distribution/legacy-cleanup-inventory.json).
// Usage: bun scripts/legacy-cleanup-inventory.ts [--check]
//   no flag: rewrites the inventory from the tags in the range.
//   --check: reads the tags again and fails if the committed inventory differs.
// A tag the script cannot classify fails the run: it is never accepted by default.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  LEGACY_RANGE,
  SNAPSHOT_PRUNE_CONSTANTS,
  compareLegacyVersions,
  type LegacyCleanupInventory,
  type LegacyCleanupClass,
} from "../src/distribution/legacy-cleanup.js";

const root = join(import.meta.dir, "..");
const out = join(root, "src/distribution/legacy-cleanup-inventory.json");

function git(...args: string[]): string {
  const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

// The path came from `git ls-tree` of the same tag, so a failed read is an error, never an empty file.
function show(tag: string, path: string): string {
  return git("show", `${tag}:${path}`);
}

// The legacy updater's own files: the only code that deletes during an update.
function updaterFiles(tag: string): string[] {
  return git("ls-tree", "-r", "--name-only", tag, "src")
    .split("\n")
    .filter((p) => /^src\/(update[^/]*|cli\/commands\/update)\.ts$/.test(p) && !p.endsWith(".test.ts"));
}

const DELETION = /\b(rmSync|unlinkSync|rmdirSync|rm|unlink|rmdir)\s*\(/g;

function classify(tag: string): LegacyCleanupClass {
  const files = updaterFiles(tag);
  if (files.length === 0) throw new Error(`${tag}: no updater source found under src/`);
  const sources = files.map((path) => ({ path, text: show(tag, path) }));
  for (const { path, text } of sources)
    if (/["'`/]distribution["'`/]/.test(text)) throw new Error(`${tag}: ${path} mentions distribution/`);
  const snapshot = sources.find((s) => s.path === "src/update-snapshot.ts");
  if (!snapshot) {
    // No snapshot mechanism: every deletion in the updater must be the global bun.lock.
    for (const { path, text } of sources) {
      const lines = text.split("\n");
      lines.forEach((line, index) => {
        if (/^\s*(\/\/|\*|import\b)/.test(line)) return;
        DELETION.lastIndex = 0;
        if (DELETION.test(line) && !/bun\.lock/.test(line))
          throw new Error(`${tag}: ${path}:${index + 1} deletes something other than bun.lock: ${line.trim()}`);
      });
    }
    return "bun-lock-only";
  }
  for (const [name, literal] of Object.entries(SNAPSHOT_PRUNE_CONSTANTS))
    if (!snapshot.text.includes(`const ${name} = ${literal};`))
      throw new Error(`${tag}: src/update-snapshot.ts has a different ${name}`);
  return "snapshot-prune";
}

function build(): LegacyCleanupInventory {
  const tags = git("tag", "-l", "v3.*")
    .split("\n")
    .map((t) => t.trim())
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t))
    .map((t) => t.slice(1))
    .filter(
      (v) => compareLegacyVersions(v, LEGACY_RANGE.from) >= 0 && compareLegacyVersions(v, LEGACY_RANGE.to) <= 0,
    )
    .sort(compareLegacyVersions);
  return {
    schemaVersion: 1,
    range: { from: LEGACY_RANGE.from, to: LEGACY_RANGE.to },
    generatedBy: "scripts/legacy-cleanup-inventory.ts",
    versions: tags.map((version) => ({
      version,
      commit: git("rev-list", "-n", "1", `v${version}`).trim(),
      cleanup: classify(`v${version}`),
    })),
  };
}

const inventory = build();
const text = `${JSON.stringify(inventory, null, 2)}\n`;
if (process.argv.includes("--check")) {
  if (readFileSync(out, "utf8") !== text) {
    console.error("legacy cleanup inventory differs from the tags; run: bun scripts/legacy-cleanup-inventory.ts");
    process.exit(1);
  }
  console.log(`ok: ${inventory.versions.length} versions`);
} else {
  writeFileSync(out, text);
  const counts = inventory.versions.reduce<Record<string, number>>((acc, v) => {
    acc[v.cleanup] = (acc[v.cleanup] ?? 0) + 1;
    return acc;
  }, {});
  console.log(`wrote ${inventory.versions.length} versions: ${JSON.stringify(counts)}`);
}
