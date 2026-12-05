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
import { Lexer, type Token } from "marked";
import { NotARegularFileError, readRegularFileSync, safeRealpathSync } from "../fs/safe-realpath.js";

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
   * Absolute paths of every file whose content Ravi carries: the carried file, the bridge that points at it (or a
   * copy with the same content) and every import. A runtime that discovers instruction files on its own must not
   * load these again. Empty when Ravi cannot carry the same set the runtime would load ({@link notCarriedReason}).
   */
  carriedPaths: string[];
  /**
   * Why nothing is carried beyond the file itself: a reference Ravi cannot resolve exactly as Claude Code would,
   * a limit hit, or a path an exclude pattern cannot name literally. The runtime then loads its own files as before
   * (the instructions may arrive twice; none is lost).
   */
  notCarriedReason?: string;
}

/**
 * Claude Code's own import rules (2.1.3xx, read from the shipped binary): a file at depth 5 or more is not read (the
 * root CLAUDE.md is depth 0), a file over 4 MiB is skipped, and only a regular file inside the project is read.
 */
export const CLAUDE_IMPORT_MAX_DEPTH = 5;
export const CLAUDE_IMPORT_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Above these, Ravi stops carrying imports and lets the runtime load its own files (never truncated in silence). */
export const WORKSPACE_IMPORT_MAX_FILES = 50;
export const WORKSPACE_IMPORT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;

/**
 * Characters an exclude pattern cannot hold literally: Claude Code turns `\` into `/` before matching, so a glob
 * character cannot be escaped. A carried path with one of them is not excluded (see {@link notCarriedReason}).
 */
const UNESCAPABLE_GLOB_CHARACTERS = /[\\*?[\]{}()!+@|]/;

/**
 * The workspace instructions with their `@path` imports expanded the way Claude Code expands them, and the list of
 * files that now travel in the prompt, for a runtime that would otherwise read the same files again through its
 * CLAUDE.md discovery. Ravi only lists a file it carried exactly as Claude Code would load it: any reference that
 * resolves outside the workspace, any path an exclude cannot name, or a limit hit, and nothing beyond the file
 * itself is carried or listed, so the runtime loads its own files as before. Duplication is preferred to loss.
 */
export async function loadCarriedWorkspaceInstructions(cwd: string): Promise<CarriedWorkspaceInstructions | null> {
  const instructions = await loadAgentWorkspaceInstructions(cwd);
  if (!instructions) return null;
  const notCarried = (reason: string): CarriedWorkspaceInstructions => ({
    ...instructions,
    imports: [],
    carriedPaths: [],
    notCarriedReason: reason,
  });

  const { claudePath, agentsPath } = getAgentInstructionPaths(cwd);
  const root = safeRealpath(cwd) ?? resolve(cwd);
  const isBridge = isLegacyAgentsBridge(instructions.content) || isClaudeCompatibilityBridge(instructions.content);
  // A bridge carries nothing of its own: the runtime's discovery resolves it, so nothing is excluded.
  if (isBridge) return { ...instructions, imports: [], carriedPaths: [] };

  const carried = new Set<string>([instructions.path]);
  const carriedNormalized = normalizeInstructionContent(instructions.content);
  let reachedThroughBridge = false;
  for (const other of [claudePath, agentsPath]) {
    if (other === instructions.path) continue;
    const content = readInstructionFileIfExists(other);
    if (content === null) continue;
    const pointsAtCarried =
      (other === claudePath && instructions.path === agentsPath && isClaudeCompatibilityBridge(content)) ||
      (other === agentsPath && instructions.path === claudePath && isLegacyAgentsBridge(content));
    if (pointsAtCarried) reachedThroughBridge = other === claudePath;
    if (pointsAtCarried || normalizeInstructionContent(content) === carriedNormalized) carried.add(other);
  }

  const imports: WorkspaceInstructionImport[] = [];
  const seen = new Set<string>([...carried].map((path) => safeRealpath(path) ?? path));
  let totalBytes = 0;
  let failure: string | undefined;
  const visit = (file: string, content: string, depth: number): void => {
    const childDepth = depth + 1;
    if (childDepth >= CLAUDE_IMPORT_MAX_DEPTH) return;
    for (const reference of findInstructionImports(content)) {
      if (failure) return;
      const target = resolveImportReference(reference, dirname(file), root);
      if (target.kind === "outside") {
        failure = `import ${reference} in ${file} leaves the workspace`;
        return;
      }
      if (target.kind !== "file" || seen.has(target.real)) continue;
      seen.add(target.real);
      if (target.size > CLAUDE_IMPORT_MAX_FILE_BYTES) continue; // Claude Code skips it too.
      if (imports.length >= WORKSPACE_IMPORT_MAX_FILES) {
        failure = `more than ${WORKSPACE_IMPORT_MAX_FILES} imported files`;
        return;
      }
      totalBytes += target.size;
      if (totalBytes > WORKSPACE_IMPORT_MAX_TOTAL_BYTES) {
        failure = `imported files exceed ${WORKSPACE_IMPORT_MAX_TOTAL_BYTES} bytes`;
        return;
      }
      const read = readImportFile(target.real);
      if (read.kind === "not-regular") continue; // it became a FIFO or device after the stat: neither side reads it.
      if (read.kind === "error") {
        failure = `import ${target.path} could not be read: ${read.cause}`;
        return;
      }
      const text = read.text;
      imports.push({ path: target.path, importedBy: file, content: text.trim() });
      carried.add(target.path);
      visit(target.path, text, childDepth);
    }
  };
  visit(instructions.path, instructions.content, reachedThroughBridge ? 1 : 0);
  if (failure) return notCarried(failure);

  const carriedPaths = new Set<string>();
  for (const path of carried) {
    carriedPaths.add(path);
    const real = safeRealpath(path);
    if (real) carriedPaths.add(real);
  }
  const unnameable = [...carriedPaths].find((path) => UNESCAPABLE_GLOB_CHARACTERS.test(path));
  if (unnameable) return notCarried(`path ${unnameable} has a character an exclude pattern cannot name literally`);
  return { ...instructions, imports, carriedPaths: [...carriedPaths] };
}

/**
 * The `@path` references of an instruction file, as Claude Code finds them (same lexer, same rules): text tokens of
 * the Markdown (a link's text included) and the rest of an HTML block once its comments are removed; never code,
 * code spans, comments or table cells. A reference starts the text or follows whitespace, stops at `#`, keeps `\ `
 * as a space, and must start with `./`, `~/`, `/`, or a letter, digit, `.`, `_` or `-`.
 */
export function findInstructionImports(content: string): string[] {
  const references: string[] = [];
  const scan = (text: string): void => {
    const pattern = /(?:^|\s)@((?:[^\s\\]|\\ )+)/g;
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      let reference = match[1] ?? "";
      const hash = reference.indexOf("#");
      if (hash !== -1) reference = reference.substring(0, hash);
      reference = reference.replaceAll("\\ ", " ");
      if (!reference) continue;
      const accepted =
        reference.startsWith("./") ||
        reference.startsWith("~/") ||
        (reference.startsWith("/") && reference !== "/") ||
        (!reference.startsWith("@") && !/^[#%^&*()]+/.test(reference) && /^[a-zA-Z0-9._-]/.test(reference));
      if (accepted && !references.includes(reference)) references.push(reference);
    }
  };
  const walk = (tokens: readonly Token[]): void => {
    for (const token of tokens) {
      if (token.type === "code" || token.type === "codespan") continue;
      if (token.type === "html") {
        const raw = token.raw ?? "";
        const trimmed = raw.trimStart();
        if (trimmed.startsWith("<!--") && trimmed.includes("-->")) {
          const rest = raw.replace(/<!--[\s\S]*?-->/g, "");
          if (rest.trim().length > 0) scan(rest);
        }
        continue;
      }
      if (token.type === "text") scan((token as { text?: string }).text ?? "");
      const nested = token as { tokens?: Token[]; items?: Token[] };
      if (nested.tokens) walk(nested.tokens);
      if (nested.items) walk(nested.items);
    }
  };
  walk(new Lexer().lex(content));
  return references;
}

/**
 * Reads an import without ever blocking on it: the path was a regular file at the `stat`, but an agent can swap it
 * for a FIFO before the read, and a plain read would park the daemon. Opened non-blocking and checked on the open
 * descriptor ({@link readRegularFileSync}). Known limit, shared with `safeRealpathSync`: a swap inside the realpath
 * call itself.
 */
export function readImportFile(
  path: string,
): { kind: "text"; text: string } | { kind: "not-regular" } | { kind: "error"; cause: string } {
  try {
    return { kind: "text", text: readRegularFileSync(path, "utf8") };
  } catch (error) {
    if (error instanceof NotARegularFileError) return { kind: "not-regular" };
    return { kind: "error", cause: error instanceof Error ? error.message : String(error) };
  }
}

type ImportTarget =
  | { kind: "file"; path: string; real: string; size: number }
  | { kind: "outside" }
  | { kind: "absent" };

/**
 * Where a reference points. `outside`: a path that leaves the workspace (`~/`, `../`, an absolute path elsewhere,
 * a symlink pointing out): Claude Code may or may not read it, so Ravi does not decide for it. `absent`: nothing
 * there, a directory, or a special file (FIFO, device): neither side reads it.
 */
function resolveImportReference(reference: string, fromDir: string, root: string): ImportTarget {
  if (reference.startsWith("~/")) return { kind: "outside" };
  const path = isAbsolute(reference) ? reference : resolve(fromDir, reference);
  const lexical = resolve(path);
  if (lexical !== root && !lexical.startsWith(root + sep) && !isInside(lexical, root)) return { kind: "outside" };
  const real = safeRealpath(path);
  if (!real) return { kind: "absent" };
  if (real !== root && !real.startsWith(root + sep)) return { kind: "outside" };
  try {
    const stat = statSync(real);
    if (!stat.isFile()) return { kind: "absent" };
    return { kind: "file", path, real, size: stat.size };
  } catch {
    // no-cause: a reference that cannot be examined is not a file either side reads.
    return { kind: "absent" };
  }
}

/** A path spelled through the workspace's own symlinked prefix (macOS `/tmp` vs `/private/tmp`). */
function isInside(path: string, root: string): boolean {
  const parent = safeRealpath(dirname(path));
  return parent !== null && (parent === root || parent.startsWith(root + sep));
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
