import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGeneratedClaudeBridge,
  findInstructionImports,
  loadCarriedWorkspaceInstructions,
} from "./agent-instructions.js";

function workspace(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "ravi-carried-")));
}

describe("carried workspace instructions (one copy per call for Claude)", () => {
  it("carries AGENTS.md, its generated CLAUDE.md bridge and every import, like Claude Code would load", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nRead [@IDENTITY.md](./IDENTITY.md) and @notes/MEMORY.md.\n");
    writeFileSync(join(cwd, "IDENTITY.md"), "I am the agent.\n");
    mkdirSync(join(cwd, "notes"));
    writeFileSync(join(cwd, "notes", "MEMORY.md"), "Memory. See @deep.md\n");
    writeFileSync(join(cwd, "notes", "deep.md"), "Deep file.\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.path).toBe(join(cwd, "AGENTS.md"));
    expect(carried?.imports.map((entry) => entry.path)).toEqual([
      join(cwd, "IDENTITY.md"),
      join(cwd, "notes", "MEMORY.md"),
      join(cwd, "notes", "deep.md"),
    ]);
    expect(carried?.imports[2].importedBy).toBe(join(cwd, "notes", "MEMORY.md"));
    expect(new Set(carried?.carriedPaths)).toEqual(
      new Set([
        join(cwd, "AGENTS.md"),
        join(cwd, "CLAUDE.md"),
        join(cwd, "IDENTITY.md"),
        join(cwd, "notes", "MEMORY.md"),
        join(cwd, "notes", "deep.md"),
      ]),
    );
  });

  it("leaves a custom CLAUDE.md with other content out of the carried files, so it still loads", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "# Agents instructions\n");
    writeFileSync(join(cwd, "CLAUDE.md"), "# Different Claude-only instructions\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.path).toBe(join(cwd, "AGENTS.md"));
    expect(carried?.carriedPaths).toEqual([join(cwd, "AGENTS.md")]);
  });

  it("carries a CLAUDE.md-only workspace once (the agent that only had CLAUDE.md keeps it)", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "CLAUDE.md"), "# Only Claude\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    // ensureAgentInstructionFiles migrates it to AGENTS.md and leaves the bridge; both are carried, content once.
    expect(carried?.content).toBe("# Only Claude");
    expect(new Set(carried?.carriedPaths)).toEqual(new Set([join(cwd, "AGENTS.md"), join(cwd, "CLAUDE.md")]));
    expect(buildGeneratedClaudeBridge()).toContain("@AGENTS.md");
  });

  it("never reads an import outside the workspace: home, parent directory or a symlink pointing out", async () => {
    const cwd = workspace();
    const outside = workspace();
    writeFileSync(join(outside, "secret.env"), "TOKEN=1\n");
    symlinkSync(join(outside, "secret.env"), join(cwd, "link.env"));
    writeFileSync(
      join(cwd, "AGENTS.md"),
      `Imports: @~/.ravi/.env @../${outside.split("/").pop()}/secret.env @${join(outside, "secret.env")} @link.env\n`,
    );

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.imports).toEqual([]);
    expect(carried?.carriedPaths.some((path) => path.includes("secret"))).toBe(false);
  });

  it("does not treat code, emails, handles or missing files as imports", () => {
    const content = [
      "Reply with `@@SILENT@@` or @@SILENT@@; the example `see @CODE.md` is code.",
      "Mail luis@example.com, ping @someone.",
      "```",
      "@inside-fence.md",
      "```",
      "Real: @FILE.md, and [@LINK.md](./LINK.md).",
    ].join("\n");

    expect(findInstructionImports(content)).toEqual(["@SILENT@@", "someone", "FILE.md", "LINK.md"]);
  });

  it("never reads a FIFO or other special file an agent names as an import (the daemon must not park)", async () => {
    const cwd = workspace();
    execFileSync("mkfifo", [join(cwd, "pipe.md")]);
    writeFileSync(join(cwd, "AGENTS.md"), "@pipe.md @real.md\n");
    writeFileSync(join(cwd, "real.md"), "Real.\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.imports.map((entry) => entry.path)).toEqual([join(cwd, "real.md")]);
  });

  it("stops on an import cycle and reads each file once", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "@a.md\n");
    writeFileSync(join(cwd, "a.md"), "A @b.md @AGENTS.md\n");
    writeFileSync(join(cwd, "b.md"), "B @a.md\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.imports.map((entry) => entry.path)).toEqual([join(cwd, "a.md"), join(cwd, "b.md")]);
  });
});
