import { afterEach, beforeEach, expect } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Refresh locks and login-loss notices use the filesystem even with a mock HTTP client. */
export function isolateCloudAuthState(env: NodeJS.ProcessEnv = process.env): () => void {
  const previousDir = env.RAVI_STATE_DIR;
  const previousBackend = env.RAVI_CLOUD_AUTH_BACKEND;
  const dir = mkdtempSync(join(tmpdir(), "ravi-cloud-auth-"));
  env.RAVI_STATE_DIR = dir;
  env.RAVI_CLOUD_AUTH_BACKEND = "file";
  return () => {
    if (previousDir === undefined) delete env.RAVI_STATE_DIR;
    else env.RAVI_STATE_DIR = previousDir;
    if (previousBackend === undefined) delete env.RAVI_CLOUD_AUTH_BACKEND;
    else env.RAVI_CLOUD_AUTH_BACKEND = previousBackend;
    rmSync(dir, { recursive: true, force: true });
  };
}

export function installCloudAuthTestState(): void {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = isolateCloudAuthState();
  });
  afterEach(() => {
    const cleanup = restore;
    restore = undefined;
    cleanup?.();
  });
}

/** Keep even the enclosing state disposable. Check release before deleting the inner directory. */
export function installRefreshLockProbe(): () => void {
  let outer: string;
  let inner: string;
  let restoreOuter: (() => void) | undefined;
  let restoreInner: (() => void) | undefined;
  const lock = (dir: string) => join(dir, "cloud-auth", "refresh.lock");
  beforeEach(() => {
    restoreOuter = isolateCloudAuthState();
    outer = process.env.RAVI_STATE_DIR!;
    writeFileSync(join(outer, "sentinel"), "untouched");
    restoreInner = isolateCloudAuthState();
    inner = process.env.RAVI_STATE_DIR!;
  });
  afterEach(() => {
    try {
      if (restoreInner) expect(existsSync(lock(inner))).toBe(false);
    } finally {
      try {
        // Restoring the selection is the helper's own job, proven by src/cloud-auth/fixture-cleanup.test.ts.
        restoreInner?.();
        expect(readFileSync(join(outer, "sentinel"), "utf8")).toBe("untouched");
      } finally {
        restoreInner = undefined;
        restoreOuter?.();
        restoreOuter = undefined;
      }
    }
  });
  return () => {
    expect(inner).not.toBe(outer);
    expect(existsSync(lock(inner))).toBe(true);
    expect(existsSync(lock(outer))).toBe(false);
  };
}
