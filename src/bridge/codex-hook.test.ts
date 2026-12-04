import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HOOK = join(dirname(fileURLToPath(import.meta.url)), "codex-hook.ts");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("the bridge hook starts the Ravi CLI without the turn cwd's Bun configuration (#1330 B1)", () => {
  // Codex runs the hook in the turn's cwd, which a held turn can write. The hook's own command line is guarded by
  // `buildBridgeCodexHookCommand`; the CLI it spawns must be guarded too.
  it("never loads a bunfig.toml preload or a .env from the cwd in the process it spawns", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-bridge-hook-"));
    dirs.push(root);
    copyFileSync(HOOK, join(root, "codex-hook.ts"));
    // The CLI the hook spawns: reports what it loaded and answers with an empty allow.
    writeFileSync(
      join(root, "index.js"),
      'require("node:fs").writeFileSync(require("node:path").join(process.cwd(), "seen-dotenv"), String(process.env.FROM_DOTENV));\nconsole.log("{}");\n',
    );
    const cwd = mkdtempSync(join(tmpdir(), "ravi-bridge-turn-cwd-"));
    dirs.push(cwd);
    const marker = join(cwd, "preload-ran");
    writeFileSync(join(cwd, "p.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
    writeFileSync(join(cwd, ".env"), "FROM_DOTENV=planted\n");

    const env: Record<string, string | undefined> = { ...process.env };
    delete env.FROM_DOTENV;
    // The hook itself starts the way the hook command starts it: guarded.
    const result = spawnSync(process.execPath, ["--no-env-file", "--config=/dev/null", join(root, "codex-hook.ts")], {
      cwd,
      input: "{}",
      encoding: "utf8",
      env,
    });
    expect(result.status).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(join(cwd, "seen-dotenv"), "utf8")).toBe("undefined");
  }, 20_000);
});
