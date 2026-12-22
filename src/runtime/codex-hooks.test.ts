import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildRaviCodexHookCommand,
  ensureCodexBashHookConfig,
  inspectCodexHookConfig,
  inspectParsedCodexHookConfig,
  isRaviCodexHookGroup,
  RAVI_CODEX_BASH_HOOK_COMMAND,
  RAVI_CODEX_BASH_HOOK_MATCHER,
  RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND,
  upsertRaviCodexBashHook,
} from "./codex-hooks.js";

function staleToolHookConfig() {
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: "^(Read|Bash|shell|exec_command|view_image)$",
          hooks: [
            {
              type: "command",
              command: "ravi context codex-tool-hook",
              statusMessage: "ravi codex native tool permission gate",
            },
          ],
        },
      ],
    },
  };
}

describe("codex hook materialization", () => {
  it("emits codex-bash-hook as the preferred command and never the legacy name", () => {
    const command = buildRaviCodexHookCommand();
    expect(command).toContain(RAVI_CODEX_BASH_HOOK_COMMAND);
    expect(command).not.toContain(RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND);
  });

  it("recognizes legacy tool-hook groups so rematerialize can replace them", () => {
    expect(isRaviCodexHookGroup(staleToolHookConfig().hooks.PreToolUse[0])).toBe(true);
  });

  it("replaces a stale wide-matcher tool-hook group with the bash-only preferred hook", () => {
    const next = upsertRaviCodexBashHook(staleToolHookConfig());
    const groups = (next.hooks as { PreToolUse: unknown[] }).PreToolUse;
    expect(groups).toHaveLength(1);
    const group = groups[0] as {
      matcher: string;
      hooks: Array<{ type: string; command: string; statusMessage: string }>;
    };
    expect(group.matcher).toBe(RAVI_CODEX_BASH_HOOK_MATCHER);
    expect(group.hooks[0]?.type).toBe("command");
    expect(group.hooks[0]?.statusMessage).toBe("ravi codex bash permission gate");
    const command = group.hooks[0]?.command;
    expect(command).toContain(RAVI_CODEX_BASH_HOOK_COMMAND);
    expect(command).not.toContain(RAVI_CODEX_LEGACY_TOOL_HOOK_COMMAND);
  });

  it("inspects stale command and invalid matcher separately", () => {
    const stale = inspectParsedCodexHookConfig(staleToolHookConfig(), "/tmp/hooks.json");
    expect(stale.ok).toBe(false);
    expect(stale.staleCommand).toBe(true);
    expect(stale.matcherOk).toBe(false);
    expect(stale.reasons.join(" ")).toContain("codex-tool-hook");
    expect(stale.reasons.join(" ")).toContain(RAVI_CODEX_BASH_HOOK_MATCHER);

    const missing = inspectCodexHookConfig(null, "/tmp/hooks.json");
    expect(missing.exists).toBe(false);
    expect(missing.ok).toBe(false);
  });

  it("rewrites a stale hooks.json in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-codex-hooks-"));
    const hooksPath = join(dir, "hooks.json");
    writeFileSync(hooksPath, `${JSON.stringify(staleToolHookConfig(), null, 2)}\n`);

    const result = ensureCodexBashHookConfig(dir);
    expect(result.changed).toBe(true);
    expect(result.path).toBe(hooksPath);

    const rewritten = JSON.parse(readFileSync(hooksPath, "utf8"));
    const inspection = inspectParsedCodexHookConfig(rewritten, hooksPath);
    expect(inspection.ok).toBe(true);
    expect(inspection.staleCommand).toBe(false);
    expect(inspection.matcherOk).toBe(true);
    expect(inspection.preferredCommand).toBe(true);
  });
});

describe("codex hook commands ignore the turn cwd's Bun configuration (#1089 B1b)", () => {
  // Codex runs the hook outside the command sandbox, in the turn's cwd, which a
  // held turn can write: Bun must not load a planted bunfig.toml preload or .env.
  it("runs the bridge hook entry without loading a planted bunfig.toml or .env", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-hook-bin-"));
    mkdirSync(join(root, "bin"), { recursive: true });
    mkdirSync(join(root, "dist", "bundle"), { recursive: true });
    writeFileSync(
      join(root, "dist", "bundle", "bridge-hook.js"),
      'console.log("HOOK", String(process.env.FROM_DOTENV));\n',
    );
    const cwd = mkdtempSync(join(tmpdir(), "ravi-held-turn-cwd-"));
    const marker = join(cwd, "preload-ran");
    writeFileSync(join(cwd, "p.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
    writeFileSync(join(cwd, ".env"), "FROM_DOTENV=planted\n");

    const previous = process.env.RAVI_BIN;
    process.env.RAVI_BIN = join(root, "bin", "ravi");
    let command: string;
    try {
      const config = upsertRaviCodexBashHook({ hooks: {} }, true);
      const group = (config.hooks as { PreToolUse: Array<{ hooks: Array<{ command: string }> }> }).PreToolUse[0];
      command = group!.hooks[0]!.command;
    } finally {
      if (previous === undefined) delete process.env.RAVI_BIN;
      else process.env.RAVI_BIN = previous;
    }
    expect(command).toContain("--no-env-file");
    expect(command).toContain("--config=/dev/null");

    const env: Record<string, string | undefined> = { ...process.env };
    delete env.FROM_DOTENV;
    const result = spawnSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", env });
    expect(result.stdout.trim()).toBe("HOOK undefined");
    expect(existsSync(marker)).toBe(false);
  });

  // The installed bundle's hook runs the minimal entry next to index.js (codex-hook.js), with the same guard
  // and the same `context codex-bash-hook` arguments; without that file it keeps the full bundle.
  it("points the installed bundle's hook at codex-hook.js, guarded, and falls back to index.js", () => {
    const root = mkdtempSync(join(tmpdir(), "ravi-hook-bundle-"));
    const bundleDir = join(root, "dist", "bundle");
    mkdirSync(bundleDir, { recursive: true });
    const indexPath = join(bundleDir, "index.js");
    writeFileSync(
      indexPath,
      'console.log("FULL", process.argv.slice(2).join(" "), String(process.env.FROM_DOTENV));\n',
    );
    const cwd = mkdtempSync(join(tmpdir(), "ravi-held-turn-cwd-"));
    const marker = join(cwd, "preload-ran");
    writeFileSync(join(cwd, "p.ts"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\n`);
    writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./p.ts"]\n');
    writeFileSync(join(cwd, ".env"), "FROM_DOTENV=planted\n");

    const previousBin = process.env.RAVI_BIN;
    const previousArgv1 = process.argv[1];
    delete process.env.RAVI_BIN;
    process.argv[1] = indexPath;
    const build = () => {
      const config = upsertRaviCodexBashHook({ hooks: {} });
      return { config, command: buildRaviCodexHookCommand() };
    };
    let withoutEntry: ReturnType<typeof build>;
    let withEntry: ReturnType<typeof build>;
    try {
      withoutEntry = build();
      writeFileSync(
        join(bundleDir, "codex-hook.js"),
        'console.log("MINIMAL", process.argv.slice(2).join(" "), String(process.env.FROM_DOTENV));\n',
      );
      withEntry = build();
    } finally {
      process.argv[1] = previousArgv1!;
      if (previousBin === undefined) delete process.env.RAVI_BIN;
      else process.env.RAVI_BIN = previousBin;
    }

    const env: Record<string, string | undefined> = { ...process.env };
    delete env.FROM_DOTENV;
    const run = (command: string) =>
      spawnSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8", env }).stdout.trim();
    expect(run(withoutEntry.command)).toBe(`FULL context ${RAVI_CODEX_BASH_HOOK_COMMAND} undefined`);
    expect(run(withEntry.command)).toBe(`MINIMAL context ${RAVI_CODEX_BASH_HOOK_COMMAND} undefined`);
    expect(existsSync(marker)).toBe(false);
    for (const { config, command } of [withoutEntry, withEntry]) {
      expect(command).toContain("--no-env-file");
      expect(command).toContain("--config=/dev/null");
      const inspection = inspectParsedCodexHookConfig(config, "/tmp/hooks.json");
      expect(inspection.reasons).toEqual([]);
      expect(inspection.ok).toBe(true);
    }
  });

  it("asks to rewrite a hooks.json whose command starts Bun without the guard", () => {
    const unguarded = {
      hooks: {
        PreToolUse: [
          {
            matcher: RAVI_CODEX_BASH_HOOK_MATCHER,
            hooks: [
              {
                type: "command",
                command: `'/home/ravi/.bun/bin/bun' '/x/dist/bundle/index.js' 'context' '${RAVI_CODEX_BASH_HOOK_COMMAND}'`,
                statusMessage: "ravi codex bash permission gate",
              },
            ],
          },
        ],
      },
    };
    const inspection = inspectParsedCodexHookConfig(unguarded, "/tmp/hooks.json");
    expect(inspection.ok).toBe(false);
    expect(inspection.reasons.join(" ")).toContain("--no-env-file");
    const guarded = JSON.parse(JSON.stringify(unguarded));
    guarded.hooks.PreToolUse[0].hooks[0].command = `'/home/ravi/.bun/bin/bun' '--no-env-file' '--config=/dev/null' '/x/dist/bundle/index.js' 'context' '${RAVI_CODEX_BASH_HOOK_COMMAND}'`;
    guarded.hooks.PreToolUse[0].hooks[0].onFailure = "block";
    expect(inspectParsedCodexHookConfig(guarded, "/tmp/hooks.json").ok).toBe(true);
  });
});

describe("the governance hook fails closed in Codex (onFailure: block)", () => {
  // Codex 0.174 lets the Bash call run when a PreToolUse hook fails (exit 1 from a missing codex-hook.js after a
  // downgrade, a crash, invalid JSON) unless the handler sets onFailure: "block" (HookFailurePolicy::Block).
  it("writes onFailure: block on the governance hook and not on the human bridge hook", () => {
    const governance = upsertRaviCodexBashHook({}) as {
      hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> };
    };
    expect(governance.hooks.PreToolUse[0]!.hooks[0]!.onFailure).toBe("block");
    const bridge = upsertRaviCodexBashHook({}, true) as {
      hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> };
    };
    expect(bridge.hooks.PreToolUse[0]!.hooks[0]!.onFailure).toBeUndefined();
  });

  it("asks to rewrite a governance hook that would fail open", () => {
    const generated = upsertRaviCodexBashHook({}) as {
      hooks: { PreToolUse: Array<{ hooks: Array<Record<string, unknown>> }> };
    };
    expect(inspectParsedCodexHookConfig(generated, "/tmp/hooks.json").ok).toBe(true);
    for (const policy of [undefined, "continue", "Block"]) {
      const handler = generated.hooks.PreToolUse[0]!.hooks[0]!;
      const copy = JSON.parse(JSON.stringify(generated));
      if (policy === undefined) delete copy.hooks.PreToolUse[0].hooks[0].onFailure;
      else copy.hooks.PreToolUse[0].hooks[0].onFailure = policy;
      const inspection = inspectParsedCodexHookConfig(copy, "/tmp/hooks.json");
      expect(inspection.ok).toBe(false);
      expect(inspection.reasons.join(" ")).toContain("onFailure");
      expect(handler.onFailure).toBe("block");
    }
  });
});
