import { describe, expect, test } from "bun:test";
import {
  HELD_SHELL_OPTION_SPECS,
  HELD_SHELL_TOOL_NAMES,
  HELD_SHELL_VALUED_LETTERS,
  heldShellCheck,
  sedScriptProblem,
} from "./held-shell-policy.js";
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
      ["-f", "f"],
      ["-F", "f"],
      ["--follow", "f"],
      ["--pid=1", "f"],
      ["-b", "1", "f"],
      ["-5f", "f"],
    ],
    allowed: [
      ["-n", "5", "f"],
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
  ls: {
    refused: [
      ["--weird"],
      ["-Y"],
      ["-L"],
      ["-I", "/etc"],
      ["-lRI", "/etc"],
      ["-D", "/etc"],
      ["-H"],
      ["--dereference"],
      ["--dereference-command-line"],
    ],
    allowed: [["-la"], ["-1R", "."], ["--color=never"], ["--ignore=x*"]],
  },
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
    // --files and --type-list: no pattern, every operand is a path (checked by the caller).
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
    const gitC = {
      name: "git",
      word: "git",
      argv: ["-C", "/etc", "status"],
      origin: "segment",
      text: "git -C /etc status",
    } as AnalyzedCommand;
    expect(heldShellCheck(gitC, false).paths).toEqual(["/etc"]);
  });

  test("words read as files are returned as paths", () => {
    expect(run("rg", "x", "a", "b").paths).toEqual(["x", "a", "b", "."]);
    expect(run("rg", "-e", "x", "a").paths).toEqual(["a", "."]);
    expect(run("rg", "-fpat", "a").paths).toEqual(["pat", "a", "."]);
    expect(run("sed", "-n", "p", "a").paths).toEqual(["p", "a"]);
    expect(run("find", ".", "-newer", "ref").paths).toEqual([".", "ref"]);
    // `+3` is a count to some tails and a file to others: checked as a path.
    expect(run("tail", "+3", "a").paths).toEqual(["+3", "a"]);
    expect(run("rg", "--files", "/etc").paths).toEqual(["/etc", "."]);
    expect(run("rg", "pattern", "a").paths).toEqual(["pattern", "a", "."]);
    expect(run("sed", "1,5p", "a").paths).toEqual(["1,5p", "a"]);
    expect(run("rg", "--files", "--hidden", "a", "b").paths).toEqual(["a", "b", "."]);
    expect(run("ravi", "sessions", "report", "--body-file", "/x/y.md", "hi").paths).toEqual(["/x/y.md"]);
    expect(run("ravi", "pages", "ship", "--html=./p.html").paths).toEqual(["./p.html"]);
    expect(run("ravi", "specs", "get", "/reset").paths).toEqual(["/reset"]);
    expect(run("ravi", "bases", "add", "--body-file", "sub/../../x").paths).toEqual(["sub/../../x"]);
    // rg with no path searches the working directory.
    expect(run("rg", "--hidden", "-e", "x").paths).toEqual(["."]);
    // An option whose value is optional takes it only after `=`: the next word is an operand.
    expect(run("ls", "--color", "/x").paths).toEqual(["/x"]);
    expect(run("ls", "--color=auto", "/x").paths).toEqual(["/x"]);
    expect(run("uniq", "--group", "/x").paths).toEqual(["/x"]);
    // After a file BSD stops reading options: the option word and its separate value are files there.
    expect(run("head", "a", "-n", "/x").paths).toEqual(["-n", "/x", "a"]);
    expect(run("sort", "a", "--key", "/x").paths).toEqual(["--key", "/x", "a"]);
    expect(run("ravi", "tasks", "create", "--body-file=link.json").pathsIfPresent).toContain("link.json");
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

/**
 * The matrix: for each listed tool, what else changes what it does besides its options. Environment variables are
 * all refused in a confined turn (the hook refuses any assignment before the tool), so no row depends on them.
 * Configuration files: rg reads one only through RIPGREP_CONFIG_PATH (refused) and ignore files that only filter;
 * sed, sort, uniq, wc, cat, head, tail, nl, ls, date and find read none. Subcommands: only ravi has them, and the
 * daemon authorizes each one for the turn. git, xargs and the interpreters are not on the list (withheld).
 */
const MATRIX: Record<string, { env: string; configFiles: string; subcommands: string }> = {
  cat: { env: "none used", configFiles: "none", subcommands: "none" },
  head: { env: "none used", configFiles: "none", subcommands: "none" },
  tail: { env: "none used", configFiles: "none", subcommands: "none" },
  nl: { env: "none used", configFiles: "none", subcommands: "none" },
  wc: { env: "none used", configFiles: "none", subcommands: "none" },
  ls: { env: "LS_COLORS, CLICOLOR, COLUMNS (display only; refused anyway)", configFiles: "none", subcommands: "none" },
  date: { env: "TZ (refused)", configFiles: "none", subcommands: "none" },
  sort: { env: "TMPDIR, LC_* (refused)", configFiles: "none", subcommands: "none" },
  uniq: { env: "LC_* (refused)", configFiles: "none", subcommands: "none" },
  find: { env: "none that runs a program", configFiles: "none", subcommands: "none" },
  rg: {
    env: "RIPGREP_CONFIG_PATH (refused)",
    configFiles: ".ignore/.rgignore/.gitignore (filters only)",
    subcommands: "none",
  },
  sed: { env: "POSIXLY_CORRECT (refused)", configFiles: "none", subcommands: "none" },
  ravi: {
    env: "RAVI_* (refused by the identity guard)",
    configFiles: "daemon-side",
    subcommands: "authorized per turn by the daemon",
  },
};

describe("the matrix covers every listed tool", () => {
  test("every tool on the list has a row", () => {
    const listed = HELD_SHELL_TOOL_NAMES.filter(
      (name) => !["pwd", "echo", "printf", "true", "false", "test", "["].includes(name),
    );
    expect(Object.keys(MATRIX).sort()).toEqual([...listed].sort());
  });
});

/**
 * Arity of every value-taking letter on both platforms, from the manuals (macOS/BSD and GNU/Linux). A letter that is
 * a flag on one platform and takes a value on the other would swallow a path operand there; each one here takes a
 * value on both, or is an invalid option on the other (the command fails, nothing is read).
 */
const ARITY: Record<string, Record<string, { bsd: "value" | "invalid"; gnu: "value" | "invalid" }>> = {
  head: { n: { bsd: "value", gnu: "value" }, c: { bsd: "value", gnu: "value" } },
  // tail -b is off the list: GNU reads it as the obsolete `-b` with no value (found by the oracle).
  tail: { n: { bsd: "value", gnu: "value" }, c: { bsd: "value", gnu: "value" } },
  nl: Object.fromEntries([..."bdfhilnsvw"].map((letter) => [letter, { bsd: "value" as const, gnu: "value" as const }])),
  sort: { k: { bsd: "value", gnu: "value" }, t: { bsd: "value", gnu: "value" }, S: { bsd: "value", gnu: "value" } },
  uniq: { f: { bsd: "value", gnu: "value" }, s: { bsd: "value", gnu: "value" }, w: { bsd: "invalid", gnu: "value" } },
  // ripgrep is one program on every platform.
  rg: Object.fromEntries(
    [..."egtTABCmMjdrEf"].map((letter) => [letter, { bsd: "value" as const, gnu: "value" as const }]),
  ),
  sed: { e: { bsd: "value", gnu: "value" } },
  ls: {},
  cat: {},
  wc: {},
};

describe("value-taking letters have the same arity on BSD and GNU", () => {
  for (const [tool, letters] of Object.entries(HELD_SHELL_VALUED_LETTERS)) {
    test(`${tool}: ${letters || "(none)"}`, () => {
      const table = ARITY[tool];
      expect(table).toBeDefined();
      for (const letter of letters) expect(table?.[letter], `${tool} -${letter}`).toBeDefined();
      expect(
        Object.keys(table ?? {})
          .sort()
          .join(""),
      ).toBe([...letters].sort().join(""));
    });
  }
});

/**
 * Arity of every long option that takes a value, from the manuals: GNU `--help` (`--name=X` required, `--name[=X]`
 * optional) and the BSD/macOS man pages. `optional` on either side means the value comes only after `=` there, so the
 * table must list it as optional (the next word is an operand, checked as a path); `value` means both require it, or
 * one lacks the option and fails. `held-shell-oracle.test.ts` runs each row on the real binaries.
 */
type LongArity = "value" | "optional";
const LONG_ARITY: Record<string, Record<string, LongArity>> = {
  cat: {},
  head: { lines: "value", bytes: "value" },
  tail: { lines: "value", bytes: "value" },
  nl: Object.fromEntries(
    [
      "body-numbering",
      "section-delimiter",
      "footer-numbering",
      "header-numbering",
      "line-increment",
      "join-blank-lines",
      "number-format",
      "number-separator",
      "starting-line-number",
      "number-width",
    ].map((name) => [name, "value" as const]),
  ),
  wc: { total: "value" },
  ls: {
    classify: "optional",
    color: "optional",
    hyperlink: "optional",
    ...Object.fromEntries(
      [
        "block-size",
        "format",
        "hide",
        "indicator-style",
        "ignore",
        "quoting-style",
        "sort",
        "time",
        "time-style",
        "tabsize",
        "width",
      ].map((name) => [name, "value" as const]),
    ),
  },
  sort: { key: "value", "field-separator": "value", "buffer-size": "value", sort: "value" },
  uniq: {
    "all-repeated": "optional",
    group: "optional",
    "skip-fields": "value",
    "skip-chars": "value",
    "check-chars": "value",
  },
  // ripgrep is one program on every platform and has no optional values.
  rg: Object.fromEntries(
    (HELD_SHELL_OPTION_SPECS.rg?.longValued ?? [])
      .concat(HELD_SHELL_OPTION_SPECS.rg?.longFileValued ?? [])
      .map((name) => [name, "value" as const]),
  ),
  sed: { expression: "value", "line-length": "value" },
};

describe("long options with a value: required vs optional, from the manuals", () => {
  for (const [tool, spec] of Object.entries(HELD_SHELL_OPTION_SPECS)) {
    test(tool, () => {
      const table = LONG_ARITY[tool] ?? {};
      const required = [...(spec.longValued ?? []), ...(spec.longFileValued ?? [])].sort();
      const optional = [...(spec.longOptional ?? [])].sort();
      expect(required).toEqual(
        Object.keys(table)
          .filter((name) => table[name] === "value")
          .sort(),
      );
      expect(optional).toEqual(
        Object.keys(table)
          .filter((name) => table[name] === "optional")
          .sort(),
      );
    });
  }

  test("an optional value never takes the next word", () => {
    for (const [tool, spec] of Object.entries(HELD_SHELL_OPTION_SPECS)) {
      for (const name of spec.longOptional ?? []) {
        expect(run(tool, `--${name}`, "/outside").paths, `${tool} --${name}`).toContain("/outside");
      }
    }
  });
});
