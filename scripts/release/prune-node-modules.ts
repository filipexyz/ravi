// Removes from a production node_modules what the runtime never loads:
// type declarations, source maps and documentation, but only inside packages
// that still keep runtime code (.js/.mjs/.cjs/.json/.node/.wasm or extensionless
// binaries). Types-only packages stay whole (the offline verifier requires every
// production dependency to keep content). `typescript` stays whole: its compiler
// reads lib.*.d.ts at run time. TypeScript sources (*.ts that are not .d.ts) stay:
// a package may export them for Bun.
//
//   bun scripts/release/prune-node-modules.ts <node_modules dir>
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";


const KEEP_WHOLE = new Set(["typescript"]);
const DROP = [/\.d\.[mc]?ts$/, /\.d\.[mc]?ts\.map$/, /\.[mc]?js\.map$/, /\.css\.map$/, /\.(md|markdown)$/i];
const KEEP_DOC = /^(readme|licen[cs]e|notice|copying)/i;
const RUNTIME = /\.([mc]?js|json|node|wasm)$/;

// A file counts as runtime code only by extension, or when it has no extension
// and is not a license/readme/notice (type-fest ships `license-mit`: counting it
// as code emptied that types-only package and the offline verifier refused it).
export function isRuntimeFile(base: string) {
  if (base === "package.json" || KEEP_DOC.test(base)) return false;
  return RUNTIME.test(base) || !base.includes(".");
}

let removed = 0;
let packages = 0;

function files(dir: string, out: string[]) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      if (name !== "node_modules") files(path, out);
    } else if (stat.isFile()) out.push(path);
  }
  return out;
}

function prunePackage(dir: string, name: string) {
  packages++;
  if (KEEP_WHOLE.has(name)) return;
  const all = files(dir, []);
  const runtime = all.some(f => isRuntimeFile(f.slice(f.lastIndexOf("/") + 1)));
  if (!runtime) return;
  for (const f of all) {
    const base = f.slice(f.lastIndexOf("/") + 1);
    if (base === "package.json" || KEEP_DOC.test(base)) continue;
    if (DROP.some(re => re.test(base))) {
      rmSync(f);
      removed++;
    }
  }
}

// Every package root under this node_modules (and nested node_modules).
function walk(modules: string) {
  for (const entry of readdirSync(modules)) {
    if (entry.startsWith(".")) continue;
    const path = join(modules, entry);
    if (!lstatSync(path).isDirectory()) continue;
    const roots = entry.startsWith("@")
      ? readdirSync(path).map(n => [join(path, n), `${entry}/${n}`] as const)
      : [[path, entry] as const];
    for (const [dir, name] of roots) {
      if (!lstatSync(dir).isDirectory()) continue;
      try { lstatSync(join(dir, "package.json")); } catch { continue; }
      prunePackage(dir, name);
      try {
        if (lstatSync(join(dir, "node_modules")).isDirectory()) walk(join(dir, "node_modules"));
      } catch {}
    }
  }
}

export function pruneNodeModules(root: string) {
  removed = 0;
  packages = 0;
  if (!lstatSync(root).isDirectory()) throw new Error("usage: prune-node-modules <node_modules>");
  walk(root);
  return { packages, removed };
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error("usage: prune-node-modules <node_modules>");
  console.log(JSON.stringify(pruneNodeModules(root)));
}
