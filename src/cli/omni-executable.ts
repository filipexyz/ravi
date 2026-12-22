/**
 * Finds the `omni` CLI that `ravi media send` runs.
 *
 * The daemon is started by whoever ran `ravi daemon start` or `ravi update`, and PM2 hands the new
 * process that caller's environment. A non-interactive SSH shell has no `~/.bun/bin` in its PATH
 * (a bun install adds it from `.bashrc`, which such a shell does not read), so a daemon started from
 * one cannot find an `omni` that `bun add -g` put there, although the same binary works from every
 * login shell. The lookup therefore does not depend on the PATH alone.
 *
 * Order: an explicit `OMNI_CLI_PATH`, then the PATH, then the places a global bun install puts
 * binaries (`$BUN_INSTALL/bin`, `~/.bun/bin`, the directory of the runtime running Ravi).
 */

import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

/** Names the `omni` binary to run, for an install that keeps it somewhere none of the defaults reach. */
export const OMNI_CLI_PATH_ENV = "OMNI_CLI_PATH";

export type OmniExecutableSource = "env" | "path" | "bun-install" | "home-bun" | "runtime-dir";

export type OmniExecutableResolution =
  | { found: true; path: string; source: OmniExecutableSource }
  | { found: false; searched: string[] };

export interface OmniExecutableSeams {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** The runtime executable (`process.execPath`). */
  execPath?: string;
  isExecutable?: (path: string) => boolean;
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    // no-cause: a missing or unreadable candidate is one place the search did not find omni; the caller reports every place it looked.
    return false;
  }
}

export function resolveOmniExecutable(seams: OmniExecutableSeams = {}): OmniExecutableResolution {
  const env = seams.env ?? process.env;
  const isExecutable = seams.isExecutable ?? isExecutableFile;
  const searched: string[] = [];

  const explicit = env[OMNI_CLI_PATH_ENV]?.trim();
  if (explicit) {
    searched.push(`${OMNI_CLI_PATH_ENV}=${explicit}`);
    if (isAbsolute(explicit) && isExecutable(explicit)) return { found: true, path: explicit, source: "env" };
  } else {
    searched.push(`${OMNI_CLI_PATH_ENV} (not set)`);
  }

  const pathValue = env.PATH ?? "";
  searched.push(`PATH=${pathValue || "(empty)"}`);
  for (const dir of pathValue.split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, "omni");
    if (isExecutable(candidate)) return { found: true, path: candidate, source: "path" };
  }

  const home = seams.home ?? homedir();
  const execPath = seams.execPath ?? process.execPath;
  const bunInstall = env.BUN_INSTALL?.trim();
  const fallbacks: Array<{ path: string; source: OmniExecutableSource }> = [];
  if (bunInstall && isAbsolute(bunInstall))
    fallbacks.push({ path: join(bunInstall, "bin", "omni"), source: "bun-install" });
  fallbacks.push({ path: join(home, ".bun", "bin", "omni"), source: "home-bun" });
  if (isAbsolute(execPath)) fallbacks.push({ path: join(dirname(execPath), "omni"), source: "runtime-dir" });

  const seen = new Set<string>();
  for (const fallback of fallbacks) {
    if (seen.has(fallback.path)) continue;
    seen.add(fallback.path);
    searched.push(fallback.path);
    if (isExecutable(fallback.path)) return { found: true, path: fallback.path, source: fallback.source };
  }

  return { found: false, searched };
}

export function omniNotFoundMessage(searched: readonly string[]): string {
  return (
    "omni CLI not found. Looked in: " +
    searched.join("; ") +
    `. Install it (bun add -g @automagik/omni) or set ${OMNI_CLI_PATH_ENV} to its absolute path.`
  );
}

/**
 * The environment `omni` runs with. A binary found outside the PATH may be a script whose shebang
 * names an interpreter that sits next to it (`#!/usr/bin/env bun` in a global bun install), so its
 * own directory goes first on the child's PATH.
 */
export function omniChildPath(
  resolution: Extract<OmniExecutableResolution, { found: true }>,
  pathValue: string | undefined,
): string | undefined {
  if (resolution.source === "path") return pathValue;
  return [dirname(resolution.path), pathValue].filter((part): part is string => Boolean(part)).join(delimiter);
}
