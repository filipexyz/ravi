/**
 * Held turns and the agent's workspace (security review of #1089, B2). The paths read here come from host records
 * (an app manifest's folder, the agent's configured cwd) and the turn's own cwd, only to decide containment: nothing a
 * command names is opened for its content on behalf of the caller, so this module is outside the caller-file-read
 * ratchet's scope (`src/cli`, `src/sdk`, `src/apps`, `src/artifacts`). It lives under `src/permissions/source/` because it also reads the turn's held mark (I5).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { RaviAppManifestRecord } from "../../apps/types.js";
import { safeRealpathSync } from "../../fs/safe-realpath.js";
import { dbGetAgent, dbGetContext, type ContextRecord } from "../../router/router-db.js";
import { isTurnHeldBelowAgent } from "./hold.js";

function realDir(path: string): string | null {
  try {
    return existsSync(path) ? safeRealpathSync(path) : null;
  } catch {
    // no-cause: an unreadable path is treated as unknown, never as a match.
    return null;
  }
}

function expandUserPath(path: string): string {
  const home = process.env.HOME?.trim() || homedir();
  if (path === "~") return home;
  return path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

function isInside(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** Literal import, export-from, dynamic import and require specifiers of a source file. */
const IMPORT_SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["'`]([^"'`]+)["'`]/g;
const APP_SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".jsx"];
export const APP_SCAN_FILE_LIMIT = 500;
/** A composition chain deeper than this is not proven unheld. */
export const HELD_LINEAGE_MAX_DEPTH = 32;

/**
 * True when a relative or absolute import in the app's own source files resolves
 * inside one of `roots`. An app outside the workspace whose `cli.ts` imports
 * `../../workspace/x.ts` would otherwise run code the held person can edit. A scan
 * that cannot finish (too many files, unreadable tree) counts as reaching the roots.
 */
function appImportsReachRoots(appDir: string, roots: string[]): boolean {
  const stack = [appDir];
  let files = 0;
  try {
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
          continue;
        }
        if (!APP_SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
        if (++files > APP_SCAN_FILE_LIMIT) return true;
        const source = readFileSync(full, "utf8");
        for (const match of source.matchAll(IMPORT_SPECIFIER)) {
          const spec = match[1]!;
          if (!spec.startsWith(".") && !isAbsolute(spec)) continue;
          const target = resolve(dirname(full), spec);
          const real = realDir(target) ?? realDir(dirname(target)) ?? target;
          if (roots.some((root) => isInside(real, root))) return true;
        }
      }
    }
  } catch {
    // no-cause: a tree we cannot read is not proven safe.
    return true;
  }
  return false;
}

/**
 * True when the app's code is, or may be, inside a workspace a held turn can write:
 * the agent's cwd and the turn's own cwd (the Codex `workspace-write` roots). Such an
 * app never counts as trusted for a held turn and never runs from one: the person
 * could edit its code and have it run outside the sandbox (security review of #1089,
 * B2). Fails closed: a workspace or app folder that does not resolve counts as inside.
 */
export function appLivesInHeldWorkspace(
  record: Pick<RaviAppManifestRecord, "path">,
  context: Pick<ContextRecord, "agentId"> | null | undefined,
  options: { cwd?: string } = {},
): boolean {
  const agentCwd = context?.agentId ? dbGetAgent(context.agentId)?.cwd : undefined;
  const candidates = [agentCwd, options.cwd].filter((value): value is string => !!value?.trim());
  if (candidates.length === 0) return true;
  const roots: string[] = [];
  for (const candidate of candidates) {
    const root = realDir(expandUserPath(candidate.trim()));
    if (!root) return true;
    roots.push(root);
  }
  const appDir = realDir(dirname(record.path));
  if (!appDir) return true;
  if (roots.some((root) => isInside(appDir, root))) return true;
  return appImportsReachRoots(appDir, roots);
}

/**
 * Is this turn, or any context it was composed from, held below its agent? Fails closed: a parent id whose
 * record cannot be found, or a chain deeper than any real composition, is not proven unheld.
 */
export function heldInLineage(context: ContextRecord): boolean {
  let current: ContextRecord = context;
  for (let depth = 0; depth < HELD_LINEAGE_MAX_DEPTH; depth++) {
    if (isTurnHeldBelowAgent(current)) return true;
    const parentId: unknown = current.metadata?.parentContextId;
    if (typeof parentId !== "string" || !parentId) return false;
    const parent = dbGetContext(parentId);
    if (!parent) return true;
    current = parent;
  }
  return true;
}
