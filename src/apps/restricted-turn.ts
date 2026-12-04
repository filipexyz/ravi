import { resolveCanonicalRaviCliPath } from "../runtime/ravi-cli-path.js";
/** One literal app invocation may cross a held turn's sandbox; this never grants shell authority. */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { parse as parseShell } from "shell-quote";
import { checkExecutablePath } from "../bash/executable-path.js";
import { parseBashCommand } from "../bash/parser.js";
import { isTurnHeldBelowAgent } from "../permissions/actor-limit.js";
import { canWithCapabilityContext } from "../permissions/provider-runtime.js";
import { dbGetAgent, type ContextRecord } from "../router/router-db.js";
import { discoverAppManifests, getAppManifest } from "./service.js";
import { storeExposureFor } from "./store/gate.js";
import { isAppTrusted } from "./trust.js";
import type { RaviAppManifestRecord } from "./types.js";

export interface RestrictedAppOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Host-owned entrypoint, never read from the tool input. */
  raviBin?: string;
  /** The shell Codex will run the approved command in (from its envelope); defaults to the turn's $SHELL as a login shell. */
  shell?: { path: string; login: boolean };
}

/**
 * Where the shell Codex will use resolves a bare `ravi`. Codex runs an approved
 * command through that shell, often as a login shell whose profile may rebuild
 * PATH, so the turn's PATH alone does not say which executable will run.
 */
export function resolveShellRaviPath(options: RestrictedAppOptions = {}): string | null {
  const envShell = options.env?.SHELL?.trim();
  const shell = options.shell ?? { path: envShell && isAbsolute(envShell) ? envShell : "/bin/sh", login: true };
  if (!isAbsolute(shell.path)) return null;
  const run = spawnSync(shell.path, [shell.login ? "-lc" : "-c", "command -v ravi"], {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: 3000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (run.status !== 0 || typeof run.stdout !== "string") return null;
  const found = run.stdout.trim().split("\n").pop()?.trim();
  return found && isAbsolute(found) ? found : null;
}

/** Decode literal argv only. shell-quote handles words; this guard excludes active expansion. */
export function restrictedLiteralArgv(command: string): string[] | null {
  if (!command || /[\x00-\x1f\x7f]/.test(command)) return null;
  let quote: "'" | '"' | undefined;
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;
    if (quote === "'") {
      if (char === "'") quote = undefined;
      continue;
    }
    if (char === "\\") {
      if (++i >= command.length) return null;
      // In double quotes a backslash only escapes a small set. Other characters stay literal.
      continue;
    }
    if (char === quote) {
      quote = undefined;
      continue;
    }
    if (!quote && (char === "'" || char === '"')) {
      quote = char;
      continue;
    }
    if (char === "$" || char === "`" || (!quote && /[{}()[\]*?~#]/.test(char))) return null;
  }
  if (quote) return null;
  try {
    const argv = parseShell(command);
    return argv.every((word): word is string => typeof word === "string") ? argv : null;
  } catch {
    // no-cause: unsupported shell syntax does not qualify as a literal command.
    return null;
  }
}

export function restrictedAppArgv(command: string, options: RestrictedAppOptions = {}): string[] | null {
  const argv = restrictedLiteralArgv(command);
  if (!argv) return null;
  try {
    const parsed = parseBashCommand(command);
    if (!parsed.success || parsed.commands?.length !== 1 || parsed.assignments?.length) return null;
    const [word, group, verb, appId] = argv;
    if (!word || basename(word) !== "ravi" || group !== "apps" || !["run", "show"].includes(verb ?? "")) return null;
    if (!appId || !/^[a-z][a-z0-9-]*(\/[a-z][a-z0-9-]*)*$/.test(appId)) return null;
    if (verb === "show" && argv.slice(4).some((arg) => arg !== "--json")) return null;
    const checked = checkExecutablePath(word, { cwd: options.cwd, pathEnv: options.env?.PATH });
    const expected = options.raviBin ?? resolveCanonicalRaviCliPath();
    if (!checked.ok || !checked.realPath || !expected || checked.realPath !== realpathSync(expected)) return null;
    return argv;
  } catch {
    // no-cause: unsupported syntax or an unresolved executable is never a sandbox exception.
    return null;
  }
}

/**
 * One literal call to the host's own Ravi CLI, any command except `apps`
 * (apps run code on the host and keep their own trust gate above). With
 * `RAVI_CONTEXT_KEY` the CLI never runs a command locally: it is a thin client
 * of the daemon's gateway, and the daemon authorizes the command as the held
 * person. Leaving the sandbox only lets that client reach the gateway socket,
 * which a provider sandbox (Codex read-only on Linux) blocks.
 */
export function restrictedRaviCliArgv(command: string, options: RestrictedAppOptions = {}): string[] | null {
  const argv = restrictedLiteralArgv(command);
  if (!argv) return null;
  try {
    const parsed = parseBashCommand(command);
    if (!parsed.success || parsed.commands?.length !== 1 || parsed.assignments?.length) return null;
    const [word, group] = argv;
    // An absolute path, or exactly `ravi`; never a relative path such as ./ravi.
    if (!word || (word !== "ravi" && !isAbsolute(word)) || basename(word) !== "ravi") return null;
    if (!group || group === "apps" || !/^[a-z][a-z0-9-]*$/.test(group)) return null;
    // An installed app's alias (`ravi <app> <op>`) is rewritten to `apps run`:
    // it must go through the trusted-app exception above, never this one.
    const appIds = discoverAppManifests(options).map((record) => record.manifest?.id ?? record.id);
    if (appIds.some((id) => typeof id === "string" && (id === group || id.startsWith(`${group}/`)))) return null;
    const expected = options.raviBin ?? resolveCanonicalRaviCliPath();
    if (!expected) return null;
    const canonical = realpathSync(expected);
    const checked = checkExecutablePath(word, { cwd: options.cwd, pathEnv: options.env?.PATH });
    if (!checked.ok || !checked.realPath || checked.realPath !== canonical) return null;
    // A bare `ravi` must also resolve to the host's CLI in the shell Codex will
    // actually run it in (login profile included), not only in the turn's PATH.
    if (word === "ravi") {
      const viaShell = resolveShellRaviPath(options);
      if (!viaShell || realpathSync(viaShell) !== canonical) return null;
    }
    return argv;
  } catch {
    // no-cause: unsupported syntax or an unresolved executable is never a sandbox exception.
    return null;
  }
}

/** A held turn with its own context key can ask to take a literal Ravi CLI call out of the sandbox. */
export function canEscalateRestrictedRaviCli(
  context: ContextRecord | null | undefined,
  env: NodeJS.ProcessEnv | undefined,
): boolean {
  return (
    !!context &&
    isTurnHeldBelowAgent(context) &&
    context.metadata?.bridgeTurnId === undefined &&
    !!env?.RAVI_CONTEXT_KEY?.trim()
  );
}

export function authorizeRestrictedRaviCommand(
  command: string,
  context: ContextRecord | null | undefined,
  options: RestrictedAppOptions = {},
): { approved: boolean; reason?: string } {
  if (!canEscalateRestrictedRaviCli(context, options.env))
    return {
      approved: false,
      reason: "Only a held turn with its own context key may take a Ravi CLI call out of its sandbox.",
    };
  return restrictedRaviCliArgv(command, options)
    ? { approved: true }
    : {
        approved: false,
        reason: "Restricted turns may escalate only one literal call to the host's Ravi CLI (not apps).",
      };
}

function realDir(path: string): string | null {
  try {
    return existsSync(path) ? realpathSync(path) : null;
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
const APP_SCAN_FILE_LIMIT = 500;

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

function callable(record: RaviAppManifestRecord, context: ContextRecord, options: RestrictedAppOptions): boolean {
  const id = record.manifest?.id;
  return (
    !!id &&
    record.manifest?.sandbox?.callableFromRestrictedTurns === true &&
    !appLivesInHeldWorkspace(record, context, { cwd: options.cwd }) &&
    isAppTrusted(record, options.env) &&
    storeExposureFor(id, context.agentId ?? "", options.env) !== "hidden" &&
    canWithCapabilityContext(context, "use", "app", id)
  );
}

export function hasCallableRestrictedApp(
  context: ContextRecord | null | undefined,
  options: RestrictedAppOptions = {},
): boolean {
  if (!context || !isTurnHeldBelowAgent(context) || context.metadata?.bridgeTurnId !== undefined) return false;
  return discoverAppManifests(options).some((record) => callable(record, context, options));
}

export function authorizeRestrictedAppCommand(
  command: string,
  context: ContextRecord | null | undefined,
  options: RestrictedAppOptions = {},
): { approved: boolean; reason?: string } {
  const denied = {
    approved: false,
    reason:
      "Restricted turns may escalate only one literal ravi apps run|show call to an operator-trusted app they can use.",
  };
  if (!context || !isTurnHeldBelowAgent(context) || context.metadata?.bridgeTurnId !== undefined) return denied;
  const argv = restrictedAppArgv(command, options);
  if (!argv) return denied;
  try {
    return callable(getAppManifest(argv[3]!, options), context, options) ? { approved: true } : denied;
  } catch {
    // no-cause: missing, ambiguous or unreadable apps cannot leave a restricted turn's sandbox.
    return denied;
  }
}
