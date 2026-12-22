// Keeps in a production node_modules only what the bundles load at run time:
// EXTERNALS (src/distribution/artifact.ts) plus this platform's native packages,
// and their dependency closure resolved the way Node/Bun resolve it (nearest
// node_modules first). Every other package is already inside dist/ and is
// removed. The packaged package.json keeps as `dependencies` only EXTERNALS
// (same ranges), which is what the offline verifier walks; if the closure here
// missed anything, the packer's verifyOffline fails the build.
//
//   bun scripts/release/prune-to-externals.ts <tree>
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { EXTERNALS, hostPlatform } from "../../src/distribution/artifact.js";

const tree = process.argv[2];
if (!tree || !existsSync(join(tree, "package.json"))) throw new Error("usage: prune-to-externals <tree>");
const [os, cpu] = hostPlatform().split("-");
const NATIVE = ["@opentui/core-", "@anthropic-ai/claude-agent-sdk-"].map(prefix => prefix + os + "-" + cpu);

type Pkg = { name: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>; peerDependenciesMeta?: Record<string, { optional?: boolean }> };
const read = (dir: string): Pkg => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

// Resolve `name` from package directory `from` (relative to tree), nearest first.
function resolve(from: string, name: string): string | null {
  for (let dir = from; ; dir = dirname(dir)) {
    const candidate = join(dir, "node_modules", name);
    if (existsSync(join(tree, candidate, "package.json"))) return candidate;
    if (dir === "." || dir === "" || dir === "/") return null;
  }
}

const keep = new Set<string>();
function visit(dir: string) {
  if (keep.has(dir)) return;
  keep.add(dir);
  const pkg = read(join(tree, dir));
  const wanted = { ...pkg.dependencies, ...pkg.optionalDependencies };
  for (const [name] of Object.entries(pkg.peerDependencies ?? {})) {
    if (!pkg.peerDependenciesMeta?.[name]?.optional) wanted[name] ??= "*";
  }
  for (const name of Object.keys(wanted)) {
    const found = resolve(dir, name);
    if (found) visit(found); // optional dependencies for other platforms are absent: fine
    else if (pkg.dependencies?.[name]) throw new Error(`unresolved dependency ${name} of ${dir || "root"}`);
  }
}
for (const name of [...EXTERNALS, ...NATIVE]) {
  const found = resolve(".", name);
  if (!found) throw new Error(`missing runtime external ${name}`);
  visit(found);
}

// Remove every package directory not kept (top level, scoped and nested).
let removedPackages = 0;
function sweep(modules: string) {
  for (const entry of readdirSync(join(tree, modules))) {
    if (entry.startsWith(".")) continue;
    const path = join(modules, entry);
    if (!lstatSync(join(tree, path)).isDirectory()) continue;
    const roots = entry.startsWith("@") ? readdirSync(join(tree, path)).map(n => join(path, n)) : [path];
    for (const dir of roots) {
      if (!existsSync(join(tree, dir, "package.json"))) continue;
      if (!keep.has(dir)) {
        rmSync(join(tree, dir), { recursive: true, force: true });
        removedPackages++;
        continue;
      }
      if (existsSync(join(tree, dir, "node_modules"))) sweep(join(dir, "node_modules"));
    }
    if (entry.startsWith("@") && readdirSync(join(tree, path)).length === 0) rmSync(join(tree, path), { recursive: true });
  }
}
sweep("node_modules");

// The packaged manifest declares only the externals, with the original ranges.
const rootPkg = JSON.parse(readFileSync(join(tree, "package.json"), "utf8"));
const deps: Record<string, string> = {};
for (const name of EXTERNALS) {
  if (typeof rootPkg.dependencies?.[name] !== "string") throw new Error(`external ${name} not in package.json`);
  deps[name] = rootPkg.dependencies[name];
}
rootPkg.dependencies = deps;
delete rootPkg.devDependencies;
writeFileSync(join(tree, "package.json"), JSON.stringify(rootPkg, null, 2) + "\n");
console.log(JSON.stringify({ kept: keep.size, removedPackages, externals: EXTERNALS, native: NATIVE,
  sample: [...keep].slice(0, 5).map(d => relative(".", d)) }));
