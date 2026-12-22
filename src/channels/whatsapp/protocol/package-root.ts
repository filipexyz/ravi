import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Where the installed package starts, for the WhatsApp sidecar lookup.
 *
 * The same module runs from two layouts: the source tree (`<root>/src/channels/whatsapp/driver.ts`) and the bundle the
 * package ships (`<root>/dist/bundle/index.js`, where `<root>` sits inside `node_modules/ravi.bot` for a global or local
 * install). A fixed number of `..` is right for one and wrong for the other, so this walks up from the module until it
 * finds the package itself.
 */

export const PACKAGE_NAME = "ravi.bot";
const MAX_LEVELS = 10;

export interface PackageRootFs {
  exists(path: string): boolean;
  readText(path: string): string;
}

const realFs: PackageRootFs = {
  exists: (path) => existsSync(path),
  readText: (path) => readFileSync(path, "utf8"),
};

function isRavi(fs: PackageRootFs, dir: string): boolean {
  const manifest = join(dir, "package.json");
  if (!fs.exists(manifest)) return false;
  try {
    const parsed: unknown = JSON.parse(fs.readText(manifest));
    return typeof parsed === "object" && parsed !== null && (parsed as { name?: unknown }).name === PACKAGE_NAME;
  } catch {
    // no-cause: A manifest that cannot be read or parsed only means this directory is not the package; the walk goes on upward.
    return false;
  }
}

/**
 * The package root for a module URL: the closest directory above it whose `package.json` is `ravi.bot`, else the closest
 * one that carries `dist/sidecars/whatsapp`, else the source-tree guess (three levels up) so the caller still gets a path
 * to report as "not found" instead of an exception.
 */
export function packageRootFrom(moduleUrl: string, fs: PackageRootFs = realFs): string {
  const start = dirname(fileURLToPath(moduleUrl));
  let dir = start;
  for (let level = 0; level < MAX_LEVELS; level += 1) {
    if (isRavi(fs, dir) || fs.exists(join(dir, "dist", "sidecars", "whatsapp"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return resolve(start, "..", "..", "..");
}
