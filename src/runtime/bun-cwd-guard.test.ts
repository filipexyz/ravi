import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { BUN_CWD_CONFIG_GUARD_ARGS, guardedRuntimeArgv } from "./bun-cwd-guard.js";

/**
 * Security review of #1330 (B1): a held turn may write its cwd, and Bun reads `bunfig.toml` (`preload`) and `.env`
 * from the cwd before it runs anything. Every place that starts Bun (`process.execPath` or a bare `bun`) must either
 * pass the guard flags or be listed here with the reason its cwd is never a turn's.
 */
const SRC = join(import.meta.dir, "..");

const SPAWN_OF_BUN =
  /\b(?:Bun\.spawnSync|Bun\.spawn|spawnSync|spawn|execFileSync|execFile|execa)\(\s*(?:\[\s*)?(?:process\.execPath|["']bun["'])/g;
const GUARD_FLAG = "--no-env-file";

export interface BunSpawnSite {
  readonly index: number;
  readonly guarded: boolean;
}

/** The spawn calls of Bun in a source text, and whether the call carries the guard flags. */
export function findBunSpawnSites(source: string): BunSpawnSite[] {
  const sites: BunSpawnSite[] = [];
  for (const match of source.matchAll(SPAWN_OF_BUN)) {
    const start = match.index ?? 0;
    // The argument list of the call: up to the first `{` options object or a window long enough to hold the flags.
    const window = source.slice(start, start + 600);
    sites.push({
      index: start,
      guarded: window.includes(GUARD_FLAG) || window.includes("BUN_CWD_CONFIG_GUARD_ARGS"),
    });
  }
  return sites;
}

/** Spawn sites of Bun that run outside a turn's cwd, with the reason. A stale entry fails the test (zero slack). */
const NOT_A_TURN_CWD: Record<string, string> = {
  "cli/commands/daemon.ts": "detached restart of the daemon, started with the install directory as cwd",
  "cli/commands/service.ts": "the operator's own terminal (`ravi service tui`), cwd is the operator's",
  "cli/tui-launcher.ts": "the operator's own terminal (`ravi tui`), cwd is the operator's",
  "cli/commands/setup.ts":
    "the operator's own `ravi setup`; the daemon start runs the verified release's bundle with the release directory as cwd, and `setupDaemonArgs` (distribution/lifecycle.ts) already puts `--no-install --no-env-file --config=/dev/null` in front of it",
  "fs/fifo-probe.ts":
    "test helper (imported by *.test.ts only) that runs a snippet in a child bun against a mkfifo it made itself",
};

/**
 * Other places that launch the Ravi CLI under Bun without a direct `spawn(process.execPath ...)` the scanner can see
 * (the executable is built first and spawned elsewhere, or a wrapper does the launching), with the reason each one is
 * not a turn's cwd. The marker text must still be in the file: an entry whose launch is gone is stale.
 */
const OTHER_BUN_LAUNCHES: Record<string, { marker: string; reason: string }> = {
  "apps/command.ts": {
    marker: "runtime.execPath ?? process.execPath",
    reason:
      "an app command runs with the app's own folder as cwd; an app inside the agent's workspace never runs from a held turn (#1330 B2)",
  },
  "prox/calls/notify.ts": {
    marker: "resolveRaviCliPath",
    reason: "launches `bin/ravi`, a wrapper that already starts Bun with the guard flags",
  },
  "cli/commands/update.ts": {
    marker: "deps.execPath ?? process.execPath",
    reason: "the operator's own `ravi update`, never a turn (`UPDATE_NOT_OPERATOR`)",
  },
};

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        return name === "test" || name === "fixtures" || name === "node_modules" ? [] : sourceFiles(path);
      }
      return name.endsWith(".ts") && !name.endsWith(".test.ts") && !name.endsWith(".d.ts") ? [path] : [];
    });
}

describe("every start of Bun carries the cwd-config guard (#1330 B1)", () => {
  it("the guard flags are the ones Bun needs to ignore the cwd's bunfig.toml and .env", () => {
    expect([...BUN_CWD_CONFIG_GUARD_ARGS]).toEqual(["--no-env-file", "--config=/dev/null"]);
    expect(guardedRuntimeArgv("/opt/bun/bin/bun")).toEqual(["/opt/bun/bin/bun", "--no-env-file", "--config=/dev/null"]);
    expect(guardedRuntimeArgv("/usr/local/bin/node")).toEqual(["/usr/local/bin/node"]);
  });

  it("the scanner sees an unguarded spawn of Bun, in each form, and a guarded one", () => {
    const unguarded = [
      "spawn(process.execPath, [entry, ...args], { cwd });",
      "spawnSync(process.execPath, [entry]);",
      'spawn("bun", [tuiPath, session], {});',
      "Bun.spawn(\n    [\n      process.execPath,\n      new URL('./index.js', import.meta.url).pathname,\n    ],\n    {},\n  );",
      "execFileSync(process.execPath, [entry]);",
    ];
    for (const source of unguarded) {
      const sites = findBunSpawnSites(source);
      expect(sites).toHaveLength(1);
      expect(sites[0]?.guarded).toBe(false);
    }
    expect(findBunSpawnSites('spawn(process.execPath, ["--no-env-file", entry], {});')[0]?.guarded).toBe(true);
    expect(findBunSpawnSites("spawn(process.execPath, [...BUN_CWD_CONFIG_GUARD_ARGS, entry], {});")[0]?.guarded).toBe(
      true,
    );
    // Not a spawn of Bun: another executable, a comparison of the path, a list of names.
    expect(findBunSpawnSites('spawn("git", ["status"]); const same = process.execPath === other;')).toEqual([]);
  });

  it("no source file starts Bun without the guard unless it is listed as never running in a turn's cwd", () => {
    const unguarded = new Set<string>();
    for (const path of sourceFiles(SRC)) {
      const rel = relative(SRC, path);
      if (findBunSpawnSites(readFileSync(path, "utf8")).some((site) => !site.guarded)) unguarded.add(rel);
    }
    const unlisted = [...unguarded].filter((rel) => !(rel in NOT_A_TURN_CWD)).sort();
    expect(unlisted).toEqual([]);
    // Zero slack: an entry whose file no longer starts Bun unguarded is stale.
    const stale = Object.keys(NOT_A_TURN_CWD).filter((rel) => !unguarded.has(rel));
    expect(stale).toEqual([]);
  });

  it("every other launch of the Ravi CLI under Bun is listed with the reason its cwd is not a turn's", () => {
    const stale = Object.entries(OTHER_BUN_LAUNCHES)
      .filter(([rel, entry]) => !readFileSync(join(SRC, rel), "utf8").includes(entry.marker))
      .map(([rel]) => rel);
    expect(stale).toEqual([]);
    for (const [rel, entry] of Object.entries(OTHER_BUN_LAUNCHES)) expect(entry.reason.length, rel).toBeGreaterThan(20);
  });
});
