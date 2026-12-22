/**
 * With the disk in the critical band, commands that write a lot are refused up
 * front instead of failing halfway and taking SQLite and JetStream writes down
 * with them (02/12: worktrees, `bun install` and test runs left 226 MiB free).
 * This only refuses: nothing becomes allowed, and every other command runs.
 */
import { getRaviStateDir } from "../utils/paths.js";
import { type DiskHeadroom, formatGib, readDiskHeadroom } from "./disk-space.js";

/** Executable -> subcommands that write a lot. */
const HEAVY_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  bun: new Set(["install", "i", "add", "test", "build", "update", "upgrade"]),
  npm: new Set(["install", "i", "ci", "add", "update", "rebuild"]),
  pnpm: new Set(["install", "i", "add", "update"]),
  yarn: new Set(["install", "add", "upgrade"]),
  git: new Set(["clone", "worktree"]),
  docker: new Set(["build", "pull", "compose", "buildx"]),
  "docker-compose": new Set(["build", "pull", "up", "create"]),
  terraform: new Set(["init"]),
  go: new Set(["build", "install", "mod", "test"]),
  cargo: new Set(["build", "install", "test"]),
  brew: new Set(["install", "upgrade", "reinstall"]),
  pip: new Set(["install"]),
  pip3: new Set(["install"]),
};

/** `bun run test` and friends: scripts that run the suite or a build. */
const HEAVY_RUN_SCRIPTS = new Set(["test", "build", "test:ci"]);

/**
 * Docker namespaces where only some operations write a lot: `docker compose ps`
 * reads and `docker compose down` can free space, so they are not refused.
 */
const HEAVY_DOCKER_NESTED: Record<string, ReadonlySet<string>> = {
  compose: new Set(["build", "pull", "up", "create"]),
  buildx: new Set(["build", "bake"]),
};

/** Wrappers that run the next word as the command. */
const WRAPPERS = new Set(["nice", "nohup", "env", "time", "sudo", "caffeinate", "command", "exec"]);

/** Shell words that come before the command (`if bun install; then`, `{ bun test; }`). */
const LEADING_KEYWORDS = new Set(["{", "}", "!", "if", "then", "else", "elif", "do", "while", "until"]);

function basename(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

/**
 * Splits a shell line into simple commands, each a list of unquoted words.
 * Operators (`;`, `&&`, `||`, `|`, `&`, newline, parentheses) split commands
 * only outside quotes, so `echo 'a; bun install'` stays one `echo`. Command
 * substitution (`$(...)`, backticks) runs even inside double quotes, so its
 * body is read as its own command. Best effort: a miss only means "not
 * refused here"; the normal approval still runs.
 */
export function splitShellCommands(command: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  const stack: Array<{ close: ")" | "`"; resume: '"' | null }> = [];
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };
  const closeSubstitution = (close: ")" | "`"): boolean => {
    const top = stack[stack.length - 1];
    if (!top || top.close !== close) return false;
    stack.pop();
    endCommand();
    quote = top.resume;
    if (quote) inWord = true;
    return true;
  };
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    const next = command[index + 1];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (ch === "\\" && next !== undefined) {
        word += next;
        index += 1;
      } else if (ch === "$" && next === "(") {
        endCommand();
        stack.push({ close: ")", resume: '"' });
        quote = null;
        index += 1;
      } else if (ch === "`") {
        endCommand();
        stack.push({ close: "`", resume: '"' });
        quote = null;
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\\" && next !== undefined) {
      if (next !== "\n") {
        word += next;
        inWord = true;
      }
      index += 1;
      continue;
    }
    if (ch === "#" && !inWord) {
      while (index + 1 < command.length && command[index + 1] !== "\n") index += 1;
      continue;
    }
    if (ch === "$" && next === "(") {
      endCommand();
      stack.push({ close: ")", resume: null });
      index += 1;
      continue;
    }
    if (ch === "`") {
      if (!closeSubstitution("`")) {
        endCommand();
        stack.push({ close: "`", resume: null });
      }
      continue;
    }
    if (ch === "(") {
      endCommand();
      stack.push({ close: ")", resume: null });
      continue;
    }
    if (ch === ")") {
      if (!closeSubstitution(")")) endCommand();
      continue;
    }
    // `2>&1`, `&>file` and `<&3` are redirections, not the background operator.
    if (ch === "&" && (next === ">" || command[index - 1] === ">" || command[index - 1] === "<")) {
      word += ch;
      inWord = true;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "\n") {
      endCommand();
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      endWord();
      continue;
    }
    word += ch;
    inWord = true;
  }
  endCommand();
  return commands;
}

/** The words of one simple command, past keywords, env assignments and wrappers. */
function commandWords(words: string[]): string[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (LEADING_KEYWORDS.has(word) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      index += 1;
      continue;
    }
    const name = basename(word);
    if (WRAPPERS.has(name)) {
      index += 1;
      // wrapper flags (`nice -n 10`, `env -u X`, `timeout 30`) are skipped up to the real command
      while (index < words.length && (words[index]!.startsWith("-") || /^\d+[smh]?$/.test(words[index]!))) {
        const flag = words[index]!;
        index += 1;
        if ((flag === "-n" || flag === "-u") && index < words.length) index += 1;
      }
      continue;
    }
    if (name === "timeout") {
      index += 1;
      while (index < words.length && (words[index]!.startsWith("-") || /^\d+(\.\d+)?[smhd]?$/.test(words[index]!))) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return words.slice(index);
}

/** Options that take the next word as their value, per executable (`git -C <dir>`). */
const OPTIONS_WITH_VALUE: Record<string, ReadonlySet<string>> = {
  git: new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]),
  docker: new Set([
    "-H",
    "--host",
    "--context",
    "--config",
    "-c",
    "-l",
    "--log-level",
    "-f",
    "--file",
    "-p",
    "--project-name",
    "--profile",
    "--env-file",
    "--project-directory",
    "--builder",
  ]),
  "docker-compose": new Set(["-f", "--file", "-p", "--project-name", "--profile", "--env-file"]),
  terraform: new Set(["-chdir"]),
  bun: new Set(["--cwd", "--filter", "-F"]),
  npm: new Set(["--prefix", "-C", "-w", "--workspace"]),
  pnpm: new Set(["-C", "--dir", "--filter", "-F"]),
  yarn: new Set(["--cwd"]),
};

function positionalArgs(executable: string, words: string[]): string[] {
  const withValue = OPTIONS_WITH_VALUE[executable];
  const out: string[] = [];
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index]!;
    // Redirections (`>log`, `2>&1`, `> log`) are not arguments of the command.
    if (/^\d*(>>?|<<?|&>>?|>&|<&)/.test(word)) {
      if (/^\d*(>>?|<<?|&>>?|>&|<&)$/.test(word)) index += 1;
      continue;
    }
    if (word.startsWith("-")) {
      if (withValue?.has(word)) index += 1;
      continue;
    }
    out.push(word);
  }
  return out;
}

/** The one script the repo documents for supervised tests; no other script is looked through. */
const TEST_SUPERVISOR_SCRIPT = "supervise-tests.py";

/** Python flags that take no value, so `python3 -I scripts/supervise-tests.py ...` is still that script. */
const PYTHON_FLAGS_WITHOUT_VALUE = new Set(["-I", "-B", "-E", "-s", "-S", "-u", "-O", "-OO"]);

/**
 * `python3 [flags] <path>/supervise-tests.py <command...>` runs `<command...>` unchanged under the
 * supervisor, so the guard classifies `<command...>` as if it ran directly. Only `python3[.N]` and only
 * that script name: `python3 other.py bun test`, `python3 -c ...` and `python3 -m ...` are not looked through.
 */
function supervisedCommandWords(words: string[]): string[] | null {
  if (!/^python3(\.\d+)?$/.test(basename(words[0]!))) return null;
  let index = 1;
  while (index < words.length && PYTHON_FLAGS_WITHOUT_VALUE.has(words[index]!)) index += 1;
  const script = words[index];
  if (script === undefined || basename(script) !== TEST_SUPERVISOR_SCRIPT) return null;
  return commandWords(words.slice(index + 1));
}

/** The first heavy simple command in the line (`bun install`, `git worktree add`), or null. */
export function findHeavyDiskCommand(command: string): string | null {
  for (const simple of splitShellCommands(command)) {
    let words = commandWords(simple);
    if (words.length === 0) continue;
    const supervised = supervisedCommandWords(words);
    if (supervised) words = supervised;
    if (words.length === 0) continue;
    const executable = basename(words[0]!);
    const heavy = HEAVY_SUBCOMMANDS[executable];
    if (!heavy) continue;
    const args = positionalArgs(executable, words.slice(1));
    const sub = args[0];
    // `bun` or `npm` with no subcommand runs nothing heavy.
    if (sub === undefined) continue;
    if (executable === "git" && sub === "worktree") {
      if (args[1] === "add") return "git worktree add";
      continue;
    }
    if (
      (executable === "bun" || executable === "npm" || executable === "pnpm" || executable === "yarn") &&
      sub === "run"
    ) {
      if (args[1] !== undefined && HEAVY_RUN_SCRIPTS.has(args[1])) return `${executable} run ${args[1]}`;
      continue;
    }
    if (executable === "go" && sub === "mod") {
      if (args[1] === "download") return "go mod download";
      continue;
    }
    const nested = executable === "docker" ? HEAVY_DOCKER_NESTED[sub] : undefined;
    if (nested) {
      if (args[1] !== undefined && nested.has(args[1])) return `docker ${sub} ${args[1]}`;
      continue;
    }
    if (heavy.has(sub)) return `${executable} ${sub}`;
  }
  return null;
}

export function heavyCommandRefusalReason(heavy: string, headroom: DiskHeadroom): string {
  return (
    `Disk space is critical: ${formatGib(headroom.freeBytes)} free on the disk that holds the Ravi state ` +
    `(critical below ${formatGib(headroom.thresholds.criticalFreeBytes)}). \`${heavy}\` writes a lot to disk and is ` +
    "refused until space is freed, so the databases and the message queue keep working. " +
    "See `ravi doctor --domain runtime` for what is using the space."
  );
}

/**
 * The refusal reason when `command` is heavy and the state disk is critical,
 * else null. An unreadable disk lets the command through.
 */
export function evaluateHeavyDiskCommand(
  command: string,
  deps: { headroom?: () => DiskHeadroom | null } = {},
): { heavy: string; reason: string; headroom: DiskHeadroom } | null {
  const heavy = findHeavyDiskCommand(command);
  if (!heavy) return null;
  const headroom = deps.headroom ? deps.headroom() : readDiskHeadroom(getRaviStateDir());
  if (!headroom || headroom.band !== "critical") return null;
  return { heavy, reason: heavyCommandRefusalReason(heavy, headroom), headroom };
}
