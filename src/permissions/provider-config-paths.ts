import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, statSync } from "node:fs";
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
  const targets: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (!/(?:path|file|dir|directory|folder|target|uri|location|destination|source)$/i.test(key)) continue;
    for (const entry of Array.isArray(value) ? value : [value]) {
      const text = stringValue(entry);
      if (text) targets.push(text.replace(/^file:\/\//, ""));
    }
  }
  for (const text of [record.patch, record.input, record.content].map(stringValue)) {
    if (!text?.includes("*** ")) continue;
    for (const match of text.matchAll(PATCH_PATH_LINE)) targets.push(match[1]!.trim());
  }
  if (Array.isArray(record.changes)) {
    for (const change of record.changes) {
      const path = stringValue((change as Record<string, unknown> | null)?.path);
      if (path) targets.push(path);
    }
  }
  return targets;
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
/** Tools that touch no file of the host. */
const NON_FILE_TOOL_KEYS = new Set([
  "websearch",
  "webfetch",
  "task",
  "taskoutput",
  "taskstop",
  "todowrite",
  "askuserquestion",
  "enterplanmode",
  "exitplanmode",
  "toolsearch",
  "skill",
  "sendmessage",
  "teamcreate",
  "teamdelete",
  "agent",
  "bashoutput",
  "killshell",
  "killbash",
  "updateplan",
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

const PATH_KEYS = /(?:path|file|dir|directory|folder|target|uri|location|root|cwd)$/i;

/**
 * The paths a file-reading tool call would read, by the input shapes the providers use (`file_path`, `path`,
 * `target_file`, `target_directory`, `uri`, ...). A tool with no path reads from its working directory (`"."`).
 * A glob pattern counts by its fixed prefix: `~/.x/**` reads under `~/.x`.
 */
export function fileReadToolTargets(toolName: string, input: unknown): string[] {
  if (!isFileReadTool(toolName)) return [];
  const record = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const targets: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (!PATH_KEYS.test(key)) continue;
    const values = Array.isArray(value) ? value : [value];
    for (const entry of values) {
      const text = stringValue(entry);
      if (text) targets.push(text.replace(/^file:\/\//, ""));
    }
  }
  const pattern = stringValue(record.pattern) ?? stringValue(record.glob) ?? stringValue(record.glob_pattern);
  const key = toolKey(toolName);
  if (pattern && (key.includes("glob") || key === "findfiles" || key === "find")) {
    // A brace in the first segment can hold an absolute alternative (`{/etc,x}/...`): read as the root.
    if (/^[^\\/]*\{/.test(pattern)) targets.push("/");
    const fixed = pattern.split(/[\\/]/);
    const cut = fixed.findIndex((segment) => GLOB_CHARS.test(segment));
    const prefix = (cut === -1 ? fixed : fixed.slice(0, cut)).join("/");
    targets.push(prefix === "" ? (pattern.startsWith("/") ? "/" : ".") : prefix);
  }
  return targets.length > 0 ? targets : ["."];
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
   * A person's turn held below the agent's break-glass: file writes become an
   * allowlist (the session workspace and the temp directory). Operator config
   * (`~/.ravi/.env`, the installed bundle, shell rc, launch agents) turns into
   * code at the next boot, which is what `execute:executable:*` guards.
   */
  restrictToWorkspace?: boolean;
}): string | undefined {
  const breakGlass = input.can("admin", "system", "*") || input.can("execute", "executable", "*");
  if (input.restrictToWorkspace && !breakGlass) {
    const outside = input.targets.filter((target) => !isWorkspaceOrTempPath(target, input.cwd));
    if (outside.length > 0) {
      return `Permission denied: agent:${input.agentId ?? "unknown"} cannot write outside the session workspace for the person who asked (${outside.join(", ")}); writing there needs execute:executable:* or admin:system:*`;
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
 * The per-session temp directory a held turn may read: `<tmpdir>/ravi-session-<hash of the session key>`. The name is
 * derived from the authenticated session, never from anything the caller declares.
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

function tempRoots(): string[] {
  const roots = [tmpdir(), "/tmp", "/private/tmp"];
  return roots.flatMap((root) => {
    const physical = physicalPathForPermissionCheck(root);
    return physical ? [canonicalCase(physical)] : [];
  });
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

/** The physical target is inside the session workspace or a temp directory (symlinks followed). */
function isWorkspaceOrTempPath(target: string, cwd?: string): boolean {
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
  return tempRoots().some((root) => isUnder(physical, root));
}
