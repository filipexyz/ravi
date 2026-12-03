/**
 * Ratchet for daemon-side file reads (spec cli/context): a command whose
 * handler takes a caller-named path and reads the filesystem runs in the daemon
 * with the daemon's own filesystem authority, so it must pass the path through
 * `resolveCallerPath` / `assertCallerFileAccess` (caller-cwd.ts). A command file
 * that does neither must be listed below with the reason no turn reaches the
 * read. A new command that reads a caller path without the check fails here.
 */

import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const COMMANDS_DIR = join(import.meta.dir, "commands");

/** Files allowed to read a path argument without the caller check, and why no turn reaches the read. */
const NO_CALLER_CHECK_ALLOWED: Record<string, string> = {
  "permissions.ts":
    "`inventory --code --root` is operator-only (callerIsAgentOrRemote refuses a turn or a remote caller).",
};

// A path-like CLI argument: `--x <path|file|dir|folder...>` or an @Arg named path/file/dir or ending in Path/File/Dir.
const PATH_ARGUMENT =
  /@(?:Arg|Option)\(\s*(?:\{[^}]*?flags:\s*"[^"]*<(?:path|file|dir|folder)[^>]*>|"(?:path|file|dir|folder|[a-z]\w*(?:Path|File|Dir|Folder))")/s;
// A filesystem read that would follow such a path.
const FS_READ =
  /\b(?:readFileSync|existsSync|statSync|lstatSync|createReadStream|readdirSync|openSync|copyFileSync)\(|Bun\.file\(/;
const CALLER_CHECK = /\b(?:resolveCallerPath|assertCallerFileAccess)\(/;
// Comments and string/template literals cannot make a check "present": a call that only appears in a
// comment (`// resolveCallerPath(x)`) or a string is not a call. The check is searched in code only.
const COMMENTS_AND_LITERALS =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`\\])*`|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g;

function hasCallerCheck(source: string): boolean {
  return CALLER_CHECK.test(source.replace(COMMENTS_AND_LITERALS, " "));
}

function commandFiles(): string[] {
  return readdirSync(COMMANDS_DIR)
    .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
    .sort();
}

function uncheckedPathReaders(): string[] {
  return commandFiles().filter((name) => {
    const source = readFileSync(join(COMMANDS_DIR, name), "utf8");
    return PATH_ARGUMENT.test(source) && FS_READ.test(source) && !hasCallerCheck(source);
  });
}

describe("daemon-side file read ratchet", () => {
  it("every command file that reads a caller-named path checks the caller's file authority", () => {
    const unexplained = uncheckedPathReaders().filter((name) => !(name in NO_CALLER_CHECK_ALLOWED));
    expect(unexplained).toEqual([]);
  });

  it("the allowlist holds no stale entry", () => {
    const unchecked = new Set(uncheckedPathReaders());
    const stale = Object.keys(NO_CALLER_CHECK_ALLOWED).filter((name) => !unchecked.has(name));
    expect(stale).toEqual([]);
  });

  it("detects a handler that reads a caller path without the check (self-test)", () => {
    const sample = `
      async send(@Arg("filePath", { description: "x" }) filePath: string) {
        if (!existsSync(resolve(filePath))) fail("missing");
      }`;
    expect(PATH_ARGUMENT.test(sample) && FS_READ.test(sample) && !hasCallerCheck(sample)).toBe(true);
    const option = `@Option({ flags: "--body-file <path>", description: "x" }) bodyFile?: string; readFileSync(bodyFile)`;
    expect(PATH_ARGUMENT.test(option) && FS_READ.test(option)).toBe(true);
    // A name that only contains "file" (profile) is not a path argument.
    expect(PATH_ARGUMENT.test(`@Arg("profile", { description: "x" })`)).toBe(false);
  });

  it("a check that only appears in a comment or a string does not count (evasion self-test)", () => {
    const real = `const path = resolveCallerPath(raw, "read"); readFileSync(path);`;
    expect(hasCallerCheck(real)).toBe(true);
    expect(hasCallerCheck(`const path = raw; // resolveCallerPath(raw)\nreadFileSync(path);`)).toBe(false);
    expect(hasCallerCheck(`/* resolveCallerPath( */ const path = raw; readFileSync(path);`)).toBe(false);
    expect(hasCallerCheck(`const note = "resolveCallerPath(raw)"; readFileSync(raw);`)).toBe(false);
    expect(hasCallerCheck("const note = `assertCallerFileAccess(x)`; readFileSync(raw);")).toBe(false);
    // A real call after a comment still counts, and a URL in a string does not swallow the next line.
    expect(hasCallerCheck(`const u = "http://x/y"; // note\nconst p = resolveCallerPath(raw, "read");`)).toBe(true);
  });
});
