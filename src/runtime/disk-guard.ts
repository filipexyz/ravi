/**
 * With the disk in the critical band, commands that write a lot are refused up
 * front instead of failing halfway and taking SQLite and JetStream writes down
 * with them (02/12: worktrees, `bun install` and test runs left 226 MiB free).
 * This only refuses: nothing becomes allowed, and every other command runs.
 */
import { getRaviStateDir } from "../utils/paths.js";
import { type DiskHeadroom, formatGib, readDiskHeadroom } from "./disk-space.js";

/** Executable -> subcommands that write a lot (`*` = any invocation). */
const HEAVY_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  bun: new Set(["install", "i", "add", "test", "build", "update", "upgrade"]),
  npm: new Set(["install", "i", "ci", "add", "update", "rebuild"]),
  pnpm: new Set(["install", "i", "add", "update"]),
  yarn: new Set(["install", "add", "upgrade"]),
  git: new Set(["clone", "worktree"]),
  docker: new Set(["build", "pull", "compose", "buildx"]),
  terraform: new Set(["init"]),
  go: new Set(["build", "install", "mod", "test"]),
  cargo: new Set(["build", "install", "test"]),
  brew: new Set(["install", "upgrade", "reinstall"]),
  pip: new Set(["install"]),
  pip3: new Set(["install"]),
};

/** `bun run test` and friends: scripts that run the suite or a build. */
const HEAVY_RUN_SCRIPTS = new Set(["test", "build", "test:ci"]);

/** Wrappers that run the next word as the command. */
const WRAPPERS = new Set(["nice", "nohup", "env", "time", "sudo", "caffeinate", "command", "exec"]);

function basename(word: string): string {
  const slash = word.lastIndexOf("/");
  return slash >= 0 ? word.slice(slash + 1) : word;
}

function stripQuotes(word: string): string {
  return word.replace(/^['"]|['"]$/g, "");
}

/** The words of one simple command, past env assignments and wrappers. */
function commandWords(segment: string): string[] {
  const words = segment.trim().split(/\s+/).filter(Boolean).map(stripQuotes);
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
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
  docker: new Set(["-H", "--host", "--context", "--config", "-c", "-l", "--log-level"]),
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
    if (word.startsWith("-")) {
      if (withValue?.has(word)) index += 1;
      continue;
    }
    out.push(word);
  }
  return out;
}

/** The first heavy simple command in the line (`bun install`, `git worktree add`), or null. */
export function findHeavyDiskCommand(command: string): string | null {
  for (const segment of command.split(/&&|\|\||[;|\n&()]|`|\$\(/)) {
    const words = commandWords(segment);
    if (words.length === 0) continue;
    const executable = basename(words[0]!);
    const heavy = HEAVY_SUBCOMMANDS[executable];
    if (!heavy) continue;
    const args = positionalArgs(executable, words.slice(1));
    const sub = args[0];
    if (sub === undefined) {
      // A bare `bun install` alias: `bun` with no subcommand runs nothing heavy; `npm i` needs the word.
      continue;
    }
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
