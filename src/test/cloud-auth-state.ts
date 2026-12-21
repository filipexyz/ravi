import { afterEach, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
