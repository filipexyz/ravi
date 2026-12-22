import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGeneratedAgentsBridge,
  buildGeneratedClaudeBridge,
  CLAUDE_MEMORY_FILE_MAX_BYTES,
  CLAUDE_SETTINGS_FILE_MAX_BYTES,
  claudeCodeLoadsWorkspaceInstructions,
  ensureAgentInstructionFiles,
  inspectAgentInstructionFiles,
  isGeneratedAgentsBridge,
  isGeneratedClaudeBridge,
  loadAgentWorkspaceInstructions,
} from "./agent-instructions.js";

describe("agent instruction files", () => {
  it("migrates a legacy CLAUDE.md workspace into canonical AGENTS.md instructions", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");

    const result = ensureAgentInstructionFiles(cwd);
    const agentsPath = join(cwd, "AGENTS.md");
    const claudePath = join(cwd, "CLAUDE.md");

    expect(result.createdAgents).toBe(true);
    expect(result.updatedClaude).toBe(true);
    expect(existsSync(agentsPath)).toBe(true);
    expect(readFileSync(agentsPath, "utf8")).toBe("# Agent\n\nPrimary instructions.\n");
    expect(readFileSync(claudePath, "utf8")).toBe(buildGeneratedClaudeBridge());
  });

  it("never creates a file through a dangling AGENTS.md symlink the agent planted", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    const outside = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-outside-"));
    const target = join(outside, "planted.txt");
    symlinkSync(target, join(cwd, "AGENTS.md"));

    const result = ensureAgentInstructionFiles(cwd, { createAgentsStub: "# Stub\n" });

    expect(result.createdAgents).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(lstatSync(join(cwd, "AGENTS.md")).isSymbolicLink()).toBe(true);
  });

  it("never overwrites the target of a CLAUDE.md symlink", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    const outside = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-outside-"));
    const target = join(outside, "victim.txt");
    // Same text as AGENTS.md, so the daemon would turn CLAUDE.md into a bridge.
    writeFileSync(target, "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nPrimary instructions.\n");
    symlinkSync(target, join(cwd, "CLAUDE.md"));

    const result = ensureAgentInstructionFiles(cwd);

    expect(result.createdClaude).toBe(false);
    expect(result.updatedClaude).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("# Agent\n\nPrimary instructions.\n");
  });

  it("keeps CLAUDE.md instructions when a symlinked AGENTS.md legacy bridge is skipped", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    const outside = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-outside-"));
    const target = join(outside, "bridge.md");
    writeFileSync(target, "@CLAUDE.md\n");
    symlinkSync(target, join(cwd, "AGENTS.md"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");

    const result = ensureAgentInstructionFiles(cwd);

    expect(result.updatedAgents).toBe(false);
    expect(result.updatedClaude).toBe(false);
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe("# Agent\n\nPrimary instructions.\n");
    expect(readFileSync(target, "utf8")).toBe("@CLAUDE.md\n");
  });

  it("creates a managed CLAUDE.md bridge next to a canonical AGENTS.md workspace", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nPrimary instructions.\n");

    const result = ensureAgentInstructionFiles(cwd);
    const claudePath = join(cwd, "CLAUDE.md");

    expect(result.createdAgents).toBe(false);
    expect(result.createdClaude).toBe(true);
    expect(existsSync(claudePath)).toBe(true);
    expect(readFileSync(claudePath, "utf8")).toBe(buildGeneratedClaudeBridge());
  });

  it("creates AGENTS.md as the canonical stub for new workspaces", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));

    const result = ensureAgentInstructionFiles(cwd, {
      createAgentsStub: "# Agent\n\nPrimary instructions.\n",
    });

    expect(result.createdAgents).toBe(true);
    expect(result.createdClaude).toBe(true);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toContain("Primary instructions.");
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(buildGeneratedClaudeBridge());
  });

  it("treats a minimal @CLAUDE.md file as a legacy AGENTS bridge and migrates it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "AGENTS.md"), "@CLAUDE.md\n");
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");

    const result = ensureAgentInstructionFiles(cwd);

    expect(result.updatedAgents).toBe(true);
    expect(result.updatedClaude).toBe(true);
    expect(readFileSync(join(cwd, "AGENTS.md"), "utf8")).toBe("# Agent\n\nPrimary instructions.\n");
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(buildGeneratedClaudeBridge());
  });

  it("does not overwrite a custom AGENTS.md file", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "AGENTS.md"), "# Custom\n\nUse this instead.\n");

    const result = ensureAgentInstructionFiles(cwd);
    const content = readFileSync(join(cwd, "AGENTS.md"), "utf8");

    expect(result.createdAgents).toBe(false);
    expect(result.updatedAgents).toBe(false);
    expect(isGeneratedAgentsBridge(content)).toBe(false);
    expect(content).toContain("Use this instead.");
  });

  it("does not overwrite a custom CLAUDE.md file", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "CLAUDE.md"), "# Custom Legacy\n\nKeep this file.\n");

    const result = ensureAgentInstructionFiles(cwd);
    const content = readFileSync(join(cwd, "CLAUDE.md"), "utf8");

    expect(result.createdClaude).toBe(false);
    expect(result.updatedClaude).toBe(false);
    expect(isGeneratedClaudeBridge(content)).toBe(false);
    expect(content).toContain("Keep this file.");
  });

  it("loads AGENTS.md content after migrating a managed legacy bridge", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "AGENTS.md"), buildGeneratedAgentsBridge());

    const instructions = await loadAgentWorkspaceInstructions(cwd);

    expect(instructions?.path).toBe(join(cwd, "AGENTS.md"));
    expect(instructions?.content).toContain("Primary instructions.");
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(buildGeneratedClaudeBridge());
  });

  it("loads AGENTS.md content when CLAUDE.md is the managed compatibility bridge", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "CLAUDE.md"), buildGeneratedClaudeBridge());

    const instructions = await loadAgentWorkspaceInstructions(cwd);

    expect(instructions?.path).toBe(join(cwd, "AGENTS.md"));
    expect(instructions?.content).toContain("Primary instructions.");
  });

  it("prefers a custom AGENTS.md over CLAUDE.md", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "AGENTS.md"), "# Custom\n\nCodex instructions.\n");

    const instructions = await loadAgentWorkspaceInstructions(cwd);

    expect(instructions?.path).toBe(join(cwd, "AGENTS.md"));
    expect(instructions?.content).toContain("Codex instructions.");
  });

  it("classifies AGENTS-first workspaces distinctly from legacy CLAUDE-first ones", () => {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-agent-instructions-"));
    writeFileSync(join(cwd, "CLAUDE.md"), "# Agent\n\nPrimary instructions.\n");
    writeFileSync(join(cwd, "AGENTS.md"), buildGeneratedAgentsBridge());

    expect(inspectAgentInstructionFiles(cwd).state).toBe("legacy-claude-canonical");

    ensureAgentInstructionFiles(cwd);

    expect(inspectAgentInstructionFiles(cwd).state).toBe("agents-canonical");
  });
});

describe("claudeCodeLoadsWorkspaceInstructions (one copy per call for Claude)", () => {
  function bridged(): string {
    const cwd = mkdtempSync(join(tmpdir(), "ravi-native-load-"));
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nRules.\n");
    ensureAgentInstructionFiles(cwd);
    return cwd;
  }
  const carried = (cwd: string) => ({ path: join(cwd, "AGENTS.md"), content: "# Agent\n\nRules." });

  it("is true for the shape Ravi writes: AGENTS.md plus the generated CLAUDE.md bridge", () => {
    const cwd = bridged();
    expect(readFileSync(join(cwd, "CLAUDE.md"), "utf8")).toBe(buildGeneratedClaudeBridge());
    expect(claudeCodeLoadsWorkspaceInstructions(cwd, carried(cwd))).toBe(true);
  });

  it("is false when Claude Code would not load that very file (Ravi keeps its copy: twice, never zero)", () => {
    const noBridge = mkdtempSync(join(tmpdir(), "ravi-native-load-"));
    writeFileSync(join(noBridge, "AGENTS.md"), "# Agent\n");
    expect(claudeCodeLoadsWorkspaceInstructions(noBridge, carried(noBridge))).toBe(false);

    const divergent = bridged();
    writeFileSync(join(divergent, "CLAUDE.md"), "# Something else\n");
    expect(claudeCodeLoadsWorkspaceInstructions(divergent, carried(divergent))).toBe(false);

    const otherFile = bridged();
    expect(claudeCodeLoadsWorkspaceInstructions(otherFile, { path: join(otherFile, "CLAUDE.md"), content: "x" })).toBe(
      false,
    );

    const linkedBridge = bridged();
    rmSync(join(linkedBridge, "CLAUDE.md"));
    writeFileSync(join(linkedBridge, "bridge.md"), buildGeneratedClaudeBridge());
    symlinkSync(join(linkedBridge, "bridge.md"), join(linkedBridge, "CLAUDE.md"));
    expect(claudeCodeLoadsWorkspaceInstructions(linkedBridge, carried(linkedBridge))).toBe(false);

    const linkedAgents = bridged();
    rmSync(join(linkedAgents, "AGENTS.md"));
    writeFileSync(join(linkedAgents, "real.md"), "# Agent\n");
    symlinkSync(join(linkedAgents, "real.md"), join(linkedAgents, "AGENTS.md"));
    expect(claudeCodeLoadsWorkspaceInstructions(linkedAgents, carried(linkedAgents))).toBe(false);

    const tooBig = bridged();
    writeFileSync(join(tooBig, "AGENTS.md"), "x".repeat(CLAUDE_MEMORY_FILE_MAX_BYTES + 1));
    expect(claudeCodeLoadsWorkspaceInstructions(tooBig, carried(tooBig))).toBe(false);

    const fifo = bridged();
    rmSync(join(fifo, "AGENTS.md"));
    execFileSync("mkfifo", [join(fifo, "AGENTS.md")]);
    expect(claudeCodeLoadsWorkspaceInstructions(fifo, carried(fifo))).toBe(false);
  });

  it("is false when a settings file Claude Code reads may exclude it (or cannot be read)", () => {
    for (const [file, body] of [
      ["settings.json", JSON.stringify({ claudeMdExcludes: ["**/AGENTS.md"] })],
      ["settings.local.json", JSON.stringify({ claudeMdExcludes: [] })],
      // `env` in settings could switch the loading off without passing through the request's environment.
      ["settings.json", JSON.stringify({ env: { CLAUDE_CODE_SIMPLE: "1" } })],
      ["settings.local.json", JSON.stringify({ env: {} })],
      ["settings.json", "{not json"],
    ] as const) {
      const cwd = bridged();
      mkdirSync(join(cwd, ".claude"), { recursive: true });
      writeFileSync(join(cwd, ".claude", file), body);
      expect(claudeCodeLoadsWorkspaceInstructions(cwd, carried(cwd))).toBe(false);
    }
    const harmless = bridged();
    mkdirSync(join(harmless, ".claude"), { recursive: true });
    writeFileSync(join(harmless, ".claude", "settings.json"), JSON.stringify({ permissions: { deny: [] } }));
    expect(claudeCodeLoadsWorkspaceInstructions(harmless, carried(harmless))).toBe(true);
  });

  it("is false when managed settings exclude it or carry a drop-in directory Ravi does not read", () => {
    const cwd = bridged();
    const policy = mkdtempSync(join(tmpdir(), "ravi-managed-"));
    const file = join(policy, "managed-settings.json");
    writeFileSync(file, JSON.stringify({ claudeMdExcludes: ["**/AGENTS.md"] }));
    expect(claudeCodeLoadsWorkspaceInstructions(cwd, carried(cwd), { files: [file], dropInDirs: [] })).toBe(false);

    writeFileSync(file, JSON.stringify({ permissions: {} }));
    expect(claudeCodeLoadsWorkspaceInstructions(cwd, carried(cwd), { files: [file], dropInDirs: [] })).toBe(true);

    const dropIn = join(policy, "managed-settings.d");
    mkdirSync(dropIn);
    expect(claudeCodeLoadsWorkspaceInstructions(cwd, carried(cwd), { files: [file], dropInDirs: [dropIn] })).toBe(
      false,
    );
  });

  it("is false when Claude Code would change the text: HTML comments or front matter in AGENTS.md, an edited bridge", () => {
    const commented = bridged();
    expect(
      claudeCodeLoadsWorkspaceInstructions(commented, {
        path: join(commented, "AGENTS.md"),
        content: "# Agent\n<!-- reminder: never answer in English -->\nRules.",
      }),
    ).toBe(false);
    expect(
      claudeCodeLoadsWorkspaceInstructions(commented, {
        path: join(commented, "AGENTS.md"),
        content: "---\npaths: x\n---\n# Agent",
      }),
    ).toBe(false);

    const wrapped = bridged();
    writeFileSync(join(wrapped, "CLAUDE.md"), `<!-- ${buildGeneratedClaudeBridge()} -->\n`);
    expect(claudeCodeLoadsWorkspaceInstructions(wrapped, carried(wrapped))).toBe(false);

    const edited = bridged();
    writeFileSync(join(edited, "CLAUDE.md"), `${buildGeneratedClaudeBridge()}\nExtra rule from the client.\n`);
    expect(claudeCodeLoadsWorkspaceInstructions(edited, carried(edited))).toBe(false);

    const simple = bridged();
    writeFileSync(join(simple, "CLAUDE.md"), "@AGENTS.md\n");
    expect(claudeCodeLoadsWorkspaceInstructions(simple, carried(simple))).toBe(true);
  });

  it("is false when a settings file is a symlink or too large to read", () => {
    const linked = bridged();
    mkdirSync(join(linked, ".claude"), { recursive: true });
    writeFileSync(join(linked, "real-settings.json"), "{}");
    symlinkSync(join(linked, "real-settings.json"), join(linked, ".claude", "settings.json"));
    expect(claudeCodeLoadsWorkspaceInstructions(linked, carried(linked))).toBe(false);

    const big = bridged();
    mkdirSync(join(big, ".claude"), { recursive: true });
    writeFileSync(join(big, ".claude", "settings.json"), `{"x":"${"a".repeat(CLAUDE_SETTINGS_FILE_MAX_BYTES)}"}`);
    expect(claudeCodeLoadsWorkspaceInstructions(big, carried(big))).toBe(false);
  });
});
