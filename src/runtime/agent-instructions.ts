import {
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { safeRealpathSync } from "../fs/safe-realpath.js";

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

/** A file an instruction file pulls in with `@path`, as Claude Code expands it. */
export interface WorkspaceInstructionImport {
  path: string;
  importedBy: string;
  content: string;
}

/** The workspace instructions Ravi carries in the prompt, with what a model runtime would load again on its own. */
export interface CarriedWorkspaceInstructions extends AgentWorkspaceInstructions {
  /** Files pulled in by `@path` from the carried file (and from those files), in reading order, each once. */
  imports: WorkspaceInstructionImport[];
  /**
   * Absolute paths of every file whose content Ravi carries: the carried file, the bridge that points at it (or
   * a copy with the same content) and every import. A runtime that discovers instruction files on its own must not
   * load these again. A file with other content (a custom CLAUDE.md next to a custom AGENTS.md) is not listed.
   */
  carriedPaths: string[];
}

/** Claude Code's own limit on nested `@path` imports. */
export const WORKSPACE_IMPORT_MAX_DEPTH = 5;
/** Guard against a workspace that imports an unreasonable number of files. */
export const WORKSPACE_IMPORT_MAX_FILES = 50;

/**
 * The workspace instructions with their `@path` imports expanded and the list of files that now travel in the
 * prompt, for a runtime (Claude Code) that would otherwise read the same files again through its CLAUDE.md
 * discovery. Imports resolve relative to the importing file and only inside the workspace (`cwd`): a path that
 * leaves it (`~/...`, `../..`, a symlink pointing out) is not read, as Claude Code does not load external imports
 * without an interactive approval. Code spans and fenced code are not scanned.
 */
export async function loadCarriedWorkspaceInstructions(cwd: string): Promise<CarriedWorkspaceInstructions | null> {
  const instructions = await loadAgentWorkspaceInstructions(cwd);
  if (!instructions) return null;

  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  const root = safeRealpath(cwd) ?? resolve(cwd);
  const carried = new Set<string>();
  const isBridge = isLegacyAgentsBridge(instructions.content) || isClaudeCompatibilityBridge(instructions.content);
  // A bridge carries nothing of its own: the runtime's discovery resolves it, so nothing is excluded.
  if (isBridge) return { ...instructions, imports: [], carriedPaths: [] };

  carried.add(instructions.path);
  const carriedNormalized = normalizeInstructionContent(instructions.content);
  for (const other of [claudePath, agentsPath]) {
    if (other === instructions.path) continue;
    const content = readInstructionFileIfExists(other);
    if (content === null) continue;
    const pointsAtCarried =
      (other === claudePath && instructions.path === agentsPath && isClaudeCompatibilityBridge(content)) ||
      (other === agentsPath && instructions.path === claudePath && isLegacyAgentsBridge(content));
    if (pointsAtCarried || normalizeInstructionContent(content) === carriedNormalized) carried.add(other);
  }

  const imports: WorkspaceInstructionImport[] = [];
  const seen = new Set<string>([...carried].map((path) => safeRealpath(path) ?? path));
  const visit = (file: string, content: string, depth: number): void => {
    if (depth > WORKSPACE_IMPORT_MAX_DEPTH) return;
    for (const reference of findInstructionImports(content)) {
      if (imports.length >= WORKSPACE_IMPORT_MAX_FILES) return;
      const target = resolveImportInsideWorkspace(reference, dirname(file), root);
      if (!target || seen.has(target.real)) continue;
      seen.add(target.real);
      let text: string;
      try {
        text = readFileSync(target.real, "utf8");
      } catch {
        // no-cause: an import that cannot be read is skipped, as Claude Code skips it; the rest still loads.
        continue;
      }
      imports.push({ path: target.path, importedBy: file, content: text.trim() });
      carried.add(target.path);
      visit(target.path, text, depth + 1);
    }
  };
  visit(instructions.path, instructions.content, 1);

  const carriedPaths = new Set<string>();
  for (const path of carried) {
    carriedPaths.add(path);
    const real = safeRealpath(path);
    if (real) carriedPaths.add(real);
  }
  return { ...instructions, imports, carriedPaths: [...carriedPaths] };
}

/**
 * The `@path` references of an instruction file, in order, outside code. A reference starts a word (after a
 * space, a line start, `[` or `(`), so an email address or a handle inside a word is not one; `[@FILE.md](./FILE.md)`
 * is one. Trailing sentence punctuation is dropped.
 */
export function findInstructionImports(content: string): string[] {
  const withoutCode = content
    .replace(/\r\n/g, "\n")
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
    .replace(/`[^`\n]*`/g, "");
  const references: string[] = [];
  const pattern = /(?:^|[\s[(])@((?:[^\s\\\]()`'"<>]|\\ )+)/gm;
  for (const match of withoutCode.matchAll(pattern)) {
    const reference = match[1].replace(/\\ /g, " ").replace(/[.,;:!?]+$/, "");
    if (reference) references.push(reference);
  }
  return references;
}

function resolveImportInsideWorkspace(
  reference: string,
  fromDir: string,
  root: string,
): { path: string; real: string } | null {
  if (reference.startsWith("~")) return null;
  const path = isAbsolute(reference) ? reference : resolve(fromDir, reference);
  const real = safeRealpath(path);
  if (!real || (real !== root && !real.startsWith(root + sep))) return null;
  try {
    if (!statSync(real).isFile()) return null;
  } catch {
    // no-cause: a reference that is not a readable file is not an import.
    return null;
  }
  return { path, real };
}

function safeRealpath(path: string): string | null {
  try {
    // A path named inside an agent-writable file: never park on a FIFO or device it planted.
    return safeRealpathSync(path);
  } catch {
    // no-cause: a path that does not resolve has no real path; callers treat it as absent.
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
