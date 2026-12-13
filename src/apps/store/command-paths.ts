/**
 * A store app runs from its approved copy (spec apps/store, "Package and
 * classes" and "Discovery and run"). The router runs every command with the
 * installed folder as its working directory and checks that folder's tree hash
 * before each run, but it passes the command's own arguments through as they
 * are: `bun /home/me/checkout/cli.ts` would run a file the hash never covered,
 * which anyone who can write that checkout controls after the owner approved
 * the copy.
 *
 * So a command of a store app must not name a file outside its package in the
 * forms this check reads: the executable is either a bare name looked up in
 * PATH (`bun`, `node`, `ravi`) or a path relative to the app folder, and no
 * static argument (a token, or the value after `=` in a token starting with
 * `-`) is an absolute path, a home path (`~`) or a path that climbs out with
 * `..`. `ravi` itself is resolved by the router to the running CLI and is
 * exempt. It is a static check of token forms, not a guarantee: a value glued
 * to a short flag, a `file:` URL, an `env VAR=/abs` assignment, a compound
 * value or inline code (`sh -c`, `bun -e`) pass, and so does whatever the
 * app's own code reads (spec apps/store lists these). The check reads the
 * manifest only: it never runs the app.
 */

import { basename } from "node:path";
import { collectAppCommandSites } from "./classify.js";
import { parseRaviAppCommand } from "../command.js";
import type { RaviAppManifest } from "../types.js";

export const APP_COMMAND_OUTSIDE_PACKAGE = "APP_COMMAND_OUTSIDE_PACKAGE";

export interface AppCommandEscape {
  /** Where the command is declared, e.g. `operations.backlog.add.command`. */
  site: string;
  /** The token that names a file outside the package. */
  token: string;
}

/** Whether a path value names a file outside the app folder. */
function escapeOf(value: string): boolean {
  if (value.startsWith("/") || value.startsWith("~")) return true;
  // A relative path that climbs out (`../x`, `a/../../x`) or is only `..`.
  return value.split("/").includes("..");
}

/** The value a token carries as a path: the token itself, or what follows `=` in `--flag=value`. */
function pathValuesOf(token: string): string[] {
  const values = [token];
  if (token.startsWith("-")) {
    const eq = token.indexOf("=");
    if (eq > 0) values.push(token.slice(eq + 1));
  }
  return values;
}

/** The router runs `ravi` as the running CLI, never the file the token names (see resolveRaviAppCommand). */
function isRaviExecutable(executable: string): boolean {
  return executable === "ravi" || basename(executable) === "ravi";
}

/**
 * Every token, in every command the manifest declares, that names a file
 * outside the app folder. Empty when the app runs only from its own copy.
 * A command that does not parse is left to the manifest check.
 */
export function appCommandEscapes(manifest: RaviAppManifest): AppCommandEscape[] {
  const escapes: AppCommandEscape[] = [];
  for (const site of collectAppCommandSites(manifest)) {
    let template: ReturnType<typeof parseRaviAppCommand>;
    try {
      template = parseRaviAppCommand(site.command);
    } catch {
      // no-cause: an unparseable command is reported by the manifest validation for the same site.
      continue;
    }
    if (isRaviExecutable(template.executable)) continue;
    const tokens = [
      template.executable,
      ...template.argv.filter((_, index) => index !== template.argsPlaceholderIndex),
    ];
    for (const token of tokens) {
      if (pathValuesOf(token).some(escapeOf)) escapes.push({ site: site.path, token });
    }
  }
  return escapes;
}

/** One line per escape, for `apps verify`, `apps check` and refusals. */
export function describeAppCommandEscapes(escapes: readonly AppCommandEscape[]): string[] {
  return escapes.map(
    (escape) =>
      `${escape.site} names ${escape.token}, outside the app folder; name files relative to it (for example \`bun ./cli.ts\`)`,
  );
}

/** The fix the operator applies: the same command with paths relative to the app folder. */
export const APP_COMMAND_OUTSIDE_PACKAGE_HINT =
  "Every file an app command names must be inside the installed app folder, which is its working directory: write `bun ./cli.ts {args}`, not `bun /path/to/checkout/cli.ts {args}` (and a bare executable name, `python3`, not `/usr/bin/python3`), then install the corrected folder again (`ravi apps install --from <folder> --allow-code --execute`; an app that runs `bun` is a `code` app).";
