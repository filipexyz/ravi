import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  mintRuntimeTree,
  reconcileRuntimeTreesAtBoot,
  RUNTIME_TREE_DIRNAME,
  RUNTIME_TREE_TOKEN_PATTERN,
} from "./runtime-tree.js";

const dirs: string[] = [];
function stateEnv(): NodeJS.ProcessEnv {
  const dir = mkdtempSync(join(tmpdir(), "ravi-runtime-tree-"));
  dirs.push(dir);
  return { ...process.env, RAVI_STATE_DIR: dir };
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("runtime tree marks", () => {
  it("a runtime start writes a private mark in the format the jobs wrapper accepts, and release removes it once", () => {
    const env = stateEnv();
    const mark = mintRuntimeTree({ sessionName: "s1", provider: "claude" }, { env });
    expect(mark).not.toBeNull();
    expect(mark!.token).toMatch(RUNTIME_TREE_TOKEN_PATTERN);
    // The wrapper's shell check is `rt_` plus 32 characters of [a-z0-9].
    expect(mark!.token).toMatch(/^rt_[a-z0-9]{32}$/);
    const file = join(env.RAVI_STATE_DIR!, RUNTIME_TREE_DIRNAME, mark!.token);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o077).toBe(0);
    // Published by rename: no partial file is left beside the mark.
    expect(readdirSync(join(env.RAVI_STATE_DIR!, RUNTIME_TREE_DIRNAME))).toEqual([mark!.token]);
    expect(JSON.parse(readFileSync(file, "utf8")).sessionName).toBe("s1");
    mark!.release("runtime_ended");
    expect(existsSync(file)).toBe(false);
    mark!.release("again");
    expect(existsSync(file)).toBe(false);
  });

  it("two runtimes never share a mark", () => {
    const env = stateEnv();
    const a = mintRuntimeTree({ sessionName: "a" }, { env });
    const b = mintRuntimeTree({ sessionName: "b" }, { env });
    expect(a!.token).not.toBe(b!.token);
    a!.release("x");
    expect(existsSync(join(env.RAVI_STATE_DIR!, RUNTIME_TREE_DIRNAME, b!.token))).toBe(true);
  });

  it("a mark that cannot be written yields no token, so the runtime starts without it (the deadline still holds)", () => {
    const env = stateEnv();
    // A file where the directory should be: mkdir fails.
    writeFileSync(join(env.RAVI_STATE_DIR!, RUNTIME_TREE_DIRNAME), "not a dir");
    expect(mintRuntimeTree({ sessionName: "s" }, { env })).toBeNull();
  });

  it("boot removes the marks of a gone daemon and keeps the marks of a live other daemon", () => {
    const env = stateEnv();
    const dir = join(env.RAVI_STATE_DIR!, RUNTIME_TREE_DIRNAME);
    const gone = mintRuntimeTree({ sessionName: "old" }, { env, daemonPid: 111 })!;
    const live = mintRuntimeTree({ sessionName: "other" }, { env, daemonPid: 222 })!;
    const self = mintRuntimeTree({ sessionName: "reused-pid" }, { env, daemonPid: 333 })!;
    writeFileSync(join(dir, `rt_${"a".repeat(32)}`), "not json");
    mkdirSync(join(dir, "unrelated"));
    const result = reconcileRuntimeTreesAtBoot({ env, currentPid: 333, isAlive: (pid) => pid === 222 || pid === 333 });
    expect(result).toEqual({ removed: 3, kept: 1 });
    const left = readdirSync(dir).sort();
    expect(left).toEqual([live.token, "unrelated"].sort());
    expect(left).not.toContain(gone.token);
    expect(left).not.toContain(self.token);
  });

  it("boot with no mark directory is a no-op", () => {
    expect(reconcileRuntimeTreesAtBoot({ env: stateEnv() })).toEqual({ removed: 0, kept: 0 });
  });
});
