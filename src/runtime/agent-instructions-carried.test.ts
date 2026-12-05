import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildGeneratedClaudeBridge,
  CLAUDE_IMPORT_MAX_FILE_BYTES,
  findInstructionImports,
  loadCarriedWorkspaceInstructions,
  readImportFile,
  WORKSPACE_IMPORT_MAX_FILES,
} from "./agent-instructions.js";

function workspace(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "ravi-carried-")));
}

function names(cwd: string, paths: readonly string[] | undefined): string[] {
  return (paths ?? []).map((path) => path.replace(`${cwd}/`, ""));
}

describe("carried workspace instructions (one copy per call for Claude)", () => {
  it("carries AGENTS.md, its generated CLAUDE.md bridge and every import, like Claude Code would load", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n\nRead [@IDENTITY.md](./IDENTITY.md) and @notes/MEMORY.md now.\n");
    writeFileSync(join(cwd, "IDENTITY.md"), "I am the agent.\n");
    mkdirSync(join(cwd, "notes"));
    writeFileSync(join(cwd, "notes", "MEMORY.md"), "Memory. See @deep.md\n");
    writeFileSync(join(cwd, "notes", "deep.md"), "Deep file.\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.path).toBe(join(cwd, "AGENTS.md"));
    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["IDENTITY.md", "notes/MEMORY.md", "notes/deep.md"]);
    expect(carried?.imports[2].importedBy).toBe(join(cwd, "notes", "MEMORY.md"));
    expect(new Set(names(cwd, carried?.carriedPaths))).toEqual(
      new Set(["AGENTS.md", "CLAUDE.md", "IDENTITY.md", "notes/MEMORY.md", "notes/deep.md"]),
    );
    expect(carried?.notCarriedReason).toBeUndefined();
  });

  it("reads `@FILE.md#anchor` as FILE.md, as Claude Code does (the file is never lost)", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "See @DOCS.md#intro and @./OK.md\n");
    writeFileSync(join(cwd, "DOCS.md"), "Docs.\n");
    writeFileSync(join(cwd, "OK.md"), "Ok.\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["DOCS.md", "OK.md"]);
    expect(names(cwd, carried?.carriedPaths)).toContain("DOCS.md");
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

    expect(carried?.content).toBe("# Only Claude");
    expect(new Set(names(cwd, carried?.carriedPaths))).toEqual(new Set(["AGENTS.md", "CLAUDE.md"]));
    expect(buildGeneratedClaudeBridge()).toContain("@AGENTS.md");
  });

  it("an import that leaves the workspace makes Ravi carry nothing extra: the runtime loads its own files", async () => {
    const outside = workspace();
    writeFileSync(join(outside, "secret.env"), "TOKEN=1\n");
    for (const reference of [
      "~/.ravi/.env",
      `../${outside.split("/").pop()}/secret.env`,
      join(outside, "secret.env"),
    ]) {
      const cwd = workspace();
      writeFileSync(join(cwd, "AGENTS.md"), `Imports: @IN.md @${reference}\n`);
      writeFileSync(join(cwd, "IN.md"), "In.\n");

      const carried = await loadCarriedWorkspaceInstructions(cwd);

      expect(carried?.imports).toEqual([]);
      expect(carried?.carriedPaths).toEqual([]);
      expect(carried?.notCarriedReason).toContain("leaves the workspace");
    }
    const linked = workspace();
    symlinkSync(join(outside, "secret.env"), join(linked, "link.env"));
    writeFileSync(join(linked, "AGENTS.md"), "@link.env\n");
    expect((await loadCarriedWorkspaceInstructions(linked))?.notCarriedReason).toContain("leaves the workspace");
  });

  it("follows Claude Code's reference rules: no code, comments, tables, `(@x)` or trimmed punctuation", () => {
    const content = [
      "Reply with `@@SILENT@@` or @@SILENT@@; the example `see @CODE.md` is code.",
      "Mail luis@example.com, ping @someone.",
      "```",
      "@inside-fence.md",
      "```",
      "<!-- @OLD.md was retired -->",
      "| a | b |",
      "|---|---|",
      "| @TABLE.md | x |",
      "",
      "Wrapped (@PAREN.md) and a sentence ending @END.md.",
      "Real: @FILE.md and [@LINK.md](./LINK.md) and @SPACE\\ NAME.md",
    ].join("\n");

    expect(findInstructionImports(content)).toEqual(["someone.", "END.md.", "FILE.md", "LINK.md", "SPACE NAME.md"]);
  });

  it("reads the rest of an HTML block once its comments are removed, as Claude Code does", () => {
    expect(findInstructionImports("Intro.\n\n<!-- @OLD.md hidden --> @KEPT.md\n\nEnd.\n")).toEqual(["KEPT.md"]);
  });

  it("carries a same-content copy too (a CLAUDE.md symlinked to AGENTS.md, which Ravi never rewrites)", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n");
    symlinkSync(join(cwd, "AGENTS.md"), join(cwd, "CLAUDE.md"));

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(names(cwd, carried?.carriedPaths)).toContain("CLAUDE.md");
  });

  it("carries nothing when the canonical file is itself a bridge (the runtime resolves the chain)", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "@CLAUDE.md\n");
    writeFileSync(join(cwd, "CLAUDE.md"), buildGeneratedClaudeBridge());

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.carriedPaths).toEqual([]);
    expect(carried?.imports).toEqual([]);
  });

  it("stops at Claude Code's depth: 5 counting the CLAUDE.md bridge as 0", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "@d2.md\n");
    writeFileSync(join(cwd, "d2.md"), "@d3.md\n");
    writeFileSync(join(cwd, "d3.md"), "@d4.md\n");
    writeFileSync(join(cwd, "d4.md"), "@d5.md\n");
    writeFileSync(join(cwd, "d5.md"), "too deep\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    // CLAUDE.md (0) -> AGENTS.md (1) -> d2 (2) -> d3 (3) -> d4 (4); d5 would be depth 5.
    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["d2.md", "d3.md", "d4.md"]);
    expect(names(cwd, carried?.carriedPaths)).not.toContain("d5.md");
  });

  it("skips an import over Claude Code's 4 MiB limit, as Claude Code does", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "@big.md @small.md\n");
    writeFileSync(join(cwd, "big.md"), "x".repeat(CLAUDE_IMPORT_MAX_FILE_BYTES + 1));
    writeFileSync(join(cwd, "small.md"), "small\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["small.md"]);
  });

  it("carries nothing extra past the file-count limit, and says why (never a silent cut)", async () => {
    const cwd = workspace();
    const refs = Array.from({ length: WORKSPACE_IMPORT_MAX_FILES + 1 }, (_, index) => `f${index}.md`);
    for (const ref of refs) writeFileSync(join(cwd, ref), `${ref}\n`);
    writeFileSync(join(cwd, "AGENTS.md"), refs.map((ref) => `@${ref}`).join(" "));

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.imports).toEqual([]);
    expect(carried?.carriedPaths).toEqual([]);
    expect(carried?.notCarriedReason).toContain(`more than ${WORKSPACE_IMPORT_MAX_FILES}`);
  });

  it("does not exclude a path an exclude pattern cannot name literally", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ravi-carried-[x]-")));
    writeFileSync(join(cwd, "AGENTS.md"), "# Agent\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(carried?.carriedPaths).toEqual([]);
    expect(carried?.notCarriedReason).toContain("cannot name literally");
  });

  it("lists the real path too, for a workspace reached through a symlink", async () => {
    const real = workspace();
    const alias = join(mkdtempSync(join(tmpdir(), "ravi-carried-alias-")), "ws");
    symlinkSync(real, alias);
    writeFileSync(join(real, "AGENTS.md"), "@IN.md\n");
    writeFileSync(join(real, "IN.md"), "In.\n");

    const carried = await loadCarriedWorkspaceInstructions(alias);

    expect(carried?.carriedPaths).toEqual(expect.arrayContaining([join(alias, "IN.md"), join(real, "IN.md")]));
  });

  it("never reads a FIFO an agent names as an import (a FIFO already in place; the daemon must not park)", async () => {
    const cwd = workspace();
    execFileSync("mkfifo", [join(cwd, "pipe.md")]);
    writeFileSync(join(cwd, "AGENTS.md"), "@pipe.md @real.md\n");
    writeFileSync(join(cwd, "real.md"), "Real.\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["real.md"]);
  });

  it("an import that turns into a FIFO after the stat is read without blocking and skipped", () => {
    const cwd = workspace();
    execFileSync("mkfifo", [join(cwd, "swapped.md")]);
    // The read step on its own, as it runs after a stat that saw a regular file.
    expect(readImportFile(join(cwd, "swapped.md"))).toEqual({ kind: "not-regular" });
    writeFileSync(join(cwd, "plain.md"), "Plain.\n");
    expect(readImportFile(join(cwd, "plain.md"))).toEqual({ kind: "text", text: "Plain.\n" });
  });

  it("stops on an import cycle and reads each file once", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "AGENTS.md"), "@a.md\n");
    writeFileSync(join(cwd, "a.md"), "A @b.md @AGENTS.md\n");
    writeFileSync(join(cwd, "b.md"), "B @a.md\n");

    const carried = await loadCarriedWorkspaceInstructions(cwd);

    expect(
      names(
        cwd,
        carried?.imports.map((entry) => entry.path),
      ),
    ).toEqual(["a.md", "b.md"]);
  });
});
