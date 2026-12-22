import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { readRegularFileSync } from "../fs/safe-realpath.js";

const GENERATED_AGENTS_BRIDGE_MARKER = "<!-- ravi:generated:agents-bridge -->";
const GENERATED_CLAUDE_BRIDGE_MARKER = "<!-- ravi:generated:claude-bridge -->";
const SIMPLE_LEGACY_AGENTS_BRIDGE = "@CLAUDE.md";
const SIMPLE_CLAUDE_COMPAT_BRIDGE = "@AGENTS.md";
const LEGACY_REPO_AGENTS_BRIDGE = [
  "# AGENTS.md",
  "",
  "This workspace uses `./CLAUDE.md` as the authoritative instruction file.",
  "",
  "Before doing any work here:",
  "",
  "1. Read `./CLAUDE.md`",
  "2. Follow it as the primary operating guide for this repo",
  "3. Treat any CLI/runtime hierarchy rules there as canonical",
  "",
  "@CLAUDE.md",
].join("\n");

export interface AgentInstructionPaths {
  claudePath: string;
  agentsPath: string;
}

export interface AgentInstructionSyncResult {
  createdClaude: boolean;
  createdAgents: boolean;
  updatedClaude: boolean;
  updatedAgents: boolean;
}

export interface AgentWorkspaceInstructions {
  path: string;
  content: string;
}

export type AgentInstructionState =
  | "missing-both"
  | "agents-only"
  | "claude-only"
  | "agents-canonical"
  | "legacy-claude-canonical"
  | "duplicated-custom"
  | "divergent-custom-both"
  | "agents-bridge-only"
  | "claude-bridge-only"
  | "double-bridge";

export interface AgentInstructionInspection {
  state: AgentInstructionState;
  agents: AgentWorkspaceInstructions | null;
  claude: AgentWorkspaceInstructions | null;
}

export function getAgentInstructionPaths(cwd: string): AgentInstructionPaths {
  return {
    claudePath: join(cwd, "CLAUDE.md"),
    agentsPath: join(cwd, "AGENTS.md"),
  };
}

export function buildGeneratedAgentsBridge(): string {
  return [
    GENERATED_AGENTS_BRIDGE_MARKER,
    "# AGENTS.md",
    "",
    "This file is managed by Ravi for workspace instruction compatibility.",
    "The authoritative workspace instructions for this agent live in `./CLAUDE.md`.",
    "Before doing any work, read `./CLAUDE.md` and follow it as the primary instruction file for this workspace.",
    "",
    "@CLAUDE.md",
    "",
  ].join("\n");
}

export function buildGeneratedClaudeBridge(): string {
  return [
    GENERATED_CLAUDE_BRIDGE_MARKER,
    "# CLAUDE.md",
    "",
    "This file is managed by Ravi for Claude SDK compatibility.",
    "The authoritative workspace instructions for this agent live in `./AGENTS.md`.",
    "Before doing any work, read `./AGENTS.md` and follow it as the primary instruction file for this workspace.",
    "",
    "@AGENTS.md",
    "",
  ].join("\n");
}

export function isGeneratedAgentsBridge(content: string): boolean {
  return content.includes(GENERATED_AGENTS_BRIDGE_MARKER);
}

export function isGeneratedClaudeBridge(content: string): boolean {
  return content.includes(GENERATED_CLAUDE_BRIDGE_MARKER);
}

export function isLegacyAgentsBridge(content: string): boolean {
  const normalized = normalizeInstructionContent(content);
  return (
    normalized === SIMPLE_LEGACY_AGENTS_BRIDGE ||
    normalized === LEGACY_REPO_AGENTS_BRIDGE ||
    isGeneratedAgentsBridge(normalized)
  );
}

export function isClaudeCompatibilityBridge(content: string): boolean {
  const normalized = normalizeInstructionContent(content);
  return normalized === SIMPLE_CLAUDE_COMPAT_BRIDGE || isGeneratedClaudeBridge(normalized);
}

export function inspectAgentInstructionFiles(cwd: string): AgentInstructionInspection {
  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  const agents = readInstructionFileIfExists(agentsPath)
    ? {
        path: agentsPath,
        content: readInstructionFileIfExists(agentsPath)!,
      }
    : null;
  const claude = readInstructionFileIfExists(claudePath)
    ? {
        path: claudePath,
        content: readInstructionFileIfExists(claudePath)!,
      }
    : null;

  if (!agents && !claude) {
    return { state: "missing-both", agents, claude };
  }

  if (agents && !claude) {
    return {
      state: isLegacyAgentsBridge(agents.content) ? "agents-bridge-only" : "agents-only",
      agents,
      claude,
    };
  }

  if (!agents && claude) {
    return {
      state: isClaudeCompatibilityBridge(claude.content) ? "claude-bridge-only" : "claude-only",
      agents,
      claude,
    };
  }

  const agentsIsBridge = isLegacyAgentsBridge(agents!.content);
  const claudeIsBridge = isClaudeCompatibilityBridge(claude!.content);

  if (!agentsIsBridge && claudeIsBridge) {
    return { state: "agents-canonical", agents, claude };
  }

  if (agentsIsBridge && !claudeIsBridge) {
    return { state: "legacy-claude-canonical", agents, claude };
  }

  if (agentsIsBridge && claudeIsBridge) {
    return { state: "double-bridge", agents, claude };
  }

  return {
    state:
      normalizeInstructionContent(agents!.content) === normalizeInstructionContent(claude!.content)
        ? "duplicated-custom"
        : "divergent-custom-both",
    agents,
    claude,
  };
}

export function ensureAgentInstructionFiles(
  cwd: string,
  options: { createAgentsStub?: string; createClaudeStub?: string } = {},
): AgentInstructionSyncResult {
  mkdirSync(cwd, { recursive: true });

  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  let createdClaude = false;
  let createdAgents = false;
  let updatedClaude = false;
  let updatedAgents = false;

  const desiredCanonicalStub = options.createAgentsStub ?? options.createClaudeStub;
  const desiredClaudeBridge = buildGeneratedClaudeBridge();
  const before = inspectAgentInstructionFiles(cwd);

  const canonicalAgentsContent =
    before.agents && !isLegacyAgentsBridge(before.agents.content)
      ? before.agents.content
      : before.claude && !isClaudeCompatibilityBridge(before.claude.content)
        ? before.claude.content
        : (desiredCanonicalStub ?? null);

  if ((!before.agents || isLegacyAgentsBridge(before.agents.content)) && canonicalAgentsContent) {
    if (!before.agents) {
      createdAgents = writeInstructionFileNoFollow(agentsPath, canonicalAgentsContent);
    } else if (
      normalizeInstructionContent(before.agents.content) !== normalizeInstructionContent(canonicalAgentsContent)
    ) {
      updatedAgents = writeInstructionFileNoFollow(agentsPath, canonicalAgentsContent);
    }
  }

  const afterAgents = readInstructionFileIfExists(agentsPath);
  const originalClaude = before.claude?.content ?? null;
  const originalAgents = before.agents?.content ?? null;
  const originalAgentsWasBridge = originalAgents ? isLegacyAgentsBridge(originalAgents) : false;
  // AGENTS.md must hold real instructions before CLAUDE.md becomes a pointer to it.
  // A symlinked legacy bridge is left untouched, so it still points at CLAUDE.md.
  const claudeCanBecomeBridge =
    !!afterAgents &&
    !isLegacyAgentsBridge(afterAgents) &&
    (!originalClaude ||
      isClaudeCompatibilityBridge(originalClaude) ||
      originalAgentsWasBridge ||
      normalizeInstructionContent(originalClaude) === normalizeInstructionContent(afterAgents));

  if (afterAgents && claudeCanBecomeBridge) {
    const currentClaude = readInstructionFileIfExists(claudePath);
    if (!currentClaude) {
      createdClaude = writeInstructionFileNoFollow(claudePath, desiredClaudeBridge);
    } else if (normalizeInstructionContent(currentClaude) !== normalizeInstructionContent(desiredClaudeBridge)) {
      updatedClaude = writeInstructionFileNoFollow(claudePath, desiredClaudeBridge);
    }
  }

  return { createdClaude, createdAgents, updatedClaude, updatedAgents };
}

export async function loadAgentWorkspaceInstructions(cwd: string): Promise<AgentWorkspaceInstructions | null> {
  ensureAgentInstructionFiles(cwd);

  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  const agents = await tryReadInstructionFile(agentsPath);
  const claude = await tryReadInstructionFile(claudePath);

  if (agents && !isLegacyAgentsBridge(agents.content)) {
    return agents;
  }

  if (claude && !isClaudeCompatibilityBridge(claude.content)) {
    return claude;
  }

  return agents ?? claude;
}

/** Claude Code skips a CLAUDE.md (or an imported file) over this size (2.1.3xx, read from the shipped binary). */
export const CLAUDE_MEMORY_FILE_MAX_BYTES = 4 * 1024 * 1024;

/** A settings file larger than this is not read to look for excludes; Ravi keeps its copy instead. */
export const CLAUDE_SETTINGS_FILE_MAX_BYTES = 1024 * 1024;

/** The bridge exactly as Ravi writes it (generated, or the plain `@AGENTS.md` line). */
function isUneditedBridge(content: string): boolean {
  const normalized = normalizeInstructionContent(content);
  return (
    normalized === normalizeInstructionContent(buildGeneratedClaudeBridge()) ||
    normalized === SIMPLE_CLAUDE_COMPAT_BRIDGE
  );
}

/** Managed (policy) settings Claude Code reads on macOS and Linux, files and drop-in directories. */
export const CLAUDE_MANAGED_SETTINGS = {
  files: ["/Library/Application Support/ClaudeCode/managed-settings.json", "/etc/claude-code/managed-settings.json"],
  dropInDirs: ["/Library/Application Support/ClaudeCode/managed-settings.d", "/etc/claude-code/managed-settings.d"],
};

/**
 * Whether Claude Code, reading the workspace on its own (setting source `project`), loads the very file Ravi would
 * carry as `Workspace Instructions`, so Ravi can leave its copy out and the model gets one. Claude Code then also
 * expands the file's `@` imports, applies the project's excludes, reads the files when it starts the session (a later
 * turn of the same live process keeps what it read, as it keeps Ravi's append) and hands them to its subagents. Only the shape Ravi writes counts: AGENTS.md holds the instructions and
 * CLAUDE.md is the bridge that imports it, both regular files (no symlink) within Claude Code's size limit, and no
 * settings file Claude Code reads names `claudeMdExcludes` (it could leave AGENTS.md out) or `env` (it could switch the loading off). In any other case Ravi
 * keeps its copy: the instructions may arrive twice, never zero times.
 */
export function claudeCodeLoadsWorkspaceInstructions(
  cwd: string,
  instructions: AgentWorkspaceInstructions,
  managed: { files: readonly string[]; dropInDirs: readonly string[] } = CLAUDE_MANAGED_SETTINGS,
): boolean {
  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  if (instructions.path !== agentsPath) return false;
  if (!isPlainFileWithin(agentsPath, CLAUDE_MEMORY_FILE_MAX_BYTES)) return false;
  if (!isPlainFileWithin(claudePath, CLAUDE_MEMORY_FILE_MAX_BYTES)) return false;
  // Only the bridge Ravi itself writes, unchanged: with any other text around it (a comment wrapping the import, an
  // edit) Ravi cannot prove what Claude Code makes of it.
  const bridge = readPlainFile(claudePath);
  if (bridge === null || !isUneditedBridge(bridge)) return false;
  // Claude Code drops HTML comments (and treats front matter apart) when it reads a memory file; Ravi's copy carried
  // them as plain text. With either, the model would get less than before: keep Ravi's copy.
  if (instructions.content.includes("<!--") || /^\s*---\s*$/m.test(instructions.content.split("\n")[0] ?? "")) {
    return false;
  }
  // A drop-in directory Ravi does not read may carry an exclude: keep Ravi's copy.
  if (managed.dropInDirs.some((dir) => existsSync(dir))) return false;
  const settingsFiles = [
    join(cwd, ".claude", "settings.json"),
    join(cwd, ".claude", "settings.local.json"),
    ...managed.files,
  ];
  for (const settingsPath of settingsFiles) {
    if (!existsSync(settingsPath)) continue;
    // A symlinked or oversized settings file is not read: Ravi keeps its copy.
    if (!isPlainFileWithin(settingsPath, CLAUDE_SETTINGS_FILE_MAX_BYTES)) return false;
    const raw = readPlainFile(settingsPath);
    if (raw === null) return false;
    try {
      // `env` in settings reaches Claude Code without passing through the request's environment, where Ravi checks
      // the switches that turn the loading off (`CLAUDE_CODE_SIMPLE` among them): keep Ravi's copy.
      const parsed = JSON.parse(raw) as { claudeMdExcludes?: unknown; env?: unknown };
      if (parsed.claudeMdExcludes !== undefined || parsed.env !== undefined) return false;
    } catch {
      // no-cause: settings Ravi cannot read may exclude anything; Ravi keeps its copy.
      return false;
    }
  }
  return true;
}

function isPlainFileWithin(path: string, maxBytes: number): boolean {
  try {
    const stat = lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxBytes;
  } catch {
    // no-cause: a path that cannot be examined is not a file Claude Code is known to load.
    return false;
  }
}

/** Reads without ever blocking on a FIFO or device an agent may have planted. */
function readPlainFile(path: string): string | null {
  try {
    return readRegularFileSync(path, "utf8");
  } catch {
    // no-cause: unreadable (or not a regular file): treated as unknown, so Ravi keeps its copy.
    return null;
  }
}

/**
 * Write an instruction file without following a symlink at that path. The
 * workspace belongs to the agent: a link it planted (even a dangling one) must
 * not make the daemon create or overwrite a file somewhere else. A symlink is
 * left as it is and the write is skipped.
 */
function writeInstructionFileNoFollow(path: string, content: string): boolean {
  try {
    if (lstatSync(path).isSymbolicLink()) return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const fd = openSync(
    path,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0),
    0o644,
  );
  try {
    writeSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return true;
}

function readInstructionFileIfExists(path: string): string | null {
  if (!existsSync(path)) {
    return null;
  }

  return readFileSync(path, "utf8");
}

async function tryReadInstructionFile(path: string): Promise<AgentWorkspaceInstructions | null> {
  try {
    const content = (await readFile(path, "utf8")).trim();
    if (content.length > 0) {
      return { path, content };
    }
  } catch {}

  return null;
}

function normalizeInstructionContent(content: string): string {
  return content.replace(/\r\n/g, "\n").trim();
}
