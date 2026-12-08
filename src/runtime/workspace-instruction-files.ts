/**
 * The files of a workspace that the model runtimes load as the agent's instructions, rules, memory or skills in every
 * turn. One list for the loaders and for the guard that keeps a confined person from writing them (spec
 * permissions/agent-identity): what a later turn reads as instructions is not the person's to write. Pure: no imports,
 * so the permission layer can read it.
 */

/** File names loaded as instructions or memory, in any directory (the runtimes read nested ones too). */
export const WORKSPACE_INSTRUCTION_FILE_NAMES: readonly string[] = [
  "AGENTS.md",
  "AGENTS.override.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "MEMORY.md",
];

/** Ravi's own rules folder in the workspace, loaded as authoritative runtime rules (`ravi-rules.ts`). */
export const RAVI_RULES_SEGMENTS = [".ravi", "rules"] as const;

/**
 * Folders whose files the runtimes load as rules or skills: Ravi's rules, Claude Code's rules, and the repository
 * skills Codex discovers (`.agents/skills/<name>/SKILL.md`, listed in every turn and followed when picked).
 */
export const WORKSPACE_INSTRUCTION_DIR_SEGMENTS: ReadonlyArray<readonly string[]> = [
  RAVI_RULES_SEGMENTS,
  [".claude", "rules"],
  [".agents", "skills"],
];
