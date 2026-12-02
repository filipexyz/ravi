import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withCloudRefreshLock } from "./refresh-lock.js";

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
});
