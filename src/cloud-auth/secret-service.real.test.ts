import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "bun";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireKernelLock } from "./store-lock.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "./storage.js";
import type { CloudCredentials } from "./types.js";

/**
 * Evidence from the REAL Linux `secret-tool` (libsecret) against a disposable keyring in a throwaway session bus, with
 * synthetic data. It runs only where `scripts/verify-real-secret-service.sh` set that up (CI, one shard); everywhere else it is
 * skipped, and the stand-ins of `refresh-race.test.ts` prove the protocol. What it adds: the real binary keeps the descriptor
 * it inherits for as long as a write is pending, and lets go of it when it ends.
 */
const real = process.env.RAVI_REAL_SECRET_SERVICE === "1";

function creds(refreshToken: string): CloudCredentials {
  const at = new Date().toISOString();
  return {
    version: 1,
    consoleUrl: "https://console.example.test",
    installationId: "inst-real",
    accessToken: "access-synthetic",
    refreshToken,
    accessTokenExpiresAt: null,
    refreshTokenExpiresAt: null,
    scopes: [],
    user: { id: "user-real", email: "synthetic@example.test" },
    organization: null,
    createdAt: at,
    updatedAt: at,
  };
}

describe.skipIf(!real)("the real Secret Service (secret-tool), a disposable keyring, synthetic data", () => {
  let stateDir = "";
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ravi-real-secret-"));
    for (const [key, value] of Object.entries({ RAVI_STATE_DIR: stateDir, RAVI_CLOUD_AUTH_BACKEND: "libsecret" })) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
    const which = spawnSync(["which", "secret-tool"]).stdout.toString().trim();
    if (!which) throw new Error("the real secret-tool is not installed here");
    if (!process.env.DBUS_SESSION_BUS_ADDRESS)
      throw new Error("no session bus: run through verify-real-secret-service.sh");
  });
  afterEach(() => {
    try {
      deleteCloudCredentials();
    } catch {
      // no-cause: cleanup of a disposable keyring; the runner is thrown away.
    }
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("a write through the store goes through the real secret-tool with the lock inherited, and reads back", () => {
    writeCloudCredentials(creds("refresh-real-1"));
    expect(readCloudCredentials()?.refreshToken).toBe("refresh-real-1");
    const looked = spawnSync(["secret-tool", "lookup", "service", "ravi.cloud-auth", "account", "user-real"]);
    expect(looked.stdout.toString()).toContain("refresh-real-1");
    // Once the write is over nothing keeps the lock: the next writer takes it at once.
    const next = acquireKernelLock(join(stateDir, "cloud-auth", "store.lock"), 200);
    expect(next).not.toBeNull();
    next?.release();
  });

  test("a pending write keeps the inherited lock for as long as it is pending, even with its holder gone, and the kernel frees it when it ends", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-real-lock-"));
    const lockPath = join(dir, "lock");
    const holder = acquireKernelLock(lockPath, 200);
    expect(holder).not.toBeNull();
    // `secret-tool store` waits on its input for the secret: a real write that is pending.
    const store = spawn(
      ["secret-tool", "store", "--label", "ravi-evidence", "service", "ravi-evidence", "account", "pending"],
      { stdin: "pipe", stdout: "ignore", stderr: "ignore", stdio: ["pipe", "ignore", "ignore", holder?.fd ?? -1] },
    );
    // The holder lets go (its process would be gone): the description is still held by the helper.
    holder?.release();
    try {
      await new Promise((resolve) => setTimeout(resolve, 800));
      expect(acquireKernelLock(lockPath, 100)).toBeNull();
      store.stdin?.write("synthetic-secret");
      store.stdin?.end();
      expect(await store.exited).toBe(0);
      const after = acquireKernelLock(lockPath, 500);
      expect(after).not.toBeNull();
      after?.release();
      const looked = spawnSync(["secret-tool", "lookup", "service", "ravi-evidence", "account", "pending"]);
      expect(looked.stdout.toString()).toBe("synthetic-secret");
    } finally {
      store.kill("SIGKILL");
      spawnSync(["secret-tool", "clear", "service", "ravi-evidence", "account", "pending"]);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
