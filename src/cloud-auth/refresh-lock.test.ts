import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { breakStaleCloudRefreshLock, cloudRefreshLockPath, withCloudRefreshLock } from "./refresh-lock.js";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "ravi-cloud-refresh-lock-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
});

describe("Console login refresh lock", () => {
  test("a live holder refreshing longer than the stale limit keeps the lock", async () => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const events: string[] = [];
    const holder = withCloudRefreshLock(
      async () => {
        events.push("first:start");
        await new Promise((resolve) => setTimeout(resolve, 700));
        events.push("first:end");
      },
      { env, staleMs: 200, heartbeatMs: 40 },
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    const contender = withCloudRefreshLock(
      async () => {
        events.push("second:start");
      },
      { env, staleMs: 200, heartbeatMs: 40, timeoutMs: 3_000 },
    );
    await Promise.all([holder, contender]);
    expect(events).toEqual(["first:start", "first:end", "second:start"]);
  });

  // COR-N7: the holder creates the lock file exclusively and writes its owner a moment later; a waiter that looks in between sees a
  // file with no owner. That is a lock being taken, not a dead one: it must not be taken away (two holders would then refresh the
  // same token, and the second one is answered AUTH_PENDING).
  const emptyLock = (ageMs: number): string => {
    const env = { ...process.env, RAVI_STATE_DIR: stateDir };
    const path = cloudRefreshLockPath(env);
    mkdirSync(join(stateDir, "cloud-auth"), { recursive: true });
    writeFileSync(path, "");
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
    return path;
  };

  test("a lock file whose owner is not written yet is a live lock: it is not judged stale", () => {
    const path = emptyLock(0);
    expect(breakStaleCloudRefreshLock(path, 120_000)).toBe(false);
    expect(existsSync(path)).toBe(true);
  });

  test("a lock file with no owner written that is older than the owner grace (a holder that died before writing it) is taken away at once, not after the stale limit", () => {
    const path = emptyLock(10_000);
    expect(breakStaleCloudRefreshLock(path, 120_000)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  test("a lock file with no owner that is older than the stale limit is taken away", () => {
    const path = emptyLock(200_000);
    expect(breakStaleCloudRefreshLock(path, 120_000)).toBe(true);
    expect(existsSync(path)).toBe(false);
  });
});
