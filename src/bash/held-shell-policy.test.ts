import { describe, expect, test } from "bun:test";
import { HELD_SHELL_TOOL_NAMES, heldShellCheck, sedScriptProblem } from "./held-shell-policy.js";
import type { AnalyzedCommand } from "./types.js";

const run = (name: string, ...argv: string[]) =>
  heldShellCheck(
    { name, word: name, argv, origin: "segment", text: `${name} ${argv.join(" ")}` } as AnalyzedCommand,
    true,
  );

/**
 * The class, by tool: every option of the executable floor's read-only tools that starts another program, writes
 * a file, reads a list of other files or follows links, as their manuals list them (GNU coreutils, findutils,
 * sed and ripgrep; BSD/macOS cat, date, find, head, ls, sed, sort, tail, uniq, wc). Each must be refused; the
 * allowed column is the everyday use that must keep working.
 */
const CLASS: Record<string, { refused: string[][]; allowed: string[][] }> = {
  cat: {
    refused: [["--weird"], ["-Z", "f"]],
    allowed: [
      ["-n", "f"],
      ["-bns", "f"],
    ],
  },
  head: {
    refused: [
      ["--follow", "f"],
      ["-x", "f"],
    ],
    allowed: [
      ["-n", "5", "f"],
      ["-n5", "f"],
      ["-5", "f"],
      ["-c", "100", "f"],
      ["--lines=3", "f"],
    ],
  },
  tail: {
    refused: [
      ["--weird", "f"],
      ["-x", "f"],
    ],
    allowed: [
      ["-n", "5", "f"],
      ["-f", "f"],
      ["-5", "f"],
      ["+3", "f"],
      ["--lines=3", "f"],
    ],
  },
  nl: {
    refused: [["--weird", "f"]],
    allowed: [
      ["-ba", "f"],
      ["-w", "3", "f"],
    ],
  },
  wc: {
    refused: [["--files0-from=list"], ["--files0-from", "list"], ["-x", "f"]],
    allowed: [
      ["-l", "f"],
      ["-lw", "f"],
    ],
  },
  ls: { refused: [["--weird"], ["-Y"]], allowed: [["-la"], ["-1R", "."], ["--color=never"], ["-I", "x*"]] },
  date: {
    refused: [
      ["-s", "2026-01-01"],
      ["--set=2026-01-01"],
      ["-f", "dates.txt"],
      ["--file=dates.txt"],
      ["-r", "f"],
      ["--reference=f"],
      ["0101000026"],
    ],
    allowed: [["+%Y-%m-%d"], ["-u", "+%H:%M"], ["-Iseconds"]],
  },
  sort: {
    refused: [
      ["-o", "out", "f"],
      ["-oout", "f"],
      ["--output=out", "f"],
      ["-T", "/tmp", "f"],
      ["--temporary-directory=/tmp", "f"],
      ["--compress-program=sh", "f"],
      ["--files0-from=list"],
      ["--random-source=f", "f"],
      ["--parallel=2", "f"],
    ],
    allowed: [
      ["-nr", "f"],
      ["-t,", "-k2", "f"],
      ["--key=2", "-u", "f"],
      ["-h", "f"],
    ],
  },
  uniq: {
    refused: [
      ["f", "out"],
      ["-x", "f"],
    ],
    allowed: [
      ["-c", "f"],
      ["-d", "f"],
      ["-f", "1", "f"],
    ],
  },
  find: {
    refused: [
      [".", "-exec", "cat", "{}", ";"],
      [".", "-execdir", "cat", "{}", "+"],
      [".", "-ok", "rm", "{}", ";"],
      [".", "-okdir", "rm", "{}", ";"],
      [".", "-delete"],
      [".", "-fprint", "out"],
      [".", "-fprint0", "out"],
      [".", "-fprintf", "out", "%p"],
      [".", "-fls", "out"],
      ["-L", "."],
      ["-H", "."],
      [".", "-follow"],
      ["-files0-from", "list"],
      [".", "-printf", "%p"],
    ],
    allowed: [
      [".", "-name", "*.txt"],
      [".", "-type", "f", "-maxdepth", "2"],
      ["-P", ".", "-newer", "f"],
      [".", "-print0"],
    ],
  },
  rg: {
    refused: [
      ["--pre=sh", "x", "f"],
      ["--pre", "sh", "x", "f"],
      ["--pre-glob=*", "x", "f"],
      ["-z", "x", "f"],
      ["--search-zip", "x", "f"],
      ["--hostname-bin=sh", "x", "f"],
      ["-L", "x", "f"],
      ["--follow", "x", "f"],
      ["--ignore-file=f", "x"],
      ["--files-from=f"],
    ],
    allowed: [
      ["-in", "x", "f"],
      ["--glob", "*.ts", "x"],
      ["-e", "a", "-e", "b", "f"],
      ["-f", "patterns", "f"],
      ["--json", "x"],
    ],
  },
  sed: {
    refused: [
      ["-i", "s/a/b/", "f"],
      ["-I", "", "s/a/b/", "f"],
      ["--in-place", "s/a/b/", "f"],
      ["-f", "script", "f"],
      ["-fscript", "f"],
      ["--file=script", "f"],
      ["1r/etc/hosts", "f"],
      ["1R/etc/hosts", "f"],
      ["w out", "f"],
      ["W out", "f"],
      ["1e id", "f"],
      ["e", "f"],
      ["s/a/b/w out", "f"],
      ["s/a/b/pw out", "f"],
      ["s/a/b/e", "f"],
      ["s/a/b/ge", "f"],
      ["-e", "p", "-e", "1rf", "f"],
      ["-e1rf", "f"],
      ["v", "f"],
    ],
    allowed: [
      ["-n", "1,5p", "f"],
      ["/x/d", "f"],
      ["-n", "/a/,/b/p", "f"],
      ["s|a|b|g;s/x/y/2", "f"],
      ["-E", "s/(a)+/\\1/", "f"],
      ["y/abc/xyz/", "f"],
      ["-n", "$=", "f"],
      ["-e", "1d", "-e", "$d", "f"],
    ],
  },
};

describe("held shell policy: the class of each tool, from its manual", () => {
  test("every tool of the class is on the list", () => {
    for (const tool of Object.keys(CLASS)) expect(HELD_SHELL_TOOL_NAMES).toContain(tool);
  });

  for (const [tool, { refused, allowed }] of Object.entries(CLASS)) {
    for (const argv of refused) {
      test(`refuses ${tool} ${argv.join(" ")}`, () => {
        expect(run(tool, ...argv).denial).toBeString();
      });
    }
    for (const argv of allowed) {
      test(`allows ${tool} ${argv.join(" ")}`, () => {
        const check = run(tool, ...argv);
        expect(check.denial).toBeUndefined();
      });
    }
  }

  test("a tool off the list is refused for a held person, and runs for a chat-grant person", () => {
    const curl = { name: "curl", word: "curl", argv: ["x"], origin: "segment", text: "curl x" } as AnalyzedCommand;
    expect(heldShellCheck(curl, true).denial).toBeString();
    expect(heldShellCheck(curl, false).denial).toBeUndefined();
  });

  test("words read as files are returned as paths", () => {
    expect(run("rg", "x", "a", "b").paths).toEqual(["a", "b"]);
    expect(run("rg", "-e", "x", "a").paths).toEqual(["a"]);
    expect(run("rg", "-fpat", "a").paths).toEqual(["pat", "a"]);
    expect(run("sed", "-n", "p", "a").paths).toEqual(["a"]);
    expect(run("find", ".", "-newer", "ref").paths).toEqual([".", "ref"]);
    expect(run("tail", "+3", "a").paths).toEqual(["a"]);
  });
});

describe("sed scripts", () => {
  test.each([["p"], ["1,5p"], ["/a/d"], ["s/a/b/"], ["s/a\\/b/c/g"], ["$!N"], [":a;N;ba"], ["1i hello"]])(
    "accepts %s",
    (script) => expect(sedScriptProblem(script)).toBeUndefined(),
  );
  test.each([
    ["r f"],
    ["1rf"],
    ["R f"],
    ["w f"],
    ["W f"],
    ["e"],
    ["1e id"],
    ["s/a/b/w f"],
    ["s/a/b/e"],
    ["v"],
    ["s/a/b"],
  ])("refuses %s", (script) => expect(sedScriptProblem(script)).toBeString());
});
