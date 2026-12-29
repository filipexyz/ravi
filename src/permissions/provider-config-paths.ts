import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readlinkSync, type Stats, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { normalizeRuntimeBuiltinToolName } from "../cli/tool-registry.js";
import type { CapabilityContextLike } from "./capability-context.js";
import { getRaviStateDir } from "../utils/paths.js";
import { canWithCapabilityContext } from "./provider-runtime.js";
import { safeRealpathSync } from "../fs/safe-realpath.js";

/**
 * Runtime providers load their own settings from these places (Claude Code's
 * `<cwd>/.claude/settings.json` with `settingSources: ["project"]`, `.mcp.json`,
 * Codex, Pi and Grok config dirs), and those settings can run host commands as
 * hooks or MCP servers on later turns, outside the turn's executable ceiling.
 */
const PROVIDER_CONFIG_DIRS = new Set([".claude", ".codex", ".pi", ".grok"]);
const PROVIDER_CONFIG_FILES = new Set([".mcp.json"]);
const FILE_WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const PATCH_PATH_LINE = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

function hasProviderConfigSegment(path: string): boolean {
  // Treat case variants conservatively too: the daemon may run on a
  // case-insensitive filesystem where .CoDeX is the provider's .codex.
  const segments = path.toLowerCase().split(/[\\/]+/);
  return (
    segments.some((segment) => PROVIDER_CONFIG_DIRS.has(segment)) ||
    PROVIDER_CONFIG_FILES.has(basename(path).toLowerCase())
  );
}

/**
 * Resolve filesystem traversal in kernel order: follow a symlink before the
 * next `..`. path.resolve/realpath on the normalized path loses that ordering.
 * Missing final components are allowed (writes may create them); unreadable
 * paths and link cycles are indeterminate and must fail closed at the caller.
 */
export function physicalPathForPermissionCheck(path: string, cwd = process.cwd()): string | null {
  const base = isAbsolute(cwd) ? cwd : `${process.cwd()}${sep}${cwd}`;
  const absolute = isAbsolute(path) ? path : `${base}${sep}${path}`;
  let current = parse(absolute).root;
  const pending = absolute.slice(current.length).split(sep);
  let symlinks = 0;
  while (pending.length > 0) {
    const part = pending.shift()!;
    if (!part || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    try {
      if (lstatSync(next).isSymbolicLink()) {
        if (++symlinks > 40) return null;
        const target = readlinkSync(next);
        if (isAbsolute(target)) current = parse(target).root;
        pending.unshift(...target.split(sep));
        continue;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    current = next;
  }
  return current;
}

export function isProviderConfigPath(path: string, cwd?: string): boolean {
  // Whitespace is part of a filesystem name, including a symlink's name.
  const raw = path;
  if (!raw) return false;
  if (hasProviderConfigSegment(raw)) return true;
  const expanded = raw.replace(/^~(?=\/|$)/, homedir());
  const absolute = resolve(cwd ?? process.cwd(), expanded);
  const physical = physicalPathForPermissionCheck(expanded, cwd);
  return physical === null || hasProviderConfigSegment(absolute) || hasProviderConfigSegment(physical);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Whether a tool call writes files (Write, Edit, MultiEdit, NotebookEdit, by native name). */
export function isFileWriteTool(toolName: string): boolean {
  return (
    FILE_WRITE_TOOLS.has(normalizeRuntimeBuiltinToolName(toolName) ?? toolName) || fileToolKind(toolName) === "write"
  );
}

/** The paths a file-writing tool call would change, by the input shapes the providers use. */
export function fileWriteToolTargets(toolName: string, input: unknown): string[] {
  if (!isFileWriteTool(toolName) || !input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  const targets = toolInputPaths(input, { pathKeys: WRITE_PATH_KEYS, textKeys: WRITTEN_TEXT_KEYS });
  // A plain writer's `content` is the file's text: a patch header in it names no file (a report may quote one).
  const plainText = PLAIN_TEXT_WRITE_TOOL_KEYS.has(toolKey(toolName));
  for (const text of [record.patch, record.input, plainText ? undefined : record.content].map(stringValue)) {
    if (!text?.includes("*** ")) continue;
    for (const match of text.matchAll(PATCH_PATH_LINE)) targets.push(match[1]!.trim());
  }
  return [...new Set(targets)];
}

const GLOB_CHARS = /[*?[{]/;

/** A tool name with case, spaces, `_` and `-` removed: `ReadFile`, `read_file` and `read-file` are one name. */
function toolKey(toolName: string): string {
  return toolName
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/g, "");
}

/**
 * File tools by what they do, under every name a provider uses (Claude, Codex, Pi, Grok and the common aliases).
 * A name here is confined to the session workspace for a person held below the agent, whatever the provider.
 */
const FILE_READ_TOOL_KEYS = new Set([
  "read",
  "readfile",
  "fileread",
  "fsread",
  "viewfile",
  "view",
  "openfile",
  "cat",
  "imageview",
  "viewimage",
  "readimage",
  "notebookread",
  "listdir",
  "listdirectory",
  "ls",
  "list",
  "listfiles",
  "glob",
  "globfiles",
  "find",
  "findfiles",
  "filesearch",
  "searchfiles",
  "grep",
  "grepsearch",
  "codebasesearch",
  "lsp",
]);
const FILE_WRITE_TOOL_KEYS = new Set([
  "write",
  "writefile",
  "filewrite",
  "fswrite",
  "createfile",
  "edit",
  "editfile",
  "fileedit",
  "fsedit",
  "multiedit",
  "notebookedit",
  "strreplace",
  "strreplaceeditor",
  "strreplacebasededittool",
  "applypatch",
  "filechange",
  "deletefile",
  "removefile",
  "movefile",
  "renamefile",
]);
/** Writers whose `content` is the text written as is, never a patch applied. */
const PLAIN_TEXT_WRITE_TOOL_KEYS = new Set(["write", "writefile", "filewrite", "fswrite", "createfile"]);
const SHELL_TOOL_KEYS = new Set([
  "bash",
  "shell",
  "execcommand",
  "commandexecution",
  "runcommand",
  "runterminalcmd",
  "runterminalcommand",
  "terminal",
  "execute",
]);
/**
 * Tools that touch no file of the host and stay in this turn. A confined person has only tools proven confined, and
 * nothing that outlives the turn: the ones that run commands outside the shell tool (`Monitor`, `EnterWorktree`,
 * `ExitWorktree`), the ones that start or reach work running apart from the turn (`Agent`/`Task` subagents, which can
 * run in the background, and their output and stop tools; background shells), and the ones that hand work to another
 * session or a later moment (`SendMessage`, `ListAgents`, `CronCreate`, `ScheduleWakeup`, `RemoteTrigger`,
 * `TeamCreate`, `Workflow`) are not listed: they stay unknown, so a confined person cannot use them. Neither is Claude's
 * checklist (`TodoWrite`, `TaskCreate`/`TaskUpdate`/`TaskList`/`TaskGet`): it belongs to the provider session, which
 * the agent's own turns share, and survives compaction and resume; a confined turn would leave entries a later turn
 * takes as its own, and read the ones the agent's turns wrote.
 */
const NON_FILE_TOOL_KEYS = new Set([
  "websearch",
  "webfetch",
  "askuserquestion",
  "enterplanmode",
  "exitplanmode",
  "toolsearch",
  "skill",
  "updateplan",
  "pushnotification",
]);

export type FileToolKind = "read" | "write" | "shell" | "none" | "mcp" | "unknown";

/** What a tool does to files, by any of its names. An unknown name is `unknown`: a confined turn refuses it. */
export function fileToolKind(toolName: string): FileToolKind {
  if (toolName.startsWith("mcp__")) return "mcp";
  const key = toolKey(toolName);
  if (FILE_READ_TOOL_KEYS.has(key)) return "read";
  if (FILE_WRITE_TOOL_KEYS.has(key)) return "write";
  if (SHELL_TOOL_KEYS.has(key)) return "shell";
  if (NON_FILE_TOOL_KEYS.has(key)) return "none";
  return "unknown";
}

/** Whether a tool call reads files by path, under any provider's name for it. */
export function isFileReadTool(toolName: string): boolean {
  return fileToolKind(toolName) === "read";
}

const READ_PATH_KEYS = /(?:path|file|dir|directory|directories|folder|target|uri|location|root|cwd)(?:e?s)?$/i;
const WRITE_PATH_KEYS =
  /(?:path|file|filename|name|dir|directory|directories|folder|target|uri|location|destination|source)(?:e?s)?$/i;
/** Keys whose text is written into a file or matched against content: never a file the tool opens. */
const WRITTEN_TEXT_KEYS = new Set([
  "content",
  "contents",
  "text",
  "oldstring",
  "newstring",
  "oldstr",
  "newstr",
  "filetext",
  "inserttext",
  "newsource",
  "patch",
  "input",
  "description",
  "message",
  "oldtext",
  "newtext",
  "data",
  "body",
  "replacement",
]);
/** Keys a content search matches against text: never opened as files. */
const CONTENT_SEARCH_KEYS = new Set(["pattern", "regex", "query"]);
/** Keys holding a glob over files, read by their fixed prefix. */
const GLOB_KEYS = new Set(["pattern", "glob", "globpattern", "include", "exclude"]);
/** Text that names a file wherever it appears: absolute, home, `file://`, or climbing with `..`. */
const PATH_LIKE = /^(?:\/|~|file:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i;
const MAX_INPUT_DEPTH = 8;
const MAX_BRACE_ALTERNATIVES = 64;

const fieldKey = (field: string) => field.toLowerCase().replace(/[\s_-]/g, "");

/**
 * Every path a tool input names, by its shape rather than by a list of field names: the walk visits every string at
 * any depth. A string under a path field (singular or plural: `file_path`, `paths`, `target_directories`,
 * `locations[].path`) is a path; under a text field (what is written, what is searched for) it is not; under any
 * other field it counts when it has the form of a path (absolute, `~`, `file://`, `..`). An input nested deeper than
 * the walk goes counts as the root (fail closed).
 */
function toolInputPaths(
  input: unknown,
  options: { pathKeys: RegExp; textKeys: ReadonlySet<string>; globKeys?: ReadonlySet<string> },
): string[] {
  const targets: string[] = [];
  const walk = (value: unknown, field: string, depth: number): void => {
    if (depth > MAX_INPUT_DEPTH) {
      targets.push("/");
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) walk(entry, field, depth + 1);
      return;
    }
    if (value && typeof value === "object") {
      for (const [name, entry] of Object.entries(value as Record<string, unknown>)) walk(entry, name, depth + 1);
      return;
    }
    const text = stringValue(value);
    if (!text) return;
    const key = fieldKey(field);
    if (options.globKeys?.has(key)) {
      targets.push(...globTargets(text.replace(/^file:\/\//i, "")));
      return;
    }
    if (options.textKeys.has(key)) return;
    if (options.pathKeys.test(field)) {
      targets.push(text.replace(/^file:\/\//i, ""));
      return;
    }
    if (PATH_LIKE.test(text)) targets.push(...globTargets(text.replace(/^file:\/\//i, "")));
  };
  walk(input, "", 0);
  return targets;
}

/** The alternatives of a brace pattern (`*.{ts,tsx}` → `*.ts`, `*.tsx`), or null when there are too many. */
function expandBracePattern(pattern: string): string[] | null {
  const out: string[] = [];
  const pending = [pattern];
  while (pending.length > 0) {
    const current = pending.pop()!;
    const open = current.indexOf("{");
    let depth = 0;
    let close = -1;
    const commas: number[] = [];
    for (let at = open; open !== -1 && at < current.length; at++) {
      const char = current[at];
      if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        close = at;
        break;
      } else if (char === "," && depth === 1) commas.push(at);
    }
    if (open === -1 || close === -1) {
      out.push(current);
    } else {
      const bounds = [open, ...commas, close];
      for (let index = 0; index + 1 < bounds.length; index++) {
        pending.push(
          current.slice(0, open) + current.slice(bounds[index]! + 1, bounds[index + 1]) + current.slice(close + 1),
        );
      }
    }
    if (out.length + pending.length > MAX_BRACE_ALTERNATIVES) return null;
  }
  return out;
}

/** The directories a glob pattern reads: the fixed prefix of each of its brace alternatives. */
function globTargets(pattern: string): string[] {
  const alternatives = expandBracePattern(pattern);
  if (alternatives === null) return ["/"];
  return alternatives.map((alternative) => {
    const segments = alternative.split(/[\\/]/);
    const cut = segments.findIndex((segment) => GLOB_CHARS.test(segment));
    // A `..` after a wildcard climbs out of the fixed prefix: read as the root (fail closed, whatever the provider's
    // matcher does with it).
    if (cut !== -1 && segments.slice(cut).includes("..")) return "/";
    const prefix = (cut === -1 ? segments : segments.slice(0, cut)).join("/");
    return prefix === "" ? (alternative.startsWith("/") ? "/" : ".") : prefix;
  });
}

/**
 * The paths a file-reading tool call would read (`toolInputPaths`): a glob tool's pattern by its fixed prefixes, a
 * content search's pattern as text. A tool with no path reads from its working directory (`"."`).
 */
export function fileReadToolTargets(toolName: string, input: unknown): string[] {
  if (!isFileReadTool(toolName)) return [];
  const key = toolKey(toolName);
  const globTool = key.includes("glob") || key === "findfiles" || key === "find" || key === "filesearch";
  const textKeys = new Set<string>(key.includes("grep") || key === "codebasesearch" ? CONTENT_SEARCH_KEYS : []);
  const globKeys = new Set<string>(globTool ? [...GLOB_KEYS, "query"] : ["glob", "globpattern", "include", "exclude"]);
  const targets = toolInputPaths(input, { pathKeys: READ_PATH_KEYS, textKeys, globKeys });
  return targets.length > 0 ? [...new Set(targets)] : ["."];
}

type CanCheck = (permission: string, objectType: string, objectId: string) => boolean;

/**
 * Why a confined person's tool call is refused before it runs, or undefined: a tool whose effect on files is not
 * known (a name no provider table lists) is refused, and a file-reading tool reads only the session workspace and
 * the session's own temp directory. Break-glass lifts both. Shell tools, MCP tools and tools that touch no file are
 * decided elsewhere.
 */
export function confinedToolDenial(input: {
  can: CanCheck;
  agentId?: string | null;
  toolName: string;
  toolInput: unknown;
  cwd?: string;
  sessionKey?: string | null;
}): string | undefined {
  if (input.can("admin", "system", "*") || input.can("execute", "executable", "*")) return undefined;
  const kind = fileToolKind(input.toolName);
  if (kind === "unknown") {
    return `Permission denied: agent:${input.agentId ?? "unknown"} cannot use tool:${input.toolName} for the person who asked: what it does to files is not known, so it cannot be kept to the session workspace`;
  }
  if (kind !== "read") return undefined;
  if (!input.cwd) {
    return `Permission denied: agent:${input.agentId ?? "unknown"} cannot use tool:${input.toolName} for the person who asked: the turn has no session workspace to keep the read in`;
  }
  return providerFileReadDenial({
    can: input.can,
    agentId: input.agentId,
    targets: fileReadToolTargets(input.toolName, input.toolInput),
    cwd: input.cwd,
    restrictToWorkspace: true,
    sessionTempRoot: sessionTempRoot(input.sessionKey),
  });
}

/**
 * Why a confined person's turn may not run a shell command, or undefined: the shell is a permission like any other
 * (`use:tool:Bash`), so a person whose reads stay in the session workspace (the confined predicate of `source/hold.ts`,
 * checked by the caller) runs it only when the turn holds it; break-glass lifts it too. Each command still needs its
 * executable. One sentence in Portuguese, with the reason and what to use instead.
 */
export function confinedShellDenial(input: { can: CanCheck }): string | undefined {
  if (input.can("admin", "system", "*") || input.can("execute", "executable", "*")) return undefined;
  if (input.can("use", "tool", "Bash")) return undefined;
  return "Permissão negada: o turno de quem pediu não roda comandos de shell sem a permissão de shell (use:tool:Bash), porque o shell do agente alcança arquivos fora do workspace da sessão; use as ferramentas de arquivo: elas leem só no workspace da sessão e escrevem só no rascunho privado dela (no Codex, não escrevem).";
}

export function contextCan(context: CapabilityContextLike | undefined): CanCheck {
  return (permission, objectType, objectId) =>
    !context || canWithCapabilityContext(context, permission, objectType, objectId);
}

/**
 * The reason to deny a tool call that writes provider settings, or undefined.
 * Only principals that can already run any host executable may write them.
 */
export function providerConfigWriteDenial(input: {
  can: CanCheck;
  agentId?: string | null;
  targets: string[];
  cwd?: string;
  /**
   * A person confined to the session workspace (the confined predicate of `source/hold.ts`): writes become a single
   * allowlist entry, the session's scratch directory (`sessionTempRoot`). Nothing else, the workspace included: the
   * runtime and the agent read files of the workspace in later turns (instructions, rules, memory, skills, commands,
   * the heartbeat list, anything an agent decides to read), so no file there is the person's to write. Operator config
   * (`~/.ravi/.env`, the installed bundle, shell rc, launch agents) turns into code at the next boot, which is what
   * `execute:executable:*` guards.
   */
  confined?: boolean;
  /** The scratch directory of the session the turn was issued for (`sessionTempRoot`). */
  sessionTempRoot?: string | null;
}): string | undefined {
  const breakGlass = input.can("admin", "system", "*") || input.can("execute", "executable", "*");
  if (input.confined && !breakGlass) {
    const refused = input.targets.filter((target) => !isSessionScratchPath(target, input.cwd, input.sessionTempRoot));
    if (refused.length > 0) {
      const scratch = input.sessionTempRoot
        ? `the session's scratch directory, ${input.sessionTempRoot}`
        : "the session's scratch directory (none here: the turn names no session)";
      return `Permission denied: agent:${input.agentId ?? "unknown"} cannot write ${refused.join(", ")} for the person who asked: a confined person writes only in ${scratch}, which no later turn loads; writing anywhere else, the workspace included, needs execute:executable:* or admin:system:*`;
    }
  }
  const appTargets = input.targets.filter((target) => isAppStatePath(target, input.cwd));
  if (appTargets.length > 0 && !breakGlass) {
    return `Permission denied: agent:${input.agentId ?? "unknown"} cannot write installed Ravi apps (${appTargets.join(", ")}); apps are installed by the operator with ravi apps install`;
  }
  const protectedTargets = input.targets.filter((target) => isProviderConfigPath(target, input.cwd));
  if (protectedTargets.length === 0) return undefined;
  if (breakGlass) return undefined;
  return `Permission denied: agent:${input.agentId ?? "unknown"} cannot write runtime provider settings (${protectedTargets.join(", ")}); they can run host commands and need execute:executable:* or admin:system:*`;
}

/**
 * `$RAVI_STATE_DIR/apps` and `$RAVI_STATE_DIR/app-store`: discovery runs what is
 * there and the store's receipts decide which agent sees it, so a tool write
 * there would install an app without the operator (spec apps/store).
 */
export function isAppStatePath(path: string, cwd?: string): boolean {
  if (!path) return false;
  const expanded = path.replace(/^~(?=\/|$)/, homedir());
  const resolved = physicalPathForPermissionCheck(expanded, cwd);
  if (!resolved) return true;
  const physical = canonicalCase(resolved);
  const roots = [getRaviStateDir(), join(homedir(), ".ravi")].flatMap((base) =>
    ["apps", "app-store"].flatMap((name) => {
      const root = physicalPathForPermissionCheck(join(base, name));
      return root ? [canonicalCase(root)] : [];
    }),
  );
  return roots.some((root) => isUnder(physical, root) || isUnder(physical.toLowerCase(), root.toLowerCase()));
}

/**
 * Reads the daemon does for a person held below break-glass (`pages ship
 * --html <path>` and other file arguments) stay in the session workspace and
 * the temp directory, like their writes: the daemon reads with its own
 * filesystem authority, which reaches `~/.ravi/.env` and other operator files.
 */
export function providerFileReadDenial(input: {
  can: CanCheck;
  agentId?: string | null;
  targets: string[];
  cwd?: string;
  restrictToWorkspace?: boolean;
  /**
   * The temp directory of the session the turn was issued for (see `sessionTempRoot`). The shared temp directory
   * (`/tmp`, `$TMPDIR`) is NOT readable by a held turn: other sessions and the operator leave files there (review
   * notes, instructions, generated artifacts). Writes keep the shared temp, reads only the session's own.
   */
  sessionTempRoot?: string | null;
}): string | undefined {
  const breakGlass = input.can("admin", "system", "*") || input.can("execute", "executable", "*");
  if (!input.restrictToWorkspace || breakGlass) return undefined;
  const outside = input.targets.filter(
    (target) => !isWorkspaceOrSessionTempPath(target, input.cwd, input.sessionTempRoot),
  );
  if (outside.length === 0) return undefined;
  return `Permission denied: agent:${input.agentId ?? "unknown"} cannot read outside the session workspace for the person who asked (${outside.join(", ")}); reading there needs execute:executable:* or admin:system:*. The shared temp directory is not readable either: put the file in the session workspace${input.sessionTempRoot ? ` or ${input.sessionTempRoot}` : ""}`;
}

/**
 * Creates the session's scratch directory for a confined turn, so the one place that person may write exists before
 * their first write, and makes an existing one private again. Returns it when it is private to this process's user
 * (`isPrivateScratchDir`), or null: a scratch directory that cannot be made private is not one, and writes to it are
 * refused (the turn itself still runs).
 */
export function ensureSessionScratchDir(sessionKey: string | undefined | null): string | null {
  const scratch = sessionTempRoot(sessionKey);
  if (!scratch) return null;
  const existing = lstatOrNull(scratch);
  try {
    if (!existing) mkdirSync(scratch, { recursive: true, mode: 0o700 });
    else if (existing.isDirectory() && existing.uid === process.getuid?.()) chmodSync(scratch, 0o700);
  } catch (error) {
    // no-cause: a scratch directory that cannot be created is no scratch directory; the person's writes are refused.
    void error;
    return null;
  }
  return isPrivateScratchDir(scratch) ? scratch : null;
}

/** A directory (not a link) owned by this process's user, with no access for anyone else. */
function isPrivateScratchDir(path: string): boolean {
  const info = lstatOrNull(path);
  if (!info?.isDirectory()) return false;
  const uid = process.getuid?.();
  return (uid === undefined || info.uid === uid) && (info.mode & 0o077) === 0;
}

function lstatOrNull(path: string): Stats | null {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

/**
 * The per-session temp directory a held turn may read, and the scratch directory a confined person writes in:
 * `<tmpdir>/ravi-session-<hash of the session key>`. The name is derived from the authenticated session, never from
 * anything the caller declares.
 */
export function sessionTempRoot(sessionKey: string | undefined | null): string | null {
  if (!sessionKey) return null;
  const base = physicalPathForPermissionCheck(tmpdir());
  if (!base) return null;
  return join(
    canonicalCase(base),
    `ravi-session-${createHash("sha256").update(sessionKey).digest("hex").slice(0, 16)}`,
  );
}

function isUnder(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

const SHELL_STARTUP_FILES = [
  ".zshrc",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bashrc",
  ".bash_profile",
  ".bash_login",
  ".profile",
];

/**
 * Paths a limited person never writes, whatever the session workspace is:
 * they turn into code or authority at the next boot or shell (Ravi state and
 * `.env`, the Bun global install with the daemon bundle, launch agents and
 * systemd units, shell startup files). The workspace itself is configuration
 * an agent can change, so it cannot be the only boundary.
 */
function alwaysDeniedRoots(): string[] {
  const home = homedir();
  const roots = [
    getRaviStateDir(),
    join(home, ".ravi"),
    join(home, ".bun"),
    join(home, "Library", "LaunchAgents"),
    join(home, ".config", "systemd"),
    join(home, ".config", "fish"),
    ...SHELL_STARTUP_FILES.map((name) => join(home, name)),
  ];
  return roots.flatMap((root) => {
    const physical = physicalPathForPermissionCheck(root);
    return physical ? [canonicalCase(physical)] : [];
  });
}

/**
 * The filesystem's own spelling of a path: the longest existing prefix goes
 * through `realpath` (which returns the on-disk casing on case-insensitive
 * volumes), the not-yet-existing suffix is kept as given.
 */
/** Exported for tests. */
export function canonicalCase(path: string): string {
  let prefix = path;
  const suffix: string[] = [];
  while (prefix && prefix !== parse(prefix).root) {
    try {
      const real = safeRealpathSync(prefix);
      return suffix.length > 0 ? join(real, ...suffix.reverse()) : real;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Only a missing component walks up; anything else keeps the given spelling.
      if (code !== "ENOENT" && code !== "ENOTDIR") return path;
      suffix.push(basename(prefix));
      prefix = dirname(prefix);
    }
  }
  return path;
}

/** A regular file with more than one name can be the protected file under another name. */
/** Exported for tests. */
export function isHardlinkedFile(path: string): boolean {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.nlink > 1;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // A file that does not exist yet has no other name; an unreadable one fails closed.
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** The physical target is inside the session's scratch directory (symlinks followed; hardlinks and protected roots never). */
function isSessionScratchPath(target: string, cwd?: string, scratch?: string | null): boolean {
  if (!target || !scratch || !isPrivateScratchDir(scratch)) return false;
  const resolved = physicalPathForPermissionCheck(target.replace(/^~(?=\/|$)/, homedir()), cwd);
  if (!resolved) return false;
  const physical = canonicalCase(resolved);
  if (isHardlinkedFile(physical)) return false;
  if (alwaysDeniedRoots().some((root) => isUnder(physical, root))) return false;
  return isUnder(physical, scratch);
}

/** The physical target is inside the session workspace or the session's own temp directory (symlinks followed). */
function isWorkspaceOrSessionTempPath(target: string, cwd?: string, sessionTemp?: string | null): boolean {
  if (!target) return false;
  const expanded = target.replace(/^~(?=\/|$)/, homedir());
  const resolved = physicalPathForPermissionCheck(expanded, cwd);
  if (!resolved) return false;
  const physical = canonicalCase(resolved);
  if (isHardlinkedFile(physical)) return false;
  if (alwaysDeniedRoots().some((root) => isUnder(physical, root))) return false;
  const workspaceResolved = physicalPathForPermissionCheck(cwd ?? process.cwd());
  const workspace = workspaceResolved ? canonicalCase(workspaceResolved) : null;
  if (workspace && workspace !== parse(workspace).root && workspace !== homedir() && isUnder(physical, workspace)) {
    return true;
  }
  return Boolean(sessionTemp) && isUnder(physical, sessionTemp as string);
}
