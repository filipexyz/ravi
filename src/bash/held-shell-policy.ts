/**
 * The shell of a person's turn held below the agent (spec permissions/agent-identity): an allowlist, not a denylist.
 *
 * A person held below the agent runs only the read-only tools listed here, each with the options listed for it; an
 * option, tool or sed command not on the list is refused, never guessed. Every word a tool takes as a file is
 * returned as a path, so the caller confines it to the session workspace. Programs that run other programs
 * (interpreters, shells, launchers, git) are withheld from the person's turn by the permission source
 * (`actor-break-glass.ts`); this module is the second layer for the tools the person keeps.
 *
 * A turn narrowed to chat grants keeps whatever executables the owner granted there, but the tools listed here still
 * follow their option lists: a grant to run `sort` is not a grant to run the program `sort` would start.
 */

import type { AnalyzedCommand } from "./types.js";

export interface HeldShellCheck {
  /** Why the command is refused, or undefined. */
  denial?: string;
  /** Words the command reads as files (checked against the session workspace by the caller). */
  paths: string[];
  /**
   * Plain words (no path form) that may name a file in the working directory: checked when an entry of that name
   * exists there, so a link in the workspace that points outside is caught. Existence inside the person's own
   * workspace tells them nothing they cannot list.
   */
  pathsIfPresent?: string[];
}

type Validator = (argv: string[]) => HeldShellCheck;

const refuse = (tool: string, what: string): HeldShellCheck => ({
  denial: `${tool} ${what} is not on the list of what a person held below the agent may run`,
  paths: [],
});

/** Options with no file and no program, for tools that only read their operands. */
function operandsAreFiles(tool: string, refused: RegExp | null = null): Validator {
  return (argv) => {
    const paths: string[] = [];
    let endOfOptions = false;
    for (const word of argv) {
      if (!endOfOptions && word === "--") {
        endOfOptions = true;
        continue;
      }
      if (!endOfOptions && word.startsWith("-") && word !== "-") {
        if (refused?.test(word)) return refuse(tool, word);
        continue;
      }
      paths.push(word);
    }
    return { paths };
  };
}

/**
 * Short and long options of one tool. `flags`: single-letter options with no value (may be combined, `-nr`).
 * `valued`: single letters that take a value (separate or glued). `fileValued`: the subset whose value is a file.
 * `long`/`longValued`/`longFileValued`: the same for `--name` / `--name=value`. `longOptional`: long options whose
 * value is optional in GNU or BSD (`--color[=WHEN]`): the value comes only after `=`, and the next word is an operand.
 * A long option is in `longValued` only when it requires its value in every implementation that has it.
 */
export interface OptionSpec {
  flags: string;
  /** `-5` / `+5` mean a count (head, tail). */
  numeric?: boolean;
  valued?: string;
  fileValued?: string;
  long?: readonly string[];
  longValued?: readonly string[];
  longFileValued?: readonly string[];
  longOptional?: readonly string[];
}

interface ParsedOptions {
  denial?: string;
  operands: string[];
  paths: string[];
  /** Values of options that name a script or a pattern (`-e`, `--regexp`), in order. */
  values: Array<{ option: string; value: string }>;
}

/**
 * Reads options and operands the way both GNU (options anywhere) and BSD (options stop at the first operand) would,
 * and returns as a path every word either of them could open: after the first operand, BSD reads an option word and
 * its separate value as files (`head notes.txt -n /x` reads /x on macOS), so those words are checked as paths too.
 */
function parseOptions(tool: string, argv: string[], spec: OptionSpec): ParsedOptions {
  const out: ParsedOptions = { operands: [], paths: [], values: [] };
  const long = new Set(spec.long ?? []);
  const longValued = new Set([...(spec.longValued ?? []), ...(spec.longFileValued ?? [])]);
  const longFileValued = new Set(spec.longFileValued ?? []);
  const longOptional = new Set(spec.longOptional ?? []);
  const valued = spec.valued ?? "";
  const fileValued = spec.fileValued ?? "";
  let endOfOptions = false;
  let afterOperand = false;
  // A separate value is a file to BSD when it comes after an operand.
  const separateValue = (index: number): string | undefined => {
    const value = argv[index];
    if (value !== undefined && afterOperand) out.paths.push(value);
    return value;
  };
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!;
    if (endOfOptions || word === "-" || !word.startsWith("-")) {
      out.operands.push(word);
      afterOperand = true;
      continue;
    }
    if (afterOperand) out.paths.push(word);
    if (word === "--") {
      endOfOptions = true;
      continue;
    }
    // `-5`, and the obsolete `-5c`/`-5b`/`-5l` units; not `-5f`, which follows the file forever.
    if (spec.numeric && /^-\d+[bcl]?$/.test(word)) continue;
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      const name = eq === -1 ? word.slice(2) : word.slice(2, eq);
      if (long.has(name) && eq === -1) continue;
      if (longOptional.has(name)) {
        // `--color` alone takes no value: the next word is an operand, checked as one.
        if (eq !== -1) out.values.push({ option: `--${name}`, value: word.slice(eq + 1) });
        continue;
      }
      if (!longValued.has(name)) return { ...out, denial: refuse(tool, `--${name}`).denial };
      const value = eq === -1 ? separateValue(++index) : word.slice(eq + 1);
      if (value === undefined) return { ...out, denial: refuse(tool, `--${name} without a value`).denial };
      if (longFileValued.has(name)) out.paths.push(value);
      out.values.push({ option: `--${name}`, value });
      continue;
    }
    // A short cluster: letters until one that takes a value, which takes the rest (or the next word).
    for (let at = 1; at < word.length; at++) {
      const letter = word[at]!;
      if (spec.flags.includes(letter)) continue;
      if (valued.includes(letter) || fileValued.includes(letter)) {
        const rest = word.slice(at + 1);
        const value = rest !== "" ? rest : separateValue(++index);
        if (value === undefined) return { ...out, denial: refuse(tool, `-${letter} without a value`).denial };
        if (fileValued.includes(letter)) out.paths.push(value);
        out.values.push({ option: `-${letter}`, value });
        break;
      }
      return { ...out, denial: refuse(tool, `-${letter}`).denial };
    }
  }
  return out;
}

function withSpec(tool: string, spec: OptionSpec, operands: (parsed: ParsedOptions) => HeldShellCheck): Validator {
  return (argv) => {
    const parsed = parseOptions(tool, argv, spec);
    if (parsed.denial) return { denial: parsed.denial, paths: [] };
    const rest = operands(parsed);
    return { denial: rest.denial, paths: [...parsed.paths, ...rest.paths] };
  };
}

const CAT: OptionSpec = {
  flags: "beEnstTuvAl",
  long: ["number", "number-nonblank", "squeeze-blank", "show-all", "show-ends", "show-tabs", "show-nonprinting"],
};
const HEAD: OptionSpec = {
  flags: "qvz",
  numeric: true,
  valued: "nc",
  long: ["quiet", "silent", "verbose", "zero-terminated"],
  longValued: ["lines", "bytes"],
};
const TAIL: OptionSpec = {
  // -f/-F/--follow wait forever and would hold the turn: not on the list.
  flags: "qvrz",
  numeric: true,
  // Not -b: BSD takes a block count, GNU reads it as the obsolete `-b` (ten blocks) and the next word as a file.
  valued: "nc",
  long: ["quiet", "silent", "verbose", "zero-terminated"],
  longValued: ["lines", "bytes"],
};
const NL: OptionSpec = {
  flags: "p",
  valued: "bdfhilnsvw",
  long: ["no-renumber"],
  longValued: [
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
  ],
};
const WC: OptionSpec = {
  flags: "clmwL",
  long: ["bytes", "chars", "lines", "words", "max-line-length"],
  longValued: ["total"],
};
const LS: OptionSpec = {
  // ls only lists: every display letter of BSD and GNU ls, and the GNU ones that take a value.
  // -L/-H and --dereference* follow links out of the workspace: not on the list.
  flags: "1@%,AaBbCcdeFfGghikmlnOoPpQqRrSsTtUuvWwXxZ",
  // No letter takes a value: -I and -D are flags in one ls and take a value in the other (BSD -I, GNU -D is
  // --dired, GNU -I PATTERN), so a value letter could swallow a path operand on one platform. The long forms with
  // `=` (--ignore=, --hide=) carry their value inside the word.
  long: [
    "all",
    "almost-all",
    "author",
    "escape",
    "directory",
    "dired",
    "file-type",
    "full-time",
    "group-directories-first",
    "no-group",
    "human-readable",
    "si",
    "hide-control-chars",
    "show-control-chars",
    "inode",
    "kibibytes",
    "literal",
    "numeric-uid-gid",
    "quote-name",
    "reverse",
    "recursive",
    "size",
    "context",
    "zero",
  ],
  // GNU --classify[=WHEN], --color[=WHEN], --hyperlink[=WHEN]; BSD --color[=when].
  longOptional: ["classify", "color", "hyperlink"],
  longValued: [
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
  ],
};

const SORT: OptionSpec = {
  flags: "bdfghiMnRrsuVcCz",
  valued: "ktS",
  long: [
    "ignore-leading-blanks",
    "dictionary-order",
    "ignore-case",
    "general-numeric-sort",
    "human-numeric-sort",
    "ignore-nonprinting",
    "month-sort",
    "numeric-sort",
    "random-sort",
    "reverse",
    "version-sort",
    "check",
    "stable",
    "unique",
    "zero-terminated",
  ],
  longValued: ["key", "field-separator", "buffer-size", "sort"],
};

const UNIQ: OptionSpec = {
  flags: "cdDiuz",
  valued: "fsw",
  long: ["count", "repeated", "ignore-case", "unique", "zero-terminated"],
  // GNU --all-repeated[=METHOD], --group[=METHOD].
  longOptional: ["all-repeated", "group"],
  longValued: ["skip-fields", "skip-chars", "check-chars"],
};

const RG: OptionSpec = {
  flags: "iIlNncwvFxosSHUqba0huV",
  valued: "egtTABCmMjdrE",
  fileValued: "f",
  long: [
    "ignore-case",
    "smart-case",
    "case-sensitive",
    "line-number",
    "no-line-number",
    "files-with-matches",
    "files-without-match",
    "count",
    "count-matches",
    "word-regexp",
    "invert-match",
    "fixed-strings",
    "line-regexp",
    "only-matching",
    "hidden",
    "no-ignore",
    "no-ignore-vcs",
    "no-ignore-dot",
    "no-ignore-parent",
    "no-ignore-global",
    "no-ignore-exclude",
    "files",
    "type-list",
    "json",
    "heading",
    "no-heading",
    "with-filename",
    "no-filename",
    "multiline",
    "multiline-dotall",
    "unrestricted",
    "null",
    "trim",
    "stats",
    "vimgrep",
    "column",
    "byte-offset",
    "quiet",
    "text",
    "binary",
    "pcre2",
    "crlf",
    "passthru",
    "no-messages",
    "no-config",
  ],
  longValued: [
    "sort",
    "sortr",
    "color",
    "colors",
    "max-depth",
    "max-count",
    "max-columns",
    "max-filesize",
    "context",
    "after-context",
    "before-context",
    "glob",
    "iglob",
    "type",
    "type-not",
    "type-add",
    "regexp",
    "replace",
    "threads",
    "encoding",
    "engine",
    "path-separator",
    "context-separator",
    "field-match-separator",
  ],
  longFileValued: ["file"],
};

const SED_OPTIONS: OptionSpec = {
  flags: "nErsuz",
  valued: "e",
  long: ["quiet", "silent", "regexp-extended", "separate", "unbuffered", "null-data", "posix", "debug", "sandbox"],
  longValued: ["expression", "line-length"],
};

// Every operand is checked as a path, the pattern included: a check that guessed which operand is the pattern was
// how `rg --files <outside>` slipped through. A pattern that looks like a path outside the workspace (`/api`) is
// given with `-e` instead (option values are not paths).
// With no path operand rg searches the working directory: "." is always checked.
const RG_VALIDATOR = withSpec("rg", RG, (parsed) => ({ paths: [...parsed.operands, "."] }));

const SED_VALIDATOR = withSpec("sed", SED_OPTIONS, (parsed) => {
  const scripts = parsed.values.filter((entry) => entry.option === "-e" || entry.option === "--expression");
  const operands = [...parsed.operands];
  if (scripts.length === 0) {
    // The script operand is checked as a path too (every operand is); a script that looks like a path outside the
    // workspace (`/x/d`) is given with `-e`.
    const script = operands[0];
    if (script === undefined) return refuse("sed", "without a script");
    scripts.push({ option: "-e", value: script });
  }
  for (const { value } of scripts) {
    const problem = sedScriptProblem(value);
    if (problem)
      return {
        denial: `sed ${problem}: only printing, deleting and substituting are allowed for a person held below the agent`,
        paths: [],
      };
  }
  return { paths: operands };
});

const FIND_TESTS_WITH_VALUE = new Set([
  "-name",
  "-iname",
  "-path",
  "-ipath",
  "-wholename",
  "-iwholename",
  "-regex",
  "-iregex",
  "-type",
  "-xtype",
  "-maxdepth",
  "-mindepth",
  "-size",
  "-mtime",
  "-mmin",
  "-atime",
  "-amin",
  "-ctime",
  "-cmin",
  "-perm",
  "-user",
  "-group",
  "-links",
  "-uid",
  "-gid",
]);
const FIND_TESTS_WITH_FILE = new Set(["-newer", "-anewer", "-cnewer", "-samefile"]);
const FIND_WORDS = new Set([
  "-empty",
  "-print",
  "-print0",
  "-prune",
  "-not",
  "!",
  "(",
  ")",
  "-a",
  "-o",
  "-and",
  "-or",
  "-depth",
  "-true",
  "-false",
  "-readable",
  "-writable",
  "-executable",
  "-quit",
  "-ls",
  "-nouser",
  "-nogroup",
  ",",
]);

const FIND_VALIDATOR: Validator = (argv) => {
  const paths: string[] = [];
  let index = 0;
  // Global options before the start points: -P (never follow links) only.
  while (index < argv.length && argv[index] === "-P") index++;
  while (index < argv.length && !argv[index]!.startsWith("-") && !["!", "(", ")", ","].includes(argv[index]!)) {
    paths.push(argv[index]!);
    index++;
  }
  for (; index < argv.length; index++) {
    const word = argv[index]!;
    if (FIND_WORDS.has(word)) continue;
    if (FIND_TESTS_WITH_VALUE.has(word)) {
      if (argv[++index] === undefined) return refuse("find", `${word} without a value`);
      continue;
    }
    if (FIND_TESTS_WITH_FILE.has(word)) {
      const value = argv[++index];
      if (value === undefined) return refuse("find", `${word} without a value`);
      paths.push(value);
      continue;
    }
    return refuse("find", word);
  }
  if (paths.length === 0) paths.push(".");
  return { paths };
};

const DATE_VALIDATOR: Validator = (argv) => {
  for (const word of argv) {
    if (word.startsWith("+")) continue;
    if (
      /^-(?:u|R|I\w*)$/.test(word) ||
      /^--(?:utc|universal|rfc-email|rfc-2822|iso-8601(?:=\w+)?|rfc-3339=\w+)$/.test(word)
    )
      continue;
    return refuse("date", word);
  }
  return { paths: [] };
};

const UNIQ_VALIDATOR = withSpec("uniq", UNIQ, (parsed) =>
  // A second operand is a file uniq writes.
  parsed.operands.length > 1 ? refuse("uniq", "with an output file") : { paths: parsed.operands },
);

const SORT_VALIDATOR = withSpec("sort", SORT, (parsed) => ({ paths: parsed.operands }));

/**
 * The words of a `ravi` command that can name a file, checked with the same resolution as every other tool (normalize,
 * then follow links): the daemon authorizes the command itself, but the CLI process reads file arguments
 * (`--body-file`, `--html`) as the agent's user. Every word with a path separator, a leading `~` or `.`, or a
 * `file://` URL counts, option values given with `=` included; a word with none of them is a command word, an id or
 * a name in the working directory (the session workspace), and a `ravi` argument such as `/reset` is refused like
 * any other path outside.
 */
function raviPathWords(argv: string[]): string[] {
  return raviWords(argv).filter(isPathForm);
}

/**
 * Operands and option values glued to their option (`--file=x`, `-fx`): the words a CLI may open. A short cluster
 * (`-abc`) is read as a letter and its glued value too; a plain name that is not a file is skipped by the caller.
 */
function raviWords(argv: string[]): string[] {
  return argv.flatMap((word) => {
    if (!word.startsWith("-") || word === "-") return [word];
    if (word.startsWith("--")) {
      const eq = word.indexOf("=");
      return eq === -1 ? [] : [word.slice(eq + 1)];
    }
    return word.length > 2 ? [word.slice(2)] : [];
  });
}

function isPathForm(word: string): boolean {
  return word.includes("/") || word.startsWith("~") || word.startsWith(".");
}

function raviPlainWords(argv: string[]): string[] {
  return raviWords(argv).filter((word) => word !== "" && !isPathForm(word));
}

/** Builtins and tools with nothing to run and nothing to write: every operand is a file, or nothing. */
const NO_PATHS: Validator = () => ({ paths: [] });

const HELD_SHELL_TOOLS: Readonly<Record<string, Validator>> = {
  ravi: (argv) => ({ paths: raviPathWords(argv), pathsIfPresent: raviPlainWords(argv) }),
  cat: withSpec("cat", CAT, (parsed) => ({ paths: parsed.operands })),
  head: withSpec("head", HEAD, (parsed) => ({ paths: parsed.operands })),
  // `+3` is a count to some tails and a file to others (always after `--`): it is checked as a path either way.
  tail: withSpec("tail", TAIL, (parsed) => ({ paths: parsed.operands })),
  nl: withSpec("nl", NL, (parsed) => ({ paths: parsed.operands })),
  wc: withSpec("wc", WC, (parsed) => ({ paths: parsed.operands })),
  ls: withSpec("ls", LS, (parsed) => ({ paths: parsed.operands.length > 0 ? parsed.operands : ["."] })),
  pwd: NO_PATHS,
  echo: NO_PATHS,
  printf: NO_PATHS,
  true: NO_PATHS,
  false: NO_PATHS,
  test: operandsAreFiles("test"),
  "[": operandsAreFiles("["),
  date: DATE_VALIDATOR,
  sort: SORT_VALIDATOR,
  uniq: UNIQ_VALIDATOR,
  find: FIND_VALIDATOR,
  rg: RG_VALIDATOR,
  sed: SED_VALIDATOR,
};

/**
 * What a person's held shell may run of this command. `strict`: the turn is held below the agent, so a tool not on
 * the list is refused; otherwise (chat grants) a tool off the list runs as granted, with its operands checked as files.
 */
export function heldShellCheck(
  command: AnalyzedCommand,
  strict: boolean,
  allowedNames: readonly string[] = Object.keys(HELD_SHELL_TOOLS),
): HeldShellCheck {
  const argv = command.argv.filter((word): word is string => word !== null);
  if (argv.length !== command.argv.length) {
    return {
      denial: `${command.name} with an argument the shell expands at run time (a variable, glob, brace expansion or substitution) is not allowed for a person held below the agent; write it literally, or quote it`,
      paths: [],
    };
  }
  const validator = HELD_SHELL_TOOLS[command.name];
  if (validator) return validator(argv);
  if (strict) {
    return {
      denial: `${command.name} is not on the list of tools a person held below the agent may run${
        allowedNames.length > 0 ? ` (allowed here: ${[...allowedNames].sort().join(", ")})` : ""
      }`,
      paths: [],
    };
  }
  // A tool off the list that the owner granted in the chat: its words are checked like ravi's, every word with a path
  // form and every plain word that names an entry of the working directory (its subcommands are not files).
  return { paths: raviPathWords(argv), pathsIfPresent: raviPlainWords(argv) };
}

/** Exported for tests: the option letters of each listed tool that take a value. */
export const HELD_SHELL_VALUED_LETTERS: Readonly<Record<string, string>> = {
  head: HEAD.valued ?? "",
  tail: TAIL.valued ?? "",
  nl: NL.valued ?? "",
  sort: SORT.valued ?? "",
  uniq: UNIQ.valued ?? "",
  rg: `${RG.valued ?? ""}${RG.fileValued ?? ""}`,
  sed: SED_OPTIONS.valued ?? "",
  ls: (LS as OptionSpec).valued ?? "",
  cat: (CAT as OptionSpec).valued ?? "",
  wc: (WC as OptionSpec).valued ?? "",
};

/** Exported for tests and the oracle: the option table of each listed tool that parses options. */
export const HELD_SHELL_OPTION_SPECS: Readonly<Record<string, OptionSpec>> = {
  cat: CAT,
  head: HEAD,
  tail: TAIL,
  nl: NL,
  wc: WC,
  ls: LS,
  sort: SORT,
  uniq: UNIQ,
  rg: RG,
  sed: SED_OPTIONS,
};

/** Exported for tests: the tools on the list. */
export const HELD_SHELL_TOOL_NAMES: readonly string[] = Object.keys(HELD_SHELL_TOOLS);

// sed scripts ---------------------------------------------------------------

const SED_SIMPLE_COMMANDS = new Set([
  "p",
  "P",
  "d",
  "D",
  "q",
  "Q",
  "=",
  "n",
  "N",
  "g",
  "G",
  "h",
  "H",
  "x",
  "l",
  "z",
  "F",
]);

/**
 * Why a sed script is not only printing, deleting and substituting, or undefined. Accepts addresses (numbers, `$`,
 * `/re/`, `\cREc`, ranges, `!`), blocks, labels and branches, `a`/`i`/`c` text, `s` with flags `g p i I m M` and a
 * number, and `y`. Refuses `r R w W e v` and any `s` flag that writes or executes (`w`, `e`).
 */
export function sedScriptProblem(script: string): string | undefined {
  let at = 0;
  const n = script.length;
  const skipBlank = () => {
    while (at < n && (script[at] === " " || script[at] === "\t")) at++;
  };
  const readDelimited = (delim: string): boolean => {
    // Reads up to an unescaped delimiter; `at` ends after it.
    while (at < n) {
      const char = script[at]!;
      if (char === "\\") {
        at += 2;
        continue;
      }
      if (char === "\n" && delim !== "\n") return false;
      at++;
      if (char === delim) return true;
    }
    return false;
  };
  const readAddress = (): boolean => {
    const char = script[at];
    if (char === undefined) return false;
    if (/\d/.test(char)) {
      while (at < n && /[\d~]/.test(script[at]!)) at++;
      return true;
    }
    if (char === "$") {
      at++;
      return true;
    }
    if (char === "/") {
      at++;
      if (!readDelimited("/")) return false;
      while (at < n && /[IM]/.test(script[at]!)) at++;
      return true;
    }
    if (char === "\\" && at + 1 < n) {
      const delim = script[at + 1]!;
      at += 2;
      return readDelimited(delim);
    }
    return false;
  };
  while (at < n) {
    skipBlank();
    if (at >= n) break;
    const head = script[at]!;
    if (head === ";" || head === "\n" || head === "}") {
      at++;
      continue;
    }
    if (head === "#") {
      while (at < n && script[at] !== "\n") at++;
      continue;
    }
    // Address, optional range, optional negation.
    if (/[\d$/\\]/.test(head)) {
      if (!readAddress()) return "has an address it cannot read";
      skipBlank();
      if (script[at] === ",") {
        at++;
        skipBlank();
        if (script[at] === "+" || script[at] === "~") {
          at++;
          while (at < n && /\d/.test(script[at]!)) at++;
        } else if (!readAddress()) return "has a range it cannot read";
      }
      skipBlank();
      while (script[at] === "!") {
        at++;
        skipBlank();
      }
    }
    const command = script[at];
    if (command === undefined) return "ends with an address and no command";
    at++;
    if (command === "{") continue;
    if (SED_SIMPLE_COMMANDS.has(command)) {
      // q/Q may take an exit code.
      if (command === "q" || command === "Q") {
        skipBlank();
        while (at < n && /\d/.test(script[at]!)) at++;
      }
    } else if (command === ":" || command === "b" || command === "t" || command === "T") {
      while (at < n && script[at] !== ";" && script[at] !== "\n") at++;
    } else if (command === "a" || command === "i" || command === "c") {
      while (at < n && script[at] !== "\n") at++;
    } else if (command === "s" || command === "y") {
      const delim = script[at];
      if (delim === undefined || delim === "\n" || delim === "\\") return `has an ${command} command it cannot read`;
      at++;
      if (!readDelimited(delim) || !readDelimited(delim)) return `has an ${command} command it cannot read`;
      if (command === "s") {
        const flagsStart = at;
        while (at < n && /[gpiImM\d]/.test(script[at]!)) at++;
        const next = script[at];
        if (next !== undefined && !/[\s;}]/.test(next)) {
          return `uses the s flag "${script.slice(flagsStart, at + 1)}"`;
        }
      }
    } else {
      return `uses the command "${command}"`;
    }
    skipBlank();
    const after = script[at];
    if (after !== undefined && after !== ";" && after !== "\n" && after !== "}" && after !== "#") {
      return `has "${after}" after a command`;
    }
  }
  return undefined;
}
